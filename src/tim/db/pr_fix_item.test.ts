import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import {
  addFixturePr,
  FIXTURE_OWNER,
  FIXTURE_REPO,
  fixtureDecision,
  fixturePrUrl,
  unresolvedThread,
} from '../shepherd_bot/test_fixtures.js';
import { openDatabase } from './database.js';
import {
  formatPrFixSourceKey,
  getHeldThreadIds,
  getRecordedPrFeedback,
  getUnresolvedPrFixThreadStates,
  isPrFeedbackHandled,
  listOpenPrDecisions,
  listOpenRepoDecisions,
  listPrFixItems,
  parsePrFixSourceKey,
  storePrFixItems,
  type PrFixSource,
  type PrFixThreadState,
} from './pr_fix_item.js';
import { getPrStatusByUrl } from './pr_status.js';

const URL = fixturePrUrl(1);
const REPO = { owner: FIXTURE_OWNER, repo: FIXTURE_REPO };
const RECORDED_AT = '2026-01-01T00:00:00.000Z';

describe('pr_fix_item', () => {
  let db: Database;

  beforeEach(() => {
    db = openDatabase(':memory:');
  });

  afterEach(() => {
    db.close(false);
  });

  function setThread(
    comments: Array<{ createdAt: string; body?: string }>,
    options: { isResolved?: boolean; threadId?: string } = {}
  ): void {
    const threadId = options.threadId ?? 't1';
    addFixturePr(db, 1, {
      reviewThreads: [
        {
          ...unresolvedThread(threadId),
          isResolved: options.isResolved ?? false,
          comments: comments.map(({ createdAt, body }, index) => ({
            commentId: `${threadId}-c${index}`,
            author: 'reviewer',
            body: body ?? 'Please rename this.',
            createdAt,
          })),
        },
      ],
    });
  }

  function threadState(): PrFixThreadState {
    const detail = getPrStatusByUrl(db, URL, { includeReviewThreads: true })!;
    return getUnresolvedPrFixThreadStates(db, detail)[0];
  }

  test.each<[PrFixSource, string]>([
    [{ kind: 'thread', threadId: 'PRRT_a' }, 'thread:PRRT_a'],
    [{ kind: 'comment', databaseId: 42 }, 'comment:42'],
    [
      { kind: 'review', author: 'reviewer[bot]', submittedAt: '2026-01-01T10:00:00Z' },
      'review:reviewer[bot]:2026-01-01T10:00:00Z',
    ],
  ])('formats and parses the source key of %j', (source, key) => {
    expect(formatPrFixSourceKey(source)).toBe(key);
    expect(parsePrFixSourceKey(key)).toEqual(source);
  });

  test('rejects keys of unknown forms', () => {
    for (const key of ['', 'thread:', 'comment:abc', 'review:author', 'other:1']) {
      expect(parsePrFixSourceKey(key)).toBeNull();
    }
  });

  test('replaces the items of a source, and keeps the items of other sources', () => {
    storePrFixItems(db, `${URL}/files`, [
      fixtureDecision('t1'),
      fixtureDecision('t1', { itemNumber: 2, title: 'Second' }),
      fixtureDecision('t2'),
    ]);
    storePrFixItems(db, URL, [fixtureDecision('t1', { title: 'New' })]);

    expect(listPrFixItems(db, URL).map((i) => [i.source_key, i.item_number, i.title])).toEqual([
      ['thread:t2', 1, 'Choose a name'],
      ['thread:t1', 1, 'New'],
    ]);
  });

  test('updates only the same item with updateItems', () => {
    storePrFixItems(db, URL, [fixtureDecision('t1'), fixtureDecision('t1', { itemNumber: 2 })]);
    const [before] = listPrFixItems(db, URL);
    storePrFixItems(db, URL, [fixtureDecision('t1', { outcome: 'fixed', action: 'Renamed' })], {
      updateItems: true,
    });
    const items = listPrFixItems(db, URL);
    expect(items.map((i) => [i.item_number, i.outcome, i.action])).toEqual([
      [1, 'fixed', 'Renamed'],
      [2, 'needs_decision', null],
    ]);
    expect(items[0].id).toBe(before.id);
    expect(items[0].options).toEqual(['A: Rename it', 'B: Keep it']);
  });

  test('a decision on a thread is open only while the thread is unresolved', () => {
    storePrFixItems(db, URL, [
      fixtureDecision('t1'),
      fixtureDecision('t1', { itemNumber: 2, outcome: 'fixed' }),
      fixtureDecision('gone'),
    ]);
    setThread([{ createdAt: RECORDED_AT }]);
    expect(listOpenPrDecisions(db, URL).map((i) => [i.source_key, i.item_number])).toEqual([
      ['thread:t1', 1],
    ]);

    setThread([{ createdAt: RECORDED_AT }], { isResolved: true });
    expect(listOpenPrDecisions(db, URL)).toEqual([]);
    setThread([{ createdAt: RECORDED_AT }]);
    expect(listOpenPrDecisions(db, URL)).toHaveLength(1);
  });

  test('a decision without a thread is open until it gets a final outcome', () => {
    addFixturePr(db, 1);
    const item = { ...fixtureDecision(''), sourceKey: 'comment:42' };
    storePrFixItems(db, URL, [item]);
    expect(listOpenPrDecisions(db, URL)).toHaveLength(1);
    storePrFixItems(db, URL, [{ ...item, outcome: 'declined', action: 'Not now' }], {
      updateItems: true,
    });
    expect(listOpenPrDecisions(db, URL)).toEqual([]);
  });

  test('finds the open decisions of one repository', () => {
    addFixturePr(db, 1);
    addFixturePr(db, 2);
    const item = { ...fixtureDecision(''), sourceKey: 'comment:42' };
    const declined = { ...item, itemNumber: 3, outcome: 'declined' as const, action: 'No' };
    storePrFixItems(db, URL, [item, { ...item, itemNumber: 2 }, declined]);
    storePrFixItems(db, fixturePrUrl(2), [item]);

    const find = (repo: typeof REPO): string[] =>
      listOpenRepoDecisions(db, repo).map(
        ({ item: i }) => `${i.pr_url.split('/').at(-1)}#${i.item_number}`
      );
    expect(find(REPO)).toEqual(['1#1', '1#2', '2#1']);
    expect(find({ ...REPO, repo: 'other' })).toEqual([]);
  });

  describe('held threads', () => {
    test('a thread with an open decision is held until a person adds a comment', () => {
      setThread([{ createdAt: RECORDED_AT }]);
      expect(threadState()).toEqual({ threadId: 't1', held: false, newCommentAt: null });

      storePrFixItems(db, URL, [fixtureDecision('t1', { sourceUpdatedAt: RECORDED_AT })]);
      expect(threadState().held).toBe(true);

      // The reply that has the options is not new feedback.
      const reply = { createdAt: '2026-01-02T00:00:00.000Z', body: 'AI Response: options' };
      setThread([{ createdAt: RECORDED_AT }, reply]);
      expect(threadState()).toEqual({ threadId: 't1', held: true, newCommentAt: null });

      const answer = '2026-01-03T00:00:00.000Z';
      setThread([{ createdAt: RECORDED_AT }, reply, { createdAt: answer }]);
      expect(threadState()).toEqual({ threadId: 't1', held: false, newCommentAt: answer });
    });

    test('a thread with only final outcomes is not held', () => {
      setThread([{ createdAt: RECORDED_AT }]);
      storePrFixItems(db, URL, [fixtureDecision('t1', { outcome: 'fixed' })]);
      expect(threadState().held).toBe(false);
    });

    test('a thread that duplicates an open decision is held until the decision is made', () => {
      setThread([{ createdAt: RECORDED_AT }]);
      const first = { ...fixtureDecision(''), sourceKey: 'comment:42' };
      storePrFixItems(db, URL, [
        first,
        fixtureDecision('t1', { outcome: 'duplicate', duplicateOf: 'comment:42#1' }),
      ]);
      const detail = getPrStatusByUrl(db, URL, { includeReviewThreads: true })!;
      expect(getHeldThreadIds(db, detail)).toEqual(new Set(['t1']));

      storePrFixItems(db, URL, [{ ...first, outcome: 'declined' }], { updateItems: true });
      expect(getHeldThreadIds(db, detail)).toEqual(new Set());
    });
  });

  test('feedback without a thread is handled until it is edited', () => {
    addFixturePr(db, 1);
    const item = {
      ...fixtureDecision('', { sourceUpdatedAt: '2026-01-01T10:00:00Z' }),
      sourceKey: 'comment:42',
    };
    storePrFixItems(db, URL, [item, { ...item, itemNumber: 2, outcome: 'fixed' }]);
    const recorded = getRecordedPrFeedback(db, URL).get('comment:42');
    expect(recorded).toEqual({ sourceUpdatedAt: '2026-01-01T10:00:00Z', hasOpenDecision: true });
    expect(isPrFeedbackHandled(recorded, '2026-01-01T10:00:00.000Z')).toBe(true);
    expect(isPrFeedbackHandled(recorded, '2026-01-01T10:00:01Z')).toBe(false);
    expect(isPrFeedbackHandled(undefined, '2026-01-01T10:00:00Z')).toBe(false);
  });
});
