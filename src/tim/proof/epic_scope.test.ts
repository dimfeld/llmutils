import { describe, expect, test } from 'vitest';

import type { PlanSchema } from '../planSchema.js';
import { buildEpicProofScope, findNearestDependencies, type EpicProofScope } from './epic_scope.js';

const EPIC = makePlan(100, { epic: true });

function makePlan(id: number, overrides: Partial<PlanSchema> = {}): PlanSchema {
  return {
    id,
    title: `Plan ${id}`,
    goal: '',
    status: 'done',
    parent: id === 100 ? undefined : 100,
    tasks: [],
    ...overrides,
  } as PlanSchema;
}

function build(...plans: PlanSchema[]): EpicProofScope {
  const scope = buildEpicProofScope(EPIC, [EPIC, ...plans]);
  if (!scope) throw new Error('no scope');
  return scope;
}

function ids(plans: readonly PlanSchema[]): number[] {
  return plans.map((plan) => plan.id);
}

describe('buildEpicProofScope', () => {
  test('a chain has one tip, and the plans are in dependency order', () => {
    const scope = build(
      makePlan(1, { dependencies: [3] }),
      makePlan(2),
      makePlan(3, { dependencies: [2] })
    );
    expect(ids(scope.plans)).toEqual([2, 3, 1]);
    expect(ids(scope.tips)).toEqual([1]);
    expect(scope.leftOut).toEqual([]);
  });

  test('two branches of the graph give two tips', () => {
    const scope = build(
      makePlan(1),
      makePlan(2, { dependencies: [1] }),
      makePlan(3, { dependencies: [1] })
    );
    expect(ids(scope.tips)).toEqual([2, 3]);
  });

  test('basePlan is a dependency', () => {
    expect(ids(build(makePlan(1), makePlan(2, { basePlan: 1 })).tips)).toEqual([2]);
  });

  test('finds the dependency through a cancelled plan', () => {
    const scope = build(
      makePlan(1),
      makePlan(2, { status: 'cancelled', dependencies: [1] }),
      makePlan(3, { dependencies: [2] })
    );
    expect(ids(scope.plans)).toEqual([1, 3]);
    expect(ids(scope.tips)).toEqual([3]);
    expect(scope.leftOut.map(({ plan, reason }) => [plan.id, reason])).toEqual([[2, 'cancelled']]);
  });

  test('a last plan without work does not become the tip', () => {
    const scope = build(
      makePlan(1),
      makePlan(2, { status: 'needs_review', dependencies: [1] }),
      makePlan(3, { status: 'pending', dependencies: [2] })
    );
    expect(ids(scope.tips)).toEqual([2]);
    expect(scope.leftOut.map(({ plan, reason }) => [plan.id, reason])).toEqual([
      [3, 'not implemented'],
    ]);
  });

  test('only work-complete statuses are included', () => {
    const tasks = [{ title: 'T', description: '', done: true }];
    const scope = build(
      makePlan(1, { status: 'in_progress', tasks }),
      makePlan(2, { status: 'deferred', tasks }),
      makePlan(3, { status: 'review_deferred' })
    );
    expect(ids(scope.plans)).toEqual([3]);
    expect(scope.leftOut.map(({ plan, reason }) => [plan.id, reason])).toEqual([
      [1, 'not implemented'],
      [2, 'deferred'],
    ]);
  });

  test('a nested epic is a container, and its dependencies apply to its plans', () => {
    const scope = build(
      makePlan(1),
      // tim adds the children of an epic to its dependencies.
      makePlan(2, { epic: true, dependencies: [1, 3, 4] }),
      makePlan(3, { parent: 2 }),
      makePlan(4, { parent: 2, dependencies: [3] }),
      makePlan(5, { dependencies: [2] })
    );
    expect(ids(scope.plans)).toEqual([1, 3, 4, 5]);
    expect(ids(scope.tips)).toEqual([5]);
    expect(scope.dependencies.get(3)).toEqual([1]);
    expect(scope.dependencies.get(5)).toEqual([3, 4]);
  });

  test('ignores plans outside the epic', () => {
    const scope = build(
      makePlan(1),
      makePlan(2, { parent: undefined, dependencies: [1] }),
      makePlan(3, { dependencies: [1, 2] })
    );
    expect(ids(scope.plans)).toEqual([1, 3]);
  });

  test('a cycle is an error', () => {
    expect(() =>
      build(makePlan(1, { dependencies: [2] }), makePlan(2, { dependencies: [1] }))
    ).toThrow('The child plans of epic 100 depend on each other in a cycle');
  });

  test('is null for an ordinary plan and for an epic without implemented plans', () => {
    expect(buildEpicProofScope({ ...EPIC, epic: false }, [EPIC, makePlan(1)])).toBeNull();
    expect(buildEpicProofScope(EPIC, [EPIC])).toBeNull();
    expect(buildEpicProofScope(EPIC, [EPIC, makePlan(1, { status: 'pending' })])).toBeNull();
  });
});

test('findNearestDependencies stops at the first accepted plan of each path', () => {
  const dependencies = new Map([
    [4, [3, 2]],
    [3, [1]],
    [2, [1]],
    [1, []],
  ]);
  expect([...findNearestDependencies(dependencies, 4, (id) => id !== 3)].toSorted()).toEqual([
    1, 2,
  ]);
});
