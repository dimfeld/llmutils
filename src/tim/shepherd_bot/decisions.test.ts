import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { openDatabase } from '../db/database.js';
import { storePrFixItems } from '../db/pr_fix_item.js';
import { countDecisions, loadDecisionPath, loadOpenStackDecisions } from './decisions.js';
import {
  addFixturePr,
  FIXTURE_OWNER,
  FIXTURE_REPO,
  fixtureDecision,
  fixturePrUrl,
  unresolvedThread,
} from './test_fixtures.js';

describe('stack decisions', () => {
  let db: Database;

  beforeEach(() => {
    db = openDatabase(':memory:');
  });

  afterEach(() => {
    db.close(false);
  });

  /** PR 1 is the root. PRs 2 and 4 are stacked on it, and PR 3 is stacked on PR 2. */
  function addStack(): void {
    const bases: Record<number, string> = {
      1: 'main',
      2: 'feature-1',
      3: 'feature-2',
      4: 'feature-1',
    };
    for (const [prNumber, base] of Object.entries(bases)) {
      addFixturePr(db, Number(prNumber), {
        base,
        reviewThreads: [unresolvedThread(`t${prNumber}`), unresolvedThread(`t${prNumber}b`)],
      });
    }
  }

  function addDecision(feedbackPr: number, fixBranch: string, threadId = `t${feedbackPr}`): void {
    storePrFixItems(db, fixturePrUrl(feedbackPr), [fixtureDecision(threadId, { fixBranch })]);
  }

  /** `<fix PR>:<source keys>` for each PR on the path that has decisions. */
  function pathOf(prNumber: number): string[] {
    return loadDecisionPath(db, { owner: FIXTURE_OWNER, repo: FIXTURE_REPO, prNumber })
      .filter((entry) => entry.decisions.length > 0)
      .map(
        (entry) =>
          `${entry.pr.status.pr_number}:${entry.decisions.map(({ item }) => item.source_key).join(',')}`
      );
  }

  test('a PR gets its own decisions and those of the PRs below it', () => {
    addStack();
    for (const prNumber of [1, 2, 3, 4]) {
      addDecision(prNumber, `feature-${prNumber}`);
    }
    expect(pathOf(1)).toEqual(['1:thread:t1']);
    expect(pathOf(2)).toEqual(['1:thread:t1', '2:thread:t2']);
    expect(pathOf(3)).toEqual(['1:thread:t1', '2:thread:t2', '3:thread:t3']);
    // PR 4 is on a different branch of the stack than PRs 2 and 3.
    expect(pathOf(4)).toEqual(['1:thread:t1', '4:thread:t4']);
  });

  test('puts a decision under the PR that gets the change, not the PR with the feedback', () => {
    addStack();
    addDecision(3, 'feature-1');
    expect(pathOf(1)).toEqual(['1:thread:t3']);
    expect(pathOf(3)).toEqual(['1:thread:t3']);

    storePrFixItems(db, fixturePrUrl(3), []);
    addDecision(1, 'feature-3', 't1');
    expect(pathOf(1)).toEqual(['1:thread:t3']);
    expect(pathOf(3)).toEqual(['1:thread:t3', '3:thread:t1']);
  });

  test('uses the feedback PR when the fix branch has no open PR', () => {
    addStack();
    addDecision(2, 'feature-1');
    addFixturePr(db, 1, { base: 'main', state: 'merged' });
    expect(pathOf(2)).toEqual(['2:thread:t2']);
    expect(pathOf(1)).toEqual([]);
  });

  test('a decision is in only one stack when a stack is split', () => {
    addStack();
    addDecision(3, 'feature-1');
    addFixturePr(db, 3, { base: 'main', reviewThreads: [unresolvedThread('t3')] });
    const stacks = loadOpenStackDecisions(db, FIXTURE_OWNER, FIXTURE_REPO);
    expect(stacks.map(countDecisions)).toEqual([1]);
    expect(pathOf(1)).toEqual(['1:thread:t3']);
    expect(pathOf(3)).toEqual([]);
  });

  test('keeps the unresolved duplicate sources with their decision', () => {
    addStack();
    const duplicate = (threadId: string): ReturnType<typeof fixtureDecision> =>
      fixtureDecision(threadId, { outcome: 'duplicate', duplicateOf: 'thread:t1#1' });
    storePrFixItems(db, fixturePrUrl(1), [
      fixtureDecision('t1'),
      duplicate('t1b'),
      { ...duplicate(''), sourceKey: 'comment:5' },
      duplicate('gone'),
    ]);
    const [entry] = loadDecisionPath(db, {
      owner: FIXTURE_OWNER,
      repo: FIXTURE_REPO,
      prNumber: 1,
    });
    expect(entry.decisions).toHaveLength(1);
    expect(entry.decisions[0].duplicates.map((item) => item.source_key)).toEqual([
      'thread:t1b',
      'comment:5',
    ]);
  });

  test('gives no stacks when there are no open decisions', () => {
    addStack();
    storePrFixItems(db, fixturePrUrl(1), [
      fixtureDecision('t1', { outcome: 'declined', action: 'No' }),
    ]);
    expect(loadOpenStackDecisions(db, FIXTURE_OWNER, FIXTURE_REPO)).toEqual([]);
    expect(pathOf(1)).toEqual([]);
  });
});
