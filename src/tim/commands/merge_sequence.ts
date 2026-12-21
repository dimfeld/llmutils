import type { PlanSchema } from '../planSchema.js';

/** The statuses of a plan whose work is complete, so that `tim merge` can merge it. */
export const MERGEABLE_PLAN_STATUSES: ReadonlySet<string> = new Set([
  'needs_review',
  'reviewed',
  'done',
]);

/** The child plans of an epic with these statuses have no work to merge. */
const SKIPPED_PLAN_STATUSES: ReadonlySet<string> = new Set(['cancelled', 'deferred']);

export interface ResolveMergeSequenceOptions {
  /** The plan that the user selected. Can be an epic. */
  target: PlanSchema;
  /** All plans of the project, by plan ID. */
  plans: ReadonlyMap<number, PlanSchema>;
  /** True when the branch of the plan exists on origin. */
  hasRemoteBranch: (plan: PlanSchema) => Promise<boolean>;
}

function describePlan(plan: PlanSchema): string {
  return plan.title ? `${plan.id} (${plan.title})` : `${plan.id}`;
}

/** The work plans below an epic, through all levels. Child epics are not included. */
function collectWorkPlans(epic: PlanSchema, plans: ReadonlyMap<number, PlanSchema>): PlanSchema[] {
  const childrenByParent = Map.groupBy(
    [...plans.values()].filter((plan) => plan.parent !== undefined),
    (plan) => plan.parent!
  );
  const found: PlanSchema[] = [];
  const seen = new Set<number>([epic.id]);
  const queue = [...(childrenByParent.get(epic.id) ?? [])];
  for (let plan = queue.shift(); plan !== undefined; plan = queue.shift()) {
    if (seen.has(plan.id)) continue;
    seen.add(plan.id);
    if (plan.epic) {
      queue.push(...(childrenByParent.get(plan.id) ?? []));
    } else {
      found.push(plan);
    }
  }
  return found;
}

/**
 * Sort the plans so that each plan comes after its base plan and after the plans of the group that
 * it depends on. Ties sort by plan ID.
 */
function sortForMerge(group: ReadonlyMap<number, PlanSchema>): PlanSchema[] {
  const remaining = new Map<number, Set<number>>();
  for (const plan of group.values()) {
    const before = new Set<number>(
      [...(plan.dependencies ?? []), ...(plan.basePlan ? [plan.basePlan] : [])].filter(
        (id) => id !== plan.id && group.has(id)
      )
    );
    remaining.set(plan.id, before);
  }

  const ordered: PlanSchema[] = [];
  while (remaining.size > 0) {
    const ready = [...remaining.entries()]
      .filter(([, before]) => before.size === 0)
      .map(([id]) => id)
      .sort((a, b) => a - b);
    if (ready.length === 0) {
      const ids = [...remaining.keys()].sort((a, b) => a - b).join(', ');
      throw new Error(
        `The plans ${ids} depend on each other in a cycle, so tim cannot order them.`
      );
    }
    const next = ready[0];
    ordered.push(group.get(next)!);
    remaining.delete(next);
    for (const before of remaining.values()) {
      before.delete(next);
    }
  }
  return ordered;
}

/**
 * Find the plans that a merge of `target` must merge, in merge order. For a work plan, these are the
 * plan and the plans of its stack below it (through `basePlan`) whose branches are still on origin.
 * For an epic, these are the unmerged work plans below it and their stacks. Throws when one of the plans is not complete.
 * Returns an empty list for an epic whose work is already merged.
 */
export async function resolveMergeSequence(
  options: ResolveMergeSequenceOptions
): Promise<PlanSchema[]> {
  const { target, plans, hasRemoteBranch } = options;
  const selected = new Map<number, PlanSchema>();

  async function addWithStack(plan: PlanSchema): Promise<void> {
    let current: PlanSchema | undefined = plan;
    while (current && !selected.has(current.id)) {
      selected.set(current.id, current);
      const base: PlanSchema | undefined = current.basePlan
        ? plans.get(current.basePlan)
        : undefined;
      // An epic has no branch of its own to merge. A missing plan is left to the base branch
      // check, which refuses the merge when the branch is still on origin. A base branch that is
      // not on origin is merged, as for that check.
      if (!base || base.epic || selected.has(base.id) || !(await hasRemoteBranch(base))) {
        return;
      }
      if (!MERGEABLE_PLAN_STATUSES.has(base.status)) {
        throw new Error(
          `Plan ${current.id} is stacked on plan ${describePlan(base)}, which has the status "${base.status}". Only plans with the status needs_review, reviewed, or done can be merged.`
        );
      }
      current = base;
    }
  }

  if (!target.epic) {
    if (!MERGEABLE_PLAN_STATUSES.has(target.status)) {
      throw new Error(
        `Plan ${target.id} has the status "${target.status}". Only plans with the status needs_review, reviewed, or done can be merged.`
      );
    }
    await addWithStack(target);
    return sortForMerge(selected);
  }

  if (SKIPPED_PLAN_STATUSES.has(target.status)) {
    throw new Error(`Epic ${target.id} has the status "${target.status}".`);
  }
  const workPlans = collectWorkPlans(target, plans).filter(
    (plan) => !SKIPPED_PLAN_STATUSES.has(plan.status)
  );
  if (workPlans.length === 0) {
    throw new Error(`Epic ${target.id} has no child plans to merge.`);
  }
  const unfinished = workPlans.filter((plan) => !MERGEABLE_PLAN_STATUSES.has(plan.status));
  if (unfinished.length > 0) {
    const list = unfinished
      .sort((a, b) => a.id - b.id)
      .map((plan) => `${describePlan(plan)}: ${plan.status}`)
      .join('; ');
    throw new Error(
      `Epic ${target.id} has child plans that are not complete: ${list}. Only plans with the status needs_review, reviewed, or done can be merged.`
    );
  }

  for (const plan of workPlans.sort((a, b) => a.id - b.id)) {
    // A done plan without a branch on origin is merged. Any other plan is merged from its local
    // branch if it has no branch on origin.
    if (plan.status !== 'done' || (await hasRemoteBranch(plan))) {
      await addWithStack(plan);
    }
  }
  return sortForMerge(selected);
}
