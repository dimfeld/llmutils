import { describe, expect, test } from 'vitest';

import {
  describeShepherdBotSnapshotChanges,
  getActiveMergeQueueRemoval,
  parseShepherdBotSnapshot,
  serializeShepherdBotSnapshot,
  type ShepherdBotPrSnapshot,
} from './snapshot.js';

function snapshot(overrides: Partial<ShepherdBotPrSnapshot> = {}): ShepherdBotPrSnapshot {
  return {
    state: 'open',
    draft: false,
    headSha: 'aaaaaaaaaaaa',
    mergeable: 'MERGEABLE',
    checks: 'passing',
    failingChecks: [],
    reviewDecision: 'APPROVED',
    unresolvedThreadIds: [],
    inMergeQueue: false,
    status: 'ready',
    ...overrides,
  };
}

describe('describeShepherdBotSnapshotChanges', () => {
  test('returns nothing for equal snapshots', () => {
    expect(describeShepherdBotSnapshotChanges(snapshot(), snapshot())).toEqual([]);
  });

  test('ignores mergeable changes that do not involve conflicts', () => {
    expect(
      describeShepherdBotSnapshotChanges(snapshot(), snapshot({ mergeable: 'UNKNOWN' }))
    ).toEqual([]);
  });

  test('describes each kind of change', () => {
    const previous = snapshot({ unresolvedThreadIds: ['t1', 't2'] });
    const next = snapshot({
      state: 'merged',
      draft: true,
      headSha: 'bbbbbbbbbbbb',
      mergeable: 'CONFLICTING',
      checks: 'failing',
      failingChecks: ['lint', 'test'],
      reviewDecision: 'CHANGES_REQUESTED',
      unresolvedThreadIds: ['t2', 't3', 't4'],
      inMergeQueue: true,
    });

    expect(describeShepherdBotSnapshotChanges(previous, next)).toEqual([
      'PR state changed from open to merged',
      'PR was converted to a draft',
      'New commits were pushed (head aaaaaaaa -> bbbbbbbb)',
      'Merge conflicts with the base branch appeared',
      'Checks changed from passing to failing',
      'Checks that started failing: lint, test',
      'Review decision changed from APPROVED to CHANGES_REQUESTED',
      '2 new unresolved review threads',
      '1 review thread was resolved',
      'PR entered the merge queue',
    ]);
  });

  test('reports a check that starts failing while the rollup stays failing', () => {
    expect(
      describeShepherdBotSnapshotChanges(
        snapshot({ checks: 'failing', failingChecks: ['lint'] }),
        snapshot({ checks: 'failing', failingChecks: ['lint', 'test'] })
      )
    ).toEqual(['Checks that started failing: test']);
  });

  test('reports resolved conflicts', () => {
    expect(
      describeShepherdBotSnapshotChanges(
        snapshot({ mergeable: 'CONFLICTING' }),
        snapshot({ mergeable: 'MERGEABLE' })
      )
    ).toEqual(['Merge conflicts with the base branch are gone']);
  });
});

describe('merge queue removals', () => {
  const removal = { at: '2026-10-29T11:30:00.000Z', reason: 'CI_FAILURE' };

  test('describes a new removal instead of only leaving the queue', () => {
    expect(
      describeShepherdBotSnapshotChanges(
        snapshot({ inMergeQueue: true }),
        snapshot({ mergeQueueRemoval: removal })
      )
    ).toEqual(['PR was removed from the merge queue (reason: CI_FAILURE)']);
  });

  test('describes a removal without a reason, and a snapshot stored before the field existed', () => {
    const previous = snapshot();
    delete previous.mergeQueueRemoval;
    expect(
      describeShepherdBotSnapshotChanges(
        previous,
        snapshot({ mergeQueueRemoval: { at: removal.at, reason: null } })
      )
    ).toEqual(['PR was removed from the merge queue (reason: not given)']);
  });

  test('does not report the same removal again', () => {
    expect(
      describeShepherdBotSnapshotChanges(
        snapshot({ mergeQueueRemoval: removal }),
        snapshot({ mergeQueueRemoval: removal, headSha: 'bbbbbbbbbbbb' })
      )
    ).toEqual(['New commits were pushed (head aaaaaaaa -> bbbbbbbb)']);
  });

  test('reports a second removal after the PR was queued again', () => {
    expect(
      describeShepherdBotSnapshotChanges(
        snapshot({ inMergeQueue: true }),
        snapshot({ mergeQueueRemoval: { at: '2026-10-29T13:00:00.000Z', reason: 'MANUAL' } })
      )
    ).toEqual(['PR was removed from the merge queue (reason: MANUAL)']);
  });

  test('getActiveMergeQueueRemoval returns the removal only for an open PR outside the queue', () => {
    const status = {
      state: 'open',
      merge_queue_enqueued_at: null,
      merge_queue_dequeued_at: removal.at,
      merge_queue_dequeue_reason: removal.reason,
    };
    expect(getActiveMergeQueueRemoval(status)).toEqual(removal);
    expect(getActiveMergeQueueRemoval({ ...status, state: 'merged' })).toBeNull();
    expect(
      getActiveMergeQueueRemoval({ ...status, merge_queue_enqueued_at: '2026-10-29T12:00:00.000Z' })
    ).toBeNull();
    expect(getActiveMergeQueueRemoval({ ...status, merge_queue_dequeued_at: null })).toBeNull();
  });
});

describe('parseShepherdBotSnapshot', () => {
  test('round-trips a serialized snapshot', () => {
    const value = snapshot({ failingChecks: ['test'] });
    expect(parseShepherdBotSnapshot(serializeShepherdBotSnapshot(value))).toEqual(value);
  });

  test('returns null for empty, malformed, or incomplete values', () => {
    expect(parseShepherdBotSnapshot(null)).toBeNull();
    expect(parseShepherdBotSnapshot('')).toBeNull();
    expect(parseShepherdBotSnapshot('{not json')).toBeNull();
    expect(parseShepherdBotSnapshot('{"state":"open"}')).toBeNull();
    expect(parseShepherdBotSnapshot('null')).toBeNull();
  });
});
