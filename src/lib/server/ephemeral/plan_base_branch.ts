import type { Database } from 'bun:sqlite';

import { generateBranchNameFromPlan, resolveBranchPrefix } from '$tim/commands/branch.js';
import type { TimConfig } from '$tim/configSchema.js';
import type { ManagedPlanAction } from '$tim/db/managed_machine.js';
import { getPlanByUuid } from '$tim/db/plan.js';
import { getPrStatusForPlan } from '$tim/db/pr_status.js';
import { getPlanSchemaFromRow } from '$tim/plan_materialize.js';

/** A merged branch is often deleted, and trunk has its work. */
function isMerged(db: Database, planUuid: string): boolean {
  return getPrStatusForPlan(db, planUuid).some(({ status }) => status.state === 'merged');
}

/**
 * The branch that must be on origin before a plan action can start on a new machine. Undefined when
 * the action can start from trunk: then the command itself selects the base, and it can fall back to
 * trunk.
 */
export function getRequiredPlanBranch(
  db: Database,
  config: TimConfig,
  planUuid: string,
  action: ManagedPlanAction
): string | undefined {
  const plan = getPlanByUuid(db, planUuid);
  if (!plan) return undefined;
  if (action === 'review' || action === 'proof') {
    // An epic has no branch of its own, and the branch of a done plan can be merged and deleted. The
    // command finds the code itself.
    if (plan.epic === 1 || plan.status === 'done') return undefined;
    return plan.branch && !isMerged(db, planUuid) ? plan.branch : undefined;
  }
  const explicit = plan.base_branch?.trim();
  if (explicit) return explicit;

  const base = plan.base_plan_uuid ? getPlanByUuid(db, plan.base_plan_uuid) : null;
  if (!base || base.status === 'done' || base.status === 'cancelled') return undefined;
  if (isMerged(db, base.uuid)) return undefined;
  if (base.branch) return base.branch;
  // A base plan that did not start has no work that the machine could miss.
  if (base.status === 'pending' || base.status === 'queued') return undefined;
  return generateBranchNameFromPlan(getPlanSchemaFromRow(base, new Map(), db), {
    branchPrefix: resolveBranchPrefix({ config, db, projectId: base.project_id }),
  });
}
