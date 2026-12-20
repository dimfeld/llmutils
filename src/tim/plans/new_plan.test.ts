import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createPlanFromWeb } from '../../lib/server/plan_metadata.js';
import { log } from '../../logging.js';
import { clearAllTimCaches } from '../../testing.js';
import { handleAddCommand } from '../commands/add.js';
import { handlePromoteCommand } from '../commands/promote.js';
import { getDefaultConfig } from '../configSchema.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import {
  getPlanByPlanId,
  getPlanByUuid,
  getPlanDependenciesByUuid,
  getPlansByProject,
  getPlanTagsByUuid,
  getPlanTasksByUuid,
} from '../db/plan.js';
import { clearPlanSyncContext } from '../db/plan_sync.js';
import { resolveProjectContext } from '../plan_materialize.js';
import { writePlanFile } from '../plans.js';
import { createPlanTool } from '../tools/create_plan.js';
import { createCleanupPlan } from '../utils/cleanup_plan_creator.js';

vi.mock('../../logging.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../logging.js')>()),
  log: vi.fn(),
}));

const OTHER_UUID = '99999999-9999-4999-8999-999999999999';
const SOURCE_UUID = '11111111-1111-4111-8111-111111111111';
const TIM_CLI = path.resolve(import.meta.dirname, '../tim.ts');

describe('plan creation', () => {
  let tempDir: string;
  let repoDir: string;
  let originalCwd: string;
  let db: Database;
  let projectId: number;

  beforeEach(async () => {
    originalCwd = process.cwd();
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-new-plan-')));
    repoDir = path.join(tempDir, 'repo');
    await fs.mkdir(repoDir);
    vi.stubEnv('XDG_CONFIG_HOME', path.join(tempDir, 'config'));
    vi.stubEnv('XDG_DATA_HOME', path.join(tempDir, 'data'));
    closeDatabaseForTesting();
    clearAllTimCaches();
    clearPlanSyncContext();
    await Bun.$`git init && git remote add origin https://example.test/new-plan.git`
      .cwd(repoDir)
      .quiet();
    process.chdir(repoDir);

    await writePlanFile(
      null,
      {
        id: 1,
        uuid: SOURCE_UUID,
        title: 'Source plan',
        goal: 'Goal',
        status: 'in_progress',
        tasks: [
          { title: 'First task', description: '', done: false },
          { title: 'Second task', description: '', done: false },
        ],
      },
      { cwdForIdentity: repoDir }
    );
    db = getDatabase();
    projectId = (await resolveProjectContext(repoDir)).projectId;
    db.prepare('UPDATE project SET last_git_root = ? WHERE id = ?').run(repoDir, projectId);
    vi.mocked(log).mockClear();
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    closeDatabaseForTesting();
    clearAllTimCaches();
    clearPlanSyncContext();
    vi.unstubAllEnvs();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  /**
   * Adds another plan with the last ID of the next reservation, directly after the reservation.
   * The write engine must then give the new plan a different ID.
   */
  function takeNextReservedId(): void {
    db.run(`
      CREATE TRIGGER take_reserved_id AFTER UPDATE OF highest_plan_id ON project
      WHEN NEW.highest_plan_id > OLD.highest_plan_id
        AND NOT EXISTS (SELECT 1 FROM plan WHERE uuid = '${OTHER_UUID}')
      BEGIN
        INSERT INTO plan (uuid, project_id, plan_id, title, status)
        VALUES ('${OTHER_UUID}', NEW.id, NEW.highest_plan_id, 'Other plan', 'pending');
      END
    `);
  }

  function logged(): string {
    return vi
      .mocked(log)
      .mock.calls.map((args) => args.join(' '))
      .join('\n');
  }

  function expectOtherPlanKeepsId(planId: number): void {
    expect(getPlanByPlanId(db, projectId, planId)?.uuid).toBe(OTHER_UUID);
  }

  test('a new plan gets its reserved ID', async () => {
    const result = await createPlanTool(
      { title: 'New plan' },
      { config: getDefaultConfig(), gitRoot: repoDir }
    );
    expect(result.data?.id).toBe(2);
    expect(getPlanByPlanId(db, projectId, 2)?.title).toBe('New plan');
  });

  test('tim add reports the database ID when the reserved ID is taken', async () => {
    takeNextReservedId();
    await handleAddCommand(['New plan'], {}, { parent: { opts: () => ({}) } });

    expectOtherPlanKeepsId(2);
    expect(getPlanByPlanId(db, projectId, 3)?.title).toBe('New plan');
    expect(logged()).toMatch(/Created plan stub:\S* plan 3/);
  });

  test('the create-plan tool returns the database ID when the reserved ID is taken', async () => {
    takeNextReservedId();
    const result = await createPlanTool(
      { title: 'New plan', parent: 1 },
      { config: getDefaultConfig(), gitRoot: repoDir }
    );

    expectOtherPlanKeepsId(2);
    expect(result.text).toBe('Created plan 3');
    expect(result.data).toMatchObject({ id: 3, path: 'plan 3' });
    const created = getPlanByPlanId(db, projectId, 3)!;
    expect(created.parent_uuid).toBe(SOURCE_UUID);
    expect(getPlanDependenciesByUuid(db, SOURCE_UUID).map((row) => row.depends_on_uuid)).toEqual([
      created.uuid,
    ]);
  });

  test('tim promote reports the database ID of each plan when a reserved ID is taken', async () => {
    takeNextReservedId();
    await handlePromoteCommand(['1.1', '1.2'], {});

    // The reservation is 2 and 3. The other plan has 3.
    expectOtherPlanKeepsId(3);
    const first = getPlanByPlanId(db, projectId, 2)!;
    const second = getPlanByPlanId(db, projectId, 4)!;
    expect([first.title, second.title]).toEqual(['First task', 'Second task']);
    expect(getPlanDependenciesByUuid(db, second.uuid).map((row) => row.depends_on_uuid)).toEqual([
      first.uuid,
    ]);
    expect(logged()).toContain('Created new plan 2: "First task"');
    expect(logged()).toContain('Created new plan 4: "Second task" (depends on 2)');
    expect(logged()).toContain('depends on new plans 2, 4');
  });

  test('the web create action returns the database ID when the reserved ID is taken', async () => {
    takeNextReservedId();
    const result = await createPlanFromWeb(db, { projectId, title: 'New plan' });

    expectOtherPlanKeepsId(2);
    expect(result.planId).toBe(3);
    expect(getPlanByUuid(db, result.planUuid)?.plan_id).toBe(3);
  });

  test('a cleanup plan uses the database ID in its file when the reserved ID is taken', async () => {
    takeNextReservedId();
    const result = await createCleanupPlan(1, [
      { severity: 'major', category: 'bug', content: 'Fix it', file: 'a.ts', line: 1 },
    ]);

    expectOtherPlanKeepsId(2);
    expect(result.planId).toBe(3);
    expect(result.plan.id).toBe(3);
    expect(path.basename(result.filePath)).toMatch(/^3-/);
    expect(getPlanByPlanId(db, projectId, 3)?.uuid).toBe(result.plan.uuid);
    expect(getPlanDependenciesByUuid(db, SOURCE_UUID).map((row) => row.depends_on_uuid)).toEqual([
      result.plan.uuid,
    ]);
  });

  /** Runs a `tim` command in its own process and returns its output. */
  async function runTim(args: string[]): Promise<string> {
    const child = Bun.spawn([process.execPath, TIM_CLI, ...args], {
      cwd: repoDir,
      // Do not pass the TIM_* variables of a tim session that runs the tests.
      env: {
        PATH: process.env.PATH,
        HOME: tempDir,
        XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
        XDG_DATA_HOME: process.env.XDG_DATA_HOME,
        NO_COLOR: '1',
      },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (exitCode !== 0) {
      throw new Error(`tim ${args.join(' ')} failed: ${stderr}`);
    }
    return stdout;
  }

  /** Returns the plan ID that `tim add` prints. */
  async function addPlanInProcess(title: string): Promise<number> {
    const stdout = await runTim(['add', title]);
    return Number(/Created plan stub: plan (\d+)/.exec(stdout)?.[1]);
  }

  test('processes that create plans at the same time each report their own ID', async () => {
    const titles = ['Plan A', 'Plan B', 'Plan C', 'Plan D', 'Plan E'];
    const created = await Promise.all(
      titles.map(async (title) => ({ title, id: await addPlanInProcess(title) }))
    );

    const rows = getPlansByProject(db, projectId).filter((row) => row.uuid !== SOURCE_UUID);
    expect(new Set(rows.map((row) => row.plan_id)).size).toBe(titles.length);
    expect(
      rows
        .map((row) => ({ title: row.title, id: row.plan_id }))
        .toSorted((a, b) => a.title!.localeCompare(b.title!))
    ).toEqual(created);
  }, 60_000);

  test('processes that write at the same time all succeed', async () => {
    const planIds: number[] = [];
    for (const title of ['Plan A', 'Plan B', 'Plan C', 'Plan D', 'Plan E', 'Plan F']) {
      const result = await createPlanTool(
        { title },
        { config: getDefaultConfig(), gitRoot: repoDir }
      );
      planIds.push(result.data!.id);
    }
    const writesPerProcess = 5;
    const tags = Array.from({ length: writesPerProcess }, (_, index) => `tag-${index}`);

    await Promise.all(
      planIds.map(async (planId) => {
        for (const tag of tags) {
          await runTim(['set', String(planId), '--tag', tag]);
          await runTim([
            'add-task',
            String(planId),
            '--title',
            `Task ${tag}`,
            '--description',
            'x',
          ]);
        }
      })
    );

    for (const planId of planIds) {
      const plan = getPlanByPlanId(db, projectId, planId)!;
      expect(getPlanTagsByUuid(db, plan.uuid).map((row) => row.tag)).toEqual(tags);
      expect(getPlanTasksByUuid(db, plan.uuid).map((row) => row.title)).toEqual(
        tags.map((tag) => `Task ${tag}`)
      );
    }
  }, 120_000);
});
