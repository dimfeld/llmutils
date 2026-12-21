import { error } from '@sveltejs/kit';
import type { Database } from 'bun:sqlite';

import { getServerContext } from './init.js';
import { getPlanDetail, getPrimaryWorkspacePath, type FinishConfig } from './db_queries.js';
import { clearLaunchLock, isPlanLaunching, setLaunchLock } from './launch_lock.js';
import {
  spawnAgentProcess,
  spawnGenerateProcess,
  type SpawnProcessResult,
} from './plan_actions.js';
import { getSessionManager } from './session_context.js';

export type PlanDetail = Awaited<ReturnType<typeof getPlanDetail>>;
export type PlanDetailResult = NonNullable<PlanDetail>;

export type LaunchResult =
  | { status: 'started'; planId: number }
  | { status: 'already_running'; connectionId?: string };

function isPlanEligibleForGenerate(plan: PlanDetail): plan is PlanDetailResult {
  return (
    plan != null &&
    plan.tasks.length === 0 &&
    plan.status !== 'done' &&
    plan.status !== 'needs_review' &&
    plan.status !== 'review_deferred' &&
    plan.status !== 'reviewed' &&
    plan.status !== 'cancelled' &&
    plan.status !== 'deferred'
  );
}

export function isPlanEligibleForAgent(plan: PlanDetail): plan is PlanDetailResult {
  if (
    plan == null ||
    !plan.runnable ||
    plan.status === 'done' ||
    plan.status === 'needs_review' ||
    plan.status === 'review_deferred' ||
    plan.status === 'reviewed' ||
    plan.status === 'cancelled' ||
    plan.status === 'deferred'
  ) {
    return false;
  }

  if (plan.tasks.length > 0 && plan.taskCounts.done >= plan.taskCounts.total) {
    return false;
  }

  return true;
}

/**
 * Start a `tim` command for a plan in the primary workspace, unless a session of the plan is active.
 * Throws a SvelteKit `HttpError` with the reason when it cannot start.
 */
export async function launchTimCommand(
  commandName: string,
  planUuid: string,
  eligibilityCheck: (plan: PlanDetail) => plan is PlanDetailResult,
  eligibilityError: string,
  spawnProcess: (planId: number, cwd: string) => Promise<SpawnProcessResult>,
  finishConfigOverride?: FinishConfig,
  beforeSpawn?: (plan: PlanDetailResult, db: Database) => void | Promise<void>
): Promise<LaunchResult> {
  const { db } = await getServerContext();
  const plan = await getPlanDetail(db, planUuid, finishConfigOverride);

  if (!plan) {
    error(404, 'Plan not found');
  }

  if (!eligibilityCheck(plan)) {
    error(400, eligibilityError);
  }

  const activeSession = getSessionManager().hasActiveSessionForPlan(plan.uuid);
  if (activeSession.active) {
    console.info(
      `[web-ui] Not starting tim ${commandName} for plan ${plan.planId}; session ${activeSession.connectionId ?? 'unknown'} is already running`
    );
    return {
      status: 'already_running',
      connectionId: activeSession.connectionId,
    };
  }

  if (isPlanLaunching(plan.uuid)) {
    console.info(
      `[web-ui] Not starting tim ${commandName} for plan ${plan.planId}; launch is already in progress`
    );
    return {
      status: 'already_running',
    };
  }

  const primaryWorkspacePath = getPrimaryWorkspacePath(db, plan.projectId);
  if (!primaryWorkspacePath) {
    error(400, 'Project does not have a primary workspace');
  }

  console.info(
    `[web-ui] Starting tim ${commandName} for plan ${plan.planId} in ${primaryWorkspacePath}`
  );
  setLaunchLock(plan.uuid);

  let result;
  try {
    await beforeSpawn?.(plan, db);
    result = await spawnProcess(plan.planId, primaryWorkspacePath);
  } catch (e) {
    clearLaunchLock(plan.uuid);
    throw e;
  }

  if (!result.success) {
    console.error(
      `[web-ui] tim ${commandName} for plan ${plan.planId} failed to start`,
      result.error
    );
    clearLaunchLock(plan.uuid);
    error(500, result.error);
  }

  // If the process already exited successfully (e.g. fast no-conflict rebase),
  // clear the launch lock immediately since no session:update event will fire.
  if (result.earlyExit) {
    clearLaunchLock(plan.uuid);
    console.info(
      `[web-ui] tim ${commandName} for plan ${plan.planId} exited successfully during startup`
    );
  } else {
    console.info(`[web-ui] tim ${commandName} for plan ${plan.planId} is running detached`);
  }

  return {
    status: 'started',
    planId: result.planId,
  };
}

export function launchGenerate(planUuid: string): Promise<LaunchResult> {
  return launchTimCommand(
    'generate',
    planUuid,
    isPlanEligibleForGenerate,
    'Plan is not eligible for generate',
    spawnGenerateProcess
  );
}

export function launchAgent(planUuid: string): Promise<LaunchResult> {
  return launchTimCommand(
    'agent',
    planUuid,
    isPlanEligibleForAgent,
    'Plan is not eligible for agent',
    spawnAgentProcess
  );
}
