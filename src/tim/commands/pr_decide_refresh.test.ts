import { afterAll, afterEach, describe, expect, test, vi } from 'vitest';
import { openDatabase } from '../db/database.js';
import { storePrFixItems, listOpenPrDecisions } from '../db/pr_fix_item.js';
import { getPrStatusByUrl } from '../db/pr_status.js';
import {
  addFixturePr,
  fixtureDecision,
  fixturePrUrl,
  unresolvedThread,
} from '../shepherd_bot/test_fixtures.js';
import { refreshDecisionStatuses, refreshDecisionThreads } from './pr_decide_refresh.js';

const mocks = vi.hoisted(() => ({ graphql: vi.fn() }));
vi.mock('../../common/github/octokit.js', () => ({
  getOctokit: () => ({ graphql: mocks.graphql }),
}));

describe('decision refresh', () => {
  const db = openDatabase(':memory:');
  afterEach(() => {
    mocks.graphql.mockReset();
    db.prepare('DELETE FROM pr_status').run();
  });
  afterAll(() => db.close(false));

  test('batches minimal status and preserves checks and full refresh time', async () => {
    addFixturePr(db, 1);
    addFixturePr(db, 2);
    const status = {
      title: 'Updated',
      state: 'OPEN',
      isDraft: false,
      headRefOid: 'new',
      baseRefOid: 'base',
      headRefName: 'feature',
      baseRefName: 'main',
      updatedAt: '2026-12-01T00:00:00Z',
    };
    mocks.graphql.mockResolvedValue({ p0: { pullRequest: status }, p1: { pullRequest: status } });
    await refreshDecisionStatuses(
      db,
      [1, 2].map((number) => ({
        url: fixturePrUrl(number),
        owner: 'example',
        repo: 'repo',
        number,
      }))
    );
    expect(mocks.graphql).toHaveBeenCalledTimes(1);
    const query = mocks.graphql.mock.calls[0][0] as string;
    expect(query).not.toContain('reviewThreads');
    expect(query).not.toContain('comments');
    const detail = getPrStatusByUrl(db, fixturePrUrl(1))!;
    expect(detail.status.head_sha).toBe('new');
    expect(detail.status.last_fetched_at).toBe('2026-01-01T00:00:00.000Z');
    expect(detail.checks).toHaveLength(1);
  });

  test('refreshes resolved decision and duplicate threads together, and keeps unrelated threads', async () => {
    addFixturePr(db, 1, {
      reviewThreads: [{ ...unresolvedThread('t1'), isResolved: true }, unresolvedThread('other')],
    });
    storePrFixItems(db, fixturePrUrl(1), [
      fixtureDecision('t1'),
      fixtureDecision('t2', { outcome: 'duplicate', duplicateOf: 'thread:t1#1' }),
    ]);
    const node = (id: string) => ({
      id,
      isResolved: false,
      isOutdated: false,
      line: 10,
      originalLine: null,
      originalStartLine: null,
      startLine: null,
      path: 'src/index.ts',
      diffSide: null,
      startDiffSide: null,
      subjectType: 'LINE',
      comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
    });
    mocks.graphql.mockResolvedValue({ t0: node('t1'), t1: node('t2') });
    expect(await refreshDecisionThreads(db, [fixturePrUrl(1)])).toBe(2);
    expect(mocks.graphql).toHaveBeenCalledTimes(1);
    expect(listOpenPrDecisions(db, fixturePrUrl(1))).toHaveLength(1);
    expect(
      getPrStatusByUrl(db, fixturePrUrl(1), { includeReviewThreads: true })?.reviewThreads
    ).toHaveLength(3);
  });
  test('keeps cached threads when GitHub returns a missing thread', async () => {
    addFixturePr(db, 1, { reviewThreads: [unresolvedThread('t1')] });
    storePrFixItems(db, fixturePrUrl(1), [fixtureDecision('t1')]);
    mocks.graphql.mockResolvedValue({ t0: null });
    await expect(refreshDecisionThreads(db, [fixturePrUrl(1)])).rejects.toThrow(
      'Review thread t1 not found'
    );
    expect(listOpenPrDecisions(db, fixturePrUrl(1))).toHaveLength(1);
  });
});
