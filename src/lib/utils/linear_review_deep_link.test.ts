import { describe, expect, test } from 'vitest';

import { buildLinearReviewDeepLink, toLinearReviewDeepLink } from './linear_review_deep_link.js';

describe('linear_review_deep_link', () => {
  test('converts linear.review URLs to Linear deep links', () => {
    expect(toLinearReviewDeepLink('https://linear.review/acme/widgets/pull/42')).toBe(
      'linear://review/acme/widgets/pull/42'
    );
  });

  test('returns null for non-linear.review URLs', () => {
    expect(toLinearReviewDeepLink('https://github.com/acme/widgets/pull/42')).toBeNull();
    expect(toLinearReviewDeepLink(null)).toBeNull();
  });

  test('uses Boardflow URLs when enabled', () => {
    expect(
      buildLinearReviewDeepLink({
        prUrl: 'https://github.com/acme/widgets/pull/42',
        boardflow: true,
      })
    ).toBe('https://board.deviceflow.com/reviews/acme/widgets/42');
  });

  test('builds Linear deep links from GitHub PR URLs', () => {
    expect(
      buildLinearReviewDeepLink({
        prUrl: 'https://github.com/acme/widgets/pull/42',
      })
    ).toBe('linear://review/acme/widgets/pull/42');
  });
});
