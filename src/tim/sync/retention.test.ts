import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { runMigrations } from '../db/migrations.js';
import {
  OPERATION_LOG_RETENTION_MS,
  pruneOperationLog,
  startOperationLogPruner,
  type OperationLogPruner,
} from './retention.js';

const NOW = new Date('2026-04-27T12:00:00.000Z');
const ANCIENT = '2000-01-01T00:00:00.000Z';

let db: Database;

beforeEach(() => {
  db = new Database(':memory:');
  runMigrations(db);
});

function insertOperation(name: string, appliedAt: string): void {
  db.prepare(
    `
      INSERT INTO sync_operation (
        operation_uuid, project_uuid, origin_node_id, target_key, operation_type, payload,
        created_at, applied_at
      ) VALUES (?, 'project', 'node', 'plan:1', 'plan.add_tag', '{}', ?, ?)
    `
  ).run(name, appliedAt, appliedAt);
}

function insertAncientOperations(count: number): void {
  for (let index = 0; index < count; index++) {
    insertOperation(`ancient-${index}`, ANCIENT);
  }
}

function remaining(): string[] {
  return (
    db.prepare('SELECT operation_uuid FROM sync_operation ORDER BY rowid').all() as Array<{
      operation_uuid: string;
    }>
  ).map((row) => row.operation_uuid);
}

describe('pruneOperationLog', () => {
  test('deletes only the operations that are older than seven days', () => {
    const cutoff = NOW.getTime() - OPERATION_LOG_RETENTION_MS;
    expect(new Date(cutoff).toISOString()).toBe('2026-04-20T12:00:00.000Z');
    insertOperation('old', new Date(cutoff - 1).toISOString());
    insertOperation('at the limit', new Date(cutoff).toISOString());
    insertOperation('recent', NOW.toISOString());

    expect(pruneOperationLog(db, { now: NOW })).toEqual({ deleted: 1, complete: true });
    expect(remaining()).toEqual(['at the limit', 'recent']);
  });

  test('stops at maxBatches and reports that more rows are left', () => {
    insertAncientOperations(5);

    const options = { now: NOW, batchSize: 2, maxBatches: 2 };
    expect(pruneOperationLog(db, options)).toEqual({ deleted: 4, complete: false });
    expect(pruneOperationLog(db, options)).toEqual({ deleted: 1, complete: true });
    expect(remaining()).toEqual([]);
  });

  test('finds the old rows with the index', () => {
    const prepare = vi.spyOn(db, 'prepare');
    pruneOperationLog(db, { now: NOW });
    const sql = prepare.mock.calls[0][0];
    prepare.mockRestore();

    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(ANCIENT, 1) as Array<{
      detail: string;
    }>;
    const details = plan.map((row) => row.detail).join('\n');
    expect(details).toContain('idx_sync_operation_applied_at');
    expect(details).not.toMatch(/SCAN sync_operation/);
  });
});

describe('startOperationLogPruner', () => {
  let pruner: OperationLogPruner | null = null;

  afterEach(() => {
    pruner?.stop();
    pruner = null;
  });

  test('prunes at start and keeps recent operations', () => {
    insertAncientOperations(2);
    insertOperation('recent', new Date().toISOString());

    pruner = startOperationLogPruner({ db });

    expect(remaining()).toEqual(['recent']);
  });

  test('continues after a run stops at its batch limit', async () => {
    insertAncientOperations(3);

    pruner = startOperationLogPruner({
      db,
      prune: { batchSize: 1, maxBatches: 1 },
      followUpDelayMs: 1,
    });

    // The run at start deletes one row. Follow-up runs delete the rest.
    expect(remaining()).toHaveLength(2);
    await vi.waitFor(() => expect(remaining()).toEqual([]));
  });

  test('stop cancels a follow-up run', async () => {
    insertAncientOperations(3);

    pruner = startOperationLogPruner({
      db,
      prune: { batchSize: 1, maxBatches: 1 },
      followUpDelayMs: 20,
    });
    pruner.stop();

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(remaining()).toHaveLength(2);
  });
});
