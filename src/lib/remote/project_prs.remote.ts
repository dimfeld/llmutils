import type { Database } from 'bun:sqlite';
import { getHost } from '$tim/db/host.js';
import { command, query } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import { formatWebhookIngestErrors } from '$common/github/webhook_ingest.js';
import { getWebhookServerUrl } from '$common/github/webhook_client.js';
import { parseOwnerRepoFromRepositoryId } from '$common/github/pull_requests.js';
import {
  getCurrentUserPushedAfterReview,
  getCurrentUserReviewRequestLabel,
  getLatestSubmittedReviewAt,
} from '$common/github/current_user_review.js';
import { getReviewerPredicate, parseRequestedReviewers } from '$common/github/pr_relevance.js';
import { normalizeGitHubUsername } from '$common/github/username.js';
import {
  isPrApproved,
  isOnlyHumanReviewer,
  needsHumanReviewRequest,
} from '$common/github/review_requests.js';
import { resolveGitHubToken } from '$common/github/token.js';
import {
  refreshProjectPrs as refreshProjectPrsService,
  type ProjectPrLink,
} from '$common/github/project_pr_service.js';
import { getGitHubUsername } from '$common/github/user.js';
import { getServerContext } from '#lib/server/init.js';
import { loadIgnoredCheckPatterns } from '#lib/server/ci_ignored_checks.js';
import { withRequiredCheckRollupStates } from '#lib/server/required_check_rollup.js';
import { emitPrUpdatesForIngestResult } from '#lib/server/pr_event_utils.js';
import { evaluatePrShepherd, type PrShepherdEvaluation } from '#lib/utils/pr_shepherd.js';
import { withListProofStatus } from '#lib/server/proof_currency.js';
import { projectSupportsManualDraftPreparation } from '#lib/server/draft_preparation.js';
import { canPrepareDraft } from '$tim/draft_preparation/request.js';
import { getSessionManager } from '#lib/server/session_context.js';
import { ingestWebhookEventsWithInbox } from '#lib/server/webhook_ingest_orchestrator.js';
import { getProjectById, listProjects } from '$tim/db/project.js';
import {
  getLinkedPlansByPrUrl,
  getPrStatusByUrl,
  getPrStatusesForRepo,
  getRecentlyMergedPrStatusesForRepo,
  getRecentlyMergedPrRowsForRepo,
  type LinkedPlanSummary,
  type PrReviewThreadDetail,
  type PrStatusDetail,
  type PrStatusRow,
} from '$tim/db/pr_status.js';
import {
  getPrDraftPreparation,
  listActivePrDraftPreparations,
  type PrDraftPreparationRow,
  type PrDraftPreparationState,
} from '$tim/db/pr_draft_preparation.js';
import { listOpenPrDecisions } from '$tim/db/pr_fix_item.js';
import {
  getActivePrShepherdsByPrStatusIds,
  type PrShepherdRow,
  type PrShepherdSource,
} from '$tim/db/pr_shepherd.js';
import { getPrStatusContentByUrl } from '$tim/db/pr_status_content.js';
import { tryCanonicalizePrUrl } from '$common/github/identifiers.js';
import { stripReviewGuideCommentMarker } from '$common/github/review_guide_comment_marker.js';
import type { PrStatusDetailWithRequiredChecks } from '#lib/server/required_check_rollup.js';

const projectIdSchema = z.object({
  projectId: z.string().regex(/^(\d+|all)$/),
});

const prUrlSchema = z.object({
  prUrl: z.string().url(),
});

/**
 * The PR list queries load review threads without their comments. The lists only count
 * unresolved threads, and the comment bodies and diff hunks can be many megabytes for a busy
 * repository. The PR detail view loads the full threads with `getPrReviewThreads`.
 */
const LIST_REVIEW_THREADS = 'withoutComments' as const;

export interface EnrichedProjectPr extends PrStatusDetailWithRequiredChecks {
  linkedPlans: LinkedPlanSummary[];
  projectId: number;
  currentUserReviewRequestLabel: string | null;
  currentUserReviewRequestedAt: string | null;
  currentUserPushedAfterReview: boolean;
  /**
   * True when this PR's review request is stacked on top of another PR that also
   * has an unanswered review request for the current user (i.e. this PR's base
   * branch is the head branch of such a PR).
   */
  currentUserReviewRequestStacked: boolean;
  /** True when this PR's base branch is the head branch of another open PR in the same repo. */
  isStackedOnOpenPr: boolean;
  /** True for the current user's own open PRs that have no human reviewer requested yet. */
  currentUserNeedsReviewRequest: boolean;
  /**
   * True when the current user has an active review request and no other human has an active
   * review request or a submitted review. Bots and the PR author are not counted.
   */
  currentUserIsOnlyReviewer: boolean;
  /** Set when the PR is in the shepherd list. */
  shepherd: PrShepherdSummary | null;
  /** Set for an open draft whose automatic review and fix session did not end. */
  draftPreparation: PrDraftPreparationSummary | null;
  canRequestDraftPreparation: boolean;
  /**
   * The project's `ciFix.ignoredChecks` patterns. The UI does not offer a CI fix when only
   * checks that match them fail.
   */
  ignoredCheckPatterns: string[];
}

export interface PrShepherdSummary {
  source: PrShepherdSource;
  enrolledAt: string;
  /** True while the shepherd bot watches the PR. */
  botEnabled: boolean;
}

export interface PrDraftPreparationSummary {
  state: Exclude<PrDraftPreparationState, 'ended'>;
  error: string | null;
  openDecisionCount: number;
  /** Why the preparation waits, or the runner host on which its step runs. */
  note: string | null;
}

/** PRs that merged recently, most recently merged first. */
export interface RecentlyMergedProjectPrs {
  authored: EnrichedProjectPr[];
  reviewing: EnrichedProjectPr[];
}

function emptyRecentlyMerged(): RecentlyMergedProjectPrs {
  return { authored: [], reviewing: [] };
}

function loadRecentlyMergedPrs(
  db: Database,
  owner: string,
  repo: string
): PrStatusDetailWithRequiredChecks[] {
  return withRequiredCheckRollupStates(
    db,
    getRecentlyMergedPrStatusesForRepo(db, owner, repo, {
      includeReviewThreads: LIST_REVIEW_THREADS,
    })
  );
}

interface RefreshResult {
  error?: string;
  newLinks: ProjectPrLink[];
}

interface ResolvedProjectRepoContext {
  db: Awaited<ReturnType<typeof getServerContext>>['db'];
  config: Awaited<ReturnType<typeof getServerContext>>['config'];
  parsedProjectId: number;
  ownerRepo: ReturnType<typeof parseOwnerRepoFromRepositoryId>;
}

function getCurrentUserNeedsReviewRequest(pr: PrStatusDetail, username: string | null): boolean {
  if (!username || !pr.status.author) {
    return false;
  }
  return (
    normalizeGitHubUsername(pr.status.author) === normalizeGitHubUsername(username) &&
    needsHumanReviewRequest(pr)
  );
}

function enrichProjectPrs(
  db: Database,
  projectId: number,
  prs: PrStatusDetailWithRequiredChecks[],
  linkedPlansByPrUrl: Map<string, LinkedPlanSummary[]>,
  username: string | null,
  ignoredCheckPatterns: string[],
  supportsManualPreparation = false
): EnrichedProjectPr[] {
  const shepherds = getActivePrShepherdsByPrStatusIds(
    db,
    prs.map((pr) => pr.status.id)
  );
  const preparations = new Map(
    listActivePrDraftPreparations(db).map((preparation) => [preparation.pr_status_id, preparation])
  );
  return prs.map((pr) => ({
    ...pr,
    projectId,
    linkedPlans: linkedPlansByPrUrl.get(pr.status.pr_url) ?? [],
    currentUserReviewRequestLabel: getCurrentUserReviewRequestLabel(pr, username),
    currentUserReviewRequestedAt: getCurrentUserReviewRequestedAt(pr, username),
    currentUserPushedAfterReview: getCurrentUserPushedAfterReview(pr, username),
    currentUserReviewRequestStacked: false,
    isStackedOnOpenPr: false,
    currentUserNeedsReviewRequest: getCurrentUserNeedsReviewRequest(pr, username),
    currentUserIsOnlyReviewer: username !== null && isOnlyHumanReviewer(pr, username),
    shepherd: toShepherdSummary(shepherds.get(pr.status.id)),
    draftPreparation: toDraftPreparationSummary(db, pr.status, preparations.get(pr.status.id)),
    canRequestDraftPreparation:
      supportsManualPreparation &&
      isDraftPreparationCandidate(pr.status, username) &&
      !preparations.has(pr.status.id) &&
      canPrepareDraft(db, pr.status) &&
      getPrDraftPreparation(db, pr.status.id) === null,
    ignoredCheckPatterns,
  }));
}

function isDraftPreparationCandidate(status: PrStatusRow, username: string | null): boolean {
  return (
    status.state === 'open' &&
    Boolean(status.draft) &&
    username !== null &&
    status.author !== null &&
    normalizeGitHubUsername(status.author) === normalizeGitHubUsername(username)
  );
}

async function supportsManualDraftPreparation(
  db: Database,
  projectId: number,
  prs: PrStatusDetail[],
  username: string | null
): Promise<boolean> {
  if (!prs.some(({ status }) => isDraftPreparationCandidate(status, username))) {
    return false;
  }
  try {
    return await projectSupportsManualDraftPreparation(db, projectId);
  } catch (err) {
    console.warn(`Could not load draft preparation settings for project ${projectId}`, err);
    return false;
  }
}

function toShepherdSummary(row: PrShepherdRow | undefined): PrShepherdSummary | null {
  return row
    ? { source: row.source, enrolledAt: row.enrolled_at, botEnabled: row.bot_enabled_at !== null }
    : null;
}

function toDraftPreparationSummary(
  db: Database,
  status: PrStatusRow,
  row: PrDraftPreparationRow | undefined
): PrDraftPreparationSummary | null {
  // The runner ends the preparation of a PR that became ready only at its next tick.
  if (!row || row.state === 'ended' || status.state !== 'open' || status.draft === 0) {
    return null;
  }
  return {
    state: row.state,
    error: row.error,
    openDecisionCount: listOpenPrDecisions(db, status.pr_url).length,
    note: describeDraftPreparationStep(db, row),
  };
}

function describeDraftPreparationStep(db: Database, row: PrDraftPreparationRow): string | null {
  if (row.state === 'prepared' || row.state === 'failed') return null;
  if (row.wait_reason) return row.wait_reason;
  const host = row.step_host_id ? getHost(db, row.step_host_id) : null;
  return host?.kind === 'runner' ? `Runs on host ${host.name}` : null;
}

/**
 * Mark PRs whose review request is stacked on top of another PR that also has an
 * unanswered review request for the current user. A PR is stacked when its base
 * branch (within the same repo) is the head branch of such a PR.
 */
function markStackedReviewRequests(prs: EnrichedProjectPr[]): EnrichedProjectPr[] {
  const reviewRequestedHeadBranches = new Set<string>();
  const openHeadBranches = new Set<string>();
  for (const pr of prs) {
    if (pr.status.head_branch) {
      openHeadBranches.add(`${pr.status.owner}/${pr.status.repo}#${pr.status.head_branch}`);
      if (pr.currentUserReviewRequestLabel === 'Review Requested') {
        reviewRequestedHeadBranches.add(
          `${pr.status.owner}/${pr.status.repo}#${pr.status.head_branch}`
        );
      }
    }
  }

  return prs.map((pr) => {
    const repoBase =
      pr.status.base_branch !== null
        ? `${pr.status.owner}/${pr.status.repo}#${pr.status.base_branch}`
        : null;
    const currentUserReviewRequestStacked =
      pr.currentUserReviewRequestLabel === 'Review Requested' &&
      repoBase !== null &&
      reviewRequestedHeadBranches.has(repoBase);
    const isStackedOnOpenPr = repoBase !== null && openHeadBranches.has(repoBase);
    return { ...pr, currentUserReviewRequestStacked, isStackedOnOpenPr };
  });
}

function sortProjectPrsByPrNumberDesc(prs: EnrichedProjectPr[]): EnrichedProjectPr[] {
  return [...prs].toSorted((left, right) => {
    // Sort by status priority: approved > open > draft
    const leftPriority = getPrSortPriority(left);
    const rightPriority = getPrSortPriority(right);
    const priorityComparison = rightPriority - leftPriority;
    if (priorityComparison !== 0) {
      return priorityComparison;
    }

    const prNumberComparison = right.status.pr_number - left.status.pr_number;
    if (prNumberComparison !== 0) {
      return prNumberComparison;
    }

    return left.projectId - right.projectId;
  });
}

function getPrSortPriority(pr: EnrichedProjectPr): number {
  // Approved PRs get highest priority (2)
  if (isPrApproved(pr)) {
    return 2;
  }
  // Draft PRs get lowest priority (0)
  if (pr.status.draft === 1) {
    return 0;
  }
  // Open PRs get medium priority (1)
  return 1;
}

function sortReviewingProjectPrs(prs: EnrichedProjectPr[]): EnrichedProjectPr[] {
  return [...prs].toSorted((left, right) => {
    // PRs with an open review request for the current user come first.
    const leftReviewRequested = left.currentUserReviewRequestLabel === 'Review Requested' ? 1 : 0;
    const rightReviewRequested = right.currentUserReviewRequestLabel === 'Review Requested' ? 1 : 0;

    const reviewRequestComparison = rightReviewRequested - leftReviewRequested;
    if (reviewRequestComparison !== 0) {
      return reviewRequestComparison;
    }

    // Among requested PRs, the oldest request comes first. Requests without a
    // known time go after the dated ones.
    if (leftReviewRequested === 1) {
      const requestedAtComparison =
        reviewRequestedSortKey(left.currentUserReviewRequestedAt) -
        reviewRequestedSortKey(right.currentUserReviewRequestedAt);
      if (requestedAtComparison !== 0) {
        return requestedAtComparison;
      }
    }

    // Sort by status priority: approved > open > draft
    const leftPriority = getPrSortPriority(left);
    const rightPriority = getPrSortPriority(right);
    const priorityComparison = rightPriority - leftPriority;
    if (priorityComparison !== 0) {
      return priorityComparison;
    }

    const prNumberComparison = right.status.pr_number - left.status.pr_number;
    if (prNumberComparison !== 0) {
      return prNumberComparison;
    }

    return left.projectId - right.projectId;
  });
}

function reviewRequestedSortKey(requestedAt: string | null): number {
  const time = requestedAt ? Date.parse(requestedAt) : NaN;
  return Number.isNaN(time) ? Number.POSITIVE_INFINITY : time;
}

function getCurrentUserReviewRequestedAt(
  pr: PrStatusDetail,
  username: string | null
): string | null {
  if (!username) {
    return null;
  }

  const normalizedUsername = normalizeGitHubUsername(username);
  const request = pr.reviewRequests.find(
    (row) => normalizeGitHubUsername(row.reviewer) === normalizedUsername
  );
  if (!request || request.requested_at === null) {
    return null;
  }

  const isCurrentlyRequested =
    request.removed_at === null || request.requested_at > request.removed_at;
  if (!isCurrentlyRequested) {
    return null;
  }

  const lastReviewAt = getLatestSubmittedReviewAt(pr, username);
  if (lastReviewAt !== null && request.requested_at <= lastReviewAt) {
    return null;
  }

  return request.requested_at;
}

function partitionProjectPrs(
  prs: EnrichedProjectPr[],
  username: string | null
): { authored: EnrichedProjectPr[]; reviewing: EnrichedProjectPr[] } {
  const partitioned = partitionCachedProjectPrs(markStackedReviewRequests(prs), username);

  return {
    authored: sortProjectPrsByPrNumberDesc(partitioned.authored),
    reviewing: sortReviewingProjectPrs(partitioned.reviewing),
  };
}

async function getAllProjectPrsData() {
  const { db, config } = await getServerContext();
  const tokenConfigured = !!resolveGitHubToken();
  const webhookConfigured = !!getWebhookServerUrl();
  const username = await getGitHubUsername({ githubUsername: config.githubUsername });

  const allProjectPrs: EnrichedProjectPr[] = [];
  const allMergedPrs: EnrichedProjectPr[] = [];
  const prUrls: string[] = [];

  for (const project of listProjects(db)) {
    const ownerRepo = parseOwnerRepoFromRepositoryId(project.repository_id);
    if (!ownerRepo) {
      continue;
    }

    const { owner, repo } = ownerRepo;
    const prs = withRequiredCheckRollupStates(
      db,
      getPrStatusesForRepo(db, owner, repo, { includeReviewThreads: LIST_REVIEW_THREADS })
    );
    const projectPrUrls = prs.map((pr) => pr.status.pr_url);
    prUrls.push(...projectPrUrls);

    const ignoredCheckPatterns = await loadIgnoredCheckPatterns(db, project.id);
    allProjectPrs.push(
      ...enrichProjectPrs(
        db,
        project.id,
        prs,
        new Map(),
        username,
        ignoredCheckPatterns,
        tokenConfigured && (await supportsManualDraftPreparation(db, project.id, prs, username))
      )
    );

    const mergedPrs = loadRecentlyMergedPrs(db, owner, repo);
    prUrls.push(...mergedPrs.map((pr) => pr.status.pr_url));
    allMergedPrs.push(
      ...enrichProjectPrs(db, project.id, mergedPrs, new Map(), username, ignoredCheckPatterns)
    );
  }

  const linkedPlansByPrUrl = getLinkedPlansByPrUrl(db, prUrls);
  const withLinkedPlans = (prs: EnrichedProjectPr[]): EnrichedProjectPr[] =>
    prs.map((pr) => ({
      ...pr,
      linkedPlans: linkedPlansByPrUrl.get(pr.status.pr_url) ?? [],
    }));
  const recentlyMerged = partitionRecentlyMergedPrs(withLinkedPlans(allMergedPrs), username);

  if (allProjectPrs.length === 0) {
    return {
      authored: [] as EnrichedProjectPr[],
      reviewing: [] as EnrichedProjectPr[],
      recentlyMerged,
      username,
      hasData: false,
      tokenConfigured,
      webhookConfigured,
    };
  }

  return {
    ...partitionProjectPrs(withLinkedPlans(allProjectPrs), username),
    recentlyMerged,
    username,
    hasData: true,
    tokenConfigured,
    webhookConfigured,
  };
}

function sortByMergedAtDesc<T extends ShepherdMergedPr>(prs: T[]): T[] {
  return prs.toSorted(
    (left, right) =>
      Date.parse(right.status.merged_at ?? '') - Date.parse(left.status.merged_at ?? '') ||
      right.status.pr_number - left.status.pr_number
  );
}

function partitionRecentlyMergedPrs(
  prs: EnrichedProjectPr[],
  username: string | null
): RecentlyMergedProjectPrs {
  const partitioned = partitionCachedProjectPrs(prs, username);
  return {
    authored: sortByMergedAtDesc(partitioned.authored),
    reviewing: sortByMergedAtDesc(partitioned.reviewing),
  };
}

async function refreshProjectPrsFromGitHub(
  projectId: string,
  resolvedContext?: ResolvedProjectRepoContext
): Promise<RefreshResult> {
  const { db, config, parsedProjectId, ownerRepo } =
    resolvedContext ?? (await resolveProjectRepo(projectId));

  if (!ownerRepo) {
    return { error: 'Project does not have a GitHub repository', newLinks: [] };
  }

  if (!resolveGitHubToken()) {
    return { error: 'GITHUB_TOKEN not configured', newLinks: [] };
  }

  const username = await getGitHubUsername({ githubUsername: config.githubUsername });
  if (!username) {
    return { error: 'Could not resolve GitHub username', newLinks: [] };
  }

  try {
    const result = await refreshProjectPrsService(db, parsedProjectId, username);
    getProjectPrs({ projectId }).refresh();
    return { newLinks: result.newLinks };
  } catch (err) {
    return {
      error: `GitHub API error: ${err instanceof Error ? err.message : String(err)}`,
      newLinks: [],
    };
  }
}

async function refreshAllProjectPrsFromGitHub(): Promise<RefreshResult> {
  const { db, config } = await getServerContext();
  const token = resolveGitHubToken();
  if (!token) {
    return { error: 'GITHUB_TOKEN not configured', newLinks: [] };
  }

  const username = await getGitHubUsername({ githubUsername: config.githubUsername });
  if (!username) {
    return { error: 'Could not resolve GitHub username', newLinks: [] };
  }

  const newLinks: ProjectPrLink[] = [];
  for (const project of listProjects(db)) {
    const ownerRepo = parseOwnerRepoFromRepositoryId(project.repository_id);
    if (!ownerRepo) {
      continue;
    }

    try {
      const result = await refreshProjectPrsService(db, project.id, username);
      newLinks.push(...result.newLinks);
    } catch (err) {
      return {
        error: `GitHub API error refreshing project ${project.id}: ${
          err instanceof Error ? err.message : String(err)
        }`,
        newLinks: [],
      };
    }
  }

  getProjectPrs({ projectId: 'all' }).refresh();
  return { newLinks };
}

function partitionCachedProjectPrs(
  prs: EnrichedProjectPr[],
  username: string | null
): { authored: EnrichedProjectPr[]; reviewing: EnrichedProjectPr[] } {
  if (!username) {
    return {
      authored: [...prs],
      reviewing: [],
    };
  }

  const normalizedUsername = normalizeGitHubUsername(username);
  const reviewing: EnrichedProjectPr[] = [];
  const authored: EnrichedProjectPr[] = [];

  for (const pr of prs) {
    const isAuthored =
      pr.status.author != null && normalizeGitHubUsername(pr.status.author) === normalizedUsername;
    const { isRequestedReviewer, hasSubmittedReview } = getReviewerPredicate(
      parseRequestedReviewers(pr.status.requested_reviewers),
      pr.reviewRequests,
      pr.reviews,
      username
    );
    const isReviewing = isRequestedReviewer || hasSubmittedReview;

    if (isAuthored) {
      authored.push(pr);
    } else if (isReviewing) {
      reviewing.push(pr);
    }
  }

  return { authored, reviewing };
}

/** Validate and resolve the project, returning owner/repo if it's a GitHub project. */
async function resolveProjectRepo(projectId: string) {
  const { db, config } = await getServerContext();
  const parsedProjectId = Number(projectId);
  const project = getProjectById(db, parsedProjectId);
  if (!project) {
    error(404, 'Project not found');
  }

  const ownerRepo = parseOwnerRepoFromRepositoryId(project.repository_id);

  return { db, config, parsedProjectId, ownerRepo };
}

export const getProjectPrs = query(projectIdSchema, async ({ projectId }) =>
  loadProjectPrsData(projectId)
);

/** A recently merged PR, with only the fields that the shepherd page shows. */
export interface ShepherdMergedPr {
  projectId: number;
  status: Pick<PrStatusRow, 'pr_url' | 'pr_number' | 'title' | 'merged_at'>;
}

export interface ShepherdOpenPr extends Pick<
  EnrichedProjectPr,
  | 'projectId'
  | 'shepherd'
  | 'draftPreparation'
  | 'canRequestDraftPreparation'
  | 'currentUserNeedsReviewRequest'
  | 'linkedPlans'
> {
  status: Pick<
    PrStatusRow,
    | 'pr_url'
    | 'pr_number'
    | 'title'
    | 'state'
    | 'draft'
    | 'owner'
    | 'repo'
    | 'base_branch'
    | 'head_branch'
    | 'merge_queue_enqueued_at'
    | 'pr_updated_at'
    | 'auto_merge_enabled_at'
    | 'auto_merge_method'
  >;
  evaluation: PrShepherdEvaluation;
  approved: boolean;
}

export interface ShepherdPrsData {
  authored: ShepherdOpenPr[];
  recentlyMerged: ShepherdMergedPr[];
}

function toShepherdOpenPr(pr: EnrichedProjectPr): ShepherdOpenPr {
  const { status } = pr;
  return {
    projectId: pr.projectId,
    status: {
      pr_url: status.pr_url,
      pr_number: status.pr_number,
      title: status.title,
      state: status.state,
      draft: status.draft,
      owner: status.owner,
      repo: status.repo,
      base_branch: status.base_branch,
      head_branch: status.head_branch,
      merge_queue_enqueued_at: status.merge_queue_enqueued_at,
      pr_updated_at: status.pr_updated_at,
      auto_merge_enabled_at: status.auto_merge_enabled_at,
      auto_merge_method: status.auto_merge_method,
    },
    evaluation: evaluatePrShepherd(pr),
    approved: isPrApproved(pr),
    linkedPlans: pr.linkedPlans,
    currentUserNeedsReviewRequest: pr.currentUserNeedsReviewRequest,
    shepherd: pr.shepherd,
    draftPreparation: pr.draftPreparation,
    canRequestDraftPreparation: pr.canRequestDraftPreparation,
  };
}

export const getShepherdPrs = query(
  projectIdSchema,
  async ({ projectId }): Promise<ShepherdPrsData> => {
    const { db, config } = await getServerContext();
    const project = projectId === 'all' ? null : getProjectById(db, Number(projectId));
    if (projectId !== 'all' && !project) {
      error(404, 'Project not found');
    }

    const username = await getGitHubUsername({ githubUsername: config.githubUsername });
    const tokenConfigured = !!resolveGitHubToken();
    const authored: EnrichedProjectPr[] = [];
    const recentlyMerged: ShepherdMergedPr[] = [];

    for (const current of project ? [project] : listProjects(db)) {
      const repoInfo = parseOwnerRepoFromRepositoryId(current.repository_id);
      if (!repoInfo) {
        continue;
      }
      const { owner, repo } = repoInfo;
      for (const { id: _id, ...status } of getRecentlyMergedPrRowsForRepo(db, owner, repo, {
        author: username || null,
      })) {
        recentlyMerged.push({ projectId: current.id, status });
      }

      const prs = withRequiredCheckRollupStates(
        db,
        getPrStatusesForRepo(db, owner, repo, {
          author: username || null,
          includeReviewThreads: LIST_REVIEW_THREADS,
          omitReviewBodies: true,
        })
      );
      if (prs.length === 0) {
        continue;
      }
      const [ignoredCheckPatterns, supportsManualPreparation] = await Promise.all([
        loadIgnoredCheckPatterns(db, current.id),
        tokenConfigured && supportsManualDraftPreparation(db, current.id, prs, username),
      ]);
      authored.push(
        ...enrichProjectPrs(
          db,
          current.id,
          prs,
          new Map(),
          username,
          ignoredCheckPatterns,
          supportsManualPreparation
        )
      );
    }

    const linkedPlans = getLinkedPlansByPrUrl(
      db,
      authored.map((pr) => pr.status.pr_url)
    );
    const sorted = sortProjectPrsByPrNumberDesc(authored).map((pr) => ({
      ...toShepherdOpenPr(pr),
      linkedPlans: linkedPlans.get(pr.status.pr_url) ?? [],
    }));
    return {
      authored: await withListProofStatus(db, sorted),
      recentlyMerged: sortByMergedAtDesc(recentlyMerged),
    };
  }
);

/** The review threads of one PR, with their comments. Empty when the PR is not cached. */
export const getPrReviewThreads = query(
  prUrlSchema,
  async ({ prUrl }): Promise<PrReviewThreadDetail[]> => {
    const { db } = await getServerContext();
    return getPrStatusByUrl(db, prUrl, { includeReviewThreads: true })?.reviewThreads ?? [];
  }
);

export interface PrContent {
  /** The PR description, or null when it is empty or not fetched yet. */
  body: string | null;
  reviewGuideComment: {
    body: string;
    url: string | null;
    updatedAt: string | null;
  } | null;
}

/** The PR description and the tim review guide comment, for the PR detail view. */
export const getPrContent = query(prUrlSchema, async ({ prUrl }): Promise<PrContent> => {
  const { db } = await getServerContext();
  const canonicalPrUrl = tryCanonicalizePrUrl(prUrl);
  const content = canonicalPrUrl ? getPrStatusContentByUrl(db, canonicalPrUrl) : null;
  const guideBody = content?.review_guide_comment_body
    ? stripReviewGuideCommentMarker(content.review_guide_comment_body)
    : null;
  return {
    body: content?.body?.trim() ? content.body : null,
    reviewGuideComment: guideBody
      ? {
          body: guideBody,
          url: content?.review_guide_comment_url ?? null,
          updatedAt: content?.review_guide_comment_updated_at ?? null,
        }
      : null,
  };
});

async function loadProjectPrsData(projectId: string) {
  if (projectId === 'all') {
    return getAllProjectPrsData();
  }

  const { db, config, ownerRepo } = await resolveProjectRepo(projectId);
  const tokenConfigured = !!resolveGitHubToken();
  const webhookConfigured = !!getWebhookServerUrl();

  if (!ownerRepo) {
    return {
      authored: [] as EnrichedProjectPr[],
      reviewing: [] as EnrichedProjectPr[],
      recentlyMerged: emptyRecentlyMerged(),
      username: null,
      hasData: false,
      tokenConfigured,
      webhookConfigured,
    };
  }

  const { owner, repo } = ownerRepo;
  const prs = withRequiredCheckRollupStates(
    db,
    getPrStatusesForRepo(db, owner, repo, { includeReviewThreads: LIST_REVIEW_THREADS })
  );
  const mergedPrs = loadRecentlyMergedPrs(db, owner, repo);
  const username = await getGitHubUsername({ githubUsername: config.githubUsername });
  const linkedPlansByPrUrl = getLinkedPlansByPrUrl(
    db,
    [...prs, ...mergedPrs].map((pr) => pr.status.pr_url)
  );
  const ignoredCheckPatterns = await loadIgnoredCheckPatterns(db, Number(projectId));
  const enrichedPrs = enrichProjectPrs(
    db,
    Number(projectId),
    prs,
    linkedPlansByPrUrl,
    username,
    ignoredCheckPatterns,
    tokenConfigured && (await supportsManualDraftPreparation(db, Number(projectId), prs, username))
  );
  const recentlyMerged = partitionRecentlyMergedPrs(
    enrichProjectPrs(
      db,
      Number(projectId),
      mergedPrs,
      linkedPlansByPrUrl,
      username,
      ignoredCheckPatterns
    ),
    username
  );

  if (enrichedPrs.length === 0) {
    return {
      authored: [] as EnrichedProjectPr[],
      reviewing: [] as EnrichedProjectPr[],
      recentlyMerged,
      username,
      hasData: false,
      tokenConfigured,
      webhookConfigured,
    };
  }

  return {
    ...partitionProjectPrs(enrichedPrs, username),
    recentlyMerged,
    username,
    hasData: true,
    tokenConfigured,
    webhookConfigured,
  };
}

export const refreshProjectPrs = command(
  projectIdSchema,
  async ({ projectId }): Promise<RefreshResult> => {
    if (projectId === 'all') {
      const { db } = await getServerContext();

      if (getWebhookServerUrl()) {
        try {
          const ingestResult = await ingestWebhookEventsWithInbox(db, {
            getSessionManager,
          });
          try {
            emitPrUpdatesForIngestResult(db, ingestResult, getSessionManager());
          } catch (err) {
            console.warn('[project_prs] Failed to emit PR update event', err);
          }
          const ingestError = formatWebhookIngestErrors(ingestResult.errors);
          getProjectPrs({ projectId }).refresh();
          return ingestError ? { error: ingestError, newLinks: [] } : { newLinks: [] };
        } catch (err) {
          return {
            error: `Webhook ingestion failed: ${err instanceof Error ? err.message : String(err)}`,
            newLinks: [],
          };
        }
      }

      return refreshAllProjectPrsFromGitHub();
    }

    const resolvedContext = await resolveProjectRepo(projectId);
    const { db, ownerRepo } = resolvedContext;

    if (getWebhookServerUrl()) {
      if (!ownerRepo) {
        return { error: 'Project does not have a GitHub repository', newLinks: [] };
      }

      // Webhook refresh only ingests new events into the local cache.
      // It does not run refreshProjectPrsService(), so stale-PR cleanup such as
      // marking missing PRs closed is left to the Full Refresh from GitHub action.
      try {
        const ingestResult = await ingestWebhookEventsWithInbox(db, {
          getSessionManager,
        });
        try {
          emitPrUpdatesForIngestResult(db, ingestResult, getSessionManager());
        } catch {
          // SSE emission is best-effort; don't fail the refresh
        }
        const ingestError = formatWebhookIngestErrors(ingestResult.errors);
        getProjectPrs({ projectId }).refresh();
        return ingestError ? { error: ingestError, newLinks: [] } : { newLinks: [] };
      } catch (err) {
        return {
          error: `Webhook ingestion failed: ${err instanceof Error ? err.message : String(err)}`,
          newLinks: [],
        };
      }
    }

    return refreshProjectPrsFromGitHub(projectId, resolvedContext);
  }
);

export const fullRefreshProjectPrs = command(
  projectIdSchema,
  async ({ projectId }): Promise<RefreshResult> => {
    if (projectId === 'all') {
      return refreshAllProjectPrsFromGitHub();
    }

    return refreshProjectPrsFromGitHub(projectId);
  }
);
