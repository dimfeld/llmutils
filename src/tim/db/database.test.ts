import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { PlanServerFixture } from '../../lib/test-utils/plan_server_fixture.js';
import { reconcileDeadJobs } from './job.js';
import {
  closeDatabaseForTesting,
  getDatabase,
  getDefaultDatabasePath,
  openDatabase,
  DATABASE_FILENAME,
} from './database.js';
import { runMigrations } from './migrations.js';
import { upsertPlanInTransaction } from './plan.js';
import { getOrCreateProject } from './project.js';
import { applyOperation } from '../sync/apply.js';
import {
  addPlanTagOperation,
  createPlanOperation,
  deletePlanOperation,
} from '../sync/operations.js';

async function createTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

const CANONICAL_TABLES = {
  plan_canonical: 'plan',
  task_canonical: 'plan_task',
  plan_dependency_canonical: 'plan_dependency',
  plan_tag_canonical: 'plan_tag',
  project_setting_canonical: 'project_setting',
  plan_artifact_canonical: 'plan_artifact',
};

/**
 * Replaces the operation log with the sync tables of version 91, and adds the canonical copies of
 * the plan tables, for a test of an upgrade.
 */
function restoreOldSyncTables(db: Database): void {
  db.exec(`
    DROP TABLE sync_operation;
    CREATE TABLE sync_operation (
      operation_uuid TEXT PRIMARY KEY,
      project_uuid TEXT NOT NULL,
      origin_node_id TEXT NOT NULL,
      batch_id TEXT,
      local_sequence INTEGER NOT NULL,
      target_type TEXT NOT NULL,
      target_key TEXT NOT NULL,
      operation_type TEXT NOT NULL,
      base_revision INTEGER,
      base_hash TEXT,
      payload TEXT NOT NULL,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      acked_at TEXT,
      ack_metadata TEXT,
      batch_atomic INTEGER NOT NULL DEFAULT 0,
      payload_task_uuid TEXT
    );
    CREATE UNIQUE INDEX idx_sync_operation_origin_sequence
      ON sync_operation(origin_node_id, local_sequence);
    CREATE TABLE sync_operation_plan_ref (
      operation_uuid TEXT NOT NULL REFERENCES sync_operation(operation_uuid) ON DELETE CASCADE,
      project_uuid TEXT NOT NULL,
      plan_uuid TEXT NOT NULL,
      role TEXT NOT NULL,
      PRIMARY KEY (operation_uuid, plan_uuid, role)
    );
    CREATE TABLE sync_conflict (
      conflict_id TEXT PRIMARY KEY,
      operation_uuid TEXT NOT NULL,
      reason TEXT NOT NULL
    );
    CREATE TABLE sync_sequence (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      project_uuid TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_key TEXT NOT NULL,
      revision INTEGER,
      operation_uuid TEXT,
      origin_node_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE tim_node_sequence (node_id TEXT PRIMARY KEY, next_sequence INTEGER NOT NULL);
    CREATE TABLE sync_origin_watermark (
      origin_node_id TEXT PRIMARY KEY,
      terminal_through_sequence INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  for (const [canonicalTable, table] of Object.entries(CANONICAL_TABLES)) {
    const { sql } = db
      .query<{ sql: string }, [string]>('SELECT sql FROM sqlite_master WHERE name = ?')
      .get(table)!;
    db.exec(`
      ${sql
        .replace(/CREATE TABLE "?\w+"?/, `CREATE TABLE ${canonicalTable}`)
        .replace('REFERENCES plan(uuid)', 'REFERENCES plan_canonical(uuid)')};
      INSERT INTO ${canonicalTable} SELECT * FROM ${table};
    `);
  }
}

function seedSchemaVersionNine(db: Database): void {
  db.run('PRAGMA foreign_keys = ON');
  db.exec(`
    CREATE TABLE schema_version (
      version INTEGER NOT NULL DEFAULT 0,
      import_completed INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO schema_version (version, import_completed) VALUES (9, 1);

    CREATE TABLE project (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repository_id TEXT NOT NULL UNIQUE,
      remote_url TEXT,
      last_git_root TEXT,
      external_config_path TEXT,
      external_tasks_dir TEXT,
      remote_label TEXT,
      highest_plan_id INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE workspace (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
      task_id TEXT,
      workspace_path TEXT NOT NULL UNIQUE,
      original_plan_file_path TEXT,
      branch TEXT,
      name TEXT,
      description TEXT,
      plan_id TEXT,
      plan_title TEXT,
      workspace_type INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX idx_workspace_project_id ON workspace(project_id);

    CREATE TABLE workspace_issue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id INTEGER NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
      issue_url TEXT NOT NULL,
      UNIQUE(workspace_id, issue_url)
    );

    CREATE TABLE workspace_lock (
      workspace_id INTEGER NOT NULL UNIQUE REFERENCES workspace(id) ON DELETE CASCADE,
      lock_type TEXT NOT NULL CHECK(lock_type IN ('persistent', 'pid')),
      pid INTEGER,
      started_at TEXT NOT NULL,
      hostname TEXT NOT NULL,
      command TEXT NOT NULL
    );

    CREATE TABLE permission (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
      permission_type TEXT NOT NULL CHECK(permission_type IN ('allow', 'deny')),
      pattern TEXT NOT NULL
    );
    CREATE INDEX idx_permission_project_id ON permission(project_id);

    CREATE TABLE assignment (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
      plan_uuid TEXT NOT NULL,
      plan_id INTEGER,
      workspace_id INTEGER REFERENCES workspace(id) ON DELETE SET NULL,
      claimed_by_user TEXT,
      status TEXT,
      assigned_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(project_id, plan_uuid)
    );
    CREATE INDEX idx_assignment_workspace_id ON assignment(workspace_id);

    CREATE TABLE plan (
      uuid TEXT NOT NULL PRIMARY KEY,
      project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
      plan_id INTEGER NOT NULL,
      title TEXT,
      goal TEXT,
      details TEXT,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK(status IN ('pending', 'in_progress', 'done', 'cancelled', 'deferred', 'needs_review')),
      priority TEXT
        CHECK(priority IN ('low', 'medium', 'high', 'urgent', 'maybe') OR priority IS NULL),
      branch TEXT,
      simple INTEGER,
      tdd INTEGER,
      discovered_from INTEGER,
      issue TEXT,
      pull_request TEXT,
      assigned_to TEXT,
      base_branch TEXT,
      temp INTEGER,
      docs TEXT,
      changed_files TEXT,
      plan_generated_at TEXT,
      review_issues TEXT,
      parent_uuid TEXT,
      epic INTEGER NOT NULL DEFAULT 0,
      filename TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX idx_plan_project_id ON plan(project_id);
    CREATE INDEX idx_plan_project_plan_id ON plan(project_id, plan_id);
    CREATE INDEX idx_plan_parent_uuid ON plan(parent_uuid);

    CREATE TABLE plan_task (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      plan_uuid TEXT NOT NULL REFERENCES plan(uuid) ON DELETE CASCADE,
      task_index INTEGER NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      done INTEGER NOT NULL DEFAULT 0,
      UNIQUE(plan_uuid, task_index)
    );
    CREATE INDEX idx_plan_task_plan_uuid ON plan_task(plan_uuid);

    CREATE TABLE plan_dependency (
      plan_uuid TEXT NOT NULL REFERENCES plan(uuid) ON DELETE CASCADE,
      depends_on_uuid TEXT NOT NULL,
      PRIMARY KEY(plan_uuid, depends_on_uuid)
    );

    CREATE TABLE plan_tag (
      plan_uuid TEXT NOT NULL REFERENCES plan(uuid) ON DELETE CASCADE,
      tag TEXT NOT NULL,
      PRIMARY KEY(plan_uuid, tag)
    );
    CREATE INDEX idx_plan_tag_plan_uuid ON plan_tag(plan_uuid);

    CREATE TABLE pr_status (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pr_url TEXT NOT NULL UNIQUE,
      owner TEXT NOT NULL,
      repo TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      title TEXT,
      state TEXT NOT NULL,
      draft INTEGER NOT NULL DEFAULT 0,
      mergeable TEXT,
      head_sha TEXT,
      base_branch TEXT,
      head_branch TEXT,
      review_decision TEXT,
      check_rollup_state TEXT,
      merged_at TEXT,
      last_fetched_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE pr_check_run (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pr_status_id INTEGER NOT NULL REFERENCES pr_status(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      source TEXT NOT NULL,
      status TEXT NOT NULL,
      conclusion TEXT,
      details_url TEXT,
      started_at TEXT,
      completed_at TEXT
    );
    CREATE INDEX idx_pr_check_run_pr_status_id ON pr_check_run(pr_status_id);

    CREATE TABLE pr_review (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pr_status_id INTEGER NOT NULL REFERENCES pr_status(id) ON DELETE CASCADE,
      author TEXT NOT NULL,
      state TEXT NOT NULL,
      submitted_at TEXT
    );
    CREATE INDEX idx_pr_review_pr_status_id ON pr_review(pr_status_id);

    CREATE TABLE pr_label (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pr_status_id INTEGER NOT NULL REFERENCES pr_status(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      color TEXT
    );
    CREATE INDEX idx_pr_label_pr_status_id ON pr_label(pr_status_id);

    CREATE TABLE plan_pr (
      plan_uuid TEXT NOT NULL REFERENCES plan(uuid) ON DELETE CASCADE,
      pr_status_id INTEGER NOT NULL REFERENCES pr_status(id) ON DELETE CASCADE,
      PRIMARY KEY (plan_uuid, pr_status_id)
    );
    CREATE INDEX idx_plan_pr_pr_status_id ON plan_pr(pr_status_id);
  `);
}

function seedSchemaVersionTwelve(db: Database): void {
  db.run('PRAGMA foreign_keys = ON');
  db.exec(`
    CREATE TABLE schema_version (
      version INTEGER NOT NULL DEFAULT 0,
      import_completed INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO schema_version (version, import_completed) VALUES (12, 1);

    CREATE TABLE project (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repository_id TEXT NOT NULL UNIQUE,
      remote_url TEXT,
      last_git_root TEXT,
      external_config_path TEXT,
      external_tasks_dir TEXT,
      remote_label TEXT,
      highest_plan_id INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE pr_status (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pr_url TEXT NOT NULL UNIQUE,
      owner TEXT NOT NULL,
      repo TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      author TEXT,
      title TEXT,
      state TEXT NOT NULL,
      draft INTEGER NOT NULL DEFAULT 0,
      mergeable TEXT,
      head_sha TEXT,
      base_branch TEXT,
      head_branch TEXT,
      requested_reviewers TEXT,
      review_decision TEXT,
      check_rollup_state TEXT,
      merged_at TEXT,
      last_fetched_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE pr_check_run (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pr_status_id INTEGER NOT NULL REFERENCES pr_status(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      source TEXT NOT NULL,
      status TEXT NOT NULL,
      conclusion TEXT,
      details_url TEXT,
      started_at TEXT,
      completed_at TEXT
    );
    CREATE INDEX idx_pr_check_run_pr_status_id ON pr_check_run(pr_status_id);

    CREATE TABLE pr_review (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pr_status_id INTEGER NOT NULL REFERENCES pr_status(id) ON DELETE CASCADE,
      author TEXT NOT NULL,
      state TEXT NOT NULL,
      submitted_at TEXT
    );
    CREATE INDEX idx_pr_review_pr_status_id ON pr_review(pr_status_id);

    CREATE TABLE plan (
      uuid TEXT NOT NULL PRIMARY KEY,
      project_id INTEGER NOT NULL,
      plan_id INTEGER NOT NULL,
      title TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      pull_request TEXT
    );

    CREATE TABLE plan_task (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      plan_uuid TEXT NOT NULL REFERENCES plan(uuid) ON DELETE CASCADE,
      task_index INTEGER NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      done INTEGER NOT NULL DEFAULT 0,
      UNIQUE(plan_uuid, task_index)
    );
    CREATE INDEX idx_plan_task_plan_uuid ON plan_task(plan_uuid);

    CREATE TABLE plan_pr (
      plan_uuid TEXT NOT NULL REFERENCES plan(uuid) ON DELETE CASCADE,
      pr_status_id INTEGER NOT NULL REFERENCES pr_status(id) ON DELETE CASCADE,
      PRIMARY KEY (plan_uuid, pr_status_id)
    );
  `);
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
    expect(version?.version).toBe(104);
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

  test('v54 preserves plan data and accepts needs_attention', () => {
    const db = openDatabase(':memory:');
    try {
      const project = getOrCreateProject(db, 'needs-attention-migration', { origin: 'created' });
      const input = {
        uuid: '22222222-2222-4222-8222-222222222222',
        planId: 1,
        title: 'Keep this plan',
        status: 'in_progress' as const,
        sourceStructuralReviewAt: '2026-01-01T00:00:00.000Z',
        tasks: [{ title: 'Keep this task', description: 'Unfinished', done: false }],
      };
      upsertPlanInTransaction(db, project.id, input);
      const tables = ['plan', 'plan_task'] as const;
      const before = tables.map((table) => db.query(`SELECT * FROM ${table}`).all());
      restoreOldSyncTables(db);
      db.run('UPDATE schema_version SET version = 53');
      runMigrations(db);
      expect(tables.map((table) => db.query(`SELECT * FROM ${table}`).all())).toEqual(before);
      db.run("UPDATE plan SET status = 'needs_attention'");
      expect(db.query('SELECT status FROM plan').get()).toEqual({ status: 'needs_attention' });
      expect(() => db.run("UPDATE plan SET status = 'invalid'")).toThrow();
      expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close(false);
    }
  });

  test('v55 preserves plan data and accepts review_deferred', () => {
    const db = openDatabase(':memory:');
    try {
      const project = getOrCreateProject(db, 'review-deferred-migration', { origin: 'created' });
      const input = {
        uuid: '22222222-2222-4222-8222-222222222222',
        planId: 1,
        title: 'Keep this plan',
        status: 'in_progress' as const,
        sourceStructuralReviewAt: '2026-01-01T00:00:00.000Z',
        tasks: [{ title: 'Keep this task', description: 'Unfinished', done: false }],
      };
      upsertPlanInTransaction(db, project.id, input);
      const tables = ['plan', 'plan_task'] as const;
      const before = tables.map((table) => db.query(`SELECT * FROM ${table}`).all());
      restoreOldSyncTables(db);
      db.run('UPDATE schema_version SET version = 54');
      runMigrations(db);
      expect(tables.map((table) => db.query(`SELECT * FROM ${table}`).all())).toEqual(before);
      db.run("UPDATE plan SET status = 'review_deferred'");
      expect(db.query('SELECT status FROM plan').get()).toEqual({ status: 'review_deferred' });
      expect(() => db.run("UPDATE plan SET status = 'invalid'")).toThrow();
      expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close(false);
    }
  });

  test('runMigrations allows the reviewed status', () => {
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

  test('runMigrations v41 preserves the plan rows', () => {
    const dbPath = path.join(tempDir, DATABASE_FILENAME);
    const db = openDatabase(dbPath);

    try {
      const project = getOrCreateProject(db, 'repo-reviewed-v41-preserve', {
        origin: 'created',
        uuid: '11111111-1111-4111-8111-111111111111',
      });
      db.prepare(
        `
          INSERT INTO plan (
            uuid, project_id, plan_id, title, goal, status, created_at, updated_at, revision
          ) VALUES (?, ?, ?, ?, ?, 'needs_review', ?, ?, ?)
        `
      ).run(
        '22222222-2222-4222-8222-222222222222',
        project.id,
        1,
        'Projection before v41',
        'Keep projection',
        '2026-01-01T00:00:00.000Z',
        '2026-01-02T00:00:00.000Z',
        7
      );
      restoreOldSyncTables(db);
      db.exec(`
        DELETE FROM schema_version;
        INSERT INTO schema_version (version, import_completed, bootstrap_completed)
          VALUES (40, 1, 0);
      `);

      runMigrations(db);

      expect(
        db
          .query<
            { title: string | null; goal: string | null; status: string; revision: number },
            []
          >('SELECT title, goal, status, revision FROM plan WHERE uuid = ?')
          .get('22222222-2222-4222-8222-222222222222')
      ).toEqual({
        title: 'Projection before v41',
        goal: 'Keep projection',
        status: 'needs_review',
        revision: 7,
      });
      expect(db.query<{ version: number }, []>('SELECT version FROM schema_version').get()).toEqual(
        { version: 104 }
      );
      expect(
        db
          .query<{ name: string }, []>("PRAGMA table_info('plan')")
          .all()
          .map((row) => row.name)
      ).toContain('structural_review_at');
    } finally {
      db.close(false);
    }
  });

  test('runMigrations v70 adds the [bot] suffix to old bot reviewer logins', () => {
    const db = new Database(':memory:');
    try {
      runMigrations(db);
      const insertPr = db.prepare(
        `INSERT INTO pr_status (pr_url, owner, repo, pr_number, state, draft, last_fetched_at)
         VALUES (?, 'example', 'repo', ?, 'merged', 0, '2026-10-14T00:00:00.000Z')`
      );
      const pr1 = Number(insertPr.run('https://github.com/example/repo/pull/1', 1).lastInsertRowid);
      const pr2 = Number(insertPr.run('https://github.com/example/repo/pull/2', 2).lastInsertRowid);

      const insertReview = db.prepare(
        "INSERT INTO pr_review (pr_status_id, author, state) VALUES (?, ?, 'COMMENTED')"
      );
      insertReview.run(pr1, 'review-bot');
      insertReview.run(pr2, 'review-bot[bot]');
      insertReview.run(pr1, 'alice');
      // A plain user whose name only looks like a bot base name stays unchanged.
      insertReview.run(pr1, 'Copilot');

      const insertRequest = db.prepare(
        `INSERT INTO pr_review_request (pr_status_id, reviewer, last_event_at, requested_at)
         VALUES (?, ?, '2026-10-14T00:00:00.000Z', '2026-10-14T00:00:00.000Z')`
      );
      // On pr2 both spellings exist, so the old row is removed.
      insertRequest.run(pr1, 'Review-Bot');
      insertRequest.run(pr2, 'review-bot');
      insertRequest.run(pr2, 'review-bot[bot]');
      insertRequest.run(pr2, 'bob');

      restoreOldSyncTables(db);
      db.run('UPDATE schema_version SET version = 69');
      runMigrations(db);

      expect(
        db
          .query<{ author: string }, []>('SELECT author FROM pr_review ORDER BY id')
          .all()
          .map((row) => row.author)
      ).toEqual(['review-bot[bot]', 'review-bot[bot]', 'alice', 'Copilot']);
      expect(
        db
          .query<{ pr_status_id: number; reviewer: string }, []>(
            'SELECT pr_status_id, reviewer FROM pr_review_request ORDER BY pr_status_id, reviewer'
          )
          .all()
      ).toEqual([
        { pr_status_id: pr1, reviewer: 'Review-Bot[bot]' },
        { pr_status_id: pr2, reviewer: 'bob' },
        { pr_status_id: pr2, reviewer: 'review-bot[bot]' },
      ]);
    } finally {
      db.close(false);
    }
  });

  test('runMigrations v86 keeps the draft preparations and accepts the proving state', () => {
    const db = new Database(':memory:');
    try {
      runMigrations(db);
      const project = getOrCreateProject(db, 'draft-preparation-migration', { origin: 'created' });
      const prStatusId = Number(
        db
          .prepare(
            `INSERT INTO pr_status (pr_url, owner, repo, pr_number, state, draft, last_fetched_at)
             VALUES ('https://github.com/example/repo/pull/1', 'example', 'repo', 1, 'open', 1,
               '2026-12-17T00:00:00.000Z')`
          )
          .run().lastInsertRowid
      );
      db.prepare(
        `INSERT INTO pr_draft_preparation
           (pr_status_id, project_id, plan_uuid, batch_id, state, error, agent_ended_at,
            review_attempts, fix_started_at, prepared_at, updated_at)
         VALUES (?, ?, 'plan', 'batch', 'failed', 'Boom', '2026-12-17T01:00:00.000Z', 2,
           '2026-12-17T02:00:00.000Z', NULL, '2026-12-17T03:00:00.000Z')`
      ).run(prStatusId, project.id);
      const before = db.query('SELECT * FROM pr_draft_preparation').get() as Record<
        string,
        unknown
      >;

      restoreOldSyncTables(db);
      db.run('UPDATE schema_version SET version = 85');
      runMigrations(db);

      expect(db.query('SELECT * FROM pr_draft_preparation').get()).toEqual({
        ...before,
        proof_started_at: null,
      });
      db.run(
        `UPDATE pr_draft_preparation SET state = 'proving', proof_started_at = '2026-12-17T04:00:00.000Z'`
      );
      expect(db.query('SELECT state FROM pr_draft_preparation').get()).toEqual({
        state: 'proving',
      });
      expect(() => db.run(`UPDATE pr_draft_preparation SET state = 'invalid'`)).toThrow();
      expect(
        db
          .query(
            `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'pr_draft_preparation' AND name NOT LIKE 'sqlite_%'`
          )
          .all()
      ).toEqual([{ name: 'idx_pr_draft_preparation_batch' }]);
      expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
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
    expect(version?.version).toBe(104);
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

  test('runMigrations preserves child plan rows when upgrading from schema version 9 to 10', () => {
    const dbPath = path.join(tempDir, DATABASE_FILENAME);
    const db = new Database(dbPath);

    try {
      seedSchemaVersionNine(db);

      db.prepare(
        `INSERT INTO project (
          id, repository_id, remote_url, last_git_root, external_config_path, external_tasks_dir,
          remote_label, highest_plan_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        1,
        'repo-1',
        'https://github.com/example/repo',
        '/tmp/repo',
        null,
        null,
        null,
        1,
        '2026-01-01T00:00:00Z',
        '2026-01-01T00:00:00Z'
      );

      db.prepare(
        `INSERT INTO plan (
          uuid, project_id, plan_id, title, goal, details, status, priority, branch, simple, tdd,
          discovered_from, issue, pull_request, assigned_to, base_branch, temp, docs, changed_files,
          plan_generated_at, review_issues, parent_uuid, epic, filename, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        'plan-1',
        1,
        289,
        'Remove filename',
        'Migrate schema',
        'details',
        'pending',
        'medium',
        null,
        0,
        0,
        null,
        null,
        null,
        null,
        null,
        0,
        '[]',
        '[]',
        null,
        null,
        null,
        0,
        '289.plan.md',
        '2026-01-01T00:00:00Z',
        '2026-01-01T00:00:00Z'
      );

      db.prepare(
        'INSERT INTO plan_task (plan_uuid, task_index, title, description, done) VALUES (?, ?, ?, ?, ?)'
      ).run('plan-1', 0, 'task', 'desc', 0);
      db.prepare('INSERT INTO plan_dependency (plan_uuid, depends_on_uuid) VALUES (?, ?)').run(
        'plan-1',
        'dep-1'
      );
      db.prepare('INSERT INTO plan_tag (plan_uuid, tag) VALUES (?, ?)').run('plan-1', 'db');
      db.prepare(
        `INSERT INTO pr_status (
          id, pr_url, owner, repo, pr_number, title, state, draft, mergeable, head_sha,
          base_branch, head_branch, review_decision, check_rollup_state, merged_at,
          last_fetched_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        1,
        'https://github.com/example/repo/pull/1',
        'example',
        'repo',
        1,
        'PR title',
        'open',
        0,
        'MERGEABLE',
        'abc123',
        'main',
        'feature',
        null,
        'success',
        null,
        '2026-01-01T00:00:00Z',
        '2026-01-01T00:00:00Z',
        '2026-01-01T00:00:00Z'
      );
      db.prepare('INSERT INTO plan_pr (plan_uuid, pr_status_id) VALUES (?, ?)').run('plan-1', 1);

      runMigrations(db);

      const schemaVersion = db
        .query<{ version: number }, []>('SELECT version FROM schema_version')
        .get();
      expect(schemaVersion?.version).toBe(104);

      const planColumns = db
        .query<{ name: string }, []>("PRAGMA table_info('plan')")
        .all()
        .map((row) => row.name);
      expect(planColumns).not.toContain('filename');
      expect(planColumns).toContain('revision');

      const projectRow = db
        .query<{ uuid: string | null }, []>('SELECT uuid FROM project WHERE id = 1')
        .get();
      expect(projectRow?.uuid).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      );

      const taskRow = db
        .query<{ uuid: string | null; revision: number }, []>(
          'SELECT uuid, revision FROM plan_task WHERE plan_uuid = ?'
        )
        .get('plan-1');
      expect(taskRow?.uuid).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      );
      expect(taskRow?.revision).toBe(1);

      const planCount = db.query<{ count: number }, []>('SELECT count(*) AS count FROM plan').get();
      const taskCount = db
        .query<{ count: number }, []>('SELECT count(*) AS count FROM plan_task')
        .get();
      const dependencyCount = db
        .query<{ count: number }, []>('SELECT count(*) AS count FROM plan_dependency')
        .get();
      const tagCount = db
        .query<{ count: number }, []>('SELECT count(*) AS count FROM plan_tag')
        .get();
      const planPrCount = db
        .query<{ count: number }, []>('SELECT count(*) AS count FROM plan_pr')
        .get();
      const webhookCursor = db
        .query<{ last_event_id: number }, []>(
          'SELECT last_event_id FROM webhook_cursor WHERE id = 1'
        )
        .get();

      expect(planCount?.count).toBe(1);
      expect(taskCount?.count).toBe(1);
      expect(dependencyCount?.count).toBe(1);
      expect(tagCount?.count).toBe(1);
      expect(planPrCount?.count).toBe(1);
      expect(webhookCursor?.last_event_id).toBe(0);
    } finally {
      db.close(false);
    }
  });

  test('runMigrations upgrades schema version 12 to 16, deduping PR child rows and seeding webhook cursor', () => {
    const dbPath = path.join(tempDir, DATABASE_FILENAME);
    const db = new Database(dbPath);

    try {
      seedSchemaVersionTwelve(db);

      db.prepare(
        `INSERT INTO project (
          id, repository_id, remote_url, last_git_root, external_config_path, external_tasks_dir,
          remote_label, highest_plan_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        1,
        'repo-v12',
        null,
        '/tmp/repo-v12',
        null,
        null,
        null,
        1,
        '2026-03-20T00:00:00Z',
        '2026-03-20T00:00:00Z'
      );

      db.prepare(
        `
          INSERT INTO pr_status (
            id, pr_url, owner, repo, pr_number, author, title, state, draft, mergeable,
            head_sha, base_branch, head_branch, requested_reviewers, review_decision,
            check_rollup_state, merged_at, last_fetched_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
      ).run(
        1,
        'https://github.com/example/repo/pull/1',
        'example',
        'repo',
        1,
        'alice',
        'Test PR',
        'open',
        0,
        null,
        'sha',
        'main',
        'feature',
        '[]',
        null,
        null,
        null,
        '2026-03-20T00:00:00Z',
        '2026-03-20T00:00:00Z',
        '2026-03-20T00:00:00Z'
      );

      db.prepare(
        `
          INSERT INTO pr_check_run (
            pr_status_id, name, source, status, conclusion, details_url, started_at, completed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `
      ).run(1, 'tests', 'check_run', 'queued', null, null, null, null);
      db.prepare(
        `
          INSERT INTO pr_check_run (
            pr_status_id, name, source, status, conclusion, details_url, started_at, completed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `
      ).run(1, 'tests', 'check_run', 'completed', 'success', null, null, null);

      db.prepare(
        `
          INSERT INTO pr_review (pr_status_id, author, state, submitted_at)
          VALUES (?, ?, ?, ?)
        `
      ).run(1, 'reviewer', 'COMMENTED', '2026-03-20T00:01:00Z');
      db.prepare(
        `
          INSERT INTO pr_review (pr_status_id, author, state, submitted_at)
          VALUES (?, ?, ?, ?)
        `
      ).run(1, 'reviewer', 'APPROVED', '2026-03-20T00:02:00Z');
      db.prepare(
        `INSERT INTO plan (uuid, project_id, plan_id, title, status) VALUES (?, ?, ?, ?, ?)`
      ).run('plan-1', 1, 1, 'Plan 1', 'pending');
      db.prepare('INSERT INTO plan_pr (plan_uuid, pr_status_id) VALUES (?, ?)').run('plan-1', 1);

      runMigrations(db);

      const schemaVersion = db
        .query<{ version: number }, []>(
          'SELECT version FROM schema_version ORDER BY rowid DESC LIMIT 1'
        )
        .get();
      expect(schemaVersion?.version).toBe(104);

      const checkRows = db
        .query<{ count: number }, []>(
          "SELECT count(*) AS count FROM pr_check_run WHERE pr_status_id = 1 AND name = 'tests'"
        )
        .get();
      expect(checkRows?.count).toBe(1);

      // Verify the latest (completed/success) row survived, not the older queued one
      const survivingCheck = db
        .query<{ status: string; conclusion: string | null }, []>(
          "SELECT status, conclusion FROM pr_check_run WHERE pr_status_id = 1 AND name = 'tests'"
        )
        .get();
      expect(survivingCheck?.status).toBe('completed');
      expect(survivingCheck?.conclusion).toBe('success');

      const reviewRows = db
        .query<{ count: number }, []>(
          "SELECT count(*) AS count FROM pr_review WHERE pr_status_id = 1 AND author = 'reviewer'"
        )
        .get();
      expect(reviewRows?.count).toBe(1);

      // Verify the latest (APPROVED) review survived, not the older COMMENTED one
      const survivingReview = db
        .query<{ state: string; body: string | null }, []>(
          "SELECT state, body FROM pr_review WHERE pr_status_id = 1 AND author = 'reviewer'"
        )
        .get();
      expect(survivingReview?.state).toBe('APPROVED');
      expect(survivingReview?.body).toBeNull();

      const reviewColumns = db
        .query<{ name: string }, []>("PRAGMA table_info('pr_review')")
        .all()
        .map((column) => column.name);
      expect(reviewColumns).toContain('body');

      const cursorRow = db
        .query<{ id: number; last_event_id: number }, []>(
          'SELECT id, last_event_id FROM webhook_cursor'
        )
        .get();
      expect(cursorRow).toEqual({ id: 1, last_event_id: 0 });

      db.prepare("INSERT INTO plan_pr (plan_uuid, pr_status_id, source) VALUES (?, ?, 'auto')").run(
        'plan-1',
        1
      );
      const planPrRows = db
        .query<{ source: string }, []>(
          "SELECT source FROM plan_pr WHERE plan_uuid = 'plan-1' AND pr_status_id = 1 ORDER BY source"
        )
        .all();
      expect(planPrRows).toEqual([{ source: 'auto' }, { source: 'explicit' }]);

      const prStatusColumns = db
        .query<{ name: string }, []>("PRAGMA table_info('pr_status')")
        .all()
        .map((row) => row.name);
      expect(prStatusColumns).toContain('pr_updated_at');
      expect(
        db
          .query<{ name: string }, []>("PRAGMA table_info('pr_review_request')")
          .all()
          .map((row) => row.name)
      ).toEqual([
        'id',
        'pr_status_id',
        'reviewer',
        'last_event_at',
        'requested_at',
        'removed_at',
        'notified_at',
        'request_version',
      ]);

      const checkRunIndexColumns = db
        .query<{ name: string }, []>("PRAGMA index_info('idx_pr_check_run_unique')")
        .all()
        .map((row) => row.name);
      expect(checkRunIndexColumns).toEqual(['pr_status_id', 'name', 'source']);
    } finally {
      db.close(false);
    }
  });

  test('runMigrations backfills unique UUIDs for multiple projects and tasks', () => {
    const dbPath = path.join(tempDir, DATABASE_FILENAME);
    const db = new Database(dbPath);

    try {
      db.run('PRAGMA foreign_keys = ON');
      db.exec(`
        CREATE TABLE schema_version (
          version INTEGER NOT NULL DEFAULT 0,
          import_completed INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO schema_version (version, import_completed) VALUES (25, 1);

        CREATE TABLE project (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          repository_id TEXT NOT NULL UNIQUE,
          remote_url TEXT,
          last_git_root TEXT,
          external_config_path TEXT,
          external_tasks_dir TEXT,
          remote_label TEXT,
          highest_plan_id INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE plan (
          uuid TEXT NOT NULL PRIMARY KEY,
          project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
          plan_id INTEGER NOT NULL,
          title TEXT,
          goal TEXT,
          note TEXT,
          details TEXT,
          status TEXT NOT NULL DEFAULT 'pending',
          priority TEXT,
          branch TEXT,
          simple INTEGER,
          tdd INTEGER,
          discovered_from INTEGER,
          issue TEXT,
          pull_request TEXT,
          assigned_to TEXT,
          base_branch TEXT,
          base_commit TEXT,
          base_change_id TEXT,
          temp INTEGER,
          docs TEXT,
          changed_files TEXT,
          plan_generated_at TEXT,
          review_issues TEXT,
          docs_updated_at TEXT,
          lessons_applied_at TEXT,
          parent_uuid TEXT,
          epic INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE plan_task (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          plan_uuid TEXT NOT NULL REFERENCES plan(uuid) ON DELETE CASCADE,
          task_index INTEGER NOT NULL,
          title TEXT NOT NULL,
          description TEXT NOT NULL,
          done INTEGER NOT NULL DEFAULT 0,
          UNIQUE(plan_uuid, task_index)
        );

        CREATE TABLE project_setting (
          project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
          setting TEXT NOT NULL,
          value TEXT NOT NULL,
          PRIMARY KEY (project_id, setting)
        );
      `);

      for (let i = 1; i <= 5; i++) {
        db.prepare(
          `INSERT INTO project (id, repository_id, remote_url, last_git_root, external_config_path, external_tasks_dir, remote_label, highest_plan_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(i, `repo-${i}`, null, '/tmp/repo', null, null, null, 0, '2026-01-01Z', '2026-01-01Z');

        db.prepare(
          `INSERT INTO plan (uuid, project_id, plan_id, title, goal, status, epic, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(`plan-${i}`, i, i, `Plan ${i}`, 'Goal', 'pending', 0, '2026-01-01Z', '2026-01-01Z');

        for (let j = 0; j < 10; j++) {
          db.prepare(
            'INSERT INTO plan_task (plan_uuid, task_index, title, description, done) VALUES (?, ?, ?, ?, ?)'
          ).run(`plan-${i}`, j, `Task ${j}`, 'desc', 0);
        }
      }

      runMigrations(db);

      const projectUuids = db
        .query<{ uuid: string }, []>('SELECT uuid FROM project ORDER BY id')
        .all()
        .map((r) => r.uuid);
      expect(projectUuids).toHaveLength(5);
      const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
      for (const uuid of projectUuids) {
        expect(uuid).toMatch(uuidRe);
      }
      expect(new Set(projectUuids).size).toBe(5);

      const taskUuids = db
        .query<{ uuid: string }, []>('SELECT uuid FROM plan_task ORDER BY id')
        .all()
        .map((r) => r.uuid);
      expect(taskUuids).toHaveLength(50);
      for (const uuid of taskUuids) {
        expect(uuid).toMatch(uuidRe);
      }
      expect(new Set(taskUuids).size).toBe(50);
    } finally {
      db.close(false);
    }
  });

  test('runMigrations backfills sync identity metadata when upgrading from schema version 25', () => {
    const dbPath = path.join(tempDir, DATABASE_FILENAME);
    const db = new Database(dbPath);

    try {
      db.run('PRAGMA foreign_keys = ON');
      db.exec(`
        CREATE TABLE schema_version (
          version INTEGER NOT NULL DEFAULT 0,
          import_completed INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO schema_version (version, import_completed) VALUES (25, 1);

        CREATE TABLE project (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          repository_id TEXT NOT NULL UNIQUE,
          remote_url TEXT,
          last_git_root TEXT,
          external_config_path TEXT,
          external_tasks_dir TEXT,
          remote_label TEXT,
          highest_plan_id INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE plan (
          uuid TEXT NOT NULL PRIMARY KEY,
          project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
          plan_id INTEGER NOT NULL,
          title TEXT,
          goal TEXT,
          note TEXT,
          details TEXT,
          status TEXT NOT NULL DEFAULT 'pending',
          priority TEXT,
          branch TEXT,
          simple INTEGER,
          tdd INTEGER,
          discovered_from INTEGER,
          issue TEXT,
          pull_request TEXT,
          assigned_to TEXT,
          base_branch TEXT,
          base_commit TEXT,
          base_change_id TEXT,
          temp INTEGER,
          docs TEXT,
          changed_files TEXT,
          plan_generated_at TEXT,
          review_issues TEXT,
          docs_updated_at TEXT,
          lessons_applied_at TEXT,
          parent_uuid TEXT,
          epic INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE plan_task (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          plan_uuid TEXT NOT NULL REFERENCES plan(uuid) ON DELETE CASCADE,
          task_index INTEGER NOT NULL,
          title TEXT NOT NULL,
          description TEXT NOT NULL,
          done INTEGER NOT NULL DEFAULT 0,
          UNIQUE(plan_uuid, task_index)
        );

        CREATE TABLE project_setting (
          project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
          setting TEXT NOT NULL,
          value TEXT NOT NULL,
          PRIMARY KEY (project_id, setting)
        );
      `);

      db.prepare(
        `INSERT INTO project (
          id, repository_id, remote_url, last_git_root, external_config_path, external_tasks_dir,
          remote_label, highest_plan_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(1, 'repo-pre-26', null, '/tmp/repo', null, null, null, 1, '2026-01-01Z', '2026-01-01Z');
      db.prepare(
        `INSERT INTO plan (
          uuid, project_id, plan_id, title, goal, status, epic, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        1,
        1,
        'Plan',
        'Goal',
        'pending',
        0,
        '2026-01-01Z',
        '2026-01-01Z'
      );
      db.prepare(
        'INSERT INTO plan_task (plan_uuid, task_index, title, description, done) VALUES (?, ?, ?, ?, ?)'
      ).run('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 0, 'Task', 'Description', 0);
      db.prepare('INSERT INTO project_setting (project_id, setting, value) VALUES (?, ?, ?)').run(
        1,
        'featured',
        'true'
      );

      runMigrations(db);

      expect(
        db.query<{ version: number }, []>('SELECT version FROM schema_version').get()?.version
      ).toBe(104);
      expect(db.query<{ uuid: string }, []>('SELECT uuid FROM project').get()?.uuid).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      );
      const plan = db.query<{ revision: number }, []>('SELECT revision FROM plan').get();
      expect(plan?.revision).toBe(1);
      const task = db
        .query<{ uuid: string; revision: number }, []>('SELECT uuid, revision FROM plan_task')
        .get();
      expect(task?.uuid).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      );
      expect(task?.revision).toBe(1);
      const setting = db
        .query<{ revision: number; updated_at: string | null; updated_by_node: string | null }, []>(
          'SELECT revision, updated_at, updated_by_node FROM project_setting'
        )
        .get();
      expect(setting?.revision).toBe(1);
      expect(setting?.updated_at).toBeTruthy();
      expect(setting?.updated_by_node).toBeNull();
    } finally {
      db.close(false);
    }
  });

  test('runMigrations from v31 keeps the plan rows', () => {
    const dbPath = path.join(tempDir, DATABASE_FILENAME);
    const db = new Database(dbPath);

    try {
      runMigrations(db);
      restoreOldSyncTables(db);
      db.exec(`
        DROP TABLE IF EXISTS project_setting_canonical;
        DROP TABLE IF EXISTS plan_tag_canonical;
        DROP TABLE IF EXISTS plan_dependency_canonical;
        DROP TABLE IF EXISTS task_canonical;
        DROP TABLE IF EXISTS plan_canonical;
        DROP TABLE IF EXISTS plan_artifact_canonical;
        DROP TABLE IF EXISTS plan_artifact;

        DELETE FROM plan_tag;
        DELETE FROM plan_dependency;
        DELETE FROM plan_task;
        DELETE FROM plan;
        DELETE FROM project_setting;
        DELETE FROM project;
        DELETE FROM schema_version;
        INSERT INTO schema_version (version, import_completed, bootstrap_completed)
          VALUES (31, 1, 0);

        INSERT INTO project (
          id, uuid, repository_id, remote_url, last_git_root, external_config_path,
          external_tasks_dir, remote_label, highest_plan_id, created_at, updated_at
        ) VALUES (
          1, '11111111-1111-4111-8111-111111111111', 'repo-v31', NULL, '/tmp/repo',
          NULL, NULL, NULL, 2, '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z'
        );

        INSERT INTO plan (
          uuid, project_id, plan_id, title, goal, note, details, status, priority, branch,
          simple, tdd, discovered_from, issue, pull_request, assigned_to, base_branch,
          base_commit, base_change_id, temp, docs, changed_files, plan_generated_at,
          review_issues, docs_updated_at, lessons_applied_at, parent_uuid, epic,
          created_at, updated_at, revision
        ) VALUES
          (
            '22222222-2222-4222-8222-222222222222', 1, 1, 'Parent', 'Goal', 'Note',
            'Details', 'in_progress', 'high', 'branch-a', 1, 0, NULL, '[]', '[]',
            'agent', 'main', 'abc', 'change-a', 0, '["docs/a.md"]', '[]',
            '2026-01-03T00:00:00.000Z', '[]', '2026-01-04T00:00:00.000Z',
            '2026-01-05T00:00:00.000Z', NULL, 1, '2026-01-01T00:00:00.000Z',
            '2026-01-06T00:00:00.000Z', 7
          ),
          (
            '33333333-3333-4333-8333-333333333333', 1, 2, 'Child', NULL, NULL,
            NULL, 'pending', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
            NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
            '22222222-2222-4222-8222-222222222222', 0, '2026-01-07T00:00:00.000Z',
            '2026-01-08T00:00:00.000Z', 3
          );

        INSERT INTO plan_task (
          id, plan_uuid, task_index, title, description, done, uuid, revision
        ) VALUES
          (
            10, '22222222-2222-4222-8222-222222222222', 0, 'Task A',
            'Description A', 0, '44444444-4444-4444-8444-444444444444', 5
          ),
          (
            11, '33333333-3333-4333-8333-333333333333', 0, 'Task B',
            'Description B', 1, '55555555-5555-4555-8555-555555555555', 2
          );

        INSERT INTO plan_dependency (plan_uuid, depends_on_uuid)
          VALUES (
            '22222222-2222-4222-8222-222222222222',
            '33333333-3333-4333-8333-333333333333'
          );
        INSERT INTO plan_tag (plan_uuid, tag)
          VALUES ('22222222-2222-4222-8222-222222222222', 'sync');
        INSERT INTO project_setting (
          project_id, setting, value, revision, updated_at, updated_by_node
        ) VALUES (
          1, 'color', '"red"', 4, '2026-01-09T00:00:00.000Z', 'node-a'
        );
      `);

      const readPlanRows = (): unknown[] => [
        db.query('SELECT uuid, revision, updated_at, base_commit FROM plan ORDER BY plan_id').all(),
        db.query('SELECT * FROM plan_task ORDER BY id').all(),
        db.query('SELECT * FROM plan_dependency').all(),
        db.query('SELECT * FROM plan_tag').all(),
        db.query('SELECT * FROM project_setting').all(),
      ];
      const before = readPlanRows();

      runMigrations(db);

      expect(readPlanRows()).toEqual(before);
    } finally {
      db.close(false);
    }
  });

  test('runMigrations from v34 keeps the artifacts', () => {
    const dbPath = path.join(tempDir, DATABASE_FILENAME);
    const db = new Database(dbPath);

    try {
      runMigrations(db);
      const project = getOrCreateProject(db, 'repo-v35-artifacts', {
        origin: 'created',
        uuid: '11111111-1111-4111-8111-111111111111',
      });
      upsertPlanInTransaction(db, project.id, {
        uuid: '22222222-2222-4222-8222-222222222222',
        planId: 1,
        title: 'Artifact plan',
      });
      db.prepare(
        `
          INSERT INTO plan_artifact (
            uuid, plan_uuid, project_uuid, filename, mime_type, size, sha256,
            message, storage_path, deleted_at, created_at, updated_at, revision
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
      ).run(
        '33333333-3333-4333-8333-333333333333',
        '22222222-2222-4222-8222-222222222222',
        '11111111-1111-4111-8111-111111111111',
        'trace.log',
        'text/plain',
        12,
        'abc123',
        'trace',
        '/tmp/trace.log',
        null,
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z',
        4
      );
      restoreOldSyncTables(db);
      db.exec(`
        DROP TABLE plan_artifact_canonical;
        DELETE FROM schema_version;
        INSERT INTO schema_version (version, import_completed, bootstrap_completed)
          VALUES (34, 1, 0);
      `);

      runMigrations(db);

      expect(
        db
          .query<{ uuid: string; plan_uuid: string; revision: number }, []>(
            'SELECT uuid, plan_uuid, revision FROM plan_artifact'
          )
          .get()
      ).toEqual({
        uuid: '33333333-3333-4333-8333-333333333333',
        plan_uuid: '22222222-2222-4222-8222-222222222222',
        revision: 4,
      });
    } finally {
      db.close(false);
    }
  });

  test('runMigrations v90 drops the node sync tables and keeps plan, task, and artifact rows', () => {
    const db = openDatabase(path.join(tempDir, DATABASE_FILENAME));
    const count = (table: string): number =>
      db.query<{ count: number }, []>(`SELECT COUNT(*) AS count FROM ${table}`).get()!.count;

    try {
      restoreOldSyncTables(db);
      db.exec(`
        CREATE TABLE tim_node (
          node_id TEXT PRIMARY KEY,
          role TEXT NOT NULL CHECK(role IN ('main', 'persistent', 'ephemeral')),
          label TEXT,
          token_hash TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE tim_node_cursor (
          node_id TEXT PRIMARY KEY,
          last_known_sequence_id INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE artifact_transfer (
          artifact_uuid TEXT NOT NULL REFERENCES plan_artifact(uuid) ON DELETE CASCADE,
          node_id TEXT NOT NULL,
          direction TEXT NOT NULL CHECK(direction IN ('upload', 'download')),
          status TEXT NOT NULL
            CHECK(status IN ('pending', 'in_progress', 'succeeded', 'failed')),
          last_attempt_at TEXT,
          last_error TEXT,
          attempts INTEGER NOT NULL DEFAULT 0,
          succeeded_at TEXT,
          PRIMARY KEY (artifact_uuid, node_id, direction)
        );
        INSERT INTO project (id, uuid, repository_id) VALUES (1, 'project-1', 'repo-1');
        INSERT INTO plan (uuid, project_id, plan_id, title) VALUES ('plan-1', 1, 1, 'Plan');
        INSERT INTO plan_task (uuid, plan_uuid, task_index, title, description)
          VALUES ('task-1', 'plan-1', 0, 'Task', '');
        INSERT INTO plan_artifact (
          uuid, plan_uuid, project_uuid, filename, mime_type, size, sha256, storage_path
        ) VALUES ('artifact-1', 'plan-1', 'project-1', 'a.txt', 'text/plain', 1, 'hash', '/tmp/a');
        INSERT INTO artifact_transfer (artifact_uuid, node_id, direction, status)
          VALUES ('artifact-1', 'laptop', 'upload', 'succeeded');
        INSERT INTO tim_node VALUES ('laptop', 'persistent', NULL, NULL, '2026-01-01', '2026-01-01');
        INSERT INTO tim_node_cursor VALUES ('laptop', 3, '2026-01-01');
        UPDATE schema_version SET version = 89;
      `);

      runMigrations(db);

      expect(db.query('SELECT version FROM schema_version').all()).toEqual([{ version: 104 }]);
      const tables = db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map(({ name }) => name);
      for (const table of ['tim_node', 'tim_node_cursor', 'artifact_transfer']) {
        expect(tables).not.toContain(table);
      }
      for (const table of ['project', 'plan', 'plan_task', 'plan_artifact']) {
        expect([table, count(table)]).toEqual([table, 1]);
      }
      expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close(false);
    }
  });

  test('runMigrations v98 converts projects without a remote to local__ IDs', async () => {
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'config');
    const storageDir = path.join(tempDir, 'config', 'tim', 'repositories');
    const repoA = path.join(tempDir, 'repoA');
    const wsDir = path.join(tempDir, 'ws-dir');
    const notesDir = path.join(tempDir, 'notes');
    const sharedDir = path.join(tempDir, 'shared');
    for (const dir of [repoA, wsDir, notesDir, sharedDir]) {
      await fs.mkdir(dir, { recursive: true });
    }
    // Storage under the old ID of project 1, and under both IDs of project 4.
    await fs.mkdir(path.join(storageDir, 'repoA', '.rmfilter', 'config'), { recursive: true });
    await fs.writeFile(path.join(storageDir, 'repoA', '.rmfilter', 'config', 'tim.yml'), 'a: 1\n');
    await fs.mkdir(path.join(storageDir, 'Notes'), { recursive: true });
    await fs.mkdir(path.join(storageDir, 'local__u4'), { recursive: true });

    const db = openDatabase(path.join(tempDir, DATABASE_FILENAME));
    try {
      db.prepare(
        `INSERT INTO project (id, uuid, repository_id, remote_url, last_git_root, name, origin, kind,
           external_config_path, external_tasks_dir)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'repository', ?, ?)`
      ).run(
        1,
        'u1',
        'repoA',
        null,
        repoA,
        'repoA',
        'created',
        path.join(storageDir, 'repoA', '.rmfilter', 'config', 'tim.yml'),
        path.join(storageDir, 'repoA', 'tasks')
      );
      const insertProject = db.prepare(
        `INSERT INTO project (id, uuid, repository_id, remote_url, last_git_root, name, origin, kind)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'repository')`
      );
      insertProject.run(2, 'u2', `workspace:${wsDir}`, null, null, null, 'discovered');
      insertProject.run(
        3,
        'u3',
        'github.com__acme__repo',
        'https://github.com/acme/repo.git',
        '/src/acme',
        'acme/repo',
        'created'
      );
      insertProject.run(4, 'u4', 'Notes', null, notesDir, 'Notes', 'created');
      insertProject.run(5, 'u5', 'other', null, sharedDir, null, 'discovered');
      insertProject.run(6, 'u6', 'github.com__acme__no-url', null, null, 'acme/no-url', 'created');
      db.exec(`
        INSERT INTO plan (uuid, project_id, plan_id, title) VALUES ('plan-1', 1, 1, 'Plan');
        INSERT INTO project_setting (project_id, setting, value) VALUES (1, 'color', '"red"');
      `);
      db.prepare(
        'INSERT INTO workspace (project_id, workspace_path, workspace_type) VALUES (?, ?, ?)'
      ).run(4, notesDir, 0);
      db.prepare(
        'INSERT INTO workspace (project_id, workspace_path, workspace_type) VALUES (?, ?, ?)'
      ).run(3, sharedDir, 0);
      db.run('UPDATE schema_version SET version = 97');

      runMigrations(db);

      expect(db.query('SELECT version FROM schema_version').all()).toEqual([{ version: 104 }]);
      expect(
        db
          .query(
            'SELECT id, repository_id, name, last_git_root, external_config_path, external_tasks_dir FROM project ORDER BY id'
          )
          .all()
      ).toEqual([
        {
          id: 1,
          repository_id: 'local__u1',
          name: 'repoA',
          last_git_root: repoA,
          external_config_path: path.join(
            storageDir,
            'local__u1',
            '.rmfilter',
            'config',
            'tim.yml'
          ),
          external_tasks_dir: path.join(storageDir, 'local__u1', 'tasks'),
        },
        {
          id: 2,
          repository_id: 'local__u2',
          name: 'ws-dir',
          last_git_root: wsDir,
          external_config_path: null,
          external_tasks_dir: null,
        },
        {
          id: 3,
          repository_id: 'github.com__acme__repo',
          name: 'acme/repo',
          last_git_root: '/src/acme',
          external_config_path: null,
          external_tasks_dir: null,
        },
        {
          id: 4,
          repository_id: 'local__u4',
          name: 'Notes',
          last_git_root: notesDir,
          external_config_path: null,
          external_tasks_dir: null,
        },
        {
          id: 5,
          repository_id: 'local__u5',
          name: 'other',
          last_git_root: sharedDir,
          external_config_path: null,
          external_tasks_dir: null,
        },
        {
          id: 6,
          repository_id: 'github.com__acme__no-url',
          name: 'acme/no-url',
          last_git_root: null,
          external_config_path: null,
          external_tasks_dir: null,
        },
      ]);

      // Plans and settings stay with the converted project.
      expect(db.query('SELECT project_id FROM plan').all()).toEqual([{ project_id: 1 }]);
      expect(db.query('SELECT project_id, setting FROM project_setting').all()).toEqual([
        { project_id: 1, setting: 'color' },
      ]);

      // Known locations become primary workspaces. A path of another project is skipped.
      expect(
        db
          .query(
            'SELECT project_id, workspace_path, workspace_type FROM workspace ORDER BY project_id'
          )
          .all()
      ).toEqual([
        { project_id: 1, workspace_path: await fs.realpath(repoA), workspace_type: 1 },
        { project_id: 2, workspace_path: await fs.realpath(wsDir), workspace_type: 1 },
        { project_id: 3, workspace_path: sharedDir, workspace_type: 0 },
        { project_id: 4, workspace_path: notesDir, workspace_type: 1 },
      ]);

      // The storage directory moves, unless the target exists.
      expect(
        await fs.readFile(
          path.join(storageDir, 'local__u1', '.rmfilter', 'config', 'tim.yml'),
          'utf8'
        )
      ).toBe('a: 1\n');
      expect(await fs.stat(path.join(storageDir, 'repoA')).catch(() => null)).toBeNull();
      expect((await fs.stat(path.join(storageDir, 'Notes'))).isDirectory()).toBe(true);
    } finally {
      db.close(false);
    }
  });

  test('runMigrations v97 adds project metadata and backfills origin and name', () => {
    const db = openDatabase(path.join(tempDir, DATABASE_FILENAME));
    const previousUser = process.env.USER;
    process.env.USER = 'alice';
    try {
      // Make the database look like version 96.
      db.exec(`
        DROP INDEX idx_project_name;
        ALTER TABLE project DROP COLUMN name;
        ALTER TABLE project DROP COLUMN description;
        ALTER TABLE project DROP COLUMN kind;
        ALTER TABLE project DROP COLUMN origin;
        ALTER TABLE project DROP COLUMN archived_at;
        INSERT INTO project (id, uuid, repository_id) VALUES
          (1, 'p1', 'github.com__alice__with-plan'),
          (2, 'p2', 'github.com__acme__primary-only'),
          (3, 'p3', 'setting-only'),
          (4, 'p4', 'Downloads'),
          (5, 'p5', 'gitlab.com__alice__with-plan'),
          (6, 'p6', 'github.com__acme__standard-workspace-only');
        INSERT INTO plan (uuid, project_id, plan_id, title) VALUES
          ('plan-1', 1, 1, 'Plan'),
          ('plan-5', 5, 1, 'Plan');
        INSERT INTO workspace (project_id, workspace_path, workspace_type) VALUES
          (2, '/tmp/primary', 1),
          (6, '/tmp/standard', 0);
        INSERT INTO project_setting (project_id, setting, value) VALUES (3, 'color', '"red"');
        UPDATE schema_version SET version = 96;
      `);

      runMigrations(db);

      expect(db.query('SELECT version FROM schema_version').all()).toEqual([{ version: 104 }]);
      expect(
        db
          .query('SELECT id, name, description, kind, origin, archived_at FROM project ORDER BY id')
          .all()
      ).toEqual([
        {
          id: 1,
          name: 'with-plan',
          description: null,
          kind: 'repository',
          origin: 'created',
          archived_at: null,
        },
        {
          id: 2,
          name: 'acme/primary-only',
          description: null,
          kind: 'repository',
          origin: 'created',
          archived_at: null,
        },
        {
          id: 3,
          name: 'setting-only',
          description: null,
          kind: 'repository',
          origin: 'created',
          archived_at: null,
        },
        {
          id: 4,
          // v98 converts this project without a remote to a local__ ID and keeps its old name.
          name: 'Downloads',
          description: null,
          kind: 'repository',
          origin: 'discovered',
          archived_at: null,
        },
        {
          id: 5,
          name: 'with-plan 2',
          description: null,
          kind: 'repository',
          origin: 'created',
          archived_at: null,
        },
        {
          id: 6,
          name: null,
          description: null,
          kind: 'repository',
          origin: 'discovered',
          archived_at: null,
        },
      ]);
      expect(() => db.prepare('UPDATE project SET name = ? WHERE id = 4').run('WITH-PLAN')).toThrow(
        /UNIQUE/
      );
    } finally {
      if (previousUser === undefined) {
        delete process.env.USER;
      } else {
        process.env.USER = previousUser;
      }
      db.close(false);
    }
  });

  test('runMigrations v91 drops project.sync_announced_at and keeps the project schema', () => {
    const db = openDatabase(path.join(tempDir, DATABASE_FILENAME));
    const schemaObjects = (): unknown[] =>
      db
        .query(
          `SELECT type, name FROM sqlite_master
           WHERE type IN ('index', 'trigger') AND tbl_name IN ('project', 'plan')
           ORDER BY type, name`
        )
        .all();
    const projectColumns = (): string[] =>
      db
        .query<{ name: string }, []>('PRAGMA table_info(project)')
        .all()
        .map(({ name }) => name);

    try {
      const objects = schemaObjects();
      const columns = projectColumns();
      expect(columns).not.toContain('sync_announced_at');
      restoreOldSyncTables(db);
      db.exec(`
        ALTER TABLE project ADD COLUMN sync_announced_at TEXT;
        INSERT INTO project (id, uuid, repository_id, highest_plan_id, sync_announced_at)
          VALUES (1, 'project-1', 'repo-1', 7, '2026-01-01');
        INSERT INTO plan (uuid, project_id, plan_id, title) VALUES ('plan-1', 1, 1, 'Plan');
        UPDATE schema_version SET version = 90;
      `);

      runMigrations(db);

      expect(db.query('SELECT version FROM schema_version').all()).toEqual([{ version: 104 }]);
      expect(projectColumns()).toEqual(columns);
      expect(schemaObjects()).toEqual(objects);
      expect(db.query('SELECT uuid, highest_plan_id FROM project').all()).toEqual([
        { uuid: 'project-1', highest_plan_id: 7 },
      ]);
      expect(() =>
        db.run("INSERT INTO project (uuid, repository_id) VALUES ('project-1', 'repo-2')")
      ).toThrow('UNIQUE');
      db.run('DELETE FROM project WHERE id = 1');
      expect(db.query('SELECT COUNT(*) AS count FROM plan').get()).toEqual({ count: 0 });
    } finally {
      db.close(false);
    }
  });

  test('runMigrations v94 drops the assignment table', () => {
    const db = openDatabase(path.join(tempDir, DATABASE_FILENAME));
    const schemaNames = (): string[] =>
      db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE name IN ('assignment', 'idx_assignment_workspace_id')"
        )
        .all()
        .map(({ name }) => name);

    try {
      db.exec(`
        CREATE TABLE assignment (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
          plan_uuid TEXT NOT NULL,
          plan_id INTEGER,
          workspace_id INTEGER REFERENCES workspace(id) ON DELETE SET NULL,
          claimed_by_user TEXT,
          status TEXT,
          assigned_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(project_id, plan_uuid)
        );
        CREATE INDEX idx_assignment_workspace_id ON assignment(workspace_id);
        INSERT INTO project (id, uuid, repository_id) VALUES (1, 'project-1', 'repo-1');
        INSERT INTO plan (uuid, project_id, plan_id, title) VALUES ('plan-1', 1, 1, 'Plan');
        INSERT INTO assignment (project_id, plan_uuid, plan_id, assigned_at, updated_at)
          VALUES (1, 'plan-1', 1, '2026-01-01', '2026-01-01');
        UPDATE schema_version SET version = 93;
      `);
      expect(schemaNames().toSorted()).toEqual(['assignment', 'idx_assignment_workspace_id']);

      runMigrations(db);

      expect(db.query('SELECT version FROM schema_version').all()).toEqual([{ version: 104 }]);
      expect(schemaNames()).toEqual([]);
      expect(db.query('SELECT uuid FROM plan').all()).toEqual([{ uuid: 'plan-1' }]);
    } finally {
      db.close(false);
    }
  });

  test.each([88, 89, 91])(
    'runMigrations from v%i keeps the applied operations, the plan data, and the tombstones',
    async (version) => {
      const db = openDatabase(path.join(tempDir, DATABASE_FILENAME));
      const projectUuid = '11111111-1111-4111-8111-111111111111';
      const planUuid = '22222222-2222-4222-8222-222222222222';
      const deletedUuid = '33333333-3333-4333-8333-333333333333';
      const options = { originNodeId: 'node' };
      const keptTables = ['project', 'plan', 'plan_task', 'sync_tombstone'];
      const readKeptTables = (): unknown[] =>
        keptTables.map((table) => db.query(`SELECT * FROM ${table}`).all());

      try {
        // A remote-based ID, so that the conversion of IDs without a remote (v98) keeps it.
        getOrCreateProject(db, 'example.com__acme__repo-1', {
          origin: 'created',
          uuid: projectUuid,
          highestPlanId: 3,
        });
        for (const [index, uuid] of [deletedUuid, planUuid].entries()) {
          const input = { projectUuid, planUuid: uuid, numericPlanId: index + 1, title: 'Plan' };
          applyOperation(db, await createPlanOperation(input, options));
        }
        applyOperation(
          db,
          await deletePlanOperation(projectUuid, { planUuid: deletedUuid }, options)
        );
        const kept = readKeptTables();
        expect(kept.map((rows) => (rows as unknown[]).length)).toEqual([1, 1, 0, 1]);

        // This plan.create asked for ID 1 and got ID 2.
        const create = await createPlanOperation(
          { projectUuid, planUuid, numericPlanId: 1, title: 'Plan' },
          options
        );
        restoreOldSyncTables(db);
        const insert = db.prepare(`
          INSERT INTO sync_operation (
            operation_uuid, project_uuid, origin_node_id, batch_id, local_sequence, target_type,
            target_key, operation_type, payload, status, created_at, updated_at, acked_at,
            ack_metadata
          ) VALUES (?, ?, 'node', ?, ?, 'plan', ?, ?, ?, ?, 'created', 'updated', ?, ?)
        `);
        const payload = JSON.stringify(create.op);
        const statuses = ['applied', 'applied', 'rejected', 'conflict', 'cleared_rejected'];
        for (const [index, status] of statuses.entries()) {
          insert.run(
            index === 0 ? create.operationUuid : `operation-${index}`,
            projectUuid,
            index === 0 ? 'batch' : null,
            index,
            create.targetKey,
            create.op.type,
            payload,
            status,
            index === 0 ? 'acked' : null,
            index === 0 ? JSON.stringify({ resolvedNumericPlanId: 2, sequenceIds: [4] }) : null
          );
        }
        db.run(
          `INSERT INTO sync_operation_plan_ref VALUES ('${create.operationUuid}', 'p', 'u', 'target')`
        );
        db.run("INSERT INTO sync_conflict VALUES ('conflict', 'operation-3', 'stale_revision')");
        db.run('UPDATE schema_version SET version = ?', [version]);

        runMigrations(db);

        expect(db.query('SELECT version FROM schema_version').all()).toEqual([{ version: 104 }]);
        expect(readKeptTables()).toEqual(kept);
        const common = {
          project_uuid: projectUuid,
          origin_node_id: 'node',
          target_key: create.targetKey,
          operation_type: 'plan.create',
          payload,
          created_at: 'created',
        };
        expect(db.query('SELECT * FROM sync_operation ORDER BY rowid').all()).toEqual([
          {
            ...common,
            operation_uuid: create.operationUuid,
            batch_id: 'batch',
            resolved_plan_id: 2,
            applied_at: 'acked',
          },
          {
            ...common,
            operation_uuid: 'operation-1',
            batch_id: null,
            resolved_plan_id: null,
            applied_at: 'updated',
          },
        ]);

        // A replay of the kept operation returns its result, and a new write applies.
        expect(applyOperation(db, create)).toEqual({
          operationUuid: create.operationUuid,
          resolvedNumericPlanId: 2,
        });
        expect(readKeptTables()).toEqual(kept);
        applyOperation(
          db,
          await addPlanTagOperation(projectUuid, { planUuid, tag: 'new' }, options)
        );
        expect(db.query('SELECT tag FROM plan_tag').all()).toEqual([{ tag: 'new' }]);
        expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
      } finally {
        db.close(false);
      }
    }
  );

  describe('removal of the canonical tables', () => {
    const PLAN_TABLES = Object.values(CANONICAL_TABLES);
    const readPlanTables = (db: Database): unknown[] =>
      PLAN_TABLES.map((table) => [table, db.query(`SELECT * FROM ${table}`).all()]);

    /** Creates a database file of an old version, with one row or more in each plan table. */
    function createOldDatabase(version: number, changes: string): string {
      const dbPath = path.join(tempDir, DATABASE_FILENAME);
      const db = openDatabase(dbPath);
      db.exec(`
        INSERT INTO project (id, uuid, repository_id) VALUES (1, 'project-1', 'repo-1');
        INSERT INTO plan (uuid, project_id, plan_id, title, details, base_commit, revision) VALUES
          ('plan-1', 1, 1, 'Parent', 'Text', 'abc', 4), ('plan-2', 1, 2, 'Child', NULL, NULL, 1);
        UPDATE plan SET parent_uuid = 'plan-1' WHERE uuid = 'plan-2';
        INSERT INTO plan_task (uuid, plan_uuid, task_index, title, description, revision) VALUES
          ('task-1', 'plan-1', 0, 'First', 'One', 2), ('task-2', 'plan-1', 1, 'Second', 'Two', 1);
        INSERT INTO plan_dependency VALUES ('plan-1', 'plan-2');
        INSERT INTO plan_tag VALUES ('plan-1', 'tag');
        INSERT INTO project_setting (project_id, setting, value, revision) VALUES (1, 'color', '1', 3);
        INSERT INTO plan_artifact (
          uuid, plan_uuid, project_uuid, filename, mime_type, size, sha256, storage_path
        ) VALUES ('artifact-1', 'plan-1', 'project-1', 'a.txt', 'text/plain', 1, 'hash', '/tmp/a');
      `);
      restoreOldSyncTables(db);
      db.exec(changes);
      db.run('UPDATE schema_version SET version = ?', [version]);
      db.close();
      return dbPath;
    }

    test.each([88, 89, 92])(
      'an upgrade from v%i keeps all visible rows, also when the canonical rows are different',
      (version) => {
        const dbPath = createOldDatabase(
          version,
          `UPDATE plan_canonical SET title = 'Old title', revision = 9;
           UPDATE task_canonical SET done = 1;
           DELETE FROM plan_tag_canonical;
           DELETE FROM project_setting_canonical;`
        );
        const oldDb = new Database(dbPath);
        const before = readPlanTables(oldDb);
        oldDb.close();

        const db = openDatabase(dbPath);
        try {
          expect(readPlanTables(db)).toEqual(before);
          expect(db.query('SELECT version FROM schema_version').all()).toEqual([{ version: 104 }]);
          expect(
            db.query("SELECT name FROM sqlite_master WHERE name LIKE '%canonical%'").all()
          ).toEqual([]);
          expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
        } finally {
          db.close(false);
        }
      }
    );

    test.each([
      [
        'plan',
        "DELETE FROM plan WHERE uuid = 'plan-2'",
        'Plan 2 "Child" of project repo-1, UUID plan-2 (table plan_canonical)',
      ],
      [
        'task',
        "DELETE FROM plan_task WHERE uuid = 'task-2'",
        'Task "Second" of plan 1 "Parent" of project repo-1 (table task_canonical, id 2)',
      ],
      [
        'project setting',
        'DELETE FROM project_setting',
        'Setting "color" of project repo-1 (table project_setting_canonical, project_id 1)',
      ],
      [
        'artifact',
        'DELETE FROM plan_artifact',
        'Artifact "a.txt" of plan 1 "Parent" of project repo-1, UUID artifact-1 (table plan_artifact_canonical)',
      ],
    ])(
      'a %s that only a canonical table has stops the upgrade before the first migration',
      (_type, deleteVisibleRow, description) => {
        const dbPath = createOldDatabase(88, deleteVisibleRow);
        const readContent = (): Buffer => {
          const db = new Database(dbPath);
          try {
            return db.serialize();
          } finally {
            db.close();
          }
        };
        const before = readContent();

        expect(() => openDatabase(dbPath)).toThrow(
          `Rows that exist only in an obsolete table: 1.\n- ${description}\nNothing was changed.`
        );

        expect(readContent().equals(before)).toBe(true);
      }
    );

    test('the error of the upgrade lists 20 rows and gives the total number', () => {
      const dbPath = createOldDatabase(
        92,
        Array.from(
          { length: 25 },
          (_, index) =>
            `INSERT INTO plan_canonical (uuid, project_id, plan_id, title)
             VALUES ('lost-${index}', 1, ${index + 10}, 'Lost');`
        ).join('\n')
      );

      expect(() => openDatabase(dbPath)).toThrow(
        /obsolete table: 25\.\n(- Plan \d+ "Lost" .*\n){20}- and 5 more\nNothing was changed/
      );
    });

    test.each([
      [
        'a deleted plan with a task and an artifact',
        `DELETE FROM plan WHERE uuid = 'plan-1';
         INSERT INTO sync_tombstone VALUES ('plan', 'plan:plan-1', 'project-1', 'op', 5, 'now', 'node', NULL);`,
      ],
      [
        'a deleted task',
        `DELETE FROM plan_task WHERE uuid = 'task-2';
         INSERT INTO sync_tombstone VALUES ('task', 'task:task-2', 'project-1', 'op', 2, 'now', 'node', NULL);`,
      ],
      [
        'a deleted artifact',
        `DELETE FROM plan_artifact;
         INSERT INTO sync_tombstone
           VALUES ('plan_artifact', 'artifact-1', 'project-1', 'op', 2, 'now', 'node', 'plan-1');`,
      ],
      [
        'a task that has a new UUID in the visible table',
        "UPDATE plan_task SET uuid = 'new-uuid' WHERE uuid = 'task-2'",
      ],
      ['a task without a UUID', "UPDATE task_canonical SET uuid = NULL WHERE uuid = 'task-2'"],
      [
        'a plan with an empty UUID that an import replaced',
        "INSERT INTO plan_canonical (uuid, project_id, plan_id, title) VALUES ('', 1, 2, 'Child')",
      ],
    ])('%s does not stop the upgrade', (_name, changes) => {
      const dbPath = createOldDatabase(88, changes);
      const oldDb = new Database(dbPath);
      const before = readPlanTables(oldDb);
      oldDb.close();

      const db = openDatabase(dbPath);
      try {
        expect(readPlanTables(db)).toEqual(before);
      } finally {
        db.close(false);
      }
    });
  });

  test('runMigrations v103 gives each job its own UUID, and queues no old job', () => {
    const server = new PlanServerFixture();
    const db = new Database(path.join(tempDir, DATABASE_FILENAME));
    try {
      runMigrations(db);
      db.exec(`
        DROP TABLE pending_result;
        DROP INDEX idx_job_uuid_unique;
        ALTER TABLE job DROP COLUMN uuid;
        ALTER TABLE job DROP COLUMN host_id;
        ALTER TABLE job DROP COLUMN send_to_server;
        INSERT INTO job (job_type, status, pid, started_at, created_at, updated_at) VALUES
          ('agent', 'completed', 1, 't1', 't1', 't1'),
          ('proof', 'running', 2, 't2', 't2', 't2'),
          ('agent', 'failed', 3, 't3', 't3', 't3');
        UPDATE schema_version SET version = 102;
      `);

      runMigrations(db);

      const jobs = db
        .query<{ uuid: string; host_id: null; job_type: string }, []>(
          'SELECT uuid, host_id, job_type FROM job ORDER BY id'
        )
        .all();
      expect(jobs.map((job) => job.job_type)).toEqual(['agent', 'proof', 'agent']);
      expect(new Set(jobs.map((job) => job.uuid)).size).toBe(3);
      for (const job of jobs) {
        expect(job.uuid).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
        );
        expect(job.host_id).toBeNull();
      }
      expect(() => db.run('UPDATE job SET uuid = ?', [jobs[0].uuid])).toThrow(
        'UNIQUE constraint failed'
      );
      expect(db.query('SELECT * FROM pending_result').all()).toEqual([]);

      // An old job can still end on a remote host, but it is not sent.
      server.attach(db);
      expect(reconcileDeadJobs(db, { isProcessAlive: () => false })).toMatchObject([
        { uuid: jobs[1].uuid, status: 'failed' },
      ]);
      expect(db.query('SELECT * FROM pending_result').all()).toEqual([]);
    } finally {
      server.close();
      db.close(false);
    }
  });

  test('runMigrations v104 gives each review its own UUID, and queues no old review', () => {
    const server = new PlanServerFixture();
    const db = new Database(path.join(tempDir, DATABASE_FILENAME));
    try {
      runMigrations(db);
      server.attach(db);
      db.exec(`
        INSERT INTO project (id, uuid, repository_id) VALUES (1, 'project', 'repo');
        DROP INDEX idx_review_uuid_unique;
        ALTER TABLE review DROP COLUMN uuid;
        INSERT INTO review (project_id, pr_url, status, created_at, updated_at) VALUES
          (1, 'https://github.com/acme/app/pull/1', 'complete', 't1', 't1'),
          (1, 'https://github.com/acme/app/pull/1', 'error', 't2', 't2'),
          (1, 'https://github.com/acme/app/pull/2', 'complete', 't3', 't3');
        UPDATE schema_version SET version = 103;
      `);

      runMigrations(db);

      const uuids = db
        .query<{ uuid: string }, []>('SELECT uuid FROM review ORDER BY id')
        .all()
        .map(({ uuid }) => uuid);
      expect(new Set(uuids).size).toBe(3);
      for (const uuid of uuids) {
        expect(uuid).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
        );
      }
      expect(() => db.run('UPDATE review SET uuid = ?', [uuids[0]])).toThrow(
        'UNIQUE constraint failed'
      );
      expect(db.query('SELECT * FROM pending_result').all()).toEqual([]);
    } finally {
      server.close();
      db.close(false);
    }
  });

  test.each([80, 83])('runMigrations adds the correct tables to a database at v%i', (version) => {
    const db = new Database(path.join(tempDir, DATABASE_FILENAME));
    const getTables = (): string[] =>
      db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'correct_%' ORDER BY name"
        )
        .all()
        .map(({ name }) => name);

    try {
      runMigrations(db);
      const tables = getTables();
      expect(tables).toContain('correct_class');
      db.run('PRAGMA foreign_keys = OFF');
      for (const table of tables) {
        db.run(`DROP TABLE ${table}`);
      }
      restoreOldSyncTables(db);
      db.run('UPDATE schema_version SET version = ?', [version]);

      runMigrations(db);

      expect(getTables()).toEqual(tables);
      expect(db.query('SELECT version FROM schema_version').all()).toEqual([{ version: 104 }]);
    } finally {
      db.close(false);
    }
  });

  test('runMigrations v85 keeps the inbox items, and allows only a report without a PR URL', () => {
    const db = new Database(path.join(tempDir, DATABASE_FILENAME));
    const getIndexes = (): unknown[] =>
      db
        .query(
          "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'inbox_item' ORDER BY name"
        )
        .all();

    try {
      runMigrations(db);
      restoreOldSyncTables(db);
      db.exec(`
        DROP TABLE inbox_item;
        CREATE TABLE inbox_item (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project_id INTEGER REFERENCES project(id) ON DELETE CASCADE,
          kind TEXT NOT NULL,
          pr_url TEXT NOT NULL,
          pr_number INTEGER,
          repo TEXT,
          pr_title TEXT,
          actor TEXT,
          event_count INTEGER NOT NULL DEFAULT 1,
          summary TEXT,
          dedupe_key TEXT NOT NULL UNIQUE,
          first_event_at TEXT NOT NULL,
          last_event_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          read_at TEXT,
          dismissed_at TEXT
        );
        INSERT INTO project (id, repository_id) VALUES (1, 'repo-1');
        INSERT INTO inbox_item VALUES
          (3, 1, 'pr_comment', 'https://github.com/o/r/pull/1', 1, 'o/r', 'Title', 'alice', 4,
           'Summary', 'key-1', 't1', 't2', 't3', 't4', 't5', 't6'),
          (7, NULL, 'pr_merged', 'https://github.com/o/r/pull/2', NULL, NULL, NULL, NULL, 1,
           NULL, 'key-2', 't1', 't2', 't3', 't4', NULL, NULL);
        UPDATE schema_version SET version = 84;
      `);
      const rows = db.query('SELECT * FROM inbox_item ORDER BY id').all();

      runMigrations(db);

      expect(db.query('SELECT * FROM inbox_item ORDER BY id').all()).toEqual(rows);
      expect(getIndexes()).toMatchObject([
        { name: 'idx_inbox_item_project_last_event' },
        { name: 'idx_inbox_item_read_at' },
        { name: expect.stringContaining('autoindex') },
      ]);

      const insert = (kind: string, key: string): unknown =>
        db
          .prepare(
            `INSERT INTO inbox_item (project_id, kind, dedupe_key, first_event_at, last_event_at)
             VALUES (1, ?, ?, 't1', 't1') RETURNING id`
          )
          .get(kind, key);
      expect(() => insert('pr_comment', 'key-3')).toThrow('CHECK constraint failed');
      expect(() => insert('correct_report', 'key-1')).toThrow('UNIQUE constraint failed');
      expect(insert('correct_report', 'key-3')).toEqual({ id: 8 });

      db.run('DELETE FROM project');
      expect(db.query('SELECT id FROM inbox_item').all()).toEqual([{ id: 7 }]);
    } finally {
      db.close(false);
    }
  });

  test('runMigrations v89 keeps the inbox items, and adds the scheduled task tables', () => {
    const db = new Database(path.join(tempDir, DATABASE_FILENAME));
    const getSchema = (): unknown[] =>
      db
        .query(
          `SELECT type, name FROM sqlite_master
           WHERE tbl_name = 'inbox_item' OR tbl_name LIKE 'scheduled_task%' ORDER BY name`
        )
        .all();

    try {
      runMigrations(db);
      const schema = getSchema();
      // The shape of version 88.
      const { sql } = db
        .query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name = 'inbox_item'")
        .get()!;
      const oldSql = sql.replace(
        "kind IN ('correct_report', 'scheduled_task_result')",
        "kind = 'correct_report'"
      );
      expect(oldSql).not.toBe(sql);
      restoreOldSyncTables(db);
      db.exec(`
        DROP TABLE scheduled_task_proposal;
        DROP TABLE scheduled_task_run;
        DROP TABLE scheduled_task;
        DROP TABLE inbox_item;
        ${oldSql};
        INSERT INTO project (id, repository_id) VALUES (1, 'repo-1');
        INSERT INTO inbox_item VALUES
          (3, 1, 'pr_comment', 'https://github.com/o/r/pull/1', 1, 'o/r', 'Title', 'alice', 4,
           'Summary', 'unread', 't1', 't2', 't3', 't4', NULL, NULL),
          (5, 1, 'correct_report', NULL, NULL, NULL, 'Report', NULL, 1,
           NULL, 'read', 't1', 't2', 't3', 't4', 't5', NULL),
          (7, NULL, 'pr_merged', 'https://github.com/o/r/pull/2', NULL, NULL, NULL, NULL, 1,
           NULL, 'dismissed', 't1', 't2', 't3', 't4', 't5', 't6');
        UPDATE schema_version SET version = 88;
      `);
      const rows = db.query('SELECT * FROM inbox_item ORDER BY id').all();
      const insert = (kind: string): unknown =>
        db
          .prepare(
            `INSERT INTO inbox_item (project_id, kind, dedupe_key, first_event_at, last_event_at)
             VALUES (1, ?, ?, 't1', 't1') RETURNING id`
          )
          .get(kind, `key-${kind}`);
      expect(() => insert('scheduled_task_result')).toThrow('CHECK constraint failed');

      runMigrations(db);

      expect(db.query('SELECT * FROM inbox_item ORDER BY id').all()).toEqual(rows);
      expect(getSchema()).toEqual(schema);
      expect(() => insert('pr_comment')).toThrow('CHECK constraint failed');
      expect(insert('correct_report')).toEqual({ id: 8 });
      expect(insert('scheduled_task_result')).toEqual({ id: 9 });
    } finally {
      db.close(false);
    }
  });

  test('runMigrations from v31 accepts child rows that have no plan', () => {
    const dbPath = path.join(tempDir, DATABASE_FILENAME);
    const db = new Database(dbPath);

    try {
      runMigrations(db);
      restoreOldSyncTables(db);
      db.exec(`
        DROP TABLE IF EXISTS project_setting_canonical;
        DROP TABLE IF EXISTS plan_tag_canonical;
        DROP TABLE IF EXISTS plan_dependency_canonical;
        DROP TABLE IF EXISTS task_canonical;
        DROP TABLE IF EXISTS plan_canonical;
        DROP TABLE IF EXISTS plan_artifact_canonical;
        DROP TABLE IF EXISTS plan_artifact;

        DELETE FROM plan_tag;
        DELETE FROM plan_dependency;
        DELETE FROM plan_task;
        DELETE FROM plan;
        DELETE FROM project_setting;
        DELETE FROM project;
        DELETE FROM schema_version;
        INSERT INTO schema_version (version, import_completed, bootstrap_completed)
          VALUES (31, 1, 0);

        INSERT INTO project (
          id, uuid, repository_id, remote_url, last_git_root,
          external_config_path, external_tasks_dir, remote_label,
          highest_plan_id, created_at, updated_at
        ) VALUES (
          1, '11111111-1111-4111-8111-111111111111', 'repo-v31', NULL, '/tmp/repo',
          NULL, NULL, NULL, 2, '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z'
        );

        INSERT INTO plan (
          uuid, project_id, plan_id, title, goal, note, details, status, priority, branch,
          simple, tdd, discovered_from, issue, pull_request, assigned_to, base_branch,
          base_commit, base_change_id, temp, docs, changed_files, plan_generated_at,
          review_issues, docs_updated_at, lessons_applied_at, parent_uuid, epic,
          created_at, updated_at, revision
        ) VALUES
          (
          '22222222-2222-4222-8222-222222222222', 1, 1, 'Parent', 'Goal', 'Note',
          'Details', 'in_progress', 'high', 'branch-a', 1, 0, NULL, '[]', '[]',
          'agent', 'main', 'abc', 'change-a', 0, '["docs/a.md"]', '[]',
          '2026-01-03T00:00:00.000Z', '[]', '2026-01-04T00:00:00.000Z',
          '2026-01-05T00:00:00.000Z', NULL, 1, '2026-01-01T00:00:00.000Z',
          '2026-01-06T00:00:00.000Z', 7
          ),
          (
            '33333333-3333-4333-8333-333333333333', 1, 2, 'Child', NULL, NULL,
            NULL, 'pending', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
            NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
            '22222222-2222-4222-8222-222222222222', 0, '2026-01-07T00:00:00.000Z',
            '2026-01-08T00:00:00.000Z', 3
          );

        PRAGMA foreign_keys = OFF;
        INSERT INTO plan_task (
          id, plan_uuid, task_index, title, description, done, uuid, revision
        ) VALUES
          (
            10, '22222222-2222-4222-8222-222222222222', 0, 'Task A',
            'Description A', 0, '44444444-4444-4444-8444-444444444444', 5
          ),
          (
            11, '99999999-9999-4999-8999-999999999999', 0, 'Orphan Task',
            'Description B', 1, '55555555-5555-4555-8555-555555555555', 2
          );

        INSERT INTO plan_dependency (plan_uuid, depends_on_uuid)
          VALUES (
            '22222222-2222-4222-8222-222222222222',
            '33333333-3333-4333-8333-333333333333'
          ),
          (
            '22222222-2222-4222-8222-222222222222',
            '66666666-6666-4666-8666-666666666666'
          );

        INSERT INTO plan_tag (plan_uuid, tag)
          VALUES
            ('22222222-2222-4222-8222-222222222222', 'sync'),
            ('99999999-9999-4999-8999-999999999999', 'orphan');

        PRAGMA foreign_keys = ON;
      `);

      const readPlanRows = (): unknown[] => [
        db.query('SELECT uuid, revision, updated_at, base_commit FROM plan ORDER BY plan_id').all(),
        db.query('SELECT * FROM plan_task ORDER BY id').all(),
        db.query('SELECT * FROM plan_dependency').all(),
        db.query('SELECT * FROM plan_tag').all(),
        db.query('SELECT * FROM project_setting').all(),
      ];
      const before = readPlanRows();

      runMigrations(db);

      expect(readPlanRows()).toEqual(before);
    } finally {
      db.close(false);
    }
  });

  test('runMigrations upgrades the operation log from schema version 29', () => {
    const dbPath = path.join(tempDir, DATABASE_FILENAME);
    const db = new Database(dbPath);

    try {
      db.exec(`
        CREATE TABLE schema_version (
          version INTEGER NOT NULL DEFAULT 0,
          import_completed INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO schema_version (version, import_completed) VALUES (29, 1);

        CREATE TABLE sync_operation (
          operation_uuid TEXT PRIMARY KEY,
          project_uuid TEXT NOT NULL,
          origin_node_id TEXT NOT NULL,
          batch_id TEXT,
          local_sequence INTEGER NOT NULL,
          target_type TEXT NOT NULL,
          target_key TEXT NOT NULL,
          operation_type TEXT NOT NULL,
          base_revision INTEGER,
          base_hash TEXT,
          payload TEXT NOT NULL,
          payload_plan_uuid TEXT,
          payload_secondary_plan_uuid TEXT,
          payload_task_uuid TEXT,
          status TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          acked_at TEXT,
          ack_metadata TEXT,
          batch_atomic INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX idx_sync_operation_payload_plan_uuid
          ON sync_operation(payload_plan_uuid);
        CREATE INDEX idx_sync_operation_payload_secondary_plan_uuid
          ON sync_operation(payload_secondary_plan_uuid);
        CREATE INDEX idx_sync_operation_payload_task_uuid
          ON sync_operation(payload_task_uuid);
        CREATE INDEX idx_sync_operation_target_key
          ON sync_operation(target_key);

        CREATE TABLE sync_sequence (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT,
          project_uuid TEXT NOT NULL,
          target_type TEXT NOT NULL,
          target_key TEXT NOT NULL,
          revision INTEGER,
          operation_uuid TEXT,
          origin_node_id TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX idx_sync_sequence_project_sequence ON sync_sequence(project_uuid, sequence);
      `);

      const insertOperation = db.prepare(`
        INSERT INTO sync_operation (
          operation_uuid, project_uuid, origin_node_id, local_sequence, target_type,
          target_key, operation_type, payload, status, created_at, updated_at
        ) VALUES (?, ?, 'node-a', ?, 'plan', ?, ?, ?, 'applied', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
      `);
      const projectUuid = '11111111-1111-4111-8111-111111111111';
      const planUuid = '22222222-2222-4222-8222-222222222222';
      const dependencyUuid = '33333333-3333-4333-8333-333333333333';
      const parentUuid = '44444444-4444-4444-8444-444444444444';
      const newParentUuid = '55555555-5555-4555-8555-555555555555';
      const previousParentUuid = '66666666-6666-4666-8666-666666666666';
      const sourcePlanUuid = '77777777-7777-4777-8777-777777777777';
      const newPlanUuid = '88888888-8888-4888-8888-888888888888';

      insertOperation.run(
        'op-create',
        projectUuid,
        0,
        `plan:${planUuid}`,
        'plan.create',
        JSON.stringify({
          type: 'plan.create',
          planUuid,
          title: 'Created',
          parentUuid,
          dependencies: [dependencyUuid],
        })
      );
      insertOperation.run(
        'op-dependency',
        projectUuid,
        1,
        `plan:${planUuid}`,
        'plan.add_dependency',
        JSON.stringify({ type: 'plan.add_dependency', planUuid, dependsOnPlanUuid: dependencyUuid })
      );
      insertOperation.run(
        'op-parent',
        projectUuid,
        2,
        `plan:${planUuid}`,
        'plan.set_parent',
        JSON.stringify({
          type: 'plan.set_parent',
          planUuid,
          newParentUuid,
          previousParentUuid,
        })
      );
      insertOperation.run(
        'op-promote',
        projectUuid,
        3,
        `plan:${newPlanUuid}`,
        'plan.promote_task',
        JSON.stringify({
          type: 'plan.promote_task',
          sourcePlanUuid,
          taskUuid: '99999999-9999-4999-8999-999999999999',
          newPlanUuid,
          title: 'Promoted',
          parentUuid,
          dependencies: [dependencyUuid],
        })
      );

      runMigrations(db);

      expect(
        db.query<{ version: number }, []>('SELECT version FROM schema_version').get()?.version
      ).toBe(104);

      expect(
        db.query('SELECT operation_uuid, operation_type FROM sync_operation ORDER BY rowid').all()
      ).toEqual([
        { operation_uuid: 'op-create', operation_type: 'plan.create' },
        { operation_uuid: 'op-dependency', operation_type: 'plan.add_dependency' },
        { operation_uuid: 'op-parent', operation_type: 'plan.set_parent' },
        { operation_uuid: 'op-promote', operation_type: 'plan.promote_task' },
      ]);
    } finally {
      db.close(false);
    }
  });
});
