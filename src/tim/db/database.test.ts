import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  closeDatabaseForTesting,
  getDatabase,
  getDefaultDatabasePath,
  openDatabase,
  DATABASE_FILENAME,
} from './database.js';
import { getOrCreateProject } from './project.js';

async function createTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

describe('tim db/database', () => {
  let tempDir: string;
  const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;

  beforeEach(async () => {
    tempDir = await createTempDir('tim-db-test-');
    closeDatabaseForTesting();
  });

  afterEach(async () => {
    closeDatabaseForTesting();

    if (originalXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    }

    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('openDatabase initializes pragmas and schema', () => {
    const dbPath = path.join(tempDir, DATABASE_FILENAME);
    const db = openDatabase(dbPath);

    const journalMode = db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get();
    expect(journalMode?.journal_mode).toBe('wal');

    const foreignKeys = db.query<{ foreign_keys: number }, []>('PRAGMA foreign_keys').get();
    expect(foreignKeys?.foreign_keys).toBe(1);

    const busyTimeout = db.query<{ timeout: number }, []>('PRAGMA busy_timeout').get();
    expect(busyTimeout?.timeout).toBe(5000);

    const synchronous = db.query<{ synchronous: number }, []>('PRAGMA synchronous').get();
    expect(synchronous?.synchronous).toBe(1);

    const version = db
      .query<{ version: number; import_completed: number; bootstrap_completed: number }, []>(
        'SELECT version, import_completed, bootstrap_completed FROM schema_version'
      )
      .get();
    expect(version?.version).toBe(128);
    expect(version?.import_completed).toBe(1);
    expect(version?.bootstrap_completed).toBe(0);

    const definition = db
      .query<{ sql: string }, []>(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'plan'"
      )
      .get();
    expect(definition?.sql).toContain("'queued'");

    const tables = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
      )
      .all()
      .map((row) => row.name);

    expect(tables).toContain('schema_version');
    expect(tables).toContain('project');
    expect(tables).toContain('workspace');
    expect(tables).toContain('workspace_issue');
    expect(tables).toContain('workspace_lock');
    expect(tables).toContain('permission');
    expect(tables).not.toContain('assignment');
    expect(tables).toContain('plan');
    expect(tables).toContain('plan_task');
    expect(tables).toContain('plan_dependency');
    expect(tables).toContain('plan_tag');
    expect(tables).toContain('pr_status');
    expect(tables).toContain('pr_check_run');
    expect(tables).toContain('pr_review');
    expect(tables).toContain('pr_review_request');
    expect(tables).toContain('pr_label');
    expect(tables).toContain('plan_pr');
    expect(tables).toContain('webhook_log');
    expect(tables).toContain('webhook_cursor');
    expect(tables).toContain('branch_merge_requirements');
    expect(tables).toContain('branch_merge_requirement_source');
    expect(tables).toContain('branch_merge_requirement_check');
    expect(tables).not.toContain('tim_node');
    expect(tables).not.toContain('tim_node_sequence');
    expect(tables).not.toContain('tim_node_cursor');
    expect(tables).toContain('sync_operation');
    expect(tables).not.toContain('sync_conflict');
    expect(tables).not.toContain('sync_operation_plan_ref');
    expect(tables).not.toContain('sync_origin_watermark');
    expect(tables).toContain('sync_tombstone');
    expect(tables).not.toContain('sync_sequence');
    expect(tables).toContain('plan_artifact');
    expect(tables.filter((name) => name.includes('canonical'))).toEqual([]);
    expect(tables).not.toContain('artifact_transfer');
    expect(tables).not.toContain(['sync', 'pending', 'rollback'].join('_'));

    const planColumns = db
      .query<{ name: string }, []>("PRAGMA table_info('plan')")
      .all()
      .map((row) => row.name);
    expect(planColumns).toContain('host_id');
    expect(planColumns).toContain('temp');
    expect(planColumns).toContain('docs');
    expect(planColumns).toContain('changed_files');
    expect(planColumns).toContain('plan_generated_at');
    expect(planColumns).toContain('structural_review_at');
    expect(planColumns).toContain('review_issues');
    expect(planColumns).toContain('note');
    expect(planColumns).toContain('revision');
    expect(planColumns).not.toContain('filename');

    const tombstoneColumns = db
      .query<{ name: string }, []>("PRAGMA table_info('sync_tombstone')")
      .all()
      .map((row) => row.name);
    expect(tombstoneColumns).toContain('plan_uuid');

    const projectColumns = db
      .query<{ name: string }, []>("PRAGMA table_info('project')")
      .all()
      .map((row) => row.name);
    expect(projectColumns).toContain('uuid');

    const planTaskColumns = db
      .query<{ name: string }, []>("PRAGMA table_info('plan_task')")
      .all()
      .map((row) => row.name);
    expect(planTaskColumns).toContain('uuid');
    expect(planTaskColumns).toContain('revision');

    const projectSettingColumns = db
      .query<{ name: string }, []>("PRAGMA table_info('project_setting')")
      .all()
      .map((row) => row.name);
    expect(projectSettingColumns).toContain('revision');
    expect(projectSettingColumns).toContain('updated_at');
    expect(projectSettingColumns).toContain('updated_by_node');

    const syncOperationColumns = db
      .query<{ name: string }, []>("PRAGMA table_info('sync_operation')")
      .all()
      .map((row) => row.name);
    expect(syncOperationColumns).toEqual([
      'operation_uuid',
      'batch_id',
      'project_uuid',
      'origin_node_id',
      'target_key',
      'operation_type',
      'payload',
      'resolved_plan_id',
      'created_at',
      'applied_at',
    ]);

    const indices = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name"
      )
      .all()
      .map((row) => row.name);
    expect(indices).toContain('idx_workspace_project_id');
    expect(indices).toContain('idx_permission_project_id');
    expect(indices).not.toContain('idx_assignment_workspace_id');
    expect(indices).toContain('idx_plan_project_id');
    expect(indices).toContain('idx_plan_project_plan_id');
    expect(indices).toContain('idx_plan_parent_uuid');
    expect(indices).toContain('idx_plan_task_plan_uuid');
    expect(indices).toContain('idx_plan_tag_plan_uuid');
    expect(indices).toContain('idx_webhook_log_repo_id');
    expect(indices).toContain('idx_pr_check_run_unique');
    expect(indices).toContain('idx_pr_review_unique');
    expect(indices).toContain('idx_pr_review_request_unique');
    expect(indices).toContain('idx_pr_review_request_pr_status_id');
    expect(indices).toContain('idx_branch_merge_requirements_repo_branch');
    expect(indices).toContain('idx_branch_merge_requirement_source_parent');
    expect(indices).toContain('idx_branch_merge_requirement_check_parent');
    expect(indices).toContain('idx_project_uuid_unique');
    expect(indices).toContain('idx_proof_run_run_id_unique');
    expect(indices).toContain('idx_plan_task_uuid_unique');
    expect(indices.filter((name) => name.startsWith('idx_sync_'))).toEqual([
      'idx_sync_operation_applied_at',
      'idx_sync_tombstone_plan_artifact_plan',
    ]);
    expect(indices).toContain('idx_plan_artifact_plan_deleted');
    expect(indices).toContain('idx_plan_artifact_created_at');
    expect(indices.filter((name) => name.includes('canonical'))).toEqual([]);

    db.close(false);
  });

  test('the current plan schema allows the reviewed status', () => {
    const dbPath = path.join(tempDir, DATABASE_FILENAME);
    const db = openDatabase(dbPath);

    try {
      const project = getOrCreateProject(db, 'repo-reviewed-status', {
        origin: 'created',
        uuid: '11111111-1111-4111-8111-111111111111',
      });

      db.prepare(
        `
          INSERT INTO plan (
            uuid, project_id, plan_id, title, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'reviewed', ?, ?)
        `
      ).run(
        '22222222-2222-4222-8222-222222222222',
        project.id,
        1,
        'Reviewed projection insert',
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z'
      );
      db.prepare(
        `
          INSERT INTO plan (
            uuid, project_id, plan_id, title, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'pending', ?, ?)
        `
      ).run(
        '44444444-4444-4444-8444-444444444444',
        project.id,
        3,
        'Reviewed projection update',
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z'
      );

      db.prepare('UPDATE plan SET status = ? WHERE uuid = ?').run(
        'reviewed',
        '44444444-4444-4444-8444-444444444444'
      );

      expect(
        db
          .query<{ status: string }, []>('SELECT status FROM plan ORDER BY plan_id')
          .all()
          .map((row) => row.status)
      ).toEqual(['reviewed', 'reviewed']);
    } finally {
      db.close(false);
    }
  });

  test('openDatabase is idempotent across repeated opens', () => {
    const dbPath = path.join(tempDir, DATABASE_FILENAME);

    const db1 = openDatabase(dbPath);
    db1.close(false);

    const db2 = openDatabase(dbPath);
    const version = db2
      .query<{ version: number; import_completed: number; bootstrap_completed: number }, []>(
        'SELECT version, import_completed, bootstrap_completed FROM schema_version'
      )
      .get();
    expect(version?.version).toBe(128);
    expect(version?.import_completed).toBe(1);
    expect(version?.bootstrap_completed).toBe(0);
    const versionRowCount = db2
      .query<{ count: number }, []>('SELECT count(*) as count FROM schema_version')
      .get();
    expect(versionRowCount?.count).toBe(1);
    db2.close(false);
  });

  test('getDatabase returns singleton and closeDatabaseForTesting resets it', () => {
    process.env.XDG_CONFIG_HOME = tempDir;

    const db1 = getDatabase();
    const db2 = getDatabase();
    expect(db1).toBe(db2);

    closeDatabaseForTesting();
    expect(() => db1.query('SELECT 1').get()).toThrow();

    const db3 = getDatabase();
    expect(db3).not.toBe(db1);

    closeDatabaseForTesting();
  });

  test('getDefaultDatabasePath resolves under tim config root', () => {
    process.env.XDG_CONFIG_HOME = tempDir;
    expect(getDefaultDatabasePath()).toBe(path.join(tempDir, 'tim', DATABASE_FILENAME));
  });
});
