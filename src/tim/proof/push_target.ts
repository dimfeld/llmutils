import type { Database } from 'bun:sqlite';

import { groupPrsIntoStacks } from '../../lib/utils/pr_shepherd.js';
import { getPrStatusByUrls, getPrStatusForPlan, type PrStatusRow } from '../db/pr_status.js';
import type { PlanSchema } from '../planSchema.js';
import { getStackPathToPr, type StackedBranch } from '../shepherd_bot/stack.js';

export interface PlanPrStack {
  /** The PR with the complete feature. */
  tip: PrStatusRow;
  /** The other PRs of a split stack, from the lowest one. Empty for a single PR. */
  lower: PrStatusRow[];
}

export interface ProofPushTarget {
  /** The branch with the complete feature. */
  branch: string;
  /** The branches of a split stack, from the lowest one to `branch`. Absent for a single PR. */
  stack?: StackedBranch[];
}

/**
 * Finds the open PR of a plan from the stored PR data. Only PRs that are linked to the plan are in
 * the stack, so it does not contain a PR of other work.
 */
export function findPlanPrStack(
  db: Database,
  plan: Pick<PlanSchema, 'uuid' | 'branch' | 'pullRequest'>
): PlanPrStack | undefined {
  const linked = [
    ...getPrStatusByUrls(db, plan.pullRequest ?? []),
    ...(plan.uuid ? getPrStatusForPlan(db, plan.uuid) : []),
  ];
  const open = [...new Map(linked.map((pr) => [pr.status.id, pr])).values()].filter(
    ({ status }) => status.state === 'open'
  );
  const tip =
    open.find(({ status }) => plan.branch && status.head_branch === plan.branch) ??
    (open.length === 1 ? open[0] : undefined);
  if (!tip) {
    return undefined;
  }

  const group =
    groupPrsIntoStacks(open).find((entries) => entries.some(({ pr }) => pr === tip)) ?? [];
  const lower = getStackPathToPr(group, tip.status.pr_number)
    .map(({ status }) => status)
    .filter((status) => status.id !== tip.status.id);
  return { tip: tip.status, lower };
}

/** Finds the branches that a proof fix must change and push. */
export function findProofPushTarget(
  db: Database,
  plan: Pick<PlanSchema, 'uuid' | 'branch' | 'pullRequest'>
): ProofPushTarget | undefined {
  const prs = findPlanPrStack(db, plan);
  if (!prs?.tip.head_branch) {
    return undefined;
  }
  const stack = [...prs.lower, prs.tip].flatMap(({ head_branch, base_branch }) =>
    head_branch && base_branch ? [{ headBranch: head_branch, baseBranch: base_branch }] : []
  );
  return { branch: prs.tip.head_branch, stack: stack.length > 1 ? stack : undefined };
}
