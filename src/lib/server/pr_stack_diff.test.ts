import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { Database } from 'bun:sqlite';

import { openDatabase } from '$tim/db/database.js';
import { addFixturePr, fixturePrUrl } from '$tim/shepherd_bot/test_fixtures.js';
import { getStackDiffPrs } from './pr_stack_diff.js';

describe('getStackDiffPrs', () => {
  let db: Database;

  beforeEach(() => {
    db = openDatabase(':memory:');
  });

  afterEach(() => {
    db.close(false);
  });

  const numbers = (prs: ReturnType<typeof getStackDiffPrs>): number[] | undefined =>
    prs?.map((pr) => pr.prNumber);

  test('returns the linear stack, bottom first, from a PR in the middle', () => {
    addFixturePr(db, 1, { head: 'a' });
    addFixturePr(db, 2, { head: 'b', base: 'a' });
    addFixturePr(db, 3, { head: 'c', base: 'b' });

    const prs = getStackDiffPrs(db, fixturePrUrl(2));
    expect(numbers(prs)).toEqual([1, 2, 3]);
    expect(prs?.[2]).toEqual({
      prUrl: fixturePrUrl(3),
      prNumber: 3,
      title: 'PR 3',
      headSha: 'sha-3',
    });
  });

  test('returns only the PR when it is not in a stack', () => {
    addFixturePr(db, 1, { head: 'a' });
    addFixturePr(db, 5, { head: 'e' });
    expect(numbers(getStackDiffPrs(db, fixturePrUrl(5)))).toEqual([5]);
  });

  test('returns only the PR when it is not open', () => {
    addFixturePr(db, 1, { head: 'a' });
    addFixturePr(db, 2, { head: 'b', base: 'a', state: 'closed' });
    expect(numbers(getStackDiffPrs(db, fixturePrUrl(2)))).toEqual([2]);
  });

  test('returns null when the PR is not cached', () => {
    expect(getStackDiffPrs(db, fixturePrUrl(9))).toBeNull();
  });
});
