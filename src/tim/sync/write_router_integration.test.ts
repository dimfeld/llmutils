/**
 * Integration tests for sync write_router at the command/tool layer.
 *
 * These tests exercise real implementation code against in-memory or
 * temp-dir SQLite databases. They are deliberately not mocking applyOperation
 * — the point is to verify that the full stack from
 * writePlanFile → routeValidatedPlanToDb → write_router → apply works.
 *
 * Suites 1 to 3 run in the two modes of the router. In the remote mode, the code under test uses a
 * copy, and a real server has the authoritative database. Suite 4 has the tests of the remote mode.
 */
import { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { loadProjectData } from '../../lib/test-utils/plan_copy.js';
import { RunnerTestServer } from '../../lib/test-utils/runner_connection.js';
import { warn } from '../../logging.js';
import { clearAllTimCaches } from '../../testing.js';
import { closeDatabaseForTesting, getDatabase, openDatabase } from '../db/database.js';
import { revokeHost } from '../db/host.js';
import { clearPlanSyncContext } from '../db/plan_sync.js';
import { getOrCreateProject, getProjectByUuid, type Project } from '../db/project.js';
import { getProjectSettings } from '../db/project_settings.js';
import { getPlanByUuid, getPlanTasksByUuid, upsertPlanInTransaction } from '../db/plan.js';
import { PlanServerUnavailableError, type PlanServerWriteRetry } from '../plan_server/client.js';
import { attachPlanServer } from '../plan_server/mode.js';
import { refreshPlanData } from '../plan_server/refresh.js';
import { resolvePlanByNumericId, writePlanFile } from '../plans.js';
import { checkAndMarkParentDone } from '../plans/parent_cascade.js';
import type { FetchFunction } from '../runner/server_api.js';
import { SyncWriteConflictError, SyncWriteRejectedError } from './errors.js';
import { SyncOperationTypeSchema } from './types.js';
import {
  addPlanAddTagToBatch,
  addPlanSetScalarToBatch,
  beginSyncBatch,
  writePlanAddDependency,
  writePlanAddTag,
  writePlanAddTask,
  writePlanArtifactAttach,
  writePlanArtifactHardDelete,
  writePlanArtifactRestore,
  writePlanArtifactSoftDelete,
  writePlanCreate,
  writePlanDelete,
  writePlanListAdd,
  writePlanListRemove,
  writePlanMarkTaskDone,
  writePlanPatchTextFromCurrent,
  writePlanPromoteTask,
  writePlanRemoveDependency,
  writePlanRemoveTag,
  writePlanRemoveTask,
  writePlanSetParent,
  writePlanSetScalar,
  writePlanSetStatus,
  writePlanUpdateTaskTextFromCurrent,
  writeProjectDelete,
  writeProjectSettingDelete,
  writeProjectSettingSet,
  writeProjectUpdate,
} from './write_router.js';
import type { PlanSchema } from '../planSchema.js';
import type { TimConfig } from '../configSchema.js';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function syncOpRows(db: Database) {
  return db
    .prepare('SELECT operation_type, target_key FROM sync_operation ORDER BY rowid')
    .all() as Array<{ operation_type: string; target_key: string }>;
}

const MODES = ['local', 'remote'] as const;

/** Makes `copyDb` a copy of one project of the server. Its later writes go to the server. */
async function connectCopy(
  server: RunnerTestServer,
  copyDb: Database,
  projectUuid: string
): Promise<void> {
  attachPlanServer(copyDb, server.createPlanClient('laptop'));
  await refreshPlanData(copyDb, { projects: [{ projectUuid }] });
}

function parseJsonArray<T>(value: string | null): T[] {
  return value ? (JSON.parse(value) as T[]) : [];
}

function planCreateFixture(): PlanSchema {
  return {
    id: 1,
    uuid: '33333333-3333-4333-8333-333333333333',
    title: 'Create With Metadata',
    goal: 'Preserve create fields',
    details: 'Detailed text',
    note: 'A note',
    status: 'pending',
    priority: 'high',
    assignedTo: 'agent-one',
    temp: true,
    discoveredFrom: 7,
    references: { '7': '77777777-7777-4777-8777-777777777777' },
    branch: 'feature/sync-create',
    baseBranch: 'main',
    simple: true,
    tdd: true,
    planGeneratedAt: '2026-04-01T10:00:00.000Z',
    docsUpdatedAt: '2026-04-02T10:00:00.000Z',
    lessonsAppliedAt: '2026-04-03T10:00:00.000Z',
    docs: ['docs/sync.md'],
    issue: ['https://github.com/acme/repo/issues/12'],
    pullRequest: ['https://github.com/acme/repo/pull/34'],
    changedFiles: ['src/tim/sync/apply.ts'],
    reviewIssues: [
      {
        severity: 'major',
        category: 'sync',
        content: 'Preserve review issues on create',
        file: 'src/tim/plans.ts',
        line: 691,
        source: 'codex-cli',
      },
    ],
    tasks: [{ title: 'Initial task', description: 'Created atomically', done: false }],
    tags: ['sync-create'],
  };
}

function expectCreatedPlanMetadata(db: Database, planUuid: string): void {
  const row = getPlanByUuid(db, planUuid);
  expect(row).not.toBeNull();
  expect(row).toMatchObject({
    title: 'Create With Metadata',
    goal: 'Preserve create fields',
    note: 'A note',
    details: 'Detailed text',
    status: 'pending',
    priority: 'high',
    assigned_to: 'agent-one',
    temp: 1,
    discovered_from: 7,
    branch: 'feature/sync-create',
    base_branch: 'main',
    simple: 1,
    tdd: 1,
    plan_generated_at: '2026-04-01T10:00:00.000Z',
    docs_updated_at: '2026-04-02T10:00:00.000Z',
    lessons_applied_at: '2026-04-03T10:00:00.000Z',
  });
  expect(row!.base_commit).toBeNull();
  expect(row!.base_change_id).toBeNull();
  expect(parseJsonArray(row!.docs)).toEqual(['docs/sync.md']);
  expect(parseJsonArray(row!.issue)).toEqual(['https://github.com/acme/repo/issues/12']);
  expect(parseJsonArray(row!.pull_request)).toEqual(['https://github.com/acme/repo/pull/34']);
  expect(parseJsonArray(row!.changed_files)).toEqual(['src/tim/sync/apply.ts']);
  expect(parseJsonArray(row!.review_issues)).toMatchObject([
    { category: 'sync', content: 'Preserve review issues on create' },
  ]);
  expect(getPlanTasksByUuid(db, planUuid)).toMatchObject([
    { title: 'Initial task', description: 'Created atomically', done: 0 },
  ]);
}

// ---------------------------------------------------------------------------
// Suite 1: writePlanFile routing
// Uses the DB singleton via XDG_CONFIG_HOME.
// ---------------------------------------------------------------------------

vi.mock('../../common/git.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../common/git.js')>();
  return { ...actual, getGitRoot: vi.fn() };
});

vi.mock('../configLoader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../configLoader.js')>();
  return { ...actual, loadEffectiveConfig: vi.fn() };
});

vi.mock('../../logging.js', () => ({
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

describe.each(MODES)('write_router integration: writePlanFile routing (%s mode)', (mode) => {
  let tempDir: string;
  /** The database with the operation log: the server database in the remote mode. */
  let authorityDb: Database;
  let server: RunnerTestServer | null = null;
  let originalEnv: Partial<Record<string, string>>;
  let originalCwd: string;

  const PLAN_UUID = '22222222-2222-4222-8222-222222222222';
  const DISCOVERED_FROM_UUID = '77777777-7777-4777-8777-777777777777';

  beforeEach(async () => {
    originalCwd = process.cwd();
    originalEnv = {
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      APPDATA: process.env.APPDATA,
    };

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-wr-int-'));
    // Isolate the DB singleton to the temp dir
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'xdg');
    delete process.env.APPDATA;

    closeDatabaseForTesting();
    clearAllTimCaches();
    clearPlanSyncContext();

    // Set up a git repo so getRepositoryIdentity works
    await Bun.$`git init`.cwd(tempDir).quiet();
    await Bun.$`git remote add origin https://github.com/test/write-router-int.git`
      .cwd(tempDir)
      .quiet();
    process.chdir(tempDir);

    const { getGitRoot } = await import('../../common/git.js');
    vi.mocked(getGitRoot).mockResolvedValue(tempDir);

    // Default config mock (no sync role) — used for initial plan setup
    const { loadEffectiveConfig } = await import('../configLoader.js');
    vi.mocked(loadEffectiveConfig).mockResolvedValue({
      paths: { tasks: tempDir },
    } as any);

    if (mode === 'local') {
      authorityDb = getDatabase();
      return;
    }
    authorityDb = openDatabase(':memory:');
    const project = getOrCreateProject(authorityDb, 'github.com__test__write-router-int', {
      origin: 'created',
    });
    server = new RunnerTestServer(authorityDb);
    await connectCopy(server, getDatabase(), project.uuid);
  });

  afterEach(async () => {
    vi.clearAllMocks();
    if (server) {
      expect(syncOpRows(getDatabase())).toEqual([]);
      server.stop();
      server = null;
      authorityDb.close(false);
    }
    closeDatabaseForTesting();
    clearAllTimCaches();
    clearPlanSyncContext();
    process.chdir(originalCwd);

    if (originalEnv.XDG_CONFIG_HOME === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalEnv.XDG_CONFIG_HOME;
    }
    if (originalEnv.APPDATA === undefined) {
      delete process.env.APPDATA;
    } else {
      process.env.APPDATA = originalEnv.APPDATA;
    }

    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function seedPlan(planFile: string): Promise<void> {
    // Write with no-sync config to seed the initial DB record
    const initial: PlanSchema = {
      id: 1,
      uuid: PLAN_UUID,
      title: 'Integration Test Plan',
      goal: 'Test sync routing',
      details: '',
      note: '',
      status: 'pending',
      priority: 'medium',
      temp: false,
      simple: false,
      tdd: false,
      epic: false,
      tasks: [],
    };
    // Pass no explicit config; loadEffectiveConfig is mocked with no sync role.
    await writePlanFile(planFile, initial, { cwdForIdentity: tempDir });
  }

  // -------------------------------------------------------------------------
  test('writePlanFile applies plan.create through the operation log', async () => {
    await writePlanFile(
      null,
      {
        id: 7,
        uuid: DISCOVERED_FROM_UUID,
        title: 'Discovery source',
        status: 'pending',
        tasks: [],
      },
      { cwdForIdentity: tempDir }
    );
    const plan = planCreateFixture();

    await writePlanFile(null, plan, { cwdForIdentity: tempDir });

    const db = getDatabase();
    expectCreatedPlanMetadata(db, plan.uuid!);
    expectCreatedPlanMetadata(authorityDb, plan.uuid!);
    expect(syncOpRows(authorityDb)).toEqual([
      { operation_type: 'plan.create', target_key: `plan:${DISCOVERED_FROM_UUID}` },
      { operation_type: 'plan.create', target_key: `plan:${plan.uuid}` },
    ]);
  });

  // -------------------------------------------------------------------------
  test('writePlanFile writes a new task through the operation log', async () => {
    const planFile = path.join(tempDir, '1-main.plan.md');
    await seedPlan(planFile);

    const mainConfig: TimConfig = {
      nodeId: 'test-node-1',
    } as TimConfig;

    const { plan: current } = await resolvePlanByNumericId(1, tempDir);
    const updated: PlanSchema = {
      ...current,
      tasks: [
        ...(current.tasks ?? []),
        { title: 'Seeded Task', description: 'Applied directly to main', done: false },
      ],
    };
    await writePlanFile(planFile, updated, {
      cwdForIdentity: tempDir,
      config: mainConfig,
    });

    const db = getDatabase();

    // Task is visible
    const tasks = getPlanTasksByUuid(db, PLAN_UUID);
    expect(tasks).toHaveLength(1);
    expect(tasks[0].title).toBe('Seeded Task');

    expect(syncOpRows(authorityDb).map((row) => row.operation_type)).toContain('plan.add_task');
  });

  // -------------------------------------------------------------------------
  test('baseCommit/baseChangeId updates do not write operations', async () => {
    const planFile = path.join(tempDir, '1-base-tracking.plan.md');
    await seedPlan(planFile);

    const persistentConfig: TimConfig = {
      nodeId: 'persist-node-base-tracking',
    } as TimConfig;

    const { plan: current } = await resolvePlanByNumericId(1, tempDir);
    await writePlanFile(
      planFile,
      {
        ...current,
        simple: false,
        tdd: false,
        temp: false,
        baseCommit: 'deadbeef1234567890',
        baseChangeId: 'change-id-local-only',
      },
      {
        cwdForIdentity: tempDir,
        config: persistentConfig,
      }
    );

    const db = getDatabase();
    expect(syncOpRows(authorityDb)).toEqual([
      { operation_type: 'plan.create', target_key: `plan:${PLAN_UUID}` },
    ]);
    expect(getPlanByUuid(db, PLAN_UUID)).toMatchObject({
      base_commit: 'deadbeef1234567890',
      base_change_id: 'change-id-local-only',
    });
  });
});

// ---------------------------------------------------------------------------
// Suite 2: parent cascade — one operation for each change
// Uses an in-memory DB; calls checkAndMarkParentDone with { db, projectId }.
// ---------------------------------------------------------------------------

describe.each(MODES)('write_router integration: parent cascade (%s mode)', (mode) => {
  const PROJECT_UUID = 'cccc0000-0000-4000-8000-000000000001';
  const PARENT_UUID = 'cccc0000-0000-4000-8000-000000000002';
  const CHILD1_UUID = 'cccc0000-0000-4000-8000-000000000003';
  const CHILD2_UUID = 'cccc0000-0000-4000-8000-000000000004';
  const NODE_ID = 'main-cascade-node';

  /** The database with the operation log: the server database in the remote mode. */
  let authorityDb: Database;
  let copyDb: Database | null = null;
  let server: RunnerTestServer | null = null;
  let projectId: number;

  beforeEach(() => {
    authorityDb = openDatabase(':memory:');

    const project = getOrCreateProject(authorityDb, 'github.com__test__cascade', {
      origin: 'created',
      uuid: PROJECT_UUID,
    });
    projectId = project.id;

    // Epic parent — in_progress with no tasks (so hasUnfinishedTasks = false)
    upsertPlanInTransaction(authorityDb, projectId, {
      uuid: PARENT_UUID,
      planId: 1,
      title: 'Parent Epic',
      status: 'in_progress',
      epic: true,
      forceOverwrite: true,
    });

    // Two children, both done
    upsertPlanInTransaction(authorityDb, projectId, {
      uuid: CHILD1_UUID,
      planId: 2,
      title: 'Child 1',
      status: 'done',
      parentUuid: PARENT_UUID,
      forceOverwrite: true,
    });
    upsertPlanInTransaction(authorityDb, projectId, {
      uuid: CHILD2_UUID,
      planId: 3,
      title: 'Child 2',
      status: 'done',
      parentUuid: PARENT_UUID,
      forceOverwrite: true,
    });
  });

  /** Call this after the initial data is in `authorityDb`. */
  async function openForWrites(): Promise<Database> {
    if (mode === 'local') return authorityDb;
    server = new RunnerTestServer(authorityDb);
    copyDb = openDatabase(':memory:');
    await connectCopy(server, copyDb, PROJECT_UUID);
    return copyDb;
  }

  afterEach(() => {
    if (copyDb) {
      expect(loadProjectData(copyDb, PROJECT_UUID)).toEqual(
        loadProjectData(authorityDb, PROJECT_UUID)
      );
      expect(syncOpRows(copyDb)).toEqual([]);
      copyDb.close(false);
      copyDb = null;
    }
    server?.stop();
    server = null;
    authorityDb.close(false);
  });

  /** The local ID of the project can be different in the copy. */
  function runCascade(db: Database, config: TimConfig): ReturnType<typeof checkAndMarkParentDone> {
    return checkAndMarkParentDone(1, config, {
      db,
      projectId: getProjectByUuid(db, PROJECT_UUID)!.id,
    });
  }

  test('cascade marks parent done and writes one operation, for the parent only', async () => {
    const db = await openForWrites();
    const config: TimConfig = {
      nodeId: NODE_ID,
    } as TimConfig;

    await runCascade(db, config);

    // Parent should now be terminal (done or needs_review)
    const parent = getPlanByUuid(db, PARENT_UUID)!;
    expect(['done', 'needs_review']).toContain(parent.status);

    expect(syncOpRows(authorityDb)).toEqual([
      { operation_type: 'plan.set_scalar', target_key: `plan:${PARENT_UUID}` },
    ]);
  });

  test('cascade advances an already reviewed epic parent to done when all children are done', async () => {
    upsertPlanInTransaction(authorityDb, projectId, {
      uuid: PARENT_UUID,
      planId: 1,
      title: 'Reviewed Parent Epic',
      status: 'reviewed',
      epic: true,
      forceOverwrite: true,
    });

    const db = await openForWrites();
    const config: TimConfig = {
      nodeId: NODE_ID,
    } as TimConfig;

    const result = await runCascade(db, config);

    expect(result?.status).toBe('done');
    const parent = getPlanByUuid(db, PARENT_UUID)!;
    expect(parent.status).toBe('done');

    expect(syncOpRows(authorityDb)).toHaveLength(1);
  });

  test('cascade preserves an already reviewed epic parent when a child is still in needs_review', async () => {
    upsertPlanInTransaction(authorityDb, projectId, {
      uuid: PARENT_UUID,
      planId: 1,
      title: 'Reviewed Parent Epic',
      status: 'reviewed',
      epic: true,
      forceOverwrite: true,
    });
    upsertPlanInTransaction(authorityDb, projectId, {
      uuid: CHILD2_UUID,
      planId: 3,
      title: 'Child 2',
      status: 'needs_review',
      parentUuid: PARENT_UUID,
      forceOverwrite: true,
    });

    const db = await openForWrites();
    const config: TimConfig = {
      nodeId: NODE_ID,
    } as TimConfig;

    const result = await runCascade(db, config);

    expect(result).toBeUndefined();
    expect(getPlanByUuid(db, PARENT_UUID)!.status).toBe('reviewed');

    expect(syncOpRows(authorityDb)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Suite 3: plan.remove_task — correct index shifting for middle-task removal
// Uses an in-memory DB; calls writePlanRemoveTask directly.
// ---------------------------------------------------------------------------

describe.each(MODES)('write_router integration: plan.remove_task (%s mode)', (mode) => {
  const PROJECT_UUID = 'dddd0000-0000-4000-8000-000000000001';
  const PLAN_UUID = 'dddd0000-0000-4000-8000-000000000002';
  const TASK1_UUID = 'dddd0000-0000-4000-8000-000000000003'; // index 0 — keep
  const TASK2_UUID = 'dddd0000-0000-4000-8000-000000000004'; // index 1 — remove
  const TASK3_UUID = 'dddd0000-0000-4000-8000-000000000005'; // index 2 — keep (shifts to 1)
  const NODE_ID = 'main-remove-task-node';

  /** The database with the tombstones: the server database in the remote mode. */
  let authorityDb: Database;
  let copyDb: Database | null = null;
  let server: RunnerTestServer | null = null;

  beforeEach(() => {
    authorityDb = openDatabase(':memory:');

    const project = getOrCreateProject(authorityDb, 'github.com__test__remove-task-shift', {
      origin: 'created',
      uuid: PROJECT_UUID,
    });

    upsertPlanInTransaction(authorityDb, project.id, {
      uuid: PLAN_UUID,
      planId: 1,
      title: 'Remove Task Plan',
      status: 'in_progress',
      forceOverwrite: true,
      tasks: [
        { uuid: TASK1_UUID, title: 'First', description: 'Keep', done: false },
        { uuid: TASK2_UUID, title: 'Middle', description: 'Remove me', done: false },
        { uuid: TASK3_UUID, title: 'Last', description: 'Keep and shift', done: false },
      ],
    });
  });

  /** Call this after the initial data is in `authorityDb`. */
  async function openForWrites(): Promise<Database> {
    if (mode === 'local') return authorityDb;
    server = new RunnerTestServer(authorityDb);
    copyDb = openDatabase(':memory:');
    await connectCopy(server, copyDb, PROJECT_UUID);
    return copyDb;
  }

  afterEach(() => {
    if (copyDb) {
      expect(loadProjectData(copyDb, PROJECT_UUID)).toEqual(
        loadProjectData(authorityDb, PROJECT_UUID)
      );
      expect(syncOpRows(copyDb)).toEqual([]);
      copyDb.close(false);
      copyDb = null;
    }
    server?.stop();
    server = null;
    authorityDb.close(false);
  });

  test('removing middle task shifts subsequent task indices correctly', async () => {
    const db = await openForWrites();
    const config: TimConfig = {
      nodeId: NODE_ID,
    } as TimConfig;

    // Verify initial state
    const before = getPlanTasksByUuid(db, PLAN_UUID);
    expect(before).toHaveLength(3);
    expect(before.find((t) => t.uuid === TASK2_UUID)?.task_index).toBe(1);

    // Remove the middle task
    await writePlanRemoveTask(db, config, PROJECT_UUID, {
      planUuid: PLAN_UUID,
      taskUuid: TASK2_UUID,
    });

    // After removal: only 2 tasks remain with indices 0 and 1
    const after = getPlanTasksByUuid(db, PLAN_UUID).toSorted((a, b) => a.task_index - b.task_index);
    expect(after).toHaveLength(2);
    expect(after[0]).toMatchObject({ uuid: TASK1_UUID, task_index: 0, title: 'First' });
    expect(after[1]).toMatchObject({ uuid: TASK3_UUID, task_index: 1, title: 'Last' });

    // The removed task's tombstone is recorded
    const tombstone = authorityDb
      .prepare('SELECT entity_key FROM sync_tombstone WHERE entity_key LIKE ?')
      .get(`task:${TASK2_UUID}%`) as { entity_key: string } | null;
    expect(tombstone).not.toBeNull();
  });

  test('removing first task leaves remaining tasks with correct indices', async () => {
    const db = await openForWrites();
    const config: TimConfig = {
      nodeId: NODE_ID,
    } as TimConfig;

    await writePlanRemoveTask(db, config, PROJECT_UUID, {
      planUuid: PLAN_UUID,
      taskUuid: TASK1_UUID,
    });

    const after = getPlanTasksByUuid(db, PLAN_UUID).toSorted((a, b) => a.task_index - b.task_index);
    expect(after).toHaveLength(2);
    expect(after[0]).toMatchObject({ uuid: TASK2_UUID, task_index: 0 });
    expect(after[1]).toMatchObject({ uuid: TASK3_UUID, task_index: 1 });
  });

  test('removing last task leaves remaining tasks unchanged', async () => {
    const db = await openForWrites();
    const config: TimConfig = {
      nodeId: NODE_ID,
    } as TimConfig;

    await writePlanRemoveTask(db, config, PROJECT_UUID, {
      planUuid: PLAN_UUID,
      taskUuid: TASK3_UUID,
    });

    const after = getPlanTasksByUuid(db, PLAN_UUID).toSorted((a, b) => a.task_index - b.task_index);
    expect(after).toHaveLength(2);
    expect(after[0]).toMatchObject({ uuid: TASK1_UUID, task_index: 0 });
    expect(after[1]).toMatchObject({ uuid: TASK2_UUID, task_index: 1 });
  });
});

// ---------------------------------------------------------------------------
// Suite 4: the remote mode, with one or two hosts and a real server
// ---------------------------------------------------------------------------

describe('write_router integration: writes from remote hosts', () => {
  const CONFIG = { nodeId: 'laptop' } as TimConfig;
  const REPOSITORY_ID = 'github.com__test__remote-writes';
  const PARENT = 'eeee0000-0000-4000-8000-000000000001';
  const PLAN = 'eeee0000-0000-4000-8000-000000000002';
  const OTHER = 'eeee0000-0000-4000-8000-000000000003';
  const NEW_PLAN = 'eeee0000-0000-4000-8000-000000000004';
  const PROMOTED = 'eeee0000-0000-4000-8000-000000000005';
  const ARTIFACT = 'eeee0000-0000-4000-8000-000000000006';
  const DETAILS = 'First paragraph.\n\nSecond paragraph.\n\nThird paragraph.';
  /** The normal time limits, so that a slow machine gives no second attempt. */
  const QUICK_RETRY: Partial<PlanServerWriteRetry> = { retryDelaysMs: [10] };
  /** Only for tests in which all attempts fail. The first attempt has time to get to the server. */
  const FAILING_RETRY: Partial<PlanServerWriteRetry> = { totalMs: 1500, retryDelaysMs: [200] };

  interface Host {
    db: Database;
    /** The local row of the project. */
    project: Project;
    /** The actions of the requests after the first refresh. */
    requests: string[];
    /** The next requests of this action are done by the server, but their answers are lost. */
    loseAnswers: (action: string, count: number) => void;
  }

  let tempDir: string;
  let serverDb: Database;
  let server: RunnerTestServer;
  let project: Project;
  let hosts: Host[];

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-remote-writes-'));
    vi.stubEnv('XDG_DATA_HOME', tempDir);
    hosts = [];
    serverDb = openDatabase(':memory:');
    project = getOrCreateProject(serverDb, REPOSITORY_ID, {
      origin: 'created',
      projectAgent: null,
      name: 'App',
    });
    for (const [planUuid, title] of [
      [PARENT, 'Parent'],
      [PLAN, 'Plan'],
      [OTHER, 'Other'],
    ]) {
      await createPlan(serverDb, planUuid, { title });
    }
    server = new RunnerTestServer(serverDb);
  });

  afterEach(async () => {
    server.stop();
    serverDb.close(false);
    for (const { db } of hosts) db.close(false);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.mocked(warn).mockClear();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function createPlan(
    db: Database,
    planUuid: string,
    input: Partial<Parameters<typeof writePlanCreate>[2]> = {}
  ): ReturnType<typeof writePlanCreate> {
    return writePlanCreate(db, CONFIG, {
      projectUuid: project.uuid,
      planUuid,
      title: 'New plan',
      details: DETAILS,
      tasks: [{ title: 'Task 1', description: 'Do it', done: false }],
      issue: [],
      pullRequest: [],
      docs: [],
      changedFiles: [],
      reviewIssues: [],
      tags: [],
      dependencies: [],
      ...input,
    });
  }

  /** A host with a current copy of the project. */
  async function addHost(
    hostId: string,
    writeRetry: Partial<PlanServerWriteRetry> = QUICK_RETRY
  ): Promise<Host> {
    const db = openDatabase(':memory:');
    const requests: string[] = [];
    const lost = new Map<string, number>();
    const fetchImpl: FetchFunction = async (url, init) => {
      const action = url.slice(url.lastIndexOf('/') + 1);
      requests.push(action);
      const response = await fetch(url, init);
      const count = lost.get(action) ?? 0;
      if (count === 0) return response;
      lost.set(action, count - 1);
      throw Object.assign(new Error('The socket was closed'), { code: 'ECONNRESET' });
    };
    attachPlanServer(db, server.createPlanClient(hostId, { fetchImpl, writeRetry }));
    await refreshPlanData(db, { projects: [{ projectUuid: project.uuid }] });
    requests.length = 0;
    const host: Host = {
      db,
      project: getProjectByUuid(db, project.uuid)!,
      requests,
      loseAnswers: (action, count) => lost.set(action, count),
    };
    hosts.push(host);
    return host;
  }

  function setDetails(db: Database, details: string): Promise<unknown> {
    return writePlanPatchTextFromCurrent(db, CONFIG, project.uuid, PLAN, 'details', details);
  }

  function expectEqualCopy({ db }: Host): void {
    expect(loadProjectData(db, project.uuid)).toEqual(loadProjectData(serverDb, project.uuid));
  }

  function dump(db: Database): unknown {
    return Object.fromEntries(
      [
        'project',
        'project_setting',
        'plan',
        'plan_task',
        'plan_dependency',
        'plan_tag',
        'plan_artifact',
        'sync_operation',
        'sync_tombstone',
        'plan_copy_project',
        'plan_copy_plan',
      ].map((table) => [table, db.prepare(`SELECT * FROM ${table}`).all()])
    );
  }

  async function getError(write: Promise<unknown>): Promise<Error> {
    return write.then(
      () => {
        throw new Error('The write succeeded');
      },
      (err: Error) => err
    );
  }

  test('each operation type changes the server and the copy in the same way', async () => {
    await writePlanArtifactAttach(serverDb, CONFIG, project.uuid, {
      planUuid: PLAN,
      artifactUuid: ARTIFACT,
      filename: 'proof.png',
      mimeType: 'image/png',
      size: 3,
      sha256: 'abc',
    });
    serverDb.run('DELETE FROM sync_operation');
    const host = await addHost('laptop');
    const { db } = host;
    const uuid = project.uuid;
    const firstTask = (): string => getPlanTasksByUuid(db, PLAN)[0].uuid!;
    const artifact = { planUuid: PLAN, artifactUuid: ARTIFACT };
    const dependency = { planUuid: PLAN, dependsOnPlanUuid: OTHER };
    const tag = { planUuid: PLAN, tag: 'api' };
    const doc = { planUuid: PLAN, list: 'docs', value: 'docs/a.md' } as const;

    const writes: Array<[string, () => Promise<unknown>]> = [
      ['plan.create', () => createPlan(db, NEW_PLAN, { parentUuid: PARENT, tags: ['new'] })],
      ['plan.set_scalar', () => writePlanSetStatus(db, CONFIG, uuid, PLAN, 'in_progress')],
      [
        'plan.set_scalar',
        () =>
          writePlanSetScalar(db, CONFIG, uuid, {
            planUuid: PLAN,
            field: 'discovered_from',
            value: OTHER,
          }),
      ],
      ['plan.patch_text', () => setDetails(db, 'New text')],
      [
        'plan.add_task',
        () =>
          writePlanAddTask(db, CONFIG, uuid, { planUuid: PLAN, title: 'Task 2', description: '' }),
      ],
      [
        'plan.update_task_text',
        () =>
          writePlanUpdateTaskTextFromCurrent(
            db,
            CONFIG,
            uuid,
            PLAN,
            firstTask(),
            'title',
            'New title'
          ),
      ],
      [
        'plan.mark_task_done',
        () =>
          writePlanMarkTaskDone(db, CONFIG, uuid, {
            planUuid: PLAN,
            taskUuid: firstTask(),
            done: true,
          }),
      ],
      ['plan.add_dependency', () => writePlanAddDependency(db, CONFIG, uuid, dependency)],
      ['plan.remove_dependency', () => writePlanRemoveDependency(db, CONFIG, uuid, dependency)],
      ['plan.add_tag', () => writePlanAddTag(db, CONFIG, uuid, tag)],
      ['plan.remove_tag', () => writePlanRemoveTag(db, CONFIG, uuid, tag)],
      ['plan.add_list_item', () => writePlanListAdd(db, CONFIG, uuid, doc)],
      ['plan.remove_list_item', () => writePlanListRemove(db, CONFIG, uuid, doc)],
      [
        'plan.set_parent',
        () =>
          writePlanSetParent(db, CONFIG, uuid, {
            planUuid: NEW_PLAN,
            newParentUuid: OTHER,
            previousParentUuid: PARENT,
          }),
      ],
      [
        'plan.promote_task',
        () =>
          writePlanPromoteTask(db, CONFIG, uuid, {
            sourcePlanUuid: PLAN,
            taskUuid: firstTask(),
            newPlanUuid: PROMOTED,
            title: 'Promoted',
            parentUuid: PARENT,
            tags: [],
            dependencies: [],
          }),
      ],
      [
        'plan.remove_task',
        () => writePlanRemoveTask(db, CONFIG, uuid, { planUuid: PLAN, taskUuid: firstTask() }),
      ],
      [
        'project_setting.set',
        () => writeProjectSettingSet(db, CONFIG, host.project.id, 'color', { a: [1] }, 'latest'),
      ],
      [
        'project_setting.delete',
        () => writeProjectSettingDelete(db, CONFIG, host.project.id, 'color', 'latest'),
      ],
      [
        'project.upsert',
        () => writeProjectUpdate(db, CONFIG, uuid, { name: 'Renamed', description: 'Text' }),
      ],
      ['plan_artifact.soft_delete', () => writePlanArtifactSoftDelete(db, CONFIG, uuid, artifact)],
      ['plan_artifact.restore', () => writePlanArtifactRestore(db, CONFIG, uuid, artifact)],
      ['plan_artifact.hard_delete', () => writePlanArtifactHardDelete(db, CONFIG, uuid, artifact)],
      // Other plans have this plan as their parent and in `discovered_from`.
      ['plan.delete', () => writePlanDelete(db, CONFIG, uuid, { planUuid: OTHER })],
    ];
    for (const [type, write] of writes) {
      const before = loadProjectData(serverDb, uuid);
      await write();
      expect(syncOpRows(serverDb).at(-1)?.operation_type).toBe(type);
      expect(loadProjectData(serverDb, uuid), type).not.toEqual(before);
      expect(loadProjectData(db, uuid), type).toEqual(loadProjectData(serverDb, uuid));
    }

    expect(syncOpRows(db)).toEqual([]);
    // The responses contain all changes, so no refresh is necessary.
    expect(host.requests).toEqual(writes.map(() => 'plan-write'));
    expect(new Set(writes.map(([type]) => type))).toEqual(
      new Set(
        SyncOperationTypeSchema.options.filter(
          (type) => type !== 'project.delete' && type !== 'plan_artifact.attach'
        )
      )
    );
  });

  test('a batch is one request, and its result has all operations', async () => {
    const host = await addHost('laptop');
    const batch = await beginSyncBatch(host.db, CONFIG);
    addPlanSetScalarToBatch(batch, project.uuid, { planUuid: PLAN, field: 'epic', value: true });
    addPlanAddTagToBatch(batch, project.uuid, { planUuid: OTHER, tag: 'api' });
    const { operations, results } = await batch.commit();
    expect(results).toEqual(operations.map(({ operationUuid }) => ({ operationUuid })));
    expect(host.requests).toEqual(['plan-write']);
    expectEqualCopy(host);
  });

  test('a lost answer and a new attempt apply the change one time', async () => {
    const host = await addHost('laptop');
    host.loseAnswers('plan-write', 1);
    const { result } = await createPlan(host.db, NEW_PLAN, { parentUuid: PARENT });
    // The recorded result does not name the parent, so the host refreshes the project.
    expect(host.requests.slice(0, 3)).toEqual(['plan-write', 'plan-write', 'plan-manifest']);
    host.loseAnswers('plan-write', 1);
    await writePlanListAdd(host.db, CONFIG, project.uuid, {
      planUuid: PLAN,
      list: 'docs',
      value: 'docs/a.md',
    });

    for (const db of [serverDb, host.db]) {
      expect(getPlanByUuid(db, NEW_PLAN)?.plan_id).toBe(result.resolvedNumericPlanId!);
      expect(loadProjectData(db, project.uuid)).toMatchObject({
        plans: [
          { plan: { uuid: PARENT, dependencyUuids: [NEW_PLAN] } },
          { plan: { uuid: PLAN, docs: ['docs/a.md'] } },
          { plan: { uuid: OTHER } },
          { plan: { uuid: NEW_PLAN, parentUuid: PARENT } },
        ],
      });
    }
    expectEqualCopy(host);
    expect(warn).not.toHaveBeenCalled();
  });

  test('a failed refresh after a new attempt gives only a warning', async () => {
    const host = await addHost('laptop');
    host.loseAnswers('plan-write', 1);
    host.loseAnswers('plan-manifest', 1);
    await createPlan(host.db, NEW_PLAN, { parentUuid: PARENT });
    expect(getPlanByUuid(host.db, NEW_PLAN)?.parent_uuid).toBe(PARENT);
    expect(vi.mocked(warn).mock.calls).toEqual([
      [expect.stringMatching(/^The change was saved, but the refresh of the local copy failed: /)],
    ]);
    await refreshPlanData(host.db, { projects: [{ projectUuid: project.uuid }] });
    expectEqualCopy(host);
  });

  test('a write without a server fails and leaves the copy unchanged', async () => {
    const host = await addHost('laptop', FAILING_RETRY);
    const before = dump(host.db);
    const serverUrl = server.url.replace('ws:', 'http:');
    server.stop();
    const err = await getError(writePlanSetStatus(host.db, CONFIG, project.uuid, PLAN, 'done'));
    expect(err).toBeInstanceOf(PlanServerUnavailableError);
    expect(err.message).toContain(serverUrl);
    expect(err.message).toContain('The change was not saved');
    expect(dump(host.db)).toEqual(before);
  });

  test('when each answer is lost, the error says that the server can have saved the change', async () => {
    const host = await addHost('laptop', FAILING_RETRY);
    const before = dump(host.db);
    host.loseAnswers('plan-write', Infinity);
    const err = await getError(writePlanSetStatus(host.db, CONFIG, project.uuid, PLAN, 'done'));
    expect(err.message).toContain('The server can have saved the change.');
    expect(getPlanByUuid(serverDb, PLAN)?.status).toBe('done');
    expect(dump(host.db)).toEqual(before);
  });

  test('two hosts that change different parts of a text: the changes are merged', async () => {
    const [first, second] = [await addHost('laptop'), await addHost('desktop')];
    await setDetails(first.db, DETAILS.replace('First', 'Changed first'));
    await setDetails(second.db, DETAILS.replace('Third', 'Changed third'));
    expect(getPlanByUuid(serverDb, PLAN)?.details).toBe(
      'Changed first paragraph.\n\nSecond paragraph.\n\nChanged third paragraph.'
    );
    expectEqualCopy(second);
  });

  test('two hosts that change the same text: the second write has a conflict', async () => {
    const [first, second] = [await addHost('laptop'), await addHost('desktop')];
    const firstText = DETAILS.replace('Second paragraph', 'Text of the laptop');
    await setDetails(first.db, firstText);
    const err = await getError(
      setDetails(second.db, DETAILS.replace('Second paragraph', 'Text of the desktop'))
    );
    expect(err).toBeInstanceOf(SyncWriteConflictError);
    expect(err).toMatchObject({
      reason: 'text_merge_failed',
      operationType: 'plan.patch_text',
      targetKey: `plan:${PLAN}`,
      fieldPath: 'details',
    });
    const planId = getPlanByUuid(serverDb, PLAN)!.plan_id;
    expect(err.message).toContain(`The details of plan ${planId} changed`);
    expect(getPlanByUuid(serverDb, PLAN)?.details).toBe(firstText);
    expectEqualCopy(second);
  });

  test('a failed refresh after a conflict does not hide the conflict', async () => {
    const [first, second] = [await addHost('laptop'), await addHost('desktop')];
    await setDetails(first.db, 'Text of the laptop');
    second.loseAnswers('plan-manifest', 1);
    const err = await getError(setDetails(second.db, 'Text of the desktop'));
    expect(err).toBeInstanceOf(SyncWriteConflictError);
    expect(getPlanByUuid(second.db, PLAN)?.details).toBe(DETAILS);
  });

  test('a setting with an old revision has a conflict', async () => {
    await writeProjectSettingSet(serverDb, CONFIG, project.id, 'color', 'red', 'latest');
    const [first, second] = [await addHost('laptop'), await addHost('desktop')];
    const setColor = ({ db, project: { id } }: Host, color: string): Promise<unknown> =>
      writeProjectSettingSet(db, CONFIG, id, 'color', color, 'latest');
    await setColor(first, 'green');
    const err = await getError(setColor(second, 'blue'));
    expect(err).toBeInstanceOf(SyncWriteConflictError);
    expect(err.message).toContain('The project setting "color" changed');
    expect(getProjectSettings(serverDb, project.id)).toEqual({ color: 'green' });
    expectEqualCopy(second);
  });

  test('the last status wins', async () => {
    const [first, second] = [await addHost('laptop'), await addHost('desktop')];
    await writePlanSetStatus(first.db, CONFIG, project.uuid, PLAN, 'in_progress');
    await writePlanSetStatus(second.db, CONFIG, project.uuid, PLAN, 'done');
    expect(getPlanByUuid(serverDb, PLAN)?.status).toBe('done');
    expectEqualCopy(second);
  });

  test('a write that the server does not need still corrects an old copy', async () => {
    const host = await addHost('laptop');
    await writePlanSetStatus(serverDb, CONFIG, project.uuid, PLAN, 'done');
    await writePlanDelete(serverDb, CONFIG, project.uuid, { planUuid: OTHER });
    expect(getPlanByUuid(host.db, PLAN)?.status).toBe('pending');

    await writePlanSetStatus(host.db, CONFIG, project.uuid, PLAN, 'done');
    expect(getPlanByUuid(host.db, PLAN)?.status).toBe('done');
    await writePlanDelete(host.db, CONFIG, project.uuid, { planUuid: OTHER });
    expect(getPlanByUuid(host.db, OTHER)).toBeNull();
    expectEqualCopy(host);
  });

  test('the copy gets the numeric ID that the server gave', async () => {
    const host = await addHost('laptop');
    // The copy does not know that the server has a plan with this ID.
    await createPlan(serverDb, PROMOTED, { numericPlanId: 40 });
    const { result } = await createPlan(host.db, NEW_PLAN, { numericPlanId: 40 });
    expect(result.resolvedNumericPlanId).toBe(41);
    expect(getPlanByUuid(host.db, NEW_PLAN)?.plan_id).toBe(41);
    expect(getPlanByUuid(serverDb, NEW_PLAN)?.plan_id).toBe(41);
  });

  test('a project deletion and an artifact without its file are refused', async () => {
    const host = await addHost('laptop');
    const before = [dump(serverDb), dump(host.db)];
    const errors = [
      await getError(writeProjectDelete(host.db, CONFIG, { projectUuid: project.uuid })),
      await getError(
        writePlanArtifactAttach(host.db, CONFIG, project.uuid, {
          planUuid: PLAN,
          filename: 'proof.png',
          mimeType: 'image/png',
          size: 3,
          sha256: 'abc',
        })
      ),
    ];
    for (const err of errors) expect(err).toBeInstanceOf(SyncWriteRejectedError);
    expect(errors[0].message).toContain('Run `tim project delete` on the server');
    expect(errors[1].message).toContain('does not have the file');
    expect([dump(serverDb), dump(host.db)]).toEqual(before);
  });

  test('a revoked host cannot write', async () => {
    const host = await addHost('laptop');
    revokeHost(serverDb, 'laptop');
    const before = [dump(serverDb), dump(host.db)];
    const err = await getError(writePlanSetStatus(host.db, CONFIG, project.uuid, PLAN, 'done'));
    expect(err.message).toContain('was revoked');
    expect(host.requests).toEqual(['plan-write']);
    expect([dump(serverDb), dump(host.db)]).toEqual(before);
  });

  test('a precondition is refused before the first request', async () => {
    const host = await addHost('laptop');
    const precondition = vi.fn();
    const batch = await beginSyncBatch(host.db, CONFIG, { precondition });
    addPlanAddTagToBatch(batch, project.uuid, { planUuid: PLAN, tag: 'api' });
    await expect(batch.commit()).rejects.toThrow('precondition');
    expect(precondition).not.toHaveBeenCalled();
    expect(host.requests).toEqual([]);
  });

  test('an empty batch makes no request', async () => {
    const host = await addHost('laptop');
    const batch = await beginSyncBatch(host.db, CONFIG);
    expect(await batch.commit()).toEqual({ operations: [], results: [] });
    expect(host.requests).toEqual([]);
  });

  test('without a client, a write makes no request', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await createPlan(serverDb, NEW_PLAN, { parentUuid: PARENT });
    await writePlanSetStatus(serverDb, CONFIG, project.uuid, NEW_PLAN, 'done');
    expect(getPlanByUuid(serverDb, NEW_PLAN)?.status).toBe('done');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
