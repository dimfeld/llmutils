// The rules for the generate, agent, review, and proof launches of a plan. The web actions and the
// queue of the managed machines both use them, so this module has no SvelteKit dependency.

import type { Database } from 'bun:sqlite';

import { getPlanByUuid, getPlansByParentUuid, getPlanTasksByUuid } from '$tim/db/plan.js';
import type { ManagedPlanAction } from '$tim/db/managed_machine.js';
import type { ActionConfig } from '$tim/launch/action_config.js';
import { isPlanRowRunnable } from '$tim/plans/plan_state_utils.js';
import { isPlanProofReady } from '#lib/utils/proof_eligibility.js';

/** The plan data that the rules read. `PlanDetail` also has these fields. */
export interface PlanEligibilityData {
  status: string;
  /** The plan is planned or simple. */
  runnable: boolean;
  epic?: boolean;
  /** The direct child plans, for the proof of an epic. */
  children?: ReadonlyArray<{ status: string }>;
}

const NOT_STARTABLE_STATUSES = new Set([
  'done',
  'needs_review',
  'review_deferred',
  'reviewed',
  'cancelled',
  'deferred',
]);

export function isPlanEligibleForGenerate(plan: PlanEligibilityData): boolean {
  return !NOT_STARTABLE_STATUSES.has(plan.status);
}

export function isPlanEligibleForAgent(plan: PlanEligibilityData): boolean {
  return plan.runnable && !NOT_STARTABLE_STATUSES.has(plan.status);
}

export function isPlanEligibleForReview(plan: PlanEligibilityData): boolean {
  return plan.status === 'needs_review';
}

/**
 * Why the action cannot start for the plan, or null. The reason is safe to show. Proof needs the
 * config of the host that runs it. Omit the config only when it is not known yet, and check again
 * with the config before the start.
 */
export function getPlanActionRefusal(
  action: ManagedPlanAction,
  plan: PlanEligibilityData,
  config?: Pick<ActionConfig, 'proofConfigured'>
): string | null {
  switch (action) {
    case 'generate':
      return isPlanEligibleForGenerate(plan) ? null : 'Plan is not eligible for generate';
    case 'agent':
      return isPlanEligibleForAgent(plan) ? null : 'Plan is not eligible for agent';
    case 'review':
      return isPlanEligibleForReview(plan) ? null : 'Plan is not eligible for review';
    case 'proof':
      if (config && !config.proofConfigured) {
        return 'Proof generation is not configured for this project';
      }
      return isPlanProofReady(plan) ? null : 'Plan is not eligible for proof generation';
    default: {
      const unknownAction: never = action;
      throw new Error(`Unknown plan action: ${String(unknownAction)}`);
    }
  }
}

/** The present data of a plan, without the slow parts of `getPlanDetail()`. Null for no plan. */
export function loadPlanEligibilityData(
  db: Database,
  planUuid: string
): (PlanEligibilityData & { projectId: number }) | null {
  const plan = getPlanByUuid(db, planUuid);
  if (!plan) return null;
  return {
    projectId: plan.project_id,
    status: plan.status,
    runnable: isPlanRowRunnable(plan, getPlanTasksByUuid(db, planUuid).length),
    epic: plan.epic === 1,
    children: getPlansByParentUuid(db, plan.project_id, planUuid),
  };
}
