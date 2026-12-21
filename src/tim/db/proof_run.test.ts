import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, test } from 'vitest';

import { openDatabase } from './database.js';
import {
  getLatestProofRun,
  getPreviousProofRun,
  insertProofRun,
  readLatestProofRun,
  readLatestProofRuns,
  type ProofRun,
} from './proof_run.js';
import { getOrCreateProject } from './project.js';

let db: Database;
let projectId: number;

beforeEach(() => {
  db = openDatabase(':memory:');
  projectId = getOrCreateProject(db, 'proof-run-test', { origin: 'created' }).id;
});

afterEach(() => {
  db.close(false);
});

function insert(runId: string, planUuid: string = 'plan-1'): ProofRun {
  return insertProofRun(db, {
    runId,
    planUuid,
    projectId,
    overall: 'not_verified',
    result: { scenarios: [], runError: `${runId} stopped` },
    checkedCommit: 'abc',
    baseCommit: null,
  });
}

test('returns the stored fields, for a plan UUID that has no plan row', () => {
  const run = insert('run-1');
  expect(run).toMatchObject({
    runId: 'run-1',
    planUuid: 'plan-1',
    projectId,
    overall: 'not_verified',
    result: { scenarios: [], runError: 'run-1 stopped' },
    runError: 'run-1 stopped',
    checkedCommit: 'abc',
    baseCommit: null,
    patchFiles: null,
  });
  expect(getLatestProofRun(db, 'plan-1')).toEqual(run);
  expect(getLatestProofRun(db, 'plan-2')).toBeNull();
});

test('uses the insert order for runs with the same time', () => {
  const runs = [insert('run-1'), insert('run-2'), insert('run-3')];
  insert('other', 'plan-2');
  db.run("UPDATE proof_run SET created_at = '2026-01-01T00:00:00.000Z'");

  const latest = getLatestProofRun(db, 'plan-1');
  expect(latest?.runId).toBe('run-3');
  const previous = getPreviousProofRun(db, latest!);
  expect(previous?.runId).toBe('run-2');
  expect(getPreviousProofRun(db, { ...previous!, id: runs[0].id })).toBeNull();
});

test('readLatestProofRuns returns the newest run of each plan and an error for a broken row', () => {
  insert('a-old', 'plan-a');
  insert('a-new', 'plan-a');
  const broken = insert('b-new', 'plan-b');
  db.prepare("UPDATE proof_run SET result_json = '{' WHERE id = ?").run(broken.id);

  const runs = readLatestProofRuns(db, ['plan-a', 'plan-b', 'plan-c']);
  expect(runs.get('plan-a')).toEqual({ run: expect.objectContaining({ runId: 'a-new' }) });
  expect(runs.get('plan-b')).toEqual({
    error: expect.any(String),
    runId: 'b-new',
    createdAt: broken.createdAt,
  });
  expect(runs.has('plan-c')).toBe(false);
  expect(readLatestProofRun(db, 'plan-c')).toBeNull();
  expect(readLatestProofRuns(db, []).size).toBe(0);
});
