import { describe, expect, test } from 'vitest';

import type { BoardflowInboxThreadView } from '$lib/remote/boardflow_inbox.remote.js';
import {
  getBoardflowSnoozeOptions,
  groupBoardflowInboxThread,
  stableBoardflowInboxGroup,
} from './boardflow_inbox_view.js';

type GroupInput = Parameters<typeof groupBoardflowInboxThread>[0];
type PullRequest = NonNullable<BoardflowInboxThreadView['pullRequest']>;

function makeInput(overrides: Partial<GroupInput> = {}): GroupInput {
  return {
    kind: 'conversation',
    needsReply: null,
    prepUnseen: false,
    pullRequest: null,
    ...overrides,
  };
}

function makeReview(status: Partial<NonNullable<PullRequest['status']>> | null): GroupInput {
  return makeInput({
    kind: 'review',
    pullRequest: {
      repository: 'acme/app',
      number: 42,
      githubUrl: 'https://github.com/acme/app/pull/42',
      href: null,
      status: status && {
        state: 'open',
        draft: false,
        checkRollupState: null,
        hasConflicts: false,
        reviewDecision: null,
        approvedBy: [],
        onlyReviewer: false,
        currentUserReview: 'requested',
        pushedAfterReview: false,
        ...status,
      },
    },
  });
}

describe('groupBoardflowInboxThread', () => {
  test('puts threads that need the user first, and the others in updates', () => {
    expect(groupBoardflowInboxThread(makeInput())).toBe('action');
    expect(groupBoardflowInboxThread(makeInput({ needsReply: true }))).toBe('action');
    expect(groupBoardflowInboxThread(makeInput({ needsReply: false }))).toBe('update');
    expect(groupBoardflowInboxThread(makeInput({ needsReply: false, prepUnseen: true }))).toBe(
      'action'
    );
    expect(groupBoardflowInboxThread(makeInput({ kind: 'issue' }))).toBe('issue');
    expect(groupBoardflowInboxThread(makeInput({ kind: 'update' }))).toBe('update');
  });

  test('a review request is an update after the review or the merge', () => {
    expect(groupBoardflowInboxThread(makeReview(null))).toBe('action');
    expect(groupBoardflowInboxThread(makeReview({}))).toBe('action');
    // For example when only a team was asked.
    expect(groupBoardflowInboxThread(makeReview({ currentUserReview: null }))).toBe('action');
    expect(groupBoardflowInboxThread(makeReview({ approvedBy: ['bob'] }))).toBe('action');
    expect(groupBoardflowInboxThread(makeReview({ currentUserReview: 'approved' }))).toBe('update');
    expect(groupBoardflowInboxThread(makeReview({ state: 'merged' }))).toBe('update');
  });

  test('a conversation can move up but not down during a visit', () => {
    const noReply = makeInput({ needsReply: false });
    expect(stableBoardflowInboxGroup(noReply, undefined)).toBe('update');
    expect(stableBoardflowInboxGroup(noReply, 'action')).toBe('action');
    expect(stableBoardflowInboxGroup(makeInput(), 'update')).toBe('action');
    expect(stableBoardflowInboxGroup(makeReview({ state: 'merged' }), 'action')).toBe('update');
  });
});

describe('getBoardflowSnoozeOptions', () => {
  const until = (now: Date, label: string): Date =>
    getBoardflowSnoozeOptions(now).find((option) => option.label === label)!.until;

  test('uses the local morning, also over the end of a month', () => {
    const thursday = new Date(2026, 11, 31, 22, 30);
    expect(until(thursday, '1 hour')).toEqual(new Date(2026, 11, 31, 23, 30));
    expect(until(thursday, 'Tomorrow morning')).toEqual(new Date(2027, 0, 1, 9));
    expect(until(thursday, 'Next Monday')).toEqual(new Date(2027, 0, 4, 9));
  });

  test('next Monday is never today', () => {
    expect(until(new Date(2026, 11, 14, 8), 'Next Monday')).toEqual(new Date(2026, 11, 21, 9));
    expect(until(new Date(2026, 11, 13, 8), 'Next Monday')).toEqual(new Date(2026, 11, 14, 9));
  });
});
