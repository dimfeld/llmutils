import { describe, expect, test } from 'vitest';

import { parseBoardflowReviewRequest } from './review_request.js';

const pull_request = {
  repository: 'acme/app',
  number: 42,
  title: 'Fix login',
  url: 'https://github.com/Acme/App/pull/42',
};

describe('parseBoardflowReviewRequest', () => {
  test('reads the pull request and the person who asked', () => {
    expect(
      parseBoardflowReviewRequest({
        type: 'review.requested',
        payload: { pull_request, reviewer: 'bob', team: null, requested_by: 'alice' },
      })
    ).toEqual({
      repository: 'acme/app',
      number: 42,
      title: 'Fix login',
      githubUrl: 'https://github.com/Acme/App/pull/42',
      requestedBy: 'alice',
    });
  });

  test.each([
    ['another event', 'message.created', { pull_request }],
    ['no pull request', 'review.requested', {}],
    [
      'a bad repository',
      'review.requested',
      { pull_request: { ...pull_request, repository: 'x' } },
    ],
    ['a bad number', 'review.requested', { pull_request: { ...pull_request, number: '42' } }],
    [
      'an unsafe URL',
      'review.requested',
      { pull_request: { ...pull_request, url: 'javascript:x' } },
    ],
  ])('returns null for %s', (_name, type, payload) => {
    expect(parseBoardflowReviewRequest({ type, payload })).toBeNull();
  });
});
