import type { PlanSchema } from '../planSchema.js';

/**
 * The work that one proof run of an epic covers. The functions are pure, so that the web client can
 * import this module. `epic_tips.ts` reads the plans from the database and the tips from Git.
 */

export interface EpicProofScope {
  epic: PlanSchema;
  /** The implemented work plans. Each plan comes after the plans that it depends on. */
  plans: PlanSchema[];
  /** The plans of `plans` that no other plan of `plans` depends on. Never empty. */
  tips: PlanSchema[];
  /** The work plans that are not in `plans`. */
  leftOut: { plan: PlanSchema; reason: string }[];
  /** The IDs of the work plans that each work plan depends on directly, also the left-out ones. */
  dependencies: ReadonlyMap<number, readonly number[]>;
}

const IMPLEMENTED_STATUSES = new Set(['needs_review', 'review_deferred', 'reviewed', 'done']);

/** True when a child plan of an epic has work that proof can check. */
export function isChildPlanImplemented(status: string, hasDoneTask: boolean): boolean {
  if (status === 'cancelled' || status === 'deferred') {
    return false;
  }
  return IMPLEMENTED_STATUSES.has(status) || hasDoneTask;
}

function leftOutReason(plan: PlanSchema): string {
  return plan.status === 'cancelled' || plan.status === 'deferred'
    ? plan.status
    : 'not implemented';
}

/** The IDs of all plans below `rootId`, through all levels. */
function collectDescendants(rootId: number, childrenByParent: Map<number, number[]>): Set<number> {
  const found = new Set<number>();
  const queue = [...(childrenByParent.get(rootId) ?? [])];
  for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
    if (id !== rootId && !found.has(id)) {
      found.add(id);
      queue.push(...(childrenByParent.get(id) ?? []));
    }
  }
  return found;
}

/**
 * The nearest plans below `planId` in the dependency graph that `accept` accepts. The search
 * continues through the plans that it does not accept.
 */
export function findNearestDependencies(
  dependencies: EpicProofScope['dependencies'],
  planId: number,
  accept: (planId: number) => boolean
): Set<number> {
  const nearest = new Set<number>();
  const seen = new Set([planId]);
  const queue = [...(dependencies.get(planId) ?? [])];
  for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (accept(id)) {
      nearest.add(id);
    } else {
      queue.push(...(dependencies.get(id) ?? []));
    }
  }
  return nearest;
}

/**
 * Finds the work plans of an epic and the tips of their dependency graph. `plans` can contain other
 * plans of the project. Returns null when the plan is not an epic or has no implemented work plan.
 */
export function buildEpicProofScope(
  epic: PlanSchema,
  plans: readonly PlanSchema[]
): EpicProofScope | null {
  if (!epic.epic) {
    return null;
  }
  const byId = new Map(plans.map((plan) => [plan.id, plan]));
  const childrenByParent = new Map<number, number[]>();
  for (const plan of plans) {
    if (plan.parent) {
      childrenByParent.set(plan.parent, [...(childrenByParent.get(plan.parent) ?? []), plan.id]);
    }
  }
  const descendants = collectDescendants(epic.id, childrenByParent);
  // A nested epic with children has no work of its own.
  const isContainer = (id: number): boolean =>
    byId.get(id)?.epic === true && childrenByParent.has(id);
  const workIds = [...descendants].filter((id) => !isContainer(id)).toSorted((a, b) => a - b);

  /** A dependency on a nested epic is a dependency on its work plans. */
  const toWorkIds = (id: number): number[] =>
    isContainer(id)
      ? [...collectDescendants(id, childrenByParent)].filter((child) => !isContainer(child))
      : [id];

  const findDependencies = (workId: number): number[] => {
    // A work plan also has the dependencies of the nested epics that contain it.
    const owners = [workId];
    for (
      let parent = byId.get(workId)?.parent;
      parent && descendants.has(parent) && !owners.includes(parent);
      parent = byId.get(parent)?.parent
    ) {
      owners.push(parent);
    }
    const found = new Set<number>();
    for (const ownerId of owners.filter((id) => id === workId || isContainer(id))) {
      const owner = byId.get(ownerId)!;
      // tim adds each child to the dependencies of its parent. For a nested epic, this is not an order.
      const inside =
        ownerId === workId ? new Set<number>() : collectDescendants(ownerId, childrenByParent);
      for (const target of [...(owner.dependencies ?? []), owner.basePlan]) {
        const isOwner = target !== undefined && owners.includes(target);
        if (target && descendants.has(target) && !isOwner && !inside.has(target)) {
          toWorkIds(target).forEach((id) => found.add(id));
        }
      }
    }
    found.delete(workId);
    return [...found].toSorted((a, b) => a - b);
  };
  const dependencies = new Map(workIds.map((id) => [id, findDependencies(id)]));

  const ordered: PlanSchema[] = [];
  const visited = new Set<number>();
  const visit = (id: number): void => {
    if (visited.has(id)) return;
    visited.add(id);
    dependencies.get(id)?.forEach(visit);
    ordered.push(byId.get(id)!);
  };
  workIds.forEach(visit);

  const isIncluded = (plan: PlanSchema): boolean =>
    isChildPlanImplemented(plan.status, plan.tasks?.some((task) => task.done) ?? false);
  const included = ordered.filter(isIncluded);
  if (included.length === 0) {
    return null;
  }
  const includedIds = new Set(included.map((plan) => plan.id));
  const covered = new Set(
    included.flatMap((plan) => [
      ...findNearestDependencies(dependencies, plan.id, (id) => includedIds.has(id)),
    ])
  );
  const tips = included.filter((plan) => !covered.has(plan.id));
  if (tips.length === 0) {
    throw new Error(
      `The child plans of epic ${epic.id} depend on each other in a cycle, so no plan has the finished product: ${included.map((plan) => plan.id).join(', ')}.`
    );
  }
  return {
    epic,
    plans: included,
    tips,
    leftOut: ordered
      .filter((plan) => !isIncluded(plan))
      .map((plan) => ({ plan, reason: leftOutReason(plan) })),
    dependencies,
  };
}
