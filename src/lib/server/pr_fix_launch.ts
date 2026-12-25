import { error } from '@sveltejs/kit';
import type { Database } from 'bun:sqlite';

import { tryCanonicalizePrUrl } from '$common/github/identifiers.js';
import { isChangesRequested } from '$common/github/review_requests.js';
import { getGitHubUsername } from '$common/github/user.js';
import { normalizeGitHubUsername } from '$common/github/username.js';
import { isCiFixEligibleForUsername } from '#lib/server/ci_fix_eligibility.js';
import { loadIgnoredCheckPatterns } from '#lib/server/ci_ignored_checks.js';
import { getServerContext } from '#lib/server/init.js';
import { launchPrAction, type PrTimCommandLaunchResult } from '#lib/server/pr_tim_launch.js';
import { withRequiredCheckRollupState } from '#lib/server/required_check_rollup.js';
import { getSessionManager } from '#lib/server/session_context.js';
import { getStackActivity } from '#lib/server/stack_sessions.js';
import { getCiFailureBreakdown, summarizeCheckRollup } from '#lib/utils/pr_shepherd.js';
import type { TimConfig } from '$tim/configSchema.js';
import type { PrStatusDetail } from '$tim/db/pr_status.js';
import type { PrAction } from '$tim/launch/action_spec.js';
import { findOpenStackForPr } from '$tim/shepherd_bot/stack.js';

/**
 * The review fix and CI fix of a PR. The web commands and the agent tools use these functions, so
 * that they have the same checks.
 */

export type PrFixActionSettings = Pick<Extract<PrAction, { type: 'pr-fix' }>, 'executor' | 'model'>;

export interface PrFixTarget {
  projectId: number;
  prNumber: number;
  /** Omit for the host that the project policy selects. */
  hostId?: string;
  /** For a caller that must know the ID before the launch ends. */
  requestId?: string;
}

export interface PrFixInput extends PrFixTarget, PrFixActionSettings {
  stack?: boolean;
  mode?: 'interactive' | 'unattended';
}

/** The PRs that a review fix changes, or the reason why the fix is not possible. */
export function checkPrFix(
  db: Database,
  prStatus: PrStatusDetail,
  stack: boolean
): { refusal: string } | { prs: PrStatusDetail[]; refusal: null } {
  const prs: PrStatusDetail[] = stack
    ? findOpenStackForPr(db, prStatus.status).map(({ pr }) => pr)
    : [prStatus];
  if (prs.length === 0) return { refusal: 'Select an open PR to fix its stack' };
  // A change request can also be fixed after its review threads are resolved.
  const fixable = prs.some(
    (pr) => pr.reviewThreads?.some((rt) => !rt.thread.is_resolved) || isChangesRequested(pr)
  );
  return fixable
    ? { prs, refusal: null }
    : { refusal: 'No unresolved review threads or requested changes to fix' };
}

/** Why a CI fix is not possible for the PR, or null when it is possible. */
export async function getCiFixRefusal(
  db: Database,
  config: TimConfig,
  projectId: number,
  prStatus: PrStatusDetail
): Promise<string | null> {
  const username = await getGitHubUsername({ githubUsername: config.githubUsername });
  const ignoredCheckPatterns = await loadIgnoredCheckPatterns(db, projectId);
  if (isCiFixEligibleForUsername(db, prStatus, username, { ignoredCheckPatterns })) return null;

  const detail = withRequiredCheckRollupState(db, prStatus);
  const { author, check_rollup_state: rollup } = detail.status;
  if (
    !username ||
    !author ||
    normalizeGitHubUsername(author) !== normalizeGitHubUsername(username)
  ) {
    return `The author of the PR (${author ?? 'unknown'}) is not the GitHub user of tim (${username ?? 'unknown'}).`;
  }
  if (summarizeCheckRollup(rollup) !== 'failing') {
    return `The checks of the PR do not fail (state: ${rollup ?? 'unknown'}).`;
  }
  const { ignored } = getCiFailureBreakdown({ ...detail, ignoredCheckPatterns });
  return `Only checks that ciFix.ignoredChecks excludes fail: ${ignored.join(', ')}.`;
}

/** Throws a SvelteKit `HttpError` with the reason when it cannot start. */
export async function launchPrFix({
  stack,
  mode = 'unattended',
  executor,
  model,
  ...target
}: PrFixInput): Promise<PrTimCommandLaunchResult> {
  const { db } = await getServerContext();
  let stackUrls: string[] = [];

  return launchPrAction({
    ...target,
    commandName: 'pr-fix',
    includeReviewThreads: true,
    checkEligibility: (prStatus) => {
      const check = checkPrFix(db, prStatus, stack === true);
      if (check.refusal !== null) error(400, check.refusal);
      stackUrls = stack
        ? check.prs.flatMap(({ status }) => tryCanonicalizePrUrl(status.pr_url) ?? [])
        : [];
    },
    otherPrUrls: () => stackUrls,
    busy: () => {
      if (!stack) return null;
      const activity = getStackActivity(stackUrls, getSessionManager(), db);
      return activity.busy
        ? { status: 'already_running', connectionId: activity.connectionId }
        : null;
    },
    action: () => ({
      type: 'pr-fix',
      unattended: mode === 'unattended',
      ...(stack ? { stack: true } : {}),
      ...(executor ? { executor } : {}),
      ...(model ? { model } : {}),
    }),
  });
}

/** Throws a SvelteKit `HttpError` with the reason when it cannot start. */
export async function launchPrCiFix(target: PrFixTarget): Promise<PrTimCommandLaunchResult> {
  return launchPrAction({
    ...target,
    commandName: 'ci-fix',
    action: () => ({ type: 'ci-fix' }),
    checkEligibility: async (prStatus) => {
      const { config, db } = await getServerContext();
      if ((await getCiFixRefusal(db, config, target.projectId, prStatus)) !== null) {
        error(400, 'PR is not eligible for CI fix');
      }
    },
  });
}
