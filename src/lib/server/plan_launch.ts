import { error } from '@sveltejs/kit';
import type { Database } from 'bun:sqlite';

import { getPlanByUuid } from '$tim/db/plan.js';
import type { ActionConfig } from '$tim/launch/action_config.js';
import type { PlanAction, PlanIdentity } from '$tim/launch/action_spec.js';

import { launchAction, type ActionLaunchResult, type LaunchStarted } from './action_launch.js';
import { getPlanDetail } from './db_queries.js';
import { getServerContext } from './init.js';

export type PlanDetail = Awaited<ReturnType<typeof getPlanDetail>>;
export type PlanDetailResult = NonNullable<PlanDetail>;

export type LaunchResult =
  | (LaunchStarted & { planId: number })
  | Exclude<ActionLaunchResult, LaunchStarted>;

function isPlanEligibleForGenerate(plan: PlanDetail): plan is PlanDetailResult {
  return (
    plan != null &&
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

  return true;
}

export interface PlanLaunchInput {
  /** For logs and reservation messages. */
  commandName: string;
  planUuid: string;
  /** Omit for the host that the project policy selects. */
  hostId?: string;
  action: PlanAction;
  isEligible: (plan: PlanDetail, config: ActionConfig | undefined) => plan is PlanDetailResult;
  eligibilityError: string;
  /** True when a check needs the config of the selected host. */
  needsConfig?: boolean;
  /** Checks before `isEligible`. Throws an `HttpError` when the action is not possible. */
  gate?: (config: ActionConfig | undefined, plan: PlanDetailResult) => void | Promise<void>;
  beforeSpawn?: (plan: PlanDetailResult, db: Database) => void | Promise<void>;
}

/**
 * Start a `tim` command for a plan on the server or on a runner host, unless the plan is busy.
 * Throws a SvelteKit `HttpError` with the reason when it cannot start.
 */
export async function launchPlanAction(input: PlanLaunchInput): Promise<LaunchResult> {
  const { planUuid } = input;
  const { db } = await getServerContext();
  const row = getPlanByUuid(db, planUuid);
  if (!row) error(404, 'Plan not found');
  let plan: PlanDetailResult | undefined;
  const identity = (): PlanIdentity => ({ planId: plan!.planId, planUuid: plan!.uuid });

  const result = await launchAction({
    db,
    commandName: input.commandName,
    projectId: row.project_id,
    hostId: input.hostId,
    targets: () => ({ planUuids: [planUuid] }),
    needsConfig: input.needsConfig,
    checkEligibility: async (config) => {
      const latest = await getPlanDetail(db, planUuid, config?.finish);
      if (!latest) error(404, 'Plan not found');
      await input.gate?.(config, latest);
      if (!input.isEligible(latest, config)) error(400, input.eligibilityError);
      plan = latest;
    },
    beforeSpawn: () => input.beforeSpawn?.(plan!, db),
    buildSpec: (launch) => ({
      kind: 'plan-action',
      ...launch,
      ...identity(),
      action: input.action,
    }),
  });
  return result.status === 'started' ? { ...result, planId: plan!.planId } : result;
}

export function launchGenerate(planUuid: string, hostId?: string): Promise<LaunchResult> {
  return launchPlanAction({
    commandName: 'generate',
    planUuid,
    hostId,
    action: { type: 'generate' },
    isEligible: isPlanEligibleForGenerate,
    eligibilityError: 'Plan is not eligible for generate',
  });
}

export function launchAgent(planUuid: string, hostId?: string): Promise<LaunchResult> {
  return launchPlanAction({
    commandName: 'agent',
    planUuid,
    hostId,
    action: { type: 'agent' },
    isEligible: isPlanEligibleForAgent,
    eligibilityError: 'Plan is not eligible for agent',
  });
}
