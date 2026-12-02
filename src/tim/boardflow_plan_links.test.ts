import { describe, expect, test } from 'vitest';

import {
  applyExistingClosingPullRequests,
  findBoardflowAncestorIssue,
  getBoardflowPlanIssues,
  isFinalPlanForBoardflowIssue,
  resolveBoardflowPrLinks,
  type BoardflowPrLink,
} from './boardflow_plan_links.js';
import type { PlanSchema } from './planSchema.js';

const BF12 = 'https://board.example.com/issues/BF-12';

function plan(id: number, overrides: Partial<PlanSchema> = {}): PlanSchema {
  return {
    id,
    title: `Plan ${id}`,
    goal: '',
    details: '',
    status: 'pending',
    tasks: [],
    ...overrides,
  };
}

function plans(...list: PlanSchema[]): Map<number, PlanSchema> {
  return new Map(list.map((p) => [p.id!, p]));
}

describe('getBoardflowPlanIssues', () => {
  test('keeps Boardflow issue URLs and skips threads and other trackers', () => {
    expect(
      getBoardflowPlanIssues({
        issue: [
          BF12,
          'https://board.example.com/threads/t_abc123def456',
          'https://linear.app/acme/issue/DF-1',
        ],
      })
    ).toEqual([{ identifier: 'BF-12', url: BF12 }]);
  });
});

describe('findBoardflowAncestorIssue', () => {
  test('finds the nearest linked ancestor and stops on a cycle', () => {
    const tree = plans(
      plan(1, { issue: [BF12] }),
      plan(2, { parent: 1 }),
      plan(3, { parent: 2 }),
      plan(10, { parent: 11 }),
      plan(11, { parent: 10 })
    );
    expect(findBoardflowAncestorIssue(tree.get(3)!, tree)).toEqual({
      identifier: 'BF-12',
      url: BF12,
      planId: 1,
    });
    expect(findBoardflowAncestorIssue(tree.get(1)!, tree)).toBeNull();
    expect(findBoardflowAncestorIssue(tree.get(10)!, tree)).toBeNull();
  });
});

describe('resolveBoardflowPrLinks', () => {
  test('the plan that is linked to the issue closes it', () => {
    const tree = plans(plan(1, { issue: [BF12] }));
    expect(resolveBoardflowPrLinks(tree.get(1)!, tree)).toEqual([
      { identifier: 'BF-12', url: BF12, relation: 'closing', source: 'plan' },
    ]);
  });

  test('children are related until the last one, which closes the issue', () => {
    const tree = plans(
      plan(1, { issue: [BF12], status: 'in_progress' }),
      plan(2, { parent: 1, status: 'done' }),
      plan(3, { parent: 1, status: 'in_progress' }),
      plan(4, { parent: 1, status: 'pending' })
    );
    expect(resolveBoardflowPrLinks(tree.get(3)!, tree)).toEqual([
      { identifier: 'BF-12', url: BF12, relation: 'related', source: 'ancestor' },
    ]);

    // Plan 3 got a PR. Now plan 4 is the final plan.
    tree.set(3, { ...tree.get(3)!, pullRequest: ['https://github.com/o/r/pull/3'] });
    expect(resolveBoardflowPrLinks(tree.get(4)!, tree)[0].relation).toBe('closing');
  });

  test('looks at all leaf plans under the linked ancestor, and cancelled plans do not count', () => {
    const tree = plans(
      plan(1, { issue: [BF12] }),
      plan(2, { parent: 1, epic: true }),
      plan(3, { parent: 2 }),
      plan(4, { parent: 2, status: 'cancelled' }),
      plan(5, { parent: 1 })
    );
    expect(isFinalPlanForBoardflowIssue(tree.get(5)!, 1, tree)).toBe(false);
    tree.set(3, { ...tree.get(3)!, status: 'needs_review' });
    expect(isFinalPlanForBoardflowIssue(tree.get(5)!, 1, tree)).toBe(true);
  });

  test('a plan with no linked ancestor has no links', () => {
    const tree = plans(plan(1), plan(2, { parent: 1 }));
    expect(resolveBoardflowPrLinks(tree.get(2)!, tree)).toEqual([]);
  });
});

describe('applyExistingClosingPullRequests', () => {
  const closing: BoardflowPrLink = {
    identifier: 'BF-12',
    url: BF12,
    relation: 'closing',
    source: 'ancestor',
  };

  test('becomes related when another open PR already closes the issue', () => {
    expect(
      applyExistingClosingPullRequests(
        closing,
        [{ url: 'https://github.com/o/r/pull/9', state: 'open', relation: 'closing' }],
        ['https://github.com/o/r/pull/3']
      ).relation
    ).toBe('related');
  });

  test('stays closing for its own PR, a closed PR, or a related PR', () => {
    const own = 'https://github.com/o/r/pull/3';
    expect(
      applyExistingClosingPullRequests(
        closing,
        [
          { url: own, state: 'open', relation: 'closing' },
          { url: 'https://github.com/o/r/pull/8', state: 'closed', relation: 'closing' },
          { url: 'https://github.com/o/r/pull/9', state: 'open', relation: 'related' },
        ],
        [own]
      ).relation
    ).toBe('closing');
  });

  test('does not change a link of the plan itself', () => {
    const direct: BoardflowPrLink = { ...closing, source: 'plan' };
    expect(
      applyExistingClosingPullRequests(
        direct,
        [{ url: 'https://github.com/o/r/pull/9', state: 'open', relation: 'closing' }],
        []
      )
    ).toBe(direct);
  });
});
