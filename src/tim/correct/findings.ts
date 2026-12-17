import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';

import { tryCanonicalizePrUrl } from '../../common/github/identifiers.js';
import { parseOwnerRepoFromRepositoryId } from '../../common/github/pull_requests.js';
import { getProjectById } from '../db/project.js';
import type { PlanSchema } from '../planSchema.js';
import {
  filterActionableReviewIssues,
  getReviewIssueState,
  reviewIssueKey,
} from '../utils/review_issue_filters.js';
import {
  formatIssueText,
  hasAgentMarker,
  isBotLogin,
  normalizeSeverity,
  parseFindingComment,
  stripHtmlComments,
  type FindingSeverity,
} from './comment_parsers.js';
import {
  determineOutcome,
  type FindingDisposition,
  type FindingOutcomeResult,
  type FindingReply,
} from './outcome.js';

export type FindingSource = 'thread' | 'issue' | 'plan';
export type FindingOrigin = 'human' | 'agent';

/** Author value that includes the PRs of every author. */
export const ALL_AUTHORS = 'all';

/** One reported defect from one source. All text fields are untrusted data. */
export interface CorrectFinding extends FindingOutcomeResult {
  /** `thread:<thread_id>`, `issue:<review_issue.id>`, or `plan:<plan_uuid>:<hash>`. */
  key: string;
  source: FindingSource;
  /** Keys of the other sources that report this same finding, and that are merged into it. */
  mergedKeys: string[];
  /** The canonical PR URL, or `plan:<uuid>` when there is no PR. */
  occurrenceKey: string;
  prUrl: string | null;
  prNumber: number | null;
  prAuthor: string | null;
  baseBranch: string | null;
  headBranch: string | null;
  planUuid: string | null;
  /** Link to the comment, or else to the review or the PR. */
  url: string | null;
  path: string | null;
  /** A line number, or a range such as `12-20`. */
  line: string | null;
  reviewer: string;
  origin: FindingOrigin;
  /** False when the label step must confirm the origin. */
  originLocked: boolean;
  severity: FindingSeverity | null;
  category: string | null;
  text: string;
  diffHunk: string | null;
  replies: FindingReply[];
  reviewedSha: string | null;
  /** ISO 8601 UTC. */
  createdAt: string;
}

export interface CollectFindingsOptions {
  /** Include findings that were created at or after this time. */
  since: Date;
  /** Exclude findings that were created at or after this time. */
  until?: Date;
  /** GitHub logins of the PR authors to include. `all` includes every author. */
  authors: readonly string[];
}

interface PrInfo {
  prUrl: string;
  prNumber: number | null;
  author: string | null;
  baseBranch: string | null;
  headBranch: string | null;
}

/** A finding before the plan dispositions are applied and the outcome is known. */
type FindingDraft = Omit<CorrectFinding, keyof FindingOutcomeResult> & {
  disposition: FindingDisposition | null;
};

interface CollectContext {
  db: Database;
  projectId: number;
  owner: string;
  repo: string;
  since: Date;
  until: Date | null;
  /** Lowercase logins, or null to include every author. */
  authors: Set<string> | null;
}

/** The authors from the first source that has any: `--author`, `correct.authors`, `githubUsername`. */
export function resolveCorrectAuthors(
  optionAuthors: readonly string[] | undefined,
  config: { correct?: { authors?: string[] }; githubUsername?: string }
): string[] {
  if (optionAuthors?.length) {
    return [...optionAuthors];
  }
  if (config.correct?.authors?.length) {
    return config.correct.authors;
  }
  if (config.githubUsername) {
    return [config.githubUsername];
  }
  throw new Error(
    'No PR author is configured. Use --author <login> (or --author all), or set correct.authors or githubUsername in the tim config.'
  );
}

/** Lowercase logins, or null to include every author. */
export function normalizeAuthors(authors: readonly string[]): Set<string> | null {
  const logins = new Set(authors.map((author) => author.toLowerCase()));
  return logins.has(ALL_AUTHORS) ? null : logins;
}

/**
 * Collect the review findings of a project from the PR review threads, the review issues, and
 * the `reviewIssues` of plans. This does not change the database.
 */
export function collectFindings(
  db: Database,
  projectId: number,
  options: CollectFindingsOptions
): CorrectFinding[] {
  const project = getProjectById(db, projectId);
  if (!project) {
    throw new Error(`Project ${projectId} not found`);
  }
  const ownerRepo = parseOwnerRepoFromRepositoryId(project.repository_id);
  if (!ownerRepo) {
    throw new Error(`Project ${projectId} (${project.repository_id}) is not a GitHub repository`);
  }
  const context: CollectContext = {
    db,
    projectId,
    ...ownerRepo,
    since: options.since,
    until: options.until ?? null,
    authors: normalizeAuthors(options.authors),
  };

  const threads = loadThreadDrafts(context);
  const threadPrUrls = [...new Set(threads.map((thread) => thread.occurrenceKey))];
  const issueRows = loadIssueRows(context, threadPrUrls);
  const plans = loadPlans(context, threadPrUrls, issueRows);

  const issues = mergeIssues(context, threads, issueRows, plans);
  const reviewDrafts = [...threads, ...issues];
  const planDrafts = mergePlanEntries(context, reviewDrafts, plans);

  return [...reviewDrafts, ...planDrafts].map(({ disposition, ...draft }) => ({
    ...draft,
    ...determineOutcome(draft.replies, disposition),
  }));
}

// ---------------------------------------------------------------------------
// Filters

// The sources store timestamps with and without milliseconds, so compare whole seconds.
function sqlTime(date: Date): string {
  return date.toISOString().slice(0, 19);
}

function dateFilterSql(expression: string): string {
  return `(substr(${expression}, 1, 19) >= $since
    AND ($until IS NULL OR substr(${expression}, 1, 19) < $until))`;
}

function dateParams(context: CollectContext): { $since: string; $until: string | null } {
  return {
    $since: sqlTime(context.since),
    $until: context.until ? sqlTime(context.until) : null,
  };
}

const AUTHOR_FILTER_SQL = `($authors IS NULL
  OR lower(ps.author) IN (SELECT value FROM json_each($authors)))`;

function authorsParam(context: CollectContext): string | null {
  return context.authors ? JSON.stringify([...context.authors]) : null;
}

function isInDateRange(context: CollectContext, timestamp: string): boolean {
  const time = sqlTime(new Date(timestamp));
  return time >= sqlTime(context.since) && (!context.until || time < sqlTime(context.until));
}

// ---------------------------------------------------------------------------
// PR review threads

interface ThreadRow {
  id: number;
  thread_id: string;
  path: string;
  line: number | null;
  original_line: number | null;
  pr_url: string;
  pr_number: number;
  author: string | null;
  base_branch: string | null;
  head_branch: string | null;
}

interface CommentRow {
  review_thread_id: number;
  database_id: number | null;
  author: string | null;
  body: string | null;
  diff_hunk: string | null;
  created_at: string | null;
}

function loadThreadDrafts(context: CollectContext): FindingDraft[] {
  const threads = context.db
    .prepare(
      `
        SELECT t.id, t.thread_id, t.path, t.line, t.original_line,
               ps.pr_url, ps.pr_number, ps.author, ps.base_branch, ps.head_branch
        FROM pr_status ps
        JOIN pr_review_thread t ON t.pr_status_id = ps.id
        WHERE ps.owner = $owner COLLATE NOCASE
          AND ps.repo = $repo COLLATE NOCASE
          AND ${AUTHOR_FILTER_SQL}
          AND ${dateFilterSql(`(
            SELECT c.created_at FROM pr_review_thread_comment c
            WHERE c.review_thread_id = t.id ORDER BY c.created_at, c.id LIMIT 1
          )`)}
        ORDER BY ps.pr_number, t.id
      `
    )
    .all({
      $owner: context.owner,
      $repo: context.repo,
      $authors: authorsParam(context),
      ...dateParams(context),
    }) as ThreadRow[];

  const comments = context.db
    .prepare(
      `
        SELECT c.review_thread_id, c.database_id, c.author, c.body, c.diff_hunk, c.created_at
        FROM pr_review_thread_comment c
        WHERE c.review_thread_id IN (SELECT value FROM json_each(?))
        ORDER BY c.review_thread_id, c.created_at, c.id
      `
    )
    .all(JSON.stringify(threads.map((thread) => thread.id))) as CommentRow[];
  const commentsByThread = Map.groupBy(comments, (comment) => comment.review_thread_id);

  return threads.map((thread): FindingDraft => {
    const [finding, ...replies] = commentsByThread.get(thread.id)!;
    const body = finding.body ?? '';
    const parsed = parseFindingComment(finding.author, body);
    const isBot = isBotLogin(finding.author);
    const isAgent = isBot || hasAgentMarker(body);
    const author = finding.author ?? 'unknown';
    const line = thread.line ?? thread.original_line;
    return {
      key: `thread:${thread.thread_id}`,
      source: 'thread',
      mergedKeys: [],
      occurrenceKey: thread.pr_url,
      prUrl: thread.pr_url,
      prNumber: thread.pr_number,
      prAuthor: thread.author,
      baseBranch: thread.base_branch,
      headBranch: thread.head_branch,
      planUuid: null,
      url: finding.database_id
        ? `${thread.pr_url}#discussion_r${finding.database_id}`
        : thread.pr_url,
      path: thread.path,
      line: line === null ? null : String(line),
      reviewer: parsed.agentType ? `${author} (${parsed.agentType})` : author,
      origin: isAgent ? 'agent' : 'human',
      originLocked: isAgent,
      severity: parsed.severity,
      category: parsed.category,
      text: parsed.text,
      diffHunk: finding.diff_hunk,
      replies: replies.map((reply) => ({
        author: reply.author,
        body: stripHtmlComments(reply.body ?? ''),
        createdAt: reply.created_at,
      })),
      reviewedSha: null,
      // The date filter excludes threads without a date.
      createdAt: new Date(finding.created_at!).toISOString(),
      disposition: null,
    };
  });
}

// ---------------------------------------------------------------------------
// Review issues

interface IssueRow {
  id: number;
  severity: string;
  category: string;
  content: string;
  suggestion: string | null;
  file: string | null;
  line: string | null;
  source: string | null;
  submitted_in_pr_review_id: number | null;
  created_at: string;
  pr_url: string | null;
  plan_uuid: string | null;
  reviewed_sha: string | null;
  review_base_branch: string | null;
  review_branch: string | null;
  github_review_url: string | null;
  author: string | null;
  base_branch: string | null;
  head_branch: string | null;
}

/**
 * The issues in the date range, and also the submitted issues of the PRs in `threadPrUrls`,
 * because an issue can be older than the thread that it was posted as.
 *
 * The author is not known when the PR is no longer in the cache. Such an issue is included only
 * when a plan shows that the PR is local work.
 */
function loadIssueRows(context: CollectContext, threadPrUrls: readonly string[]): IssueRow[] {
  return context.db
    .prepare(
      `
        SELECT ri.id, ri.severity, ri.category, ri.content, ri.suggestion, ri.file, ri.line,
               ri.source, ri.submitted_in_pr_review_id, ri.created_at,
               r.pr_url, r.plan_uuid, r.reviewed_sha,
               r.base_branch AS review_base_branch, r.branch AS review_branch,
               s.github_review_url, ps.author, ps.base_branch, ps.head_branch
        FROM review r
        JOIN review_issue ri ON ri.review_id = r.id
        LEFT JOIN pr_status ps ON ps.pr_url = r.pr_url
        LEFT JOIN pr_review_submission s ON s.id = ri.submitted_in_pr_review_id
        WHERE r.project_id = $projectId
          AND r.kind = 'generated'
          AND ri.severity != 'note'
          AND (${AUTHOR_FILTER_SQL} OR (ps.author IS NULL AND r.plan_uuid IS NOT NULL))
          AND (
            ${dateFilterSql('ri.created_at')}
            OR (ri.submitted_in_pr_review_id IS NOT NULL
                AND r.pr_url IN (SELECT value FROM json_each($threadPrUrls)))
          )
        ORDER BY ri.id
      `
    )
    .all({
      $projectId: context.projectId,
      $authors: authorsParam(context),
      $threadPrUrls: JSON.stringify(threadPrUrls),
      ...dateParams(context),
    }) as IssueRow[];
}

/**
 * Merge each submitted issue into the thread that it was posted as. Returns the other issues of
 * the date range as separate findings.
 */
function mergeIssues(
  context: CollectContext,
  threads: readonly FindingDraft[],
  issueRows: readonly IssueRow[],
  plans: ReadonlyMap<string, PlanContext>
): FindingDraft[] {
  const matcher = new FindingMatcher(threads);
  const drafts: FindingDraft[] = [];

  for (const issue of issueRows) {
    if (issue.submitted_in_pr_review_id !== null && issue.pr_url) {
      const matches = matcher.find(issue.pr_url, issue.file, issue.content);
      // A later review can post the same text again, so use each thread once if possible.
      const thread = matches.find((match) => match.mergedKeys.length === 0) ?? matches[0];
      if (thread) {
        if (thread.mergedKeys.length === 0) {
          thread.severity = normalizeSeverity(issue.severity);
          thread.category = issue.category;
          thread.reviewedSha = issue.reviewed_sha;
          thread.planUuid = issue.plan_uuid;
          thread.origin = 'agent';
          thread.originLocked = true;
        }
        thread.mergedKeys.push(`issue:${issue.id}`);
        continue;
      }
    }
    if (!isInDateRange(context, issue.created_at)) {
      continue;
    }

    const plan = issue.plan_uuid ? plans.get(issue.plan_uuid) : undefined;
    const pr: PrInfo | null = issue.pr_url
      ? {
          prUrl: issue.pr_url,
          prNumber: prNumberFromUrl(issue.pr_url),
          author: issue.author,
          baseBranch: issue.base_branch ?? issue.review_base_branch,
          headBranch: issue.head_branch ?? issue.review_branch,
        }
      : (plan?.prs[0] ?? null);
    if (!isIncludedPlanWork(context, pr)) {
      continue;
    }
    drafts.push({
      ...occurrenceFields(pr, issue.plan_uuid),
      key: `issue:${issue.id}`,
      source: 'issue',
      mergedKeys: [],
      url: issue.github_review_url ?? pr?.prUrl ?? null,
      path: issue.file,
      line: issue.line,
      reviewer: timReviewer(issue.source),
      origin: 'agent',
      originLocked: true,
      severity: normalizeSeverity(issue.severity),
      category: issue.category,
      text: formatIssueText(issue),
      diffHunk: null,
      replies: [],
      reviewedSha: issue.reviewed_sha,
      createdAt: new Date(issue.created_at).toISOString(),
      disposition: null,
    });
  }
  return drafts;
}

// ---------------------------------------------------------------------------
// Plan review issues

interface PlanContext {
  uuid: string;
  updatedAt: string;
  reviewIssues: NonNullable<PlanSchema['reviewIssues']>;
  /** The PRs of the plan in this repository. The first one is the PR for the findings. */
  prs: PrInfo[];
}

/**
 * The plans that can have findings in the date range, the plans that are linked to a PR in
 * `threadPrUrls`, and the plans of the reviews in `issueRows`.
 */
function loadPlans(
  context: CollectContext,
  threadPrUrls: readonly string[],
  issueRows: readonly IssueRow[]
): Map<string, PlanContext> {
  const prUrlList = `CASE WHEN json_valid(p.pull_request) THEN p.pull_request ELSE '[]' END`;
  const rows = context.db
    .prepare(
      `
        SELECT p.uuid, p.updated_at, p.review_issues, ${prUrlList} AS pull_request
        FROM plan p
        WHERE p.project_id = $projectId
          AND (
            p.uuid IN (SELECT value FROM json_each($planUuids))
            OR (
              p.review_issues IS NOT NULL AND p.review_issues NOT IN ('', '[]')
              AND (
                substr(p.updated_at, 1, 19) >= $since
                OR p.uuid IN (
                  SELECT pp.plan_uuid FROM plan_pr pp JOIN pr_status ps ON ps.id = pp.pr_status_id
                  WHERE ps.pr_url IN (SELECT value FROM json_each($threadPrUrls))
                )
                OR EXISTS (
                  SELECT 1 FROM json_each(${prUrlList}) pr
                  WHERE pr.value IN (SELECT value FROM json_each($threadPrUrls))
                )
              )
            )
          )
        ORDER BY p.plan_id, p.uuid
      `
    )
    .all({
      $projectId: context.projectId,
      $since: sqlTime(context.since),
      $threadPrUrls: JSON.stringify(threadPrUrls),
      $planUuids: JSON.stringify([...new Set(issueRows.flatMap((issue) => issue.plan_uuid ?? []))]),
    }) as Array<{
    uuid: string;
    updated_at: string;
    review_issues: string | null;
    pull_request: string;
  }>;

  const links = context.db
    .prepare(
      `
        SELECT pp.plan_uuid, ps.pr_url
        FROM plan_pr pp JOIN pr_status ps ON ps.id = pp.pr_status_id
        WHERE pp.plan_uuid IN (SELECT value FROM json_each(?))
        ORDER BY pp.source = 'explicit' DESC, ps.id
      `
    )
    .all(JSON.stringify(rows.map((row) => row.uuid))) as Array<{
    plan_uuid: string;
    pr_url: string;
  }>;
  const linksByPlan = Map.groupBy(links, (link) => link.plan_uuid);

  const repoPrefix = `https://github.com/${context.owner}/${context.repo}/pull/`.toLowerCase();
  const prUrlsByPlan = new Map<string, string[]>();
  for (const row of rows) {
    const explicitUrls = (JSON.parse(row.pull_request) as string[]).map(tryCanonicalizePrUrl);
    const linkedUrls = (linksByPlan.get(row.uuid) ?? []).map((link) => link.pr_url);
    prUrlsByPlan.set(
      row.uuid,
      [...new Set([...explicitUrls, ...linkedUrls])].filter(
        (url): url is string => url?.toLowerCase().startsWith(repoPrefix) ?? false
      )
    );
  }
  const prInfo = loadPrInfo(context.db, [...new Set([...prUrlsByPlan.values()].flat())]);

  return new Map(
    rows.map((row) => [
      row.uuid,
      {
        uuid: row.uuid,
        updatedAt: row.updated_at,
        reviewIssues: row.review_issues
          ? (JSON.parse(row.review_issues) as PlanContext['reviewIssues'])
          : [],
        prs: (prUrlsByPlan.get(row.uuid) ?? []).map(
          (prUrl) =>
            prInfo.get(prUrl) ?? {
              prUrl,
              prNumber: prNumberFromUrl(prUrl),
              author: null,
              baseBranch: null,
              headBranch: null,
            }
        ),
      },
    ])
  );
}

function loadPrInfo(db: Database, prUrls: readonly string[]): Map<string, PrInfo> {
  const rows = db
    .prepare(
      `
        SELECT pr_url AS prUrl, pr_number AS prNumber, author,
               base_branch AS baseBranch, head_branch AS headBranch
        FROM pr_status
        WHERE pr_url IN (SELECT value FROM json_each(?))
      `
    )
    .all(JSON.stringify(prUrls)) as PrInfo[];
  return new Map(rows.map((row) => [row.prUrl, row]));
}

/**
 * Apply each plan entry to the thread or issue that reports the same defect. Returns the other
 * entries of the date range as separate findings.
 */
function mergePlanEntries(
  context: CollectContext,
  reviewDrafts: readonly FindingDraft[],
  plans: ReadonlyMap<string, PlanContext>
): FindingDraft[] {
  const matcher = new FindingMatcher(reviewDrafts);
  const drafts = new Map<string, FindingDraft>();

  for (const plan of plans.values()) {
    for (const entry of filterActionableReviewIssues(plan.reviewIssues)) {
      const hash = createHash('sha256').update(reviewIssueKey(entry)).digest('hex').slice(0, 16);
      const key = `plan:${plan.uuid}:${hash}`;
      const state = getReviewIssueState(entry);
      const disposition = state ? { state, reason: entry.rejectedReason ?? null } : null;

      const matches = [...plan.prs.map((pr) => pr.prUrl), planOccurrenceKey(plan.uuid)].flatMap(
        (occurrenceKey) => matcher.find(occurrenceKey, entry.file ?? null, entry.content)
      );
      if (matches.length > 0) {
        for (const match of matches) {
          match.disposition = disposition ?? match.disposition;
          match.severity ??= normalizeSeverity(entry.severity);
          match.category ??= entry.category;
          match.planUuid ??= plan.uuid;
          match.mergedKeys.push(key);
        }
        continue;
      }

      const duplicate = drafts.get(key);
      if (duplicate) {
        duplicate.disposition ??= disposition;
        continue;
      }
      // Entries without a disposition have no date of their own.
      const createdAt = entry.rejectedAt ?? plan.updatedAt;
      const pr = plan.prs[0] ?? null;
      if (!isInDateRange(context, createdAt) || !isIncludedPlanWork(context, pr)) {
        continue;
      }
      drafts.set(key, {
        ...occurrenceFields(pr, plan.uuid),
        key,
        source: 'plan',
        mergedKeys: [],
        url: pr?.prUrl ?? null,
        path: entry.file ?? null,
        line: entry.line == null ? null : String(entry.line),
        reviewer: timReviewer(entry.source),
        origin: 'agent',
        originLocked: true,
        severity: normalizeSeverity(entry.severity),
        category: entry.category,
        text: formatIssueText(entry),
        diffHunk: null,
        replies: [],
        reviewedSha: null,
        createdAt: new Date(createdAt).toISOString(),
        disposition,
      });
    }
  }
  return [...drafts.values()];
}

// ---------------------------------------------------------------------------
// Helpers

/** Finds the findings of one PR or plan and one path whose text starts with a given content. */
class FindingMatcher {
  private readonly byLocation: Map<string, Array<{ text: string; draft: FindingDraft }>>;

  constructor(drafts: readonly FindingDraft[]) {
    this.byLocation = Map.groupBy(
      drafts.map((draft) => ({ text: normalizeText(draft.text), draft })),
      ({ draft }) => locationKey(draft.occurrenceKey, draft.path)
    );
  }

  find(occurrenceKey: string, path: string | null, content: string): FindingDraft[] {
    const start = normalizeText(content);
    if (!start) {
      return [];
    }
    return (this.byLocation.get(locationKey(occurrenceKey, path)) ?? [])
      .filter(({ text }) => text.startsWith(start))
      .map(({ draft }) => draft);
  }
}

function locationKey(occurrenceKey: string, path: string | null): string {
  return JSON.stringify([occurrenceKey, path?.trim().replace(/^[ab]\//, '') ?? null]);
}

function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

function planOccurrenceKey(planUuid: string): string {
  return `plan:${planUuid}`;
}

function occurrenceFields(
  pr: PrInfo | null,
  planUuid: string | null
): Pick<
  FindingDraft,
  'occurrenceKey' | 'prUrl' | 'prNumber' | 'prAuthor' | 'baseBranch' | 'headBranch' | 'planUuid'
> {
  const occurrenceKey = pr?.prUrl ?? (planUuid ? planOccurrenceKey(planUuid) : null);
  if (!occurrenceKey) {
    throw new Error('A finding must have a PR or a plan');
  }
  return {
    occurrenceKey,
    prUrl: pr?.prUrl ?? null,
    prNumber: pr?.prNumber ?? null,
    prAuthor: pr?.author ?? null,
    baseBranch: pr?.baseBranch ?? null,
    headBranch: pr?.headBranch ?? null,
    planUuid,
  };
}

/** Local work without a PR, or with a PR whose author is not known, belongs to the user. */
function isIncludedPlanWork(context: CollectContext, pr: PrInfo | null): boolean {
  return !context.authors || !pr?.author || context.authors.has(pr.author.toLowerCase());
}

function timReviewer(source: string | null | undefined): string {
  return source ? `tim (${source})` : 'tim';
}

function prNumberFromUrl(prUrl: string): number | null {
  const number = prUrl.match(/\/pull\/(\d+)$/)?.[1];
  return number ? Number(number) : null;
}
