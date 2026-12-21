import type { Database } from 'bun:sqlite';

import { getGitHubUsername } from '../../common/github/user.js';
import { getOctokit } from '../../common/github/octokit.js';
import { parseOwnerRepoFromRepositoryId } from '../../common/github/pull_requests.js';
import { resolveGitHubToken } from '../../common/github/token.js';
import { getLinearApiKey } from '../../common/issue_tracker/factory.js';
import { getLinearClient } from '../../common/linear_client.js';
import {
  BOARDFLOW_OPEN_STATUSES,
  BoardflowApi,
  type BoardflowThreadSummary,
} from '../../common/boardflow/api.js';
import { getBoardflowCredentials } from '../../common/boardflow/credentials.js';
import { boardflowIssueUrl } from '../../common/boardflow/identifiers.js';
import {
  getPlanDependenciesByProject,
  getPlanTasksByProject,
  getPlansByProject,
  type PlanRow,
} from '../db/plan.js';
import { getProjectById } from '../db/project.js';
import {
  getTriageDeferredKeys,
  getTriageIgnoredKeys,
  triageItemId,
  type TriageItemSource,
} from '../db/triage_bot.js';
import { isPlanRowPlanned, isWorkCompleteStatus } from '../plans/plan_state_utils.js';
import type { TriageBotSetting } from './settings.js';

/** At most this many items of each source go to the bot. */
export const MAX_TRIAGE_ITEMS_PER_SOURCE = 100;
const BODY_PREVIEW_CHARS = 600;

/** One item that the user could work on, in the same shape for every source. */
export interface TriageItem {
  source: TriageItemSource;
  /** Plan UUID, GitHub issue number, or Linear identifier. */
  key: string;
  /** A short label for the prompt and the UI, such as `plan 12`, `#45`, or `ENG-7`. */
  label: string;
  url: string | null;
  title: string;
  bodyPreview: string;
  labels: string[];
  assignees: string[];
  assignedToMe: boolean;
  author: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  /** Tracker priority or plan priority, as text. */
  priority: string | null;
  /** Source-specific facts, such as the plan ID or the Linear team. */
  extra: Record<string, string | number | boolean | null>;
}

export interface TriageSourceError {
  source: TriageItemSource;
  message: string;
}

export interface CollectedTriageItems {
  items: TriageItem[];
  errors: TriageSourceError[];
  /** How many items each source returned before the cap, ignored items and imports removed. */
  counts: Partial<Record<TriageItemSource, number>>;
}

export interface TriageSourceFetchers {
  github?: (projectId: number) => Promise<TriageItem[]>;
  linear?: (projectId: number, setting: TriageBotSetting) => Promise<TriageItem[]>;
  boardflow?: (projectId: number) => Promise<TriageItem[]>;
}

function preview(text: string | null | undefined): string {
  const singleLine = (text ?? '').replace(/\s+/g, ' ').trim();
  return singleLine.length > BODY_PREVIEW_CHARS
    ? `${singleLine.slice(0, BODY_PREVIEW_CHARS)}...`
    : singleLine;
}

export function parseIssueUrls(value: string | null): string[] {
  if (!value) {
    return [];
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((url): url is string => typeof url === 'string')
      : [];
  } catch {
    return [];
  }
}

/** Issue URLs that are already linked to a plan of the project. Such issues are not offered. */
export function getImportedIssueUrls(plans: readonly PlanRow[]): Set<string> {
  const urls = new Set<string>();
  for (const plan of plans) {
    for (const url of parseIssueUrls(plan.issue)) {
      urls.add(normalizeIssueUrl(url));
    }
  }
  return urls;
}

export function normalizeIssueUrl(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase();
}

/**
 * Plans that are ready to start: pending, not an epic, not temporary, and with all
 * dependencies complete.
 */
export function collectTimPlanItems(db: Database, projectId: number): TriageItem[] {
  const plans = getPlansByProject(db, projectId);
  const statusByUuid = new Map(plans.map((plan) => [plan.uuid, plan.status]));
  const dependencies = new Map<string, string[]>();
  for (const dependency of getPlanDependenciesByProject(db, projectId)) {
    const list = dependencies.get(dependency.plan_uuid) ?? [];
    list.push(dependency.depends_on_uuid);
    dependencies.set(dependency.plan_uuid, list);
  }
  const taskCounts = new Map<string, number>();
  for (const task of getPlanTasksByProject(db, projectId)) {
    taskCounts.set(task.plan_uuid, (taskCounts.get(task.plan_uuid) ?? 0) + 1);
  }

  return plans
    .filter((plan) => plan.status === 'pending' && plan.epic !== 1 && plan.temp !== 1)
    .filter((plan) =>
      (dependencies.get(plan.uuid) ?? []).every((uuid) => {
        const status = statusByUuid.get(uuid);
        // A dependency that is not in the DB cannot be checked. Do not block on it.
        return status === undefined || isWorkCompleteStatus(status);
      })
    )
    .map((plan): TriageItem => {
      const issueUrls = parseIssueUrls(plan.issue);
      return {
        source: 'tim',
        key: plan.uuid,
        label: `plan ${plan.plan_id}`,
        url: null,
        title: plan.title ?? `Plan ${plan.plan_id}`,
        bodyPreview: preview([plan.goal, plan.details].filter(Boolean).join('\n\n')),
        labels: [],
        assignees: plan.assigned_to ? [plan.assigned_to] : [],
        assignedToMe: false,
        author: null,
        createdAt: plan.created_at,
        updatedAt: plan.updated_at,
        priority: plan.priority,
        extra: {
          planId: plan.plan_id,
          planned: isPlanRowPlanned(plan, taskCounts.get(plan.uuid) ?? 0),
          simple: plan.simple === 1,
          linkedIssue: issueUrls[0] ?? null,
        },
      };
    });
}

interface GitHubIssueLike {
  number: number;
  title: string;
  body?: string | null;
  html_url: string;
  created_at: string;
  updated_at: string;
  pull_request?: unknown;
  user?: { login: string } | null;
  assignees?: Array<{ login: string }> | null;
  labels?: Array<string | { name?: string | null }>;
}

export function githubIssueToTriageItem(
  issue: GitHubIssueLike,
  username: string | null
): TriageItem {
  const assignees = (issue.assignees ?? []).map((assignee) => assignee.login);
  return {
    source: 'github',
    key: String(issue.number),
    label: `#${issue.number}`,
    url: issue.html_url,
    title: issue.title,
    bodyPreview: preview(issue.body),
    labels: (issue.labels ?? [])
      .map((label) => (typeof label === 'string' ? label : (label.name ?? '')))
      .filter(Boolean),
    assignees,
    assignedToMe:
      username !== null &&
      assignees.some((login) => login.toLowerCase() === username.toLowerCase()),
    author: issue.user?.login ?? null,
    createdAt: issue.created_at,
    updatedAt: issue.updated_at,
    priority: null,
    extra: {},
  };
}

/**
 * The two GitHub issue queries that the triage bot uses: open issues assigned to the user, and
 * open issues that the user created and that nobody is assigned to. Issues of other people are
 * not relevant, so no query returns them.
 */
export function buildGitHubTriageQueries(
  ownerRepo: { owner: string; repo: string },
  username: string
): {
  assignedToMe: GitHubTriageQuery;
  createdByMeUnassigned: GitHubTriageQuery;
} {
  const base = {
    ...ownerRepo,
    state: 'open' as const,
    sort: 'created' as const,
    direction: 'desc' as const,
    per_page: MAX_TRIAGE_ITEMS_PER_SOURCE,
  };
  return {
    assignedToMe: { ...base, assignee: username },
    // `none` is GitHub's value for "no assignee".
    createdByMeUnassigned: { ...base, creator: username, assignee: 'none' },
  };
}

// A type alias, not an interface, so that it fits Octokit's request parameter type.
export type GitHubTriageQuery = {
  owner: string;
  repo: string;
  state: 'open';
  sort: 'created';
  direction: 'desc';
  per_page: number;
  assignee: string;
  creator?: string;
};

/** Open issues of the project's repository that are assigned to the user, or created by the user and unassigned. */
export async function fetchGitHubTriageItems(
  projectId: number,
  db: Database,
  options: { githubUsername?: string | null } = {}
): Promise<TriageItem[]> {
  const project = getProjectById(db, projectId);
  const ownerRepo = project ? parseOwnerRepoFromRepositoryId(project.repository_id) : null;
  if (!ownerRepo) {
    throw new Error('The project is not a GitHub repository');
  }
  if (!resolveGitHubToken()) {
    throw new Error('No GitHub token is configured');
  }
  const username = await getGitHubUsername({ githubUsername: options.githubUsername });
  if (!username) {
    throw new Error('Could not find the GitHub username, so the issues cannot be filtered');
  }
  const octokit = getOctokit();
  const queries = buildGitHubTriageQueries(ownerRepo, username);

  // Two queries, so that each group gets its own limit.
  const [assigned, createdUnassigned] = await Promise.all([
    octokit.rest.issues.listForRepo(queries.assignedToMe),
    octokit.rest.issues.listForRepo(queries.createdByMeUnassigned),
  ]);

  const byNumber = new Map<number, GitHubIssueLike>();
  for (const issue of [...assigned.data, ...createdUnassigned.data] as GitHubIssueLike[]) {
    if (!issue.pull_request && !byNumber.has(issue.number)) {
      byNumber.set(issue.number, issue);
    }
  }
  return [...byNumber.values()].map((issue) => githubIssueToTriageItem(issue, username));
}

const LINEAR_TRIAGE_QUERY = `
  query TriageIssues($filter: IssueFilter, $first: Int!) {
    issues(filter: $filter, first: $first, orderBy: createdAt) {
      nodes {
        identifier
        title
        description
        url
        priorityLabel
        createdAt
        updatedAt
        state { name type }
        team { key }
        project { name }
        assignee { name displayName isMe }
        creator { name displayName }
        labels { nodes { name } }
      }
    }
  }
`;

export interface LinearTriageIssueNode {
  identifier: string;
  title: string;
  description?: string | null;
  url: string;
  priorityLabel?: string | null;
  createdAt: string;
  updatedAt: string;
  state?: { name: string; type: string } | null;
  team?: { key: string } | null;
  project?: { name: string } | null;
  assignee?: { name?: string | null; displayName?: string | null; isMe?: boolean | null } | null;
  creator?: { name?: string | null; displayName?: string | null } | null;
  labels?: { nodes: Array<{ name: string }> } | null;
}

export function linearIssueToTriageItem(issue: LinearTriageIssueNode): TriageItem {
  const assignee = issue.assignee?.displayName ?? issue.assignee?.name ?? null;
  return {
    source: 'linear',
    key: issue.identifier,
    label: issue.identifier,
    url: issue.url,
    title: issue.title,
    bodyPreview: preview(issue.description),
    labels: (issue.labels?.nodes ?? []).map((label) => label.name),
    assignees: assignee ? [assignee] : [],
    assignedToMe: issue.assignee?.isMe === true,
    author: issue.creator?.displayName ?? issue.creator?.name ?? null,
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    priority:
      issue.priorityLabel && issue.priorityLabel !== 'No priority' ? issue.priorityLabel : null,
    extra: {
      team: issue.team?.key ?? null,
      project: issue.project?.name ?? null,
      state: issue.state?.name ?? null,
    },
  };
}

/**
 * The two Linear filters that the triage bot uses: open issues assigned to the user, and open
 * issues that the user created and that nobody is assigned to. Issues of other people are not
 * relevant, so no filter returns them.
 */
export function buildLinearTriageFilters(teamKeys: readonly string[]): {
  assignedToMe: Record<string, unknown>;
  createdByMeUnassigned: Record<string, unknown>;
} {
  const baseFilter: Record<string, unknown> = {
    state: { type: { nin: ['completed', 'canceled'] } },
  };
  if (teamKeys.length > 0) {
    baseFilter.team = { key: { in: [...teamKeys] } };
  }
  return {
    assignedToMe: { ...baseFilter, assignee: { isMe: { eq: true } } },
    createdByMeUnassigned: {
      ...baseFilter,
      creator: { isMe: { eq: true } },
      assignee: { null: true },
    },
  };
}

/** Open Linear issues assigned to the user, plus the user's own unassigned issues. */
export async function fetchLinearTriageItems(
  projectId: number,
  setting: TriageBotSetting
): Promise<TriageItem[]> {
  const apiKey = await getLinearApiKey(projectId);
  if (!apiKey) {
    throw new Error('No Linear API key is configured');
  }
  const client = getLinearClient(apiKey);
  const filters = buildLinearTriageFilters(setting.linearTeamKeys ?? []);

  const query = async (filter: Record<string, unknown>): Promise<LinearTriageIssueNode[]> => {
    const response = await client.client.rawRequest<
      { issues: { nodes: LinearTriageIssueNode[] } },
      { filter: Record<string, unknown>; first: number }
    >(LINEAR_TRIAGE_QUERY, { filter, first: MAX_TRIAGE_ITEMS_PER_SOURCE });
    return response.data?.issues.nodes ?? [];
  };

  // Two queries, so that each group gets its own limit.
  const [assigned, createdUnassigned] = await Promise.all([
    query(filters.assignedToMe),
    query(filters.createdByMeUnassigned),
  ]);
  const byKey = new Map<string, LinearTriageIssueNode>();
  for (const issue of [...assigned, ...createdUnassigned]) {
    if (!byKey.has(issue.identifier)) {
      byKey.set(issue.identifier, issue);
    }
  }
  return [...byKey.values()].map(linearIssueToTriageItem);
}

export function boardflowIssueToTriageItem(
  thread: BoardflowThreadSummary,
  baseUrl: string,
  myPersonId: string | null
): TriageItem {
  const issue = thread.issue!;
  return {
    source: 'boardflow',
    key: issue.identifier,
    label: issue.identifier,
    url: boardflowIssueUrl(baseUrl, issue.identifier),
    title: thread.title,
    // List responses do not include the description.
    bodyPreview: '',
    labels: thread.labels.map((label) => label.name),
    assignees: issue.assignee ? [issue.assignee.display_name] : [],
    assignedToMe: myPersonId !== null && issue.assignee?.id === myPersonId,
    author: thread.author.person?.display_name ?? thread.author.display_name,
    createdAt: issue.created_at,
    updatedAt: issue.updated_at,
    priority: issue.priority !== 'none' ? issue.priority : null,
    extra: {
      project: thread.project?.name ?? null,
      status: issue.status,
      category: issue.category,
    },
  };
}

/**
 * Open Boardflow issues assigned to the user, plus unassigned issues that the user created.
 * This is the same rule as for Linear. Boardflow cannot filter by author, so the unassigned
 * issues are filtered here.
 */
export async function fetchBoardflowTriageItems(projectId: number): Promise<TriageItem[]> {
  const credentials = await getBoardflowCredentials(projectId);
  if (!credentials) {
    throw new Error('Boardflow is not configured. Set BOARD_URL or run `board setup`.');
  }
  const api = new BoardflowApi(credentials);
  const me = await api.me();
  const myPersonId = me.person?.id ?? me.actor.person?.id ?? null;

  const query = (assignee: string, maxItems: number): Promise<BoardflowThreadSummary[]> =>
    api.list<BoardflowThreadSummary>(
      '/issues',
      { status: BOARDFLOW_OPEN_STATUSES, assignee, sort: 'created', limit: 200 },
      { maxItems }
    );

  const [assigned, unassigned] = await Promise.all([
    query('me', MAX_TRIAGE_ITEMS_PER_SOURCE),
    // Most unassigned issues are other people's, so read more of them before the filter.
    myPersonId ? query('none', 1000) : Promise.resolve([]),
  ]);
  const createdUnassigned = unassigned.filter((thread) => thread.author.person?.id === myPersonId);

  const byKey = new Map<string, BoardflowThreadSummary>();
  for (const thread of [...assigned, ...createdUnassigned]) {
    if (thread.issue && !byKey.has(thread.issue.identifier)) {
      byKey.set(thread.issue.identifier, thread);
    }
  }
  return [...byKey.values()].map((thread) =>
    boardflowIssueToTriageItem(thread, credentials.baseUrl, myPersonId)
  );
}

/** Items assigned to the user first, then the newest first. */
export function compareTriageItems(a: TriageItem, b: TriageItem): number {
  if (a.assignedToMe !== b.assignedToMe) {
    return a.assignedToMe ? -1 : 1;
  }
  return (b.createdAt ?? '').localeCompare(a.createdAt ?? '');
}

/**
 * Collect the items of all enabled sources. Ignored items and issues that are already
 * linked to a plan are left out. A failed source is reported in `errors` and does not stop
 * the other sources.
 */
export async function collectTriageItems(
  db: Database,
  projectId: number,
  setting: TriageBotSetting,
  fetchers: TriageSourceFetchers = {},
  options: { githubUsername?: string | null } = {}
): Promise<CollectedTriageItems> {
  const ignored = getTriageIgnoredKeys(db, projectId);
  const deferred = getTriageDeferredKeys(db, projectId);
  const importedUrls = getImportedIssueUrls(getPlansByProject(db, projectId));
  const errors: TriageSourceError[] = [];
  const counts: CollectedTriageItems['counts'] = {};
  const items: TriageItem[] = [];

  const add = (source: TriageItemSource, sourceItems: TriageItem[]): void => {
    counts[source] = sourceItems.length;
    const kept = sourceItems
      .filter((item) => !item.url || !importedUrls.has(normalizeIssueUrl(item.url)))
      .filter((item) => {
        const id = triageItemId(item.source, item.key);
        return !ignored.has(id) && !deferred.has(id);
      })
      .sort(compareTriageItems)
      .slice(0, MAX_TRIAGE_ITEMS_PER_SOURCE);
    items.push(...kept);
  };

  if (setting.sources.tim) {
    add('tim', collectTimPlanItems(db, projectId));
  }

  const fetchGitHub =
    fetchers.github ??
    ((id: number) => fetchGitHubTriageItems(id, db, { githubUsername: options.githubUsername }));
  const fetchLinear = fetchers.linear ?? fetchLinearTriageItems;
  const fetchBoardflow = fetchers.boardflow ?? fetchBoardflowTriageItems;
  const remote: Array<Promise<void>> = [];
  if (setting.sources.github) {
    remote.push(
      fetchGitHub(projectId).then(
        (result) => add('github', result),
        (err: unknown) => {
          errors.push({
            source: 'github',
            message: err instanceof Error ? err.message : String(err),
          });
        }
      )
    );
  }
  if (setting.sources.linear) {
    remote.push(
      fetchLinear(projectId, setting).then(
        (result) => add('linear', result),
        (err: unknown) => {
          errors.push({
            source: 'linear',
            message: err instanceof Error ? err.message : String(err),
          });
        }
      )
    );
  }
  if (setting.sources.boardflow) {
    remote.push(
      fetchBoardflow(projectId).then(
        (result) => add('boardflow', result),
        (err: unknown) => {
          errors.push({
            source: 'boardflow',
            message: err instanceof Error ? err.message : String(err),
          });
        }
      )
    );
  }
  await Promise.all(remote);

  return { items, errors, counts };
}
