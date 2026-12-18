import type { Database } from 'bun:sqlite';

import { parseOwnerRepoFromRepositoryId } from '$common/github/pull_requests.js';
import {
  listOpenPrDecisions,
  listPrFixItems,
  parsePrFixSourceKey,
  type PrFixItem,
  type PrFixOutcome,
} from '$tim/db/pr_fix_item.js';
import { getPrStatusByUrl } from '$tim/db/pr_status.js';
import { getProjectById, listProjects } from '$tim/db/project.js';
import {
  countDecisions,
  getDecisionPath,
  loadOpenStackDecisions,
  type PrDecisionsEntry,
} from '$tim/shepherd_bot/decisions.js';

export interface PrFixItemSummary {
  id: number;
  outcome: PrFixOutcome;
  title: string;
  author: string | null;
  path: string | null;
  line: number | null;
  /** The branch where the change must go, as it was recorded. */
  fixBranch: string;
  originalText: string | null;
  action: string | null;
  behaviorChange: boolean;
  options: string[];
  recommendation: string | null;
  context: string | null;
  /** The URL of the feedback on GitHub. */
  sourceUrl: string;
}

export interface PrDecisionSummary extends PrFixItemSummary {
  /** The PR that has the feedback. It can be different from the PR that gets the change. */
  feedbackPrNumber: number | null;
  duplicateCount: number;
}

export interface PrDecisionsSummary {
  prUrl: string;
  prNumber: number;
  title: string | null;
  branch: string | null;
  /** The open decisions whose change must go on the branch of this PR. */
  decisions: PrDecisionSummary[];
  /** The number of decisions that `tim pr decide` collects for this PR. */
  scopeCount: number;
  /** The PRs whose decisions `tim pr decide` collects for this PR, from the root up to this PR. */
  scopePrNumbers: number[];
  /** True when the PR is stacked on other open PRs. */
  stacked: boolean;
}

export interface StackDecisionsSummary {
  projectId: number;
  /** The PR URLs of the whole stack, also of the PRs that are not in `prs`. */
  stackPrUrls: string[];
  /** The PRs that have decisions in their scope, from the bottom of the stack to the top. */
  prs: PrDecisionsSummary[];
}

type SourceUrlResolver = (item: PrFixItem) => string;

/** Make GitHub links for items. The resolver loads the threads of each PR only one time. */
function createSourceUrlResolver(db: Database): SourceUrlResolver {
  const commentIdsByPr = new Map<string, Map<string, number | null>>();
  const getThreadCommentIds = (prUrl: string): Map<string, number | null> => {
    let commentIds = commentIdsByPr.get(prUrl);
    if (!commentIds) {
      const detail = getPrStatusByUrl(db, prUrl, { includeReviewThreads: true });
      commentIds = new Map(
        (detail?.reviewThreads ?? []).map((thread) => [
          thread.thread.thread_id,
          thread.comments[0]?.database_id ?? null,
        ])
      );
      commentIdsByPr.set(prUrl, commentIds);
    }
    return commentIds;
  };

  return (item) => {
    const source = parsePrFixSourceKey(item.source_key);
    if (source?.kind === 'comment') {
      return `${item.pr_url}#issuecomment-${source.databaseId}`;
    }
    const commentId =
      source?.kind === 'thread' ? getThreadCommentIds(item.pr_url).get(source.threadId) : null;
    return commentId ? `${item.pr_url}#discussion_r${commentId}` : item.pr_url;
  };
}

function toItemSummary(item: PrFixItem, getSourceUrl: SourceUrlResolver): PrFixItemSummary {
  return {
    id: item.id,
    outcome: item.outcome,
    title: item.title,
    author: item.author,
    path: item.path,
    line: item.line,
    fixBranch: item.fix_branch,
    originalText: item.original_text,
    action: item.action,
    behaviorChange: item.behavior_change,
    options: item.options,
    recommendation: item.recommendation,
    context: item.context,
    sourceUrl: getSourceUrl(item),
  };
}

function getScope(
  stack: readonly PrDecisionsEntry[],
  prNumber: number
): Pick<PrDecisionsSummary, 'scopeCount' | 'scopePrNumbers'> {
  const path = getDecisionPath(stack, prNumber);
  return {
    scopeCount: countDecisions(path),
    scopePrNumbers: path.map((entry) => entry.pr.status.pr_number),
  };
}

/** The open stacks of one project, or of all projects, that have open decisions. */
export function listStackDecisions(
  db: Database,
  projectId: number | 'all'
): StackDecisionsSummary[] {
  const projects = projectId === 'all' ? listProjects(db) : [getProjectById(db, projectId)];
  const getSourceUrl = createSourceUrlResolver(db);

  return projects.flatMap((project) => {
    const repo = project && parseOwnerRepoFromRepositoryId(project.repository_id);
    if (!repo) {
      return [];
    }
    return loadOpenStackDecisions(db, repo.owner, repo.repo).map((stack) => ({
      projectId: project.id,
      stackPrUrls: stack.map((entry) => entry.pr.status.pr_url),
      prs: stack
        .map(({ pr, depth, decisions }) => ({
          ...getScope(stack, pr.status.pr_number),
          prUrl: pr.status.pr_url,
          prNumber: pr.status.pr_number,
          title: pr.status.title,
          branch: pr.status.head_branch,
          decisions: decisions.map(({ item, duplicates }) => ({
            ...toItemSummary(item, getSourceUrl),
            feedbackPrNumber: getPrStatusByUrl(db, item.pr_url)?.status.pr_number ?? null,
            duplicateCount: duplicates.length,
          })),
          stacked: depth > 0,
        }))
        .filter((pr) => pr.scopeCount > 0),
    }));
  });
}

export interface PrFixItemGroups {
  behaviorFixes: PrFixItemSummary[];
  openDecisions: PrFixItemSummary[];
  otherFixes: PrFixItemSummary[];
  declined: PrFixItemSummary[];
  duplicates: PrFixItemSummary[];
  /** Items that needed a decision, but whose thread was resolved without a recorded outcome. */
  closedDecisions: PrFixItemSummary[];
}

/** All recorded items of a PR, or null when there are none. */
export function getPrFixItemGroups(db: Database, prUrl: string): PrFixItemGroups | null {
  const items = listPrFixItems(db, prUrl);
  if (items.length === 0) {
    return null;
  }
  const openIds = new Set(listOpenPrDecisions(db, prUrl).map((item) => item.id));
  const getSourceUrl = createSourceUrlResolver(db);
  const select = (matches: (item: PrFixItem) => boolean): PrFixItemSummary[] =>
    items.filter(matches).map((item) => toItemSummary(item, getSourceUrl));

  return {
    behaviorFixes: select((item) => item.outcome === 'fixed' && item.behavior_change),
    openDecisions: select((item) => openIds.has(item.id)),
    otherFixes: select((item) => item.outcome === 'fixed' && !item.behavior_change),
    declined: select((item) => item.outcome === 'declined'),
    duplicates: select((item) => item.outcome === 'duplicate'),
    closedDecisions: select((item) => item.outcome === 'needs_decision' && !openIds.has(item.id)),
  };
}
