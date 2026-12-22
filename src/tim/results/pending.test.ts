import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { PlanServerFixture } from '../../lib/test-utils/plan_server_fixture.js';
import { openDatabase } from '../db/database.js';
import {
  deletePendingResult,
  getPendingResult,
  listPendingResults,
  queueResult,
  setPendingResultError,
} from './pending.js';

describe('the pending results', () => {
  let server: PlanServerFixture;
  let db: Database;

  beforeEach(() => {
    server = new PlanServerFixture();
    db = openDatabase(':memory:');
  });

  afterEach(() => {
    db.close(false);
    server.close();
  });

  test('without a plan server, there is no entry', () => {
    queueResult(db, 'job', 'a');
    expect(listPendingResults(db)).toEqual([]);
  });

  test('a second change increases the version and clears the error', () => {
    server.attach(db);
    queueResult(db, 'job', 'a');
    queueResult(db, 'job', 'b');
    const entry = getPendingResult(db, 'job', 'a')!;
    expect(entry).toMatchObject({ version: 1, last_error: null });
    setPendingResultError(db, entry, 'Refused');
    expect(getPendingResult(db, 'job', 'a')?.last_error).toBe('Refused');

    queueResult(db, 'job', 'a');
    expect(getPendingResult(db, 'job', 'a')).toEqual({ ...entry, version: 2 });
    expect(listPendingResults(db).map((row) => row.record_uuid)).toEqual(['a', 'b']);
    expect(listPendingResults(db, ['job'])).toHaveLength(2);
    expect(listPendingResults(db, [])).toEqual([]);
  });

  test('proof run changes are queued only on a remote host', () => {
    queueResult(db, 'proof-run', 'proof-run-1');
    expect(listPendingResults(db)).toEqual([]);

    server.attach(db);
    queueResult(db, 'proof-run', 'proof-run-1');
    queueResult(db, 'proof-run', 'proof-run-1');
    expect(listPendingResults(db)).toMatchObject([
      { kind: 'proof-run', record_uuid: 'proof-run-1', version: 2 },
    ]);
  });

  test('an entry that changed is not deleted and gets no error', () => {
    server.attach(db);
    queueResult(db, 'job', 'a');
    const old = getPendingResult(db, 'job', 'a')!;
    queueResult(db, 'job', 'a');
    setPendingResultError(db, old, 'Refused');
    expect(deletePendingResult(db, old)).toBe(false);
    const current = getPendingResult(db, 'job', 'a')!;
    expect(current).toMatchObject({ version: 2, last_error: null });
    expect(deletePendingResult(db, current)).toBe(true);
    expect(listPendingResults(db)).toEqual([]);
  });

  test('a new entry with the same version is not the old entry', async () => {
    server.attach(db);
    queueResult(db, 'job', 'a');
    const old = getPendingResult(db, 'job', 'a')!;
    deletePendingResult(db, old);
    await Bun.sleep(5);
    queueResult(db, 'job', 'a');
    expect(deletePendingResult(db, old)).toBe(false);
    expect(listPendingResults(db)).toMatchObject([{ record_uuid: 'a', version: 1 }]);
  });
});
