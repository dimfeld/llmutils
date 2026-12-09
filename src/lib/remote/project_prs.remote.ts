import type { Database } from 'bun:sqlite';
import { projectUsesIssueTracker } from '$common/issue_tracker/routing.js';
import { command, query } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import { formatWebhookIngestErrors } from '$common/github/webhook_ingest.js';
import { getWebhookServerUrl } from '$common/github/webhook_client.js';
import { parseOwnerRepoFromRepositoryId } from '$common/github/pull_requests.js';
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
import { buildLinearPrReviewUrl } from '$common/linear_pr_review.js';
import { getGitHubUsername } from '$common/github/user.js';
import { getServerContext } from '$lib/server/init.js';
import { loadIgnoredCheckPatterns } from '$lib/server/ci_ignored_checks.js';
import { withRequiredCheckRollupStates } from '$lib/server/required_check_rollup.js';
import { emitPrUpdatesForIngestResult } from '$lib/server/pr_event_utils.js';
import { getSessionManager } from '$lib/server/session_context.js';
import { ingestWebhookEventsWithInbox } from '$lib/server/webhook_ingest_orchestrator.js';
import { loadEffectiveConfig } from '$tim/configLoader.js';
import { getProjectById, listProjects } from '$tim/db/project.js';
import {
  getLinkedPlansByPrUrl,
  getPrStatusByUrl,
  getPrStatusesForRepo,
  getRecentlyMergedPrStatusesForRepo,
  type LinkedPlanSummary,
  type PrReviewThreadDetail,
  type PrStatusDetail,
  type PrStatusRow,
} from '$tim/db/pr_status.js';
import {
  getActivePrShepherdsByPrStatusIds,
  type PrShepherdRow,
  type PrShepherdSource,
} from '$tim/db/pr_shepherd.js';
import { getPreferredProjectGitRoot } from '$tim/workspace/workspace_info.js';
import { getPrStatusContentByUrl } from '$tim/db/pr_status_content.js';
import { tryCanonicalizePrUrl } from '$common/github/identifiers.js';
import { stripReviewGuideCommentMarker } from '$common/github/review_guide_comment_marker.js';
import type { PrStatusDetailWithRequiredChecks } from '$lib/server/required_check_rollup.js';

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

const linearPrReviewUrlSchema = z.object({
  projectId: z.string().regex(/^\d+$/),
  prNumber: z.number().int().positive(),
  prUrl: z.string().url(),
});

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

function getCurrentUserPushedAfterReview(pr: PrStatusDetail, username: string | null): boolean {
  if (!username || !pr.status.latest_commit_pushed_at) {
    return false;
  }
  const latestReviewAt = getLatestSubmittedReviewAt(pr, username);
  if (latestReviewAt === null) {
    return false;
  }
  return pr.status.latest_commit_pushed_at > latestReviewAt;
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
  ignoredCheckPatterns: string[]
): EnrichedProjectPr[] {
  const shepherds = getActivePrShepherdsByPrStatusIds(
    db,
    prs.map((pr) => pr.status.id)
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
    ignoredCheckPatterns,
  }));
}

function toShepherdSummary(row: PrShepherdRow | undefined): PrShepherdSummary | null {
  return row
    ? { source: row.source, enrolledAt: row.enrolled_at, botEnabled: row.bot_enabled_at !== null }
    : null;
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

function getLatestSubmittedReviewAt(pr: PrStatusDetail, username: string): string | null {
  const normalizedUsername = normalizeGitHubUsername(username);
  let latest: string | null = null;

  for (const review of pr.reviews) {
    if (review.state === 'PENDING') {
      continue;
    }
    if (normalizeGitHubUsername(review.author) !== normalizedUsername) {
      continue;
    }
    if (review.submitted_at == null) {
      continue;
    }
    if (latest === null || review.submitted_at > latest) {
      latest = review.submitted_at;
    }
  }

  return latest;
}

function getCurrentUserReviewRequestLabel(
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
  const lastReviewAt = getLatestSubmittedReviewAt(pr, username);
  if (!request) {
    const snapshotRequested = parseRequestedReviewers(pr.status.requested_reviewers).some(
      (reviewer) => normalizeGitHubUsername(reviewer) === normalizedUsername
    );
    if (snapshotRequested && lastReviewAt === null) {
      return 'Review Requested';
    }
    return null;
  }

  if (request.requested_at === null) {
    return null;
  }

  const isCurrentlyRequested =
    request.removed_at === null || request.requested_at > request.removed_at;
  if (!isCurrentlyRequested) {
    return null;
  }

  if (lastReviewAt === null) {
    return 'Review Requested';
  }

  return request.requested_at > lastReviewAt ? 'Review Requested' : null;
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
      ...enrichProjectPrs(db, project.id, prs, new Map(), username, ignoredCheckPatterns)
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

function sortByMergedAtDesc(prs: EnrichedProjectPr[]): EnrichedProjectPr[] {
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

async function isProjectUsingLinearIssueTracker(projectId: number): Promise<boolean> {
  const { db, config } = await getServerContext();
  const preferredGitRoot = getPreferredProjectGitRoot(db, projectId);
  if (!preferredGitRoot) {
    return projectUsesIssueTracker(config, 'linear');
  }

  const projectConfig = await loadEffectiveConfig(undefined, { cwd: preferredGitRoot });
  return projectUsesIssueTracker(projectConfig, 'linear');
}

export const getProjectPrs = query(projectIdSchema, async ({ projectId }) =>
  loadProjectPrsData(projectId)
);

/** A recently merged PR, with only the fields that the shepherd page shows. */
export interface ShepherdMergedPr {
  projectId: number;
  status: Pick<PrStatusRow, 'pr_url' | 'pr_number' | 'title' | 'merged_at'>;
}

export interface ShepherdPrsData {
  /** The current user's open PRs. */
  authored: EnrichedProjectPr[];
  /** The current user's recently merged PRs, most recently merged first. */
  recentlyMerged: ShepherdMergedPr[];
}

/**
 * The data for the PR shepherd page. It has only the current user's own PRs, and only a few
 * fields of the recently merged PRs.
 */
export const getShepherdPrs = query(
  projectIdSchema,
  async ({ projectId }): Promise<ShepherdPrsData> => {
    const data = await loadProjectPrsData(projectId);
    return {
      authored: data.authored,
      recentlyMerged: data.recentlyMerged.authored.map((pr) => ({
        projectId: pr.projectId,
        status: {
          pr_url: pr.status.pr_url,
          pr_number: pr.status.pr_number,
          title: pr.status.title,
          merged_at: pr.status.merged_at,
        },
      })),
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
    ignoredCheckPatterns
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

export const getLinearPrReviewUrl = query(
  linearPrReviewUrlSchema,
  async ({ projectId, prNumber, prUrl }): Promise<string | null> => {
    const numericProjectId = Number(projectId);
    const { db } = await getServerContext();
    if (!getProjectById(db, numericProjectId)) {
      error(404, 'Project not found');
    }

    if (!(await isProjectUsingLinearIssueTracker(numericProjectId))) {
      return null;
    }

    return buildLinearPrReviewUrl({ prUrl, prNumber });
  }
);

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
