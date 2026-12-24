import type { Database } from 'bun:sqlite';
import { command, query } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import { getOctokit } from '$common/github/octokit.js';
import {
  refreshPrCheckStatus,
  refreshPrStatus,
  refreshShepherdedPrBehindBy,
} from '$common/github/pr_status_service.js';
import { setPullRequestDraftState, updatePullRequestBranch } from '$common/github/pull_requests.js';
import { withRequiredCheckRollupState } from '$common/github/required_check_rollup.js';
import { describeRerunChecksResult, rerunActionsChecks } from '$common/github/rerun_checks.js';
import { resolveGitHubToken } from '$common/github/token.js';
import { getGitHubUsername } from '$common/github/user.js';
import { normalizeGitHubUsername } from '$common/github/username.js';
import { getServerContext } from '#lib/server/init.js';
import { getProjectIdsForPrUrls } from '#lib/server/pr_event_utils.js';
import { autoEnrollReadyPrs, updatePrShepherdNotifications } from '#lib/server/pr_shepherd.js';
import { launchPrAction, type PrTimCommandLaunchResult } from '#lib/server/pr_tim_launch.js';
import {
  projectSupportsManualDraftPreparation,
  retryDraftPreparation,
} from '#lib/server/draft_preparation.js';
import {
  getDraftPreparationRunner,
  getSessionManager,
  getShepherdBotRunner,
} from '#lib/server/session_context.js';
import {
  addStackPathToShepherdBot,
  removeStackFromShepherdBot,
  setShepherdBotRunningForProject,
} from '#lib/server/shepherd_bot.js';
import { getProjectPrs, getShepherdPrs } from '#lib/remote/project_prs.remote.js';
import { getCancelledChecks } from '#lib/utils/pr_shepherd.js';
import { canPrepareDraft, requestManualDraftPreparation } from '$tim/draft_preparation/request.js';
import { enrollPrShepherd, removePrShepherd } from '$tim/db/pr_shepherd.js';
import { getPrStatusByProjectAndNumber, type PrStatusDetail } from '$tim/db/pr_status.js';
import {
  getActiveShepherdBotRun,
  isShepherdBotRunning,
  listPendingShepherdBotTriggers,
  listShepherdBotHistory,
  type ShepherdBotActionKind,
  type ShepherdBotActionRow,
  type ShepherdBotActionStatus,
  type ShepherdBotRunStatus,
} from '$tim/db/shepherd_bot.js';
import { getShepherdBotStatePaths, readShepherdBotState } from '$tim/shepherd_bot/settings.js';
import { findOpenStackForPr, getStackedBranchesAbovePr } from '$tim/shepherd_bot/stack.js';

const prTargetSchema = z.object({
  projectId: z.number().int().positive(),
  prNumber: z.number().int().positive(),
});

async function loadOwnOpenPr(projectId: number, prNumber: number): Promise<PrStatusDetail> {
  const { db, config } = await getServerContext();
  const pr = getPrStatusByProjectAndNumber(db, projectId, prNumber);
  if (!pr) {
    error(404, 'PR not found');
  }
  if (pr.status.state !== 'open') {
    error(400, 'PR is not open');
  }

  const username = await getGitHubUsername({ githubUsername: config.githubUsername });
  if (
    !username ||
    !pr.status.author ||
    normalizeGitHubUsername(username) !== normalizeGitHubUsername(pr.status.author)
  ) {
    error(400, 'Only your own PRs can be shepherded');
  }

  return pr;
}

function tryGetSessionManager(): ReturnType<typeof getSessionManager> | undefined {
  try {
    return getSessionManager();
  } catch {
    return undefined;
  }
}

function notifyPrChanged(db: Database, projectId: number, prUrl: string): void {
  getShepherdPrs({ projectId: String(projectId) }).refresh();
  const sessionManager = tryGetSessionManager();
  if (sessionManager?.hasPrUpdateListeners()) {
    sessionManager.emitPrUpdate([prUrl], getProjectIdsForPrUrls(db, [prUrl]));
  }
}

export const setPrShepherded = command(
  prTargetSchema.extend({ shepherded: z.boolean() }),
  async ({ projectId, prNumber, shepherded }): Promise<{ shepherded: boolean }> => {
    const { db } = await getServerContext();
    const pr = await loadOwnOpenPr(projectId, prNumber);

    if (!shepherded) {
      removePrShepherd(db, pr.status.id);
      notifyPrChanged(db, projectId, pr.status.pr_url);
      return { shepherded: false };
    }

    enrollPrShepherd(db, pr.status.id, 'manual');
    if (resolveGitHubToken()) {
      await refreshShepherdedPrBehindBy(db, pr.status);
    }
    updatePrShepherdNotifications(db, {
      prStatusIds: [pr.status.id],
      sessionManager: tryGetSessionManager(),
    });
    notifyPrChanged(db, projectId, pr.status.pr_url);
    return { shepherded: true };
  }
);

export type UpdateShepherdedPrBranchResult =
  | { status: 'updated' }
  | (PrTimCommandLaunchResult & { stackRebase: true });

export const updateShepherdedPrBranch = command(
  prTargetSchema.extend({
    method: z.enum(['rebase', 'merge']),
    /** The host for `tim pr rebase`, when the PR has a stack above it. */
    hostId: z.string().min(1).optional(),
  }),
  async ({ projectId, prNumber, method, hostId }): Promise<UpdateShepherdedPrBranchResult> => {
    const { db } = await getServerContext();
    const pr = await loadOwnOpenPr(projectId, prNumber);
    if (!resolveGitHubToken()) {
      error(400, 'GITHUB_TOKEN not configured');
    }

    // GitHub can rebase only one branch. When other PRs are stacked on top of this one, run
    // `tim pr rebase` so that the stacked branches move too.
    if (
      method === 'rebase' &&
      getStackedBranchesAbovePr(findOpenStackForPr(db, pr.status), prNumber).length > 0
    ) {
      const result = await launchPrAction({
        commandName: 'pr-rebase',
        projectId,
        prNumber,
        hostId,
        action: () => ({ type: 'rebase' }),
      });
      return { ...result, stackRebase: true };
    }

    try {
      await updatePullRequestBranch(pr.status.owner, pr.status.repo, pr.status.pr_number, {
        method,
        expectedHeadSha: pr.status.head_sha,
      });
    } catch (err) {
      error(
        502,
        `GitHub could not update the branch: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    try {
      await refreshPrStatus(db, pr.status.pr_url);
    } catch (err) {
      console.warn(`[pr_shepherd] Failed to refresh ${pr.status.pr_url} after branch update`, err);
    }
    notifyPrChanged(db, projectId, pr.status.pr_url);
    return { status: 'updated' };
  }
);

export const markPrReadyForReview = command(
  prTargetSchema,
  async ({ projectId, prNumber }): Promise<{ draft: false }> => {
    const { db, config } = await getServerContext();
    const pr = await loadOwnOpenPr(projectId, prNumber);
    if (!resolveGitHubToken()) {
      error(400, 'GITHUB_TOKEN not configured');
    }

    const updated = await setPullRequestDraftState(
      pr.status.owner,
      pr.status.repo,
      pr.status.pr_number,
      false
    );
    if (!updated) {
      error(502, `GitHub could not mark PR #${prNumber} as ready for review`);
    }

    try {
      await refreshPrStatus(db, pr.status.pr_url);
    } catch (err) {
      console.warn(
        `[pr_shepherd] Failed to refresh ${pr.status.pr_url} after marking it ready`,
        err
      );
    }

    // Do the same as for a ready_for_review webhook event, so that this also works without
    // webhooks. When the webhook event comes later, it finds the PR already added.
    const enrolled = await autoEnrollReadyPrs(
      db,
      [
        {
          owner: pr.status.owner,
          repo: pr.status.repo,
          prNumber: pr.status.pr_number,
          prUrl: pr.status.pr_url,
          readyForReviewAt: new Date().toISOString(),
        },
      ],
      { resolveUsername: () => getGitHubUsername({ githubUsername: config.githubUsername }) }
    );
    if (enrolled.length > 0) {
      updatePrShepherdNotifications(db, {
        prStatusIds: enrolled,
        sessionManager: tryGetSessionManager(),
      });
      getShepherdBotRunner()?.kick();
    }
    notifyPrChanged(db, projectId, pr.status.pr_url);
    return { draft: false };
  }
);

export const prepareDraftPr = command(
  prTargetSchema,
  async ({ projectId, prNumber }): Promise<void> => {
    const { db } = await getServerContext();
    const { status } = await loadOwnOpenPr(projectId, prNumber);
    if (!canPrepareDraft(db, status)) {
      error(400, 'Preparation requires an open draft PR that is eligible for Shepherd.');
    }
    if (!resolveGitHubToken()) {
      error(400, 'GITHUB_TOKEN not configured');
    }
    if (!(await projectSupportsManualDraftPreparation(db, projectId))) {
      error(
        400,
        'Preparation requires a host with the project and a workflow that supports draft PRs.'
      );
    }
    try {
      await requestManualDraftPreparation(db, projectId, status.pr_url);
    } catch (err) {
      error(400, err instanceof Error ? err.message : String(err));
    }

    getDraftPreparationRunner()?.kick();
    getProjectPrs({ projectId: String(projectId) }).refresh();
    notifyPrChanged(db, projectId, status.pr_url);
  }
);

/** Continue a failed draft preparation. */
export const retryPrDraftPreparation = command(
  prTargetSchema,
  async ({ projectId, prNumber }): Promise<void> => {
    const { db } = await getServerContext();
    const pr = await loadOwnOpenPr(projectId, prNumber);
    const result = retryDraftPreparation(db, pr.status.id);
    if (!result.success) {
      error(400, result.error);
    }
    getDraftPreparationRunner()?.kick();
    notifyPrChanged(db, projectId, pr.status.pr_url);
  }
);

export const rerunCancelledPrChecks = command(
  prTargetSchema,
  async ({ projectId, prNumber }): Promise<{ rerunCount: number; message: string }> => {
    const { db } = await getServerContext();
    const pr = await loadOwnOpenPr(projectId, prNumber);
    if (!resolveGitHubToken()) {
      error(400, 'GITHUB_TOKEN not configured');
    }

    const cancelled = getCancelledChecks(withRequiredCheckRollupState(db, pr));
    if (cancelled.length === 0) {
      error(400, 'The PR has no cancelled checks');
    }

    const result = await rerunActionsChecks(
      getOctokit(),
      pr.status.owner,
      pr.status.repo,
      cancelled
    );
    if (result.rerun.length > 0) {
      try {
        await refreshPrCheckStatus(db, pr.status.pr_url);
      } catch (err) {
        console.warn(`[pr_shepherd] Failed to refresh ${pr.status.pr_url} after a rerun`, err);
      }
      notifyPrChanged(db, projectId, pr.status.pr_url);
    }
    return { rerunCount: result.rerun.length, message: describeRerunChecksResult(result) };
  }
);

const SHEPHERD_BOT_HISTORY_LIMIT = 30;

const projectTargetSchema = z.object({
  projectId: z.number().int().positive(),
});

export interface ShepherdBotRunSummary {
  id: number;
  status: ShepherdBotRunStatus;
  startedAt: string;
  finishedAt: string | null;
  summary: string | null;
  error: string | null;
}

export interface ShepherdBotActionSummary {
  id: number;
  kind: ShepherdBotActionKind;
  prNumber: number | null;
  status: ShepherdBotActionStatus;
  reason: string | null;
  result: string | null;
  createdAt: string;
}

export interface ShepherdBotHistoryEntrySummary {
  /** Null for an action that the server took without a bot run. */
  run: ShepherdBotRunSummary | null;
  /** Oldest first. */
  actions: ShepherdBotActionSummary[];
}

export interface ShepherdBotStatus {
  running: boolean;
  activeRun: ShepherdBotRunSummary | null;
  pendingTriggerCount: number;
  nextDueAt: string | null;
  /** Newest first. */
  history: ShepherdBotHistoryEntrySummary[];
  stateMarkdown: string;
  statePath: string;
}

function toRunSummary(run: {
  id: number;
  status: ShepherdBotRunStatus;
  started_at: string;
  finished_at: string | null;
  summary: string | null;
  error: string | null;
}): ShepherdBotRunSummary {
  return {
    id: run.id,
    status: run.status,
    startedAt: run.started_at,
    finishedAt: run.finished_at,
    summary: run.summary,
    error: run.error,
  };
}

function toActionSummary(action: ShepherdBotActionRow): ShepherdBotActionSummary {
  return {
    id: action.id,
    kind: action.kind,
    prNumber: action.pr_number,
    status: action.status,
    reason: action.reason,
    result: action.result,
    createdAt: action.created_at,
  };
}

export const getShepherdBotStatus = query(
  projectTargetSchema,
  async ({ projectId }): Promise<ShepherdBotStatus> => {
    const { db } = await getServerContext();
    const pending = listPendingShepherdBotTriggers(db, projectId);
    const activeRun = getActiveShepherdBotRun(db, projectId);
    const state = await readShepherdBotState(projectId);
    return {
      running: isShepherdBotRunning(db, projectId),
      activeRun: activeRun ? toRunSummary(activeRun) : null,
      pendingTriggerCount: pending.length,
      nextDueAt: pending.reduce<string | null>(
        (earliest, trigger) =>
          earliest === null || trigger.due_at < earliest ? trigger.due_at : earliest,
        null
      ),
      history: listShepherdBotHistory(db, projectId, SHEPHERD_BOT_HISTORY_LIMIT).map((entry) => ({
        run: entry.run ? toRunSummary(entry.run) : null,
        actions: entry.actions.map(toActionSummary),
      })),
      stateMarkdown: state.markdown,
      statePath: getShepherdBotStatePaths(projectId).markdown,
    };
  }
);

export const setShepherdBotRunning = command(
  projectTargetSchema.extend({ running: z.boolean() }),
  async ({ projectId, running }): Promise<{ running: boolean }> => {
    const { db } = await getServerContext();
    setShepherdBotRunningForProject(db, projectId, running);
    if (running) {
      getShepherdBotRunner()?.kick();
    }
    await getShepherdBotStatus({ projectId }).refresh();
    return { running };
  }
);

export const addPrStackToShepherdBot = command(
  prTargetSchema,
  async ({ projectId, prNumber }): Promise<{ added: number[] }> => {
    const { db } = await getServerContext();
    const pr = await loadOwnOpenPr(projectId, prNumber);
    const added = addStackPathToShepherdBot(db, pr);
    getShepherdBotRunner()?.kick();
    notifyPrChanged(db, projectId, pr.status.pr_url);
    return { added };
  }
);

export const removePrStackFromShepherdBot = command(
  prTargetSchema,
  async ({ projectId, prNumber }): Promise<{ removed: number[] }> => {
    const { db } = await getServerContext();
    const pr = getPrStatusByProjectAndNumber(db, projectId, prNumber);
    if (!pr) {
      error(404, 'PR not found');
    }
    const removed = removeStackFromShepherdBot(db, pr);
    notifyPrChanged(db, projectId, pr.status.pr_url);
    return { removed };
  }
);
