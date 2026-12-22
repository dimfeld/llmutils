import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import yaml from 'yaml';

import { RunnerTestServer } from '../../../lib/test-utils/runner_connection.js';
import { clearAllTimCaches } from '../../../testing.js';
import { closeDatabaseForTesting, getDatabase, openDatabase } from '../../db/database.js';
import {
  getPlanByPlanId,
  getPlanByUuid,
  getPlanDependenciesByUuid,
  getPlanTagsByUuid,
  getPlanTasksByUuid,
  nonSyncedUpsertPlan,
} from '../../db/plan.js';
import { clearPlanSyncContext } from '../../db/plan_sync.js';
import { getOrCreateProject, getProjectById } from '../../db/project.js';
import { attachPlanServer } from '../../plan_server/mode.js';
import { refreshPlanData } from '../../plan_server/refresh.js';
import type { PlanSchema } from '../../planSchema.js';
import { resolveOrCreateProjectContext, resolveProjectContext } from '../../plan_materialize.js';
import { failOperationAtIndex } from '../../sync/failing_write.test-helpers.js';
import {
  reserveImportedPlanStartId,
  writeImportedPlansToDbTransactionally,
} from './import_helpers.js';

const NODE_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_PLAN_UUID = '88888888-8888-4888-8888-888888888888';

function makePlan(id: number): PlanSchema {
  return {
    id,
    title: `Imported Plan ${id}`,
    goal: `Goal ${id}`,
    details: `Details ${id}`,
    status: 'pending',
    tasks: [],
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
  };
}

describe('writeImportedPlansToDbTransactionally atomicity', () => {
  let tempDir: string;
  let previousXdgConfigHome: string | undefined;

  beforeEach(async () => {
    previousXdgConfigHome = process.env.XDG_CONFIG_HOME;
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-import-atomicity-'));
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'xdg-config');

    clearAllTimCaches();
    closeDatabaseForTesting();
    clearPlanSyncContext();

    await fs.mkdir(path.join(tempDir, '.rmfilter'), { recursive: true });
    await fs.writeFile(
      path.join(tempDir, '.rmfilter', 'tim.yml'),
      yaml.stringify({
        paths: {
          tasks: path.join(tempDir, 'tasks'),
        },
        nodeId: NODE_ID,
      })
    );
  });

  afterEach(async () => {
    clearAllTimCaches();
    closeDatabaseForTesting();
    clearPlanSyncContext();

    if (previousXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = previousXdgConfigHome;
    }

    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('rolls back all imported plans when the apply batch fails', async () => {
    failOperationAtIndex(getDatabase(), 2, 'injected import batch failure');

    await expect(
      writeImportedPlansToDbTransactionally(tempDir, [
        { plan: makePlan(1), filePath: null },
        { plan: makePlan(2), filePath: null },
        { plan: makePlan(3), filePath: null },
      ])
    ).rejects.toThrow('injected import batch failure');

    const context = await resolveProjectContext(tempDir);
    const db = getDatabase();
    expect(getPlanByPlanId(db, context.projectId, 1)).toBeNull();
    expect(getPlanByPlanId(db, context.projectId, 2)).toBeNull();
    expect(getPlanByPlanId(db, context.projectId, 3)).toBeNull();
  });

  test('rolls back hierarchical bootstrap parent when a child create fails', async () => {
    failOperationAtIndex(getDatabase(), 2, 'injected hierarchical import failure');

    await expect(
      writeImportedPlansToDbTransactionally(tempDir, [
        {
          plan: makePlan(1),
          filePath: null,
          syncOnly: true,
        },
        {
          plan: makePlan(2),
          filePath: null,
        },
        {
          plan: makePlan(3),
          filePath: null,
        },
        {
          plan: {
            ...makePlan(1),
            dependencies: [2, 3],
          },
          filePath: null,
        },
      ])
    ).rejects.toThrow('injected hierarchical import failure');

    const context = await resolveProjectContext(tempDir);
    const db = getDatabase();
    expect(getPlanByPlanId(db, context.projectId, 1)).toBeNull();
    expect(getPlanByPlanId(db, context.projectId, 2)).toBeNull();
    expect(getPlanByPlanId(db, context.projectId, 3)).toBeNull();
  });

  test('creates a new parent with new children when the parent is bootstrapped first', async () => {
    await writeImportedPlansToDbTransactionally(tempDir, [
      { plan: makePlan(1), filePath: null, syncOnly: true },
      { plan: { ...makePlan(2), parent: 1 }, filePath: null },
      { plan: { ...makePlan(3), parent: 1 }, filePath: null },
      { plan: { ...makePlan(1), dependencies: [2, 3] }, filePath: null },
    ]);

    const context = await resolveProjectContext(tempDir);
    const db = getDatabase();
    const parent = getPlanByPlanId(db, context.projectId, 1);
    expect(parent).not.toBeNull();
    expect(getPlanByPlanId(db, context.projectId, 2)?.parent_uuid).toBe(parent!.uuid);
    expect(getPlanByPlanId(db, context.projectId, 3)?.parent_uuid).toBe(parent!.uuid);
    const dependencyUuids = getPlanDependenciesByUuid(db, parent!.uuid).map(
      (row) => row.depends_on_uuid
    );
    expect(dependencyUuids.toSorted()).toEqual(
      [
        getPlanByPlanId(db, context.projectId, 2)!.uuid,
        getPlanByPlanId(db, context.projectId, 3)!.uuid,
      ].toSorted()
    );
  });
});

describe('writeImportedPlansToDbTransactionally with existing rows', () => {
  let tempDir: string;
  let previousXdgConfigHome: string | undefined;
  let previousTimLoadGlobalConfig: string | undefined;

  beforeEach(async () => {
    previousXdgConfigHome = process.env.XDG_CONFIG_HOME;
    previousTimLoadGlobalConfig = process.env.TIM_LOAD_GLOBAL_CONFIG;
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-import-legacy-'));
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'xdg-config');
    delete process.env.TIM_LOAD_GLOBAL_CONFIG;

    clearAllTimCaches();
    closeDatabaseForTesting();
    clearPlanSyncContext();

    await fs.mkdir(path.join(tempDir, '.rmfilter'), { recursive: true });
    await fs.writeFile(
      path.join(tempDir, '.rmfilter', 'tim.yml'),
      yaml.stringify({
        paths: {
          tasks: path.join(tempDir, 'tasks'),
        },
        nodeId: NODE_ID,
      })
    );
  });

  afterEach(async () => {
    clearAllTimCaches();
    closeDatabaseForTesting();
    clearPlanSyncContext();

    if (previousXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = previousXdgConfigHome;
    }
    if (previousTimLoadGlobalConfig === undefined) {
      delete process.env.TIM_LOAD_GLOBAL_CONFIG;
    } else {
      process.env.TIM_LOAD_GLOBAL_CONFIG = previousTimLoadGlobalConfig;
    }

    await fs.rm(tempDir, { recursive: true, force: true });
  });

  /** Seeds an old plan row that has an empty UUID, with child rows. */
  async function seedLegacyPlan(): Promise<number> {
    const { projectId } = await resolveOrCreateProjectContext(tempDir);
    const db = getDatabase();
    db.prepare(
      `INSERT INTO plan (uuid, project_id, plan_id, title, status, revision, created_at, updated_at)
         VALUES ('', ?, 1, 'Legacy Plan', 'pending', 3, '2024-01-01', '2024-01-01')`
    ).run(projectId);
    await writeImportedPlansToDbTransactionally(tempDir, [
      { plan: { ...makePlan(8), uuid: OTHER_PLAN_UUID }, filePath: null },
    ]);
    db.prepare(
      `INSERT INTO plan_task (uuid, plan_uuid, task_index, title, description, done, revision)
       VALUES ('legacy-task', '', 0, 'Legacy task', '', 0, 1)`
    ).run();
    db.prepare("INSERT INTO plan_tag (plan_uuid, tag) VALUES ('', 'legacy-tag')").run();
    db.prepare("INSERT INTO plan_dependency (plan_uuid, depends_on_uuid) VALUES ('', ?)").run(
      OTHER_PLAN_UUID
    );
    return projectId;
  }

  function readPlanTables(): Record<string, unknown[]> {
    const db = getDatabase();
    return Object.fromEntries(
      ['plan', 'plan_task', 'plan_tag', 'plan_dependency', 'sync_operation'].map((table) => [
        table,
        db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all(),
      ])
    );
  }

  test('an import replaces a plan row that has an empty UUID', async () => {
    const projectId = await seedLegacyPlan();

    const written = await writeImportedPlansToDbTransactionally(tempDir, [
      { plan: makePlan(1), filePath: null, syncOnly: true },
      { plan: { ...makePlan(2), parent: 1 }, filePath: null },
      {
        plan: {
          ...makePlan(1),
          tags: ['imported'],
          dependencies: [2, 8],
          tasks: [
            {
              uuid: crypto.randomUUID(),
              title: 'Imported task',
              description: 'From the issue',
              done: false,
            },
          ],
        },
        filePath: null,
      },
    ]);

    const db = getDatabase();
    expect(written.map((entry) => entry.plan.id)).toEqual([2, 1]);
    const plan = getPlanByPlanId(db, projectId, 1)!;
    const child = getPlanByPlanId(db, projectId, 2)!;
    expect(plan).toMatchObject({ title: 'Imported Plan 1' });
    expect(plan.uuid).toBe(written[1].plan.uuid);
    expect(child.parent_uuid).toBe(plan.uuid);
    expect(getPlanTasksByUuid(db, plan.uuid).map((task) => task.title)).toEqual(['Imported task']);
    expect(getPlanTagsByUuid(db, plan.uuid).map((row) => row.tag)).toEqual(['imported']);
    expect(
      getPlanDependenciesByUuid(db, plan.uuid)
        .map((row) => row.depends_on_uuid)
        .toSorted()
    ).toEqual([child.uuid, OTHER_PLAN_UUID].toSorted());

    for (const [table, rows] of Object.entries(readPlanTables())) {
      for (const row of rows as Array<Record<string, unknown>>) {
        expect([table, row.uuid, row.plan_uuid, row.depends_on_uuid]).not.toContain('');
      }
    }
  });

  test('an import on a remote host ignores a row with an empty UUID', async () => {
    const { projectId } = await resolveOrCreateProjectContext(tempDir);
    const db = getDatabase();
    const { uuid, repository_id: repositoryId, kind } = getProjectById(db, projectId)!;
    const serverDb = openDatabase(':memory:');
    const server = new RunnerTestServer(serverDb);
    try {
      getOrCreateProject(serverDb, repositoryId, { origin: 'created', uuid, kind });
      attachPlanServer(db, server.createPlanClient('laptop'));
      await refreshPlanData(db, { projects: [{ projectUuid: uuid }] });
      db.prepare(
        `INSERT INTO plan (uuid, project_id, plan_id, title, status, revision, created_at, updated_at)
         VALUES ('', ?, 1, 'Legacy Plan', 'pending', 3, '2024-01-01', '2024-01-01')`
      ).run(projectId);

      const [written] = await writeImportedPlansToDbTransactionally(tempDir, [
        { plan: makePlan(1), filePath: null },
      ]);

      for (const database of [serverDb, db]) {
        expect(getPlanByUuid(database, written.plan.uuid!)).toMatchObject({
          plan_id: 1,
          title: 'Imported Plan 1',
        });
      }
    } finally {
      server.stop();
      serverDb.close(false);
    }
  });

  test('a failed import keeps the row with the empty UUID and changes no table', async () => {
    await seedLegacyPlan();
    const before = readPlanTables();
    const firstPlan = { ...makePlan(1), uuid: crypto.randomUUID() };
    const taskUuid = crypto.randomUUID();
    const withTask = (id: number): PlanSchema => ({
      ...makePlan(id),
      tasks: [{ uuid: taskUuid, title: 'Task', description: '', done: false }],
    });

    // The engine rejects the third plan, because its task UUID is in use.
    await expect(
      writeImportedPlansToDbTransactionally(tempDir, [
        { plan: firstPlan, filePath: null },
        { plan: withTask(2), filePath: null },
        { plan: withTask(3), filePath: null },
      ])
    ).rejects.toThrow('Duplicate task UUIDs in plan.create');

    expect(readPlanTables()).toEqual(before);
  });

  test('an import reports the database IDs when other plans took the reserved IDs', async () => {
    const { projectId } = await resolveOrCreateProjectContext(tempDir);
    const startId = await reserveImportedPlanStartId(tempDir, 2);
    const [parentId, childId] = [startId, startId + 1];
    const db = getDatabase();
    // An old row with an empty UUID has the ID of the parent. When the import removes this row in
    // its transaction, a different plan takes the ID.
    db.prepare(
      `INSERT INTO plan (uuid, project_id, plan_id, title, status, revision, created_at, updated_at)
         VALUES ('', ?, ?, 'Legacy Plan', 'pending', 1, '2024-01-01', '2024-01-01')`
    ).run(projectId, parentId);
    db.run(`
      CREATE TEMP TRIGGER take_plan_id AFTER DELETE ON main.plan WHEN OLD.uuid = ''
      BEGIN
        INSERT INTO plan (uuid, project_id, plan_id, title, status, revision, created_at, updated_at)
        VALUES ('${OTHER_PLAN_UUID}', OLD.project_id, OLD.plan_id, 'Other plan', 'pending', 1, '2024-01-01', '2024-01-01');
      END
    `);

    const written = await writeImportedPlansToDbTransactionally(tempDir, [
      { plan: makePlan(parentId), filePath: null, syncOnly: true },
      {
        plan: { ...makePlan(childId), parent: parentId },
        filePath: path.join(tempDir, `${childId}-child.plan.md`),
      },
      {
        plan: { ...makePlan(parentId), dependencies: [childId] },
        filePath: path.join(tempDir, `${parentId}-parent.plan.md`),
      },
    ]);

    const newParentId = childId + 1;
    const [child, parent] = written;
    expect(parent.plan).toMatchObject({ id: newParentId, dependencies: [childId] });
    expect(parent.filePath).toBe(path.join(tempDir, `${newParentId}-parent.plan.md`));
    expect(child.plan).toMatchObject({ id: childId, parent: newParentId });
    expect(child.filePath).toBe(path.join(tempDir, `${childId}-child.plan.md`));
    for (const { plan } of written) {
      expect(getPlanByUuid(db, plan.uuid!)?.plan_id).toBe(plan.id);
    }
    expect(getPlanByPlanId(db, projectId, parentId)?.uuid).toBe(OTHER_PLAN_UUID);
  });
});
