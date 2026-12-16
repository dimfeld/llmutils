import { describe, expect, test } from 'vitest';

import { openDatabase } from '../../tim/db/database.js';
import {
  getPrStatusByUrl,
  upsertPrStatus,
  type PrStatusDetail,
  type UpsertPrStatusInput,
} from '../../tim/db/pr_status.js';
import { getBoardflowPullRequestStatus } from './pull_request_status.js';

const PR_URL = 'https://github.com/acme/app/pull/42';

function makeDetail(overrides: Partial<UpsertPrStatusInput> = {}): PrStatusDetail {
  const db = openDatabase(':memory:');
  upsertPrStatus(db, {
    prUrl: PR_URL,
    owner: 'acme',
    repo: 'app',
    prNumber: 42,
    author: 'alice',
    title: 'Fix login',
    state: 'open',
    draft: false,
    requestedReviewers: ['Me'],
    lastFetchedAt: '2026-12-01T10:00:00.000Z',
    ...overrides,
  });
  return getPrStatusByUrl(db, PR_URL)!;
}

const review = (author: string, state: string, submittedAt = '2026-12-01T09:00:00Z') => ({
  author,
  state,
  submittedAt,
});

describe('getBoardflowPullRequestStatus', () => {
  test('marks the only human reviewer, and ignores bots', () => {
    const detail = makeDetail({
      requestedReviewers: ['Me', 'Copilot'],
      reviewDecision: 'APPROVED',
      reviews: [review('review-app[bot]', 'APPROVED'), review('alice', 'COMMENTED')],
    });
    expect(getBoardflowPullRequestStatus(detail, 'me')).toMatchObject({
      state: 'open',
      onlyReviewer: true,
      approvedBy: [],
      reviewDecision: null,
      currentUserReview: 'requested',
    });
  });

  test('shows who else approved', () => {
    const detail = makeDetail({
      reviewDecision: 'APPROVED',
      reviews: [review('Bob', 'APPROVED'), review('carol', 'COMMENTED')],
    });
    expect(getBoardflowPullRequestStatus(detail, 'me')).toMatchObject({
      onlyReviewer: false,
      approvedBy: ['Bob'],
      reviewDecision: 'APPROVED',
      currentUserReview: 'requested',
    });
  });

  test('shows the review of the user and commits that came after it', () => {
    const detail = makeDetail({
      requestedReviewers: [],
      latestCommitPushedAt: '2026-12-01T12:00:00Z',
      mergeable: 'CONFLICTING',
      reviews: [review('me', 'APPROVED', '2026-12-01T09:00:00Z')],
    });
    expect(getBoardflowPullRequestStatus(detail, 'me')).toMatchObject({
      currentUserReview: 'approved',
      approvedBy: [],
      pushedAfterReview: true,
      hasConflicts: true,
    });
  });

  test('shows requested changes', () => {
    const detail = makeDetail({ reviews: [review('bob', 'CHANGES_REQUESTED')] });
    expect(getBoardflowPullRequestStatus(detail, 'me').reviewDecision).toBe('CHANGES_REQUESTED');
  });

  test('works without a GitHub user name', () => {
    expect(getBoardflowPullRequestStatus(makeDetail({ state: 'merged' }), null)).toMatchObject({
      state: 'merged',
      onlyReviewer: false,
      currentUserReview: null,
    });
  });
});
