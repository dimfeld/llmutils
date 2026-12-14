import { command, query } from '$app/server';
import { error } from '@sveltejs/kit';
import type { Database } from 'bun:sqlite';
import * as z from 'zod';

import { formatWebhookIngestErrors } from '$common/github/webhook_ingest.js';
import {
  ensurePrStatusFresh,
  refreshPrStatus as refreshPrStatusFromApi,
  syncPlanPrLinks,
} from '$common/github/pr_status_service.js';
import { resolveGitHubToken } from '$common/github/token.js';
import { getGitHubUsername } from '$common/github/user.js';
import { getWebhookServerUrl } from '$common/github/webhook_client.js';
import {
  addIssueLabels,
  requestPullRequestReviewers,
  setPullRequestDraftState,
} from '$common/github/pull_requests.js';
import { isBotReviewer } from '$common/github/review_requests.js';
import { REVIEW_LABEL_NAME } from '$common/github/review_command.js';
import { categorizePrUrls, parseJsonStringArray } from '$lib/server/db_queries.js';
import { getServerContext } from '$lib/server/init.js';
import { loadIgnoredCheckPatterns } from '$lib/server/ci_ignored_checks.js';
import { withRequiredCheckRollupStates } from '$lib/server/required_check_rollup.js';
import type { PrStatusDetailWithRequiredChecks } from '$lib/server/required_check_rollup.js';
import {
  emitPrUpdatesForIngestResult,
  getProjectIdsForPrUrls,
} from '$lib/server/pr_event_utils.js';
import { getSessionManager } from '$lib/server/session_context.js';
import { ingestWebhookEventsWithInbox } from '$lib/server/webhook_ingest_orchestrator.js';
import { getCachedRepoAssignableUsers } from '$lib/server/repo_assignees_cache.js';
import {
  cleanOrphanedPrStatus,
  getPrStatusByUrl,
  getPrStatusForPlan,
  getRecentRepoReviewers,
} from '$tim/db/pr_status.js';
import { getPlanByUuid } from '$tim/db/plan.js';
import { getLatestReviewGuideByPrUrl } from '$tim/db/review.js';

const PR_STATUS_MAX_AGE_MS = 5 * 60 * 1000;

const planUuidSchema = z.object({
  planUuid: z.string().min(1),
});

const prUrlSchema = z.object({
  prUrl: z.string().url(),
});

const togglePrDraftStatusSchema = z.object({
  owner: z.string().min(1),
  repo: z.string().min(1),
  prNumber: z.number().int(),
  prUrl: z.string().url(),
  draft: z.boolean(),
});

const prTargetSchema = z.object({
  owner: z.string().min(1),
  repo: z.string().min(1),
  prNumber: z.number().int(),
  prUrl: z.string().url(),
});

const repoSchema = z.object({
  owner: z.string().min(1),
  repo: z.string().min(1),
});

// GitHub logins: letters, digits, and single hyphens, at most 39 characters.
const githubLoginSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/, 'Invalid GitHub username');

const requestPrReviewersSchema = prTargetSchema.extend({
  reviewers: z.array(githubLoginSchema).min(1).max(15),
});

interface LatestReviewGuideSummary {
  id: number;
  createdAt: string;
}

export interface PrStatusResponse {
  prUrls: string[];
  invalidPrUrls: string[];
  prStatuses: PrStatusDetailWithRequiredChecks[];
  latestReviewGuidesByPrUrl: Record<string, LatestReviewGuideSummary>;
  tokenConfigured: boolean;
  configuredUsername: string | null;
  /** The plan project's `ciFix.ignoredChecks` patterns. */
  ignoredCheckPatterns: string[];
}

async function loadPlanAndContext(planUuid: string) {
  const { db } = await getServerContext();
  const plan = getPlanByUuid(db, planUuid);

  return {
    db,
    plan,
  };
}

function getAutoLinkedPrUrlsForPlan(
  db: Awaited<ReturnType<typeof getServerContext>>['db'],
  planUuid: string
): string[] {
  return db
    .prepare(
      `
        SELECT DISTINCT ps.pr_url
        FROM plan_pr pp
        INNER JOIN pr_status ps ON ps.id = pp.pr_status_id
        WHERE pp.plan_uuid = ? AND pp.source = 'auto'
        ORDER BY ps.pr_url
      `
    )
    .all(planUuid)
    .map((row) => (row as { pr_url: string }).pr_url);
}

async function refreshPlanPrStatusFromGitHub(
  db: Awaited<ReturnType<typeof getServerContext>>['db'],
  planUuid: string,
  plan: NonNullable<Awaited<ReturnType<typeof loadPlanAndContext>>['plan']>,
  options?: { force?: boolean }
): Promise<{ error?: string }> {
  const explicitPrUrls = parseJsonStringArray(plan.pull_request);
  const autoLinkedPrUrls = getAutoLinkedPrUrlsForPlan(db, planUuid);

  const { valid: normalizedPrUrls, invalid: invalidPrUrls } = categorizePrUrls(explicitPrUrls);
  const prUrls = [...new Set([...normalizedPrUrls, ...autoLinkedPrUrls])];

  if (!resolveGitHubToken()) {
    const cachedUrls = explicitPrUrls.filter((url) => getPrStatusByUrl(db, url) !== null);
    try {
      await syncPlanPrLinks(db, plan.uuid, cachedUrls);
    } catch {
      // best-effort
    }
    cleanOrphanedPrStatus(db);
    getPrStatus({ planUuid }).refresh();
    return {
      error: prUrls.length > 0 ? ('GITHUB_TOKEN not configured' as string | undefined) : undefined,
    };
  }

  let refreshError: string | undefined;
  try {
    // Sync plan-PR links first. If this fails (e.g. bad uncached URL), fall back to
    // syncing only already-cached URLs so stale links still get pruned.
    try {
      await syncPlanPrLinks(db, plan.uuid, explicitPrUrls);
    } catch {
      const cachedUrls = explicitPrUrls.filter((url) => getPrStatusByUrl(db, url) !== null);
      try {
        await syncPlanPrLinks(db, plan.uuid, cachedUrls);
      } catch {
        // Best-effort — continue to refresh even if sync fails
      }
    }
    if (prUrls.length === 0) {
      cleanOrphanedPrStatus(db);
      getPrStatus({ planUuid }).refresh();
      return { error: undefined as string | undefined };
    }

    const refreshResults = await Promise.allSettled(
      prUrls.map((prUrl) =>
        options?.force
          ? refreshPrStatusFromApi(db, prUrl)
          : ensurePrStatusFresh(db, prUrl, PR_STATUS_MAX_AGE_MS)
      )
    );
    const errors: string[] = invalidPrUrls.map((url) => `${url}: not a valid PR URL`);
    refreshResults.forEach((result, index) => {
      if (result.status === 'rejected') {
        const prUrl = prUrls[index];
        errors.push(
          `${prUrl}: ${
            result.reason instanceof Error ? result.reason.message : String(result.reason)
          }`
        );
      }
    });

    if (errors.length > 0) {
      refreshError = `Some pull request entries had issues: ${errors.join('; ')}`;
    }
  } catch (err) {
    refreshError = `GitHub API error: ${err instanceof Error ? err.message : String(err)}`;
  }

  cleanOrphanedPrStatus(db);
  getPrStatus({ planUuid }).refresh();
  return { error: refreshError };
}

export const getPrStatus = query(
  planUuidSchema,
  async ({ planUuid }): Promise<PrStatusResponse> => {
    const { db, plan } = await loadPlanAndContext(planUuid);
    if (!plan) {
      error(404, 'Plan not found');
    }

    const { config } = await getServerContext();

    const { valid: prUrls, invalid: invalidPrUrls } = categorizePrUrls(
      parseJsonStringArray(plan.pull_request)
    );
    const prStatuses = withRequiredCheckRollupStates(
      db,
      getPrStatusForPlan(db, plan.uuid, prUrls, { includeReviewThreads: true })
    );
    const latestReviewGuidesByPrUrl = Object.fromEntries(
      prStatuses.flatMap((pr) => {
        const latestGuide = getLatestReviewGuideByPrUrl(db, pr.status.pr_url, {
          projectId: plan.project_id,
        });
        if (!latestGuide) {
          return [];
        }

        return [
          [
            pr.status.pr_url,
            {
              id: latestGuide.id,
              createdAt: latestGuide.created_at,
            } satisfies LatestReviewGuideSummary,
          ],
        ];
      })
    );

    const configuredUsername = await getGitHubUsername({ githubUsername: config.githubUsername });

    const ignoredCheckPatterns = await loadIgnoredCheckPatterns(db, plan.project_id);

    return {
      prUrls,
      invalidPrUrls,
      prStatuses,
      latestReviewGuidesByPrUrl,
      ignoredCheckPatterns,
      tokenConfigured: !!resolveGitHubToken(),
      configuredUsername,
    };
  }
);

export const refreshPrStatus = command(planUuidSchema, async ({ planUuid }) => {
  const { db, plan } = await loadPlanAndContext(planUuid);
  if (!plan) {
    error(404, 'Plan not found');
  }

  const webhookServerUrl = getWebhookServerUrl();
  let webhookRefreshError: string | undefined;

  if (webhookServerUrl) {
    try {
      const ingestResult = await ingestWebhookEventsWithInbox(db, {
        getSessionManager,
      });
      try {
        emitPrUpdatesForIngestResult(db, ingestResult, getSessionManager());
      } catch (err) {
        console.warn('[pr_status] Failed to emit PR update event', err);
      }
      webhookRefreshError = formatWebhookIngestErrors(ingestResult.errors);
    } catch (err) {
      cleanOrphanedPrStatus(db);
      getPrStatus({ planUuid }).refresh();
      return {
        error: `Webhook ingestion failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const explicitPrUrls = parseJsonStringArray(plan.pull_request);
  const autoLinkedPrUrls = getAutoLinkedPrUrlsForPlan(db, planUuid);
  const { valid: normalizedPrUrls, invalid: invalidPrUrls } = categorizePrUrls(explicitPrUrls);
  const prUrls = [...new Set([...normalizedPrUrls, ...autoLinkedPrUrls])];

  // In webhook mode, sync only already-cached explicit junction rows (best-effort)
  // then return cached data without a full GitHub API refresh.
  if (webhookServerUrl) {
    const cachedExplicitUrls = explicitPrUrls.filter((url) => getPrStatusByUrl(db, url) !== null);
    try {
      await syncPlanPrLinks(db, plan.uuid, cachedExplicitUrls);
    } catch {
      // Best-effort
    }
    cleanOrphanedPrStatus(db);
    getPrStatus({ planUuid }).refresh();

    const errors: string[] = invalidPrUrls.map((url) => `${url}: not a valid PR URL`);
    const uncachedUrls = prUrls.filter((url) => getPrStatusByUrl(db, url) === null);
    if (uncachedUrls.length > 0) {
      errors.push(`Not yet available from webhooks: ${uncachedUrls.join(', ')}`);
    }
    if (webhookRefreshError) {
      errors.unshift(webhookRefreshError);
    }
    return {
      error: errors.length > 0 ? errors.join('; ') : (undefined as string | undefined),
    };
  }

  return refreshPlanPrStatusFromGitHub(db, planUuid, plan);
});

export const fullRefreshPrStatus = command(planUuidSchema, async ({ planUuid }) => {
  const { db, plan } = await loadPlanAndContext(planUuid);
  if (!plan) {
    error(404, 'Plan not found');
  }

  return refreshPlanPrStatusFromGitHub(db, planUuid, plan, { force: true });
});

/**
 * Refreshes a PR that a command changed, then sends a `pr:updated` event. Open pages then
 * show the change without a reload, also when the user went to a different page meanwhile.
 */
async function refreshChangedPr(db: Database, prUrl: string): Promise<void> {
  try {
    await refreshPrStatusFromApi(db, prUrl);
  } catch (err) {
    error(500, `Failed to refresh PR: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    const sessionManager = getSessionManager();
    if (sessionManager.hasPrUpdateListeners()) {
      sessionManager.emitPrUpdate([prUrl], getProjectIdsForPrUrls(db, [prUrl]));
    }
  } catch (err) {
    console.warn('[pr_status] Failed to emit PR update event', err);
  }
}

export const refreshSinglePrStatus = command(prUrlSchema, async ({ prUrl }) => {
  const { db } = await getServerContext();

  if (!resolveGitHubToken()) {
    error(400, 'GITHUB_TOKEN not configured');
  }

  try {
    await refreshPrStatusFromApi(db, prUrl);
  } catch (err) {
    error(500, `Failed to refresh PR: ${err instanceof Error ? err.message : String(err)}`);
  }

  return { success: true };
});

export const togglePrDraftStatus = command(
  togglePrDraftStatusSchema,
  async ({ owner, repo, prNumber, prUrl, draft }) => {
    const { db } = await getServerContext();

    if (!resolveGitHubToken()) {
      error(400, 'GITHUB_TOKEN not configured');
    }

    const success = await setPullRequestDraftState(owner, repo, prNumber, draft);
    if (!success) {
      error(500, `Failed to update pull request #${prNumber}`);
    }

    await refreshChangedPr(db, prUrl);

    return { success: true };
  }
);

/**
 * Add the `tim-review` label to a PR with the user's GitHub token. The label webhook
 * starts an automatic review on the machine that has review commands enabled.
 */
export const requestTimReviewLabel = command(
  prTargetSchema,
  async ({ owner, repo, prNumber, prUrl }) => {
    const { db } = await getServerContext();

    if (!resolveGitHubToken()) {
      error(400, 'GITHUB_TOKEN not configured');
    }

    try {
      await addIssueLabels(owner, repo, prNumber, [REVIEW_LABEL_NAME]);
    } catch (err) {
      error(
        500,
        `Failed to add the ${REVIEW_LABEL_NAME} label to pull request #${prNumber}: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    await refreshChangedPr(db, prUrl);

    return { success: true };
  }
);

/**
 * People who reviewed or were requested on PRs in this repository, from the local cache.
 * This needs no GitHub call, so the reviewer picker can show it at once.
 */
export const getRecentReviewersForRepo = query(repoSchema, async ({ owner, repo }) => {
  const { db } = await getServerContext();
  return getRecentRepoReviewers(db, owner, repo).filter((login) => !isBotReviewer(login));
});

/** All users who can be requested as reviewers in this repository, from the GitHub API. */
export const getAssignableReviewersForRepo = query(repoSchema, async ({ owner, repo }) => {
  if (!resolveGitHubToken()) {
    error(400, 'GITHUB_TOKEN not configured');
  }

  let users;
  try {
    users = await getCachedRepoAssignableUsers(owner, repo);
  } catch (err) {
    error(
      500,
      `Failed to load reviewers for ${owner}/${repo}: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  return users
    .filter((user) => !user.isBot && !isBotReviewer(user.login))
    .map((user) => user.login)
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
});

/** Requests reviews from one or more users, then refreshes the cached PR status. */
export const requestPrReviewers = command(
  requestPrReviewersSchema,
  async ({ owner, repo, prNumber, prUrl, reviewers }) => {
    const { db } = await getServerContext();

    if (!resolveGitHubToken()) {
      error(400, 'GITHUB_TOKEN not configured');
    }

    const uniqueReviewers = [
      ...new Map(reviewers.map((login) => [login.toLowerCase(), login])).values(),
    ];

    try {
      await requestPullRequestReviewers(owner, repo, prNumber, uniqueReviewers);
    } catch (err) {
      error(
        500,
        `Failed to request reviewers on pull request #${prNumber}: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    await refreshChangedPr(db, prUrl);

    return { success: true };
  }
);
