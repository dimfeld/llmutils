import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { getDefaultConfig, type TimConfig } from './configSchema.js';
import { closeDatabaseForTesting, getDatabase } from './db/database.js';
import { getPlanByUuid, setPlanBasePlan } from './db/plan.js';
import { getProject } from './db/project.js';
import { getRepositoryIdentity } from './assignments/workspace_identifier.js';
import { loadPlansFromDb } from './plans_db.js';
import { materializePlan, syncMaterializedPlan } from './plan_materialize.js';
import { readPlanFile, writePlanFile } from './plans.js';

function buildTestConfig(tasksDir: string): TimConfig {
  const config = getDefaultConfig();
  return {
    ...config,
    paths: {
      ...config.paths,
      tasks: tasksDir,
    },
  };
}

describe('basePlan persistence', () => {
  let tempDir: string;
  let repoDir: string;
  let tasksDir: string;
  let originalCwd: string;
  let originalXdgConfigHome: string | undefined;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-plan-sync-test-'));
    repoDir = path.join(tempDir, 'repo');
    tasksDir = path.join(repoDir, 'tasks');
    await fs.mkdir(tasksDir, { recursive: true });
    await Bun.$`git init`.cwd(repoDir).quiet();
    await Bun.$`git remote add origin https://example.com/acme/sync-tests.git`.cwd(repoDir).quiet();

    originalCwd = process.cwd();
    process.chdir(repoDir);
    originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = tempDir;

    closeDatabaseForTesting();
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    closeDatabaseForTesting();

    if (originalXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    }

    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('writePlanFile and loadPlansFromDb round-trip basePlan through UUID mapping', async () => {
    const config = buildTestConfig(tasksDir);
    const basePlanUuid = '22222222-2222-4222-8222-222222222222';
    const childPlanUuid = '33333333-3333-4333-8333-333333333333';

    await writePlanFile(
      null,
      {
        id: 22,
        uuid: basePlanUuid,
        title: 'Base plan',
        goal: 'Provide a predecessor branch',
        branch: 'feature/base-plan',
        tasks: [],
      },
      { config, cwdForIdentity: repoDir }
    );
    await writePlanFile(
      null,
      {
        id: 33,
        uuid: childPlanUuid,
        title: 'Child stacked plan',
        goal: 'Resolve basePlan back to numeric ID',
        basePlan: 22,
        tasks: [],
      },
      { config, cwdForIdentity: repoDir }
    );

    const repository = await getRepositoryIdentity({ cwd: repoDir });
    const db = getDatabase();
    const project = getProject(db, repository.repositoryId);
    expect(project).not.toBeNull();

    const savedPlan = getPlanByUuid(db, childPlanUuid);
    expect(savedPlan?.base_plan_uuid).toBe(basePlanUuid);

    const { plans } = loadPlansFromDb(tasksDir, repository.repositoryId);
    expect(plans.get(33)?.basePlan).toBe(22);
  });

  test('setPlanBasePlan persists base_plan_uuid and clears it through the sync router', async () => {
    const config = buildTestConfig(tasksDir);
    const basePlanUuid = '44444444-4444-4444-8444-444444444444';
    const childPlanUuid = '55555555-5555-4555-8555-555555555555';

    await writePlanFile(
      null,
      {
        id: 44,
        uuid: basePlanUuid,
        title: 'Scalar base plan',
        goal: 'Target for setPlanBasePlan',
        tasks: [],
      },
      { config, cwdForIdentity: repoDir }
    );
    await writePlanFile(
      null,
      {
        id: 55,
        uuid: childPlanUuid,
        title: 'Scalar child plan',
        goal: 'Update basePlan through sync router',
        tasks: [],
      },
      { config, cwdForIdentity: repoDir }
    );

    const db = getDatabase();
    await setPlanBasePlan(db, config, childPlanUuid, basePlanUuid);
    expect(getPlanByUuid(db, childPlanUuid)?.base_plan_uuid).toBe(basePlanUuid);

    await setPlanBasePlan(db, config, childPlanUuid, null);
    expect(getPlanByUuid(db, childPlanUuid)?.base_plan_uuid).toBeNull();

    const operations = db
      .prepare('SELECT operation_type, payload FROM sync_operation ORDER BY rowid')
      .all() as Array<{
      operation_type: string;
      payload: string;
    }>;
    const basePlanOps = operations.filter((row) => {
      const payload = JSON.parse(row.payload) as { field?: string };
      return row.operation_type === 'plan.set_scalar' && payload.field === 'base_plan_uuid';
    });
    expect(basePlanOps).toHaveLength(2);
  });

  test('materializePlan writes basePlan to YAML frontmatter', async () => {
    const config = buildTestConfig(tasksDir);
    const basePlanUuid = '66666666-6666-4666-8666-666666666666';
    const childPlanUuid = '77777777-7777-4777-8777-777777777777';

    await writePlanFile(
      null,
      {
        id: 66,
        uuid: basePlanUuid,
        title: 'Materialized base plan',
        goal: 'Predecessor plan',
        tasks: [],
      },
      { config, cwdForIdentity: repoDir }
    );
    await writePlanFile(
      null,
      {
        id: 77,
        uuid: childPlanUuid,
        title: 'Materialized child plan',
        goal: 'Emit basePlan in frontmatter',
        basePlan: 66,
        tasks: [],
      },
      { config, cwdForIdentity: repoDir }
    );

    const planPath = await materializePlan(77, repoDir);
    const content = await fs.readFile(planPath, 'utf8');
    expect(content).toContain('basePlan: 66');

    const parsed = await readPlanFile(planPath);
    expect(parsed.basePlan).toBe(66);
  });

  test('syncMaterializedPlan applies edited basePlan from YAML back to DB', async () => {
    const config = buildTestConfig(tasksDir);
    const originalBaseUuid = '88888888-8888-4888-8888-888888888888';
    const nextBaseUuid = '99999999-9999-4999-8999-999999999999';
    const childPlanUuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

    await writePlanFile(
      null,
      {
        id: 88,
        uuid: originalBaseUuid,
        title: 'Original base plan',
        goal: 'Original predecessor',
        tasks: [],
      },
      { config, cwdForIdentity: repoDir }
    );
    await writePlanFile(
      null,
      {
        id: 99,
        uuid: nextBaseUuid,
        title: 'Next base plan',
        goal: 'New predecessor',
        tasks: [],
      },
      { config, cwdForIdentity: repoDir }
    );
    await writePlanFile(
      null,
      {
        id: 100,
        uuid: childPlanUuid,
        title: 'Editable basePlan child',
        goal: 'Sync edited basePlan from materialized YAML',
        basePlan: 88,
        tasks: [],
      },
      { config, cwdForIdentity: repoDir }
    );

    const planPath = await materializePlan(100, repoDir);
    const editedPlan = await readPlanFile(planPath);
    editedPlan.basePlan = 99;
    await writePlanFile(planPath, editedPlan, { skipDb: true });

    await syncMaterializedPlan(100, repoDir, { config });

    expect(getPlanByUuid(getDatabase(), childPlanUuid)?.base_plan_uuid).toBe(nextBaseUuid);
    const reloaded = loadPlansFromDb(
      tasksDir,
      (await getRepositoryIdentity({ cwd: repoDir })).repositoryId
    );
    expect(reloaded.plans.get(100)?.basePlan).toBe(99);
  });
});
