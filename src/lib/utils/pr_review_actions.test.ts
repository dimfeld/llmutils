import { describe, expect, test } from 'vitest';

import {
  describePrReviewActionPlan,
  planPrReviewActions,
  type PrReviewActionTarget,
} from './pr_review_actions.js';

function target(
  prNumber: number,
  overrides: Partial<PrReviewActionTarget> = {}
): PrReviewActionTarget {
  return {
    owner: 'example',
    repo: 'repo',
    prNumber,
    prUrl: `https://github.com/example/repo/pull/${prNumber}`,
    draft: false,
    canToggleDraft: false,
    hasTimReviewLabel: false,
    exclude: [],
    ...overrides,
  };
}

describe('planPrReviewActions', () => {
  test('applies the same reviewers to each PR', () => {
    const plans = planPrReviewActions([target(1), target(2)], {
      markReady: false,
      reviewers: ['alice', 'bob'],
      timReview: false,
    });

    expect(plans.map((plan) => [plan.target.prNumber, plan.reviewers])).toEqual([
      [1, ['alice', 'bob']],
      [2, ['alice', 'bob']],
    ]);
  });

  test('skips excluded reviewers per PR, ignoring case, and removes duplicates', () => {
    const plans = planPrReviewActions([target(1, { exclude: ['Alice'] }), target(2)], {
      markReady: false,
      reviewers: ['alice', 'bob', 'BOB'],
      timReview: false,
    });

    expect(plans[0].reviewers).toEqual(['bob']);
    expect(plans[1].reviewers).toEqual(['alice', 'bob']);
  });

  test('marks ready only the draft PRs that the user can change', () => {
    const plans = planPrReviewActions(
      [
        target(1, { draft: true, canToggleDraft: true }),
        target(2, { draft: false, canToggleDraft: true }),
        target(3, { draft: true, canToggleDraft: false }),
      ],
      { markReady: true, reviewers: ['alice'], timReview: false }
    );

    expect(plans.map((plan) => [plan.target.prNumber, plan.markReady])).toEqual([
      [1, true],
      [2, false],
      [3, false],
    ]);
  });

  test('does not add the tim review label to a PR that has it', () => {
    const plans = planPrReviewActions([target(1, { hasTimReviewLabel: true }), target(2)], {
      markReady: false,
      reviewers: [],
      timReview: true,
    });

    expect(plans.map((plan) => plan.target.prNumber)).toEqual([2]);
    expect(plans[0].timReview).toBe(true);
  });

  test('leaves out PRs with no actions and PRs that occur twice', () => {
    const plans = planPrReviewActions([target(1, { exclude: ['alice'] }), target(2), target(2)], {
      markReady: true,
      reviewers: ['alice'],
      timReview: false,
    });

    expect(plans.map((plan) => plan.target.prNumber)).toEqual([2]);
  });

  test('returns no plans when nothing is selected', () => {
    expect(
      planPrReviewActions([target(1, { draft: true, canToggleDraft: true })], {
        markReady: false,
        reviewers: [],
        timReview: false,
      })
    ).toEqual([]);
  });
});

describe('describePrReviewActionPlan', () => {
  test('lists the actions of a plan', () => {
    expect(
      describePrReviewActionPlan({
        target: target(1),
        markReady: true,
        reviewers: ['alice', 'bob'],
        timReview: true,
      })
    ).toBe('marked ready, requested alice, bob, requested tim review');
  });
});
