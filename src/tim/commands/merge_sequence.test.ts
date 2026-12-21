import { describe, expect, test } from 'vitest';
import type { PlanSchema } from '../planSchema.js';
import { resolveMergeSequence } from './merge_sequence.js';

function makePlan(id: number, overrides: Partial<PlanSchema> = {}): PlanSchema {
  return {
    id,
    uuid: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
    title: `Plan ${id}`,
    goal: '',
    status: 'needs_review',
    tasks: [],
    ...overrides,
  } as PlanSchema;
}

function planMap(...plans: PlanSchema[]): Map<number, PlanSchema> {
  return new Map(plans.map((plan) => [plan.id, plan]));
}

/** Plans whose IDs are in `liveBranches` have a branch on origin. */
function resolve(
  target: PlanSchema,
  plans: Map<number, PlanSchema>,
  liveBranches: number[]
): Promise<number[]> {
  const live = new Set(liveBranches);
  return resolveMergeSequence({
    target,
    plans,
    hasRemoteBranch: async (plan) => live.has(plan.id),
  }).then((sequence) => sequence.map((plan) => plan.id));
}

describe('resolveMergeSequence', () => {
  test('returns only the plan when it is not stacked', async () => {
    const plan = makePlan(1);
    expect(await resolve(plan, planMap(plan), [1])).toEqual([1]);
  });

  test('merges the stack below a plan from the bottom up', async () => {
    const a = makePlan(1, { status: 'done' });
    const b = makePlan(2, { basePlan: 1, status: 'reviewed' });
    const c = makePlan(3, { basePlan: 2 });
    expect(await resolve(c, planMap(a, b, c), [1, 2, 3])).toEqual([1, 2, 3]);
  });

  test('stops at a base plan whose branch is not on origin', async () => {
    const a = makePlan(1, { status: 'needs_review' });
    const b = makePlan(2, { basePlan: 1 });
    const c = makePlan(3, { basePlan: 2 });
    expect(await resolve(c, planMap(a, b, c), [2, 3])).toEqual([2, 3]);
  });

  test('refuses when a base plan is not complete', async () => {
    const a = makePlan(1, { status: 'in_progress' });
    const b = makePlan(2, { basePlan: 1 });
    await expect(resolve(b, planMap(a, b), [1, 2])).rejects.toThrow(
      'Plan 2 is stacked on plan 1 (Plan 1), which has the status "in_progress"'
    );
  });

  test('refuses a work plan that is not complete', async () => {
    const plan = makePlan(1, { status: 'pending' });
    await expect(resolve(plan, planMap(plan), [1])).rejects.toThrow(
      'Plan 1 has the status "pending"'
    );
  });

  describe('epics', () => {
    test('merges the child plans in stack and dependency order', async () => {
      const epic = makePlan(1, { epic: true, status: 'in_progress' });
      const nestedEpic = makePlan(2, { epic: true, parent: 1, status: 'in_progress' });
      const first = makePlan(5, { parent: 1 });
      const stacked = makePlan(3, { parent: 1, basePlan: 5 });
      const dependent = makePlan(4, { parent: 2, dependencies: [3] });
      const independent = makePlan(6, { parent: 2, status: 'done' });
      const plans = planMap(epic, nestedEpic, first, stacked, dependent, independent);
      expect(await resolve(epic, plans, [3, 4, 5, 6])).toEqual([5, 3, 4, 6]);
    });

    test('skips merged, cancelled, and deferred child plans', async () => {
      const epic = makePlan(1, { epic: true, status: 'in_progress' });
      const merged = makePlan(2, { parent: 1, status: 'done' });
      const cancelled = makePlan(3, { parent: 1, status: 'cancelled' });
      const deferred = makePlan(4, { parent: 1, status: 'deferred' });
      const open = makePlan(5, { parent: 1, basePlan: 2 });
      const plans = planMap(epic, merged, cancelled, deferred, open);
      expect(await resolve(epic, plans, [5])).toEqual([5]);
    });

    test('includes a base plan outside the epic', async () => {
      const outside = makePlan(1);
      const epic = makePlan(2, { epic: true });
      const child = makePlan(3, { parent: 2, basePlan: 1 });
      expect(await resolve(epic, planMap(outside, epic, child), [1, 3])).toEqual([1, 3]);
    });

    test('returns nothing when all work is merged', async () => {
      const epic = makePlan(1, { epic: true, status: 'done' });
      const child = makePlan(2, { parent: 1, status: 'done' });
      expect(await resolve(epic, planMap(epic, child), [])).toEqual([]);
    });

    test('refuses when a child plan is not complete', async () => {
      const epic = makePlan(1, { epic: true });
      const done = makePlan(2, { parent: 1 });
      const running = makePlan(3, { parent: 1, status: 'in_progress' });
      await expect(resolve(epic, planMap(epic, done, running), [2, 3])).rejects.toThrow(
        'Epic 1 has child plans that are not complete: 3 (Plan 3): in_progress'
      );
    });

    test('refuses an epic without child plans to merge', async () => {
      const epic = makePlan(1, { epic: true });
      const cancelled = makePlan(2, { parent: 1, status: 'cancelled' });
      await expect(resolve(epic, planMap(epic, cancelled), [])).rejects.toThrow(
        'Epic 1 has no child plans to merge'
      );
    });

    test('refuses plans that depend on each other in a cycle', async () => {
      const epic = makePlan(1, { epic: true });
      const a = makePlan(2, { parent: 1, dependencies: [3] });
      const b = makePlan(3, { parent: 1, dependencies: [2] });
      await expect(resolve(epic, planMap(epic, a, b), [2, 3])).rejects.toThrow('in a cycle');
    });
  });
});
