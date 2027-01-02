import { error } from '@sveltejs/kit';
import type { Database } from 'bun:sqlite';

import { isPlanEligibleForMerge, type DevelopmentWorkflow } from '#lib/utils/merge_eligibility.js';
import { getPlanByUuid } from '$tim/db/plan.js';
import type { ManagedPlanAction } from '$tim/db/managed_machine.js';
import type { ActionConfig } from '$tim/launch/action_config.js';
import type { PlanAction, PlanIdentity } from '$tim/launch/action_spec.js';
import { getPlanPreferredHostId } from '$tim/projects/tag_host_rules.js';

import {
  launchAction,
  type ActionLaunchResult,
  type LaunchQueued,
  type LaunchStarted,
  type ManagedLaunchChoice,
} from './action_launch.js';
import { getPlanDetail } from './db_queries.js';
import { getServerContext } from './init.js';
import { getPlanActionRefusal } from './plan_eligibility.js';

export type PlanDetail = Awaited<ReturnType<typeof getPlanDetail>>;
export type PlanDetailResult = NonNullable<PlanDetail>;

export type LaunchResult =
  | (LaunchStarted & { planId: number })
  | Exclude<ActionLaunchResult, LaunchStarted>;

/** The result of a launch that can also wait for a managed machine. */
export type ManagedCapableLaunchResult = LaunchResult | (LaunchQueued & { planId: number });

export interface PlanLaunchInput {
  /** For logs and reservation messages. */
  commandName: string;
  planUuid: string;
  /** Omit for the host that the project policy selects. */
  hostId?: string;
  /** Run the action on a managed machine. Only some actions support this. */
  managed?: ManagedLaunchChoice;
  action: PlanAction;
  /** The plan can start the action. Give `eligibilityError` too. */
  isEligible?: (plan: PlanDetailResult, config: ActionConfig | undefined) => boolean;
  eligibilityError?: string;
  /** True when a check needs the config of the selected host. */
  needsConfig?: boolean;
  /**
   * Checks before `isEligible`. Throws an `HttpError` when the action is not possible. The config of
   * a managed launch is undefined when only its machine will have it.
   */
  gate?: (config: ActionConfig | undefined, plan: PlanDetailResult) => void | Promise<void>;
  beforeSpawn?: (plan: PlanDetailResult, db: Database) => void | Promise<void>;
  /** For a caller that must know the ID before the launch ends. */
  requestId?: string;
}

/**
 * The explicit action target wins; otherwise use the plan link or tag rule host before the project
 * policy.
 */
export function resolvePlanActionHostId(
  planHostId: string | null,
  requestedHostId: string | undefined,
  hasManagedOverride: boolean
): string | undefined {
  return requestedHostId ?? (!hasManagedOverride ? (planHostId ?? undefined) : undefined);
}

/**
 * Start a `tim` command for a plan on the server or on a runner host, unless the plan is busy.
 * Throws a SvelteKit `HttpError` with the reason when it cannot start.
 */
export function launchPlanAction(
  input: PlanLaunchInput & {
    managed?: undefined;
    action: Exclude<PlanAction, { type: ManagedPlanAction }>;
  }
): Promise<LaunchResult>;
export function launchPlanAction(input: PlanLaunchInput): Promise<ManagedCapableLaunchResult>;
export async function launchPlanAction(
  input: PlanLaunchInput
): Promise<ManagedCapableLaunchResult> {
  const { planUuid } = input;
  const { db, config: serverConfig } = await getServerContext();
  const row = getPlanByUuid(db, planUuid);
  if (!row) error(404, 'Plan not found');
  let plan: PlanDetailResult | undefined;
  const identity = (): PlanIdentity => ({ planId: plan!.planId, planUuid: plan!.uuid });

  const result = await launchAction({
    db,
    commandName: input.commandName,
    projectId: row.project_id,
    hostId: resolvePlanActionHostId(
      getPlanPreferredHostId(db, row) ?? null,
      input.hostId,
      input.managed !== undefined
    ),
    targets: () => ({ planUuids: [planUuid] }),
    managed: input.managed,
    plan: { serverConfig, planUuid, action: input.action.type },
    needsConfig: input.needsConfig,
    requestId: input.requestId,
    checkEligibility: async (config) => {
      const latest = await getPlanDetail(db, planUuid, config?.finish);
      if (!latest) error(404, 'Plan not found');
      await input.gate?.(config, latest);
      if (input.isEligible && !input.isEligible(latest, config)) {
        error(400, input.eligibilityError ?? 'The plan is not eligible for this action');
      }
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
  if (result.status === 'queued') return { ...result, planId: row.plan_id };
  return result.status === 'started' ? { ...result, planId: plan!.planId } : result;
}

/** Why the plan cannot be merged to main, or null. */
export function getPlanMergeRefusal(
  plan: Parameters<typeof isPlanEligibleForMerge>[0],
  developmentWorkflow: DevelopmentWorkflow | undefined
): string | null {
  if (developmentWorkflow !== 'trunk-based') {
    return 'Merge to main is available only for trunk-based projects';
  }
  return isPlanEligibleForMerge(plan, developmentWorkflow)
    ? null
    : 'Plan is not eligible for merge';
}

/** Start `tim merge` for a plan of a trunk-based project. */
export function launchMerge(
  planUuid: string,
  { hostId, requestId }: Pick<StandardLaunchOptions, 'hostId' | 'requestId'> = {}
): Promise<LaunchResult> {
  return launchPlanAction({
    commandName: 'merge',
    planUuid,
    hostId,
    requestId,
    action: { type: 'merge' },
    needsConfig: true,
    gate: (config, plan) => {
      const refusal = getPlanMergeRefusal(plan, config?.developmentWorkflow);
      if (refusal !== null) error(400, refusal);
    },
  });
}

export interface StandardLaunchOptions {
  hostId?: string;
  managed?: ManagedLaunchChoice;
  requestId?: string;
}

/** Start generate, agent, review, or proof. These actions can also run on a managed machine. */
export function launchStandardAction(
  type: ManagedPlanAction,
  planUuid: string,
  { hostId, managed, requestId }: StandardLaunchOptions = {}
): Promise<ManagedCapableLaunchResult> {
  return launchPlanAction({
    commandName: type,
    planUuid,
    hostId,
    managed,
    requestId,
    action: { type },
    needsConfig: type === 'proof',
    gate: (config, plan) => {
      const refusal = getPlanActionRefusal(type, plan, config);
      if (refusal !== null) error(400, refusal);
    },
  });
}

export function launchGenerate(
  planUuid: string,
  hostId?: string
): Promise<ManagedCapableLaunchResult> {
  return launchStandardAction('generate', planUuid, { hostId });
}

export function launchAgent(
  planUuid: string,
  hostId?: string
): Promise<ManagedCapableLaunchResult> {
  return launchStandardAction('agent', planUuid, { hostId });
}
