import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { Database } from 'bun:sqlite';

import { collectFindings, type CorrectFinding } from '../correct/findings.js';
import {
  finishCorrectRun,
  getActiveCorrectRun,
  getCorrectRun,
  listCorrectFindings,
  setCorrectFindingLabel,
  startCorrectRun,
  upsertCorrectFindings,
  type StoredCorrectFinding,
} from './correct.js';
import { openDatabase } from './database.js';
import { cleanOrphanedPrStatus, upsertPrStatus } from './pr_status.js';
import { getOrCreateProject } from './project.js';

const PR_URL = 'https://github.com/owner/repo/pull/1';

function finding(overrides: Partial<CorrectFinding> = {}): CorrectFinding {
  return {
    key: 'thread:T1',
    source: 'thread',
    mergedKeys: [],
    occurrenceKey: PR_URL,
    prUrl: PR_URL,
    prNumber: 1,
    prAuthor: 'dimfeld',
    baseBranch: 'main',
    headBranch: 'feature',
    planUuid: null,
    url: `${PR_URL}#discussion_r1`,
    path: 'src/a.ts',
    line: '10',
    reviewer: 'alice',
    origin: 'human',
    originLocked: false,
    severity: 'major',
    category: 'bug',
    text: 'The check is missing.',
    diffHunk: '@@',
    replies: [{ author: 'dimfeld', body: 'We keep it.', createdAt: '2026-12-01T11:00:00Z' }],
    reviewedSha: 'sha1',
    fixSha: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    outcome: 'declined',
    outcomeReason: 'We keep it.',
    outcomeSource: 'rule',
    outcomeLocked: false,
    ...overrides,
  };
}

describe('correct DB', () => {
  let db: Database;
  let projectId: number;

  beforeEach(() => {
    db = openDatabase(':memory:');
    projectId = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' }).id;
  });

  afterEach(() => {
    db.close(false);
  });

  function label(stored: StoredCorrectFinding): boolean {
    return setCorrectFindingLabel(db, {
      findingId: stored.id,
      contentHash: stored.contentHash,
      label: 'A check is missing',
      isFinding: true,
      outcome: { value: 'incorrect', reason: 'Not a defect' },
      origin: 'agent',
    });
  }

  test('allows only one running run per project', () => {
    const since = new Date('2026-11-01T00:00:00Z');
    const runId = startCorrectRun(db, { projectId, reason: 'manual', since })!;
    expect(startCorrectRun(db, { projectId, reason: 'manual', since })).toBeNull();
    const otherProjectId = getOrCreateProject(db, 'github.com__owner__other', {
      origin: 'created',
    }).id;
    expect(
      startCorrectRun(db, { projectId: otherProjectId, reason: 'manual', since })
    ).not.toBeNull();

    expect(getActiveCorrectRun(db, projectId)?.id).toBe(runId);
    expect(
      finishCorrectRun(db, runId, 'completed', { report: '# Report', reportData: { classes: [] } })
    ).toBe(true);
    expect(finishCorrectRun(db, runId, 'failed', { error: 'late' })).toBe(false);
    expect(getCorrectRun(db, runId)).toMatchObject({
      status: 'completed',
      since: '2026-11-01T00:00:00.000Z',
      report: '# Report',
      report_data: '{"classes":[]}',
      error: null,
    });
    expect(startCorrectRun(db, { projectId, reason: 'interval', since })).not.toBeNull();
  });

  test('stores all fields of a finding, with one row for each key', () => {
    expect(upsertCorrectFindings(db, projectId, [finding()])).toEqual({
      added: 1,
      changed: 0,
      unchanged: 0,
    });
    const moved = finding({ line: '12', baseBranch: 'other' });
    expect(upsertCorrectFindings(db, projectId, [moved])).toEqual({
      added: 0,
      changed: 0,
      unchanged: 1,
    });
    const stored = listCorrectFindings(db, projectId);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ ...moved, label: null, isFinding: null });
  });

  test('keeps the model results when the content is equal, and clears them when it changes', () => {
    upsertCorrectFindings(db, projectId, [finding()]);
    const [before] = listCorrectFindings(db, projectId);
    expect(label(before)).toBe(true);

    upsertCorrectFindings(db, projectId, [finding({ line: '12' })]);
    expect(listCorrectFindings(db, projectId)[0]).toMatchObject({
      line: '12',
      label: 'A check is missing',
      isFinding: true,
      origin: 'agent',
      outcome: 'incorrect',
      outcomeReason: 'Not a defect',
      outcomeSource: 'model',
    });

    const replies = [...finding().replies, { author: 'alice', body: 'OK', createdAt: null }];
    expect(upsertCorrectFindings(db, projectId, [finding({ replies })]).changed).toBe(1);
    expect(listCorrectFindings(db, projectId)[0]).toMatchObject({
      id: before.id,
      label: null,
      isFinding: null,
      origin: 'human',
      outcome: 'declined',
      outcomeSource: 'rule',
    });
    // The model saw the old content.
    expect(label(before)).toBe(false);
  });

  test('the model cannot replace a firm outcome or origin', () => {
    upsertCorrectFindings(db, projectId, [
      finding({ outcome: 'fixed', outcomeReason: null, outcomeLocked: true, originLocked: true }),
    ]);
    expect(label(listCorrectFindings(db, projectId)[0])).toBe(true);
    expect(listCorrectFindings(db, projectId)[0]).toMatchObject({
      label: 'A check is missing',
      origin: 'human',
      outcome: 'fixed',
      outcomeReason: null,
      outcomeSource: 'rule',
    });
  });

  test('a defect keeps one row when its source changes', () => {
    const issue = finding({
      key: 'issue:5',
      source: 'issue',
      createdAt: '2026-11-30T00:00:00.000Z',
    });
    upsertCorrectFindings(db, projectId, [issue]);
    const [{ id }] = listCorrectFindings(db, projectId);

    // The issue was posted as a thread.
    upsertCorrectFindings(db, projectId, [finding({ mergedKeys: ['issue:5'] })]);
    expect(listCorrectFindings(db, projectId)).toMatchObject([
      { id, key: 'thread:T1', mergedKeys: ['issue:5'], createdAt: '2026-11-30T00:00:00.000Z' },
    ]);

    // The thread is no longer in the PR cache, but the issue is.
    expect(upsertCorrectFindings(db, projectId, [issue]).unchanged).toBe(1);
    expect(listCorrectFindings(db, projectId)).toMatchObject([{ id, key: 'thread:T1' }]);
  });

  describe('when two findings have the same merged key', () => {
    const planFinding = finding({ key: 'plan:p:1', source: 'plan' });
    const first = finding({ key: 'thread:A', mergedKeys: ['plan:p:1'] });
    const second = finding({ key: 'thread:B', mergedKeys: ['plan:p:1'] });

    test('the first new finding takes the stored row, and the second gets its own', () => {
      upsertCorrectFindings(db, projectId, [planFinding]);
      const [{ id }] = listCorrectFindings(db, projectId);

      // Only the key and the source differ, so the content of the stored row is equal.
      expect(upsertCorrectFindings(db, projectId, [first, second])).toEqual({
        added: 1,
        changed: 0,
        unchanged: 1,
      });
      const stored = listCorrectFindings(db, projectId);
      expect(stored.map((row) => row.key)).toEqual(['thread:A', 'thread:B']);
      expect(stored[0].id).toBe(id);
    });

    test('a new finding is stored after a stored finding supersedes the row', () => {
      upsertCorrectFindings(db, projectId, [finding({ key: 'thread:A' }), planFinding]);
      const [{ id }] = listCorrectFindings(db, projectId);

      expect(upsertCorrectFindings(db, projectId, [first, second])).toEqual({
        added: 1,
        changed: 0,
        unchanged: 1,
      });
      const stored = listCorrectFindings(db, projectId);
      expect(stored.map((row) => row.key)).toEqual(['thread:A', 'thread:B']);
      expect(stored[0].id).toBe(id);
    });

    test('a finding does not take the row of another collected finding', () => {
      upsertCorrectFindings(db, projectId, [planFinding]);
      const [{ id }] = listCorrectFindings(db, projectId);

      expect(upsertCorrectFindings(db, projectId, [first, planFinding])).toEqual({
        added: 1,
        changed: 0,
        unchanged: 1,
      });
      expect(listCorrectFindings(db, projectId).map((row) => [row.key, row.id])).toEqual([
        ['plan:p:1', id],
        ['thread:A', expect.any(Number)],
      ]);
    });
  });

  test('keeps the findings after the cleanup deletes their PR', () => {
    upsertPrStatus(db, {
      prUrl: PR_URL,
      owner: 'owner',
      repo: 'repo',
      prNumber: 1,
      author: 'dimfeld',
      state: 'merged',
      mergedAt: '2026-11-02T00:00:00Z',
      draft: false,
      lastFetchedAt: '2026-11-02T00:00:00Z',
      reviewThreads: [
        {
          threadId: 'T1',
          path: 'src/a.ts',
          isResolved: true,
          isOutdated: false,
          comments: [
            {
              commentId: 'c1',
              databaseId: 1,
              author: 'alice',
              body: 'Bad.',
              createdAt: '2026-11-01T00:00:00Z',
            },
          ],
        },
      ],
    });
    const collect = (): CorrectFinding[] =>
      collectFindings(db, projectId, { since: new Date('2026-10-01'), authors: ['dimfeld'] });
    upsertCorrectFindings(db, projectId, collect());

    expect(cleanOrphanedPrStatus(db, { now: new Date('2026-12-01') })).toBe(1);
    expect(collect()).toEqual([]);
    expect(listCorrectFindings(db, projectId)).toMatchObject([{ key: 'thread:T1', text: 'Bad.' }]);
  });

  test('a finding is in at most one class', () => {
    upsertCorrectFindings(db, projectId, [finding()]);
    const [{ id }] = listCorrectFindings(db, projectId);
    const addClass = (title: string): number =>
      Number(
        db
          .prepare('INSERT INTO correct_class (project_id, title) VALUES (?, ?)')
          .run(projectId, title).lastInsertRowid
      );
    const link = db.prepare(
      'INSERT INTO correct_class_finding (class_id, finding_id) VALUES (?, ?)'
    );
    link.run(addClass('One'), id);
    const second = addClass('Two');
    expect(() => link.run(second, id)).toThrow(/UNIQUE/);
  });
});
