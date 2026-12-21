import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, test } from 'vitest';

import { openDatabase } from './database.js';
import {
  deleteProofManualCheck,
  listProofManualChecks,
  upsertProofManualCheck,
  type UpsertProofManualCheckInput,
} from './proof_manual_check.js';
import { getOrCreateProject } from './project.js';

let db: Database;
let projectId: number;

beforeEach(() => {
  db = openDatabase(':memory:');
  projectId = getOrCreateProject(db, 'manual-check-test', { origin: 'created' }).id;
});

afterEach(() => {
  db.close(false);
});

function input(overrides: Partial<UpsertProofManualCheckInput> = {}): UpsertProofManualCheckInput {
  return {
    planUuid: 'plan-1',
    projectId,
    scenarioId: 'AS-1',
    checkTitle: 'Works',
    kind: 'checked',
    note: 'I tried it.',
    runId: 'run-1',
    scenarioCheckedByRunId: 'run-1',
    headCommit: 'abc',
    baseCommit: 'def',
    patchFiles: { 'src/a.ts': 'hash' },
    ...overrides,
  };
}

test('a new manual check replaces the earlier one for the same check', () => {
  upsertProofManualCheck(db, input());
  upsertProofManualCheck(db, input({ checkTitle: 'Other' }));
  const replaced = upsertProofManualCheck(db, input({ note: 'Second note', patchFiles: null }));

  const checks = listProofManualChecks(db, 'plan-1');
  expect(checks).toHaveLength(2);
  expect(checks.find((check) => check.checkTitle === 'Works')).toEqual(replaced);
  expect(replaced).toMatchObject({ note: 'Second note', patchFiles: null, kind: 'checked' });
});

test('delete removes only the named check', () => {
  upsertProofManualCheck(db, input());
  expect(deleteProofManualCheck(db, 'plan-1', 'AS-1', 'Other')).toBe(false);
  expect(deleteProofManualCheck(db, 'plan-1', 'AS-1', 'Works')).toBe(true);
  expect(listProofManualChecks(db, 'plan-1')).toEqual([]);
});

test('the table rejects an empty note', () => {
  expect(() => upsertProofManualCheck(db, input({ note: '   ' }))).toThrow();
});
