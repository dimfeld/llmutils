import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { clearAllTimCaches } from '../../testing.js';
import { getDefaultConfig } from '../configSchema.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { getPlanByPlanId } from '../db/plan.js';
import { resolvePlanByNumericId, writePlanToDb } from '../plans.js';
import { resolveProjectContext } from '../plan_materialize.js';
import { setApplyBatchOperationHookForTesting } from '../sync/apply.js';
import { startTitleServer, TITLE_SERVER_API_KEYS, titleResponse } from '../test_title_server.js';
import { createPlanTool } from './create_plan.js';
import type { ToolContext } from './context.js';
import type { TimConfig } from '../configSchema.js';
import type { PlanSchema } from '../planSchema.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe('createPlanTool references', () => {
  let tempDir: string;
  let tasksDir: string;
  let config: TimConfig;
  let context: ToolContext;

  beforeEach(async () => {
    clearAllTimCaches();
    closeDatabaseForTesting();
    setApplyBatchOperationHookForTesting(null);

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-create-plan-test-'));
    tasksDir = path.join(tempDir, 'tasks');

    config = {
      ...getDefaultConfig(),
      paths: { tasks: tasksDir },
    };

    context = {
      config,
      gitRoot: tempDir,
    };
  });

  afterEach(async () => {
    clearAllTimCaches();
    closeDatabaseForTesting();
    setApplyBatchOperationHookForTesting(null);
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  async function seedPlan(plan: Partial<PlanSchema> & Pick<PlanSchema, 'id' | 'title' | 'goal'>) {
    await writePlanToDb(
      {
        id: plan.id,
        uuid: plan.uuid,
        title: plan.title,
        goal: plan.goal,
        details: plan.details ?? '',
        status: plan.status ?? 'pending',
        priority: plan.priority,
        parent: plan.parent,
        basePlan: plan.basePlan,
        dependencies: plan.dependencies ?? [],
        discoveredFrom: plan.discoveredFrom,
        assignedTo: plan.assignedTo,
        issue: plan.issue ?? [],
        docs: plan.docs ?? [],
        tags: plan.tags ?? [],
        epic: plan.epic ?? false,
        temp: plan.temp ?? false,
        tasks: plan.tasks ?? [],
        references: plan.references,
        createdAt: plan.createdAt ?? new Date().toISOString(),
        updatedAt: plan.updatedAt ?? new Date().toISOString(),
        filename: `${plan.id}-seed.plan.md`,
      },
      { cwdForIdentity: tempDir, skipUpdatedAt: true }
    );
  }

  test('generates a title from the goal and details when there is none', async () => {
    const server = startTitleServer(() => titleResponse('Add CSV export'));
    try {
      config.modelApiKeys = TITLE_SERVER_API_KEYS;
      const result = await createPlanTool({ goal: 'Export reports' }, context);

      const { plan } = await resolvePlanByNumericId(result.data!.id, tempDir);
      expect(plan.title).toBe('Add CSV export');
      expect(result.text).toContain('Add CSV export');
    } finally {
      await server.stop();
    }
  });

  test('creates a DB-only plan with uuid and no tasks directory requirement', async () => {
    const result = await createPlanTool(
      {
        title: 'Test Plan',
        goal: 'Test goal',
        details: 'Test details',
        priority: 'medium',
      },
      context
    );

    const { plan, planPath } = await resolvePlanByNumericId(1, tempDir);
    expect(plan.uuid).toMatch(UUID_REGEX);
    expect(plan.title).toBe('Test Plan');
    expect(plan.details).toBe('Test details');
    expect(planPath).toBeNull();
    expect(result.data).toEqual({ id: 1, path: 'plan 1' });
    await expect(fs.access(tasksDir)).rejects.toThrow();
  });

  test('sync-enabled main node preserves previewed numeric ID without self-renumbering', async () => {
    await seedPlan({ id: 10, title: 'Existing Plan', goal: 'Seed' });
    context.config = {
      ...config,
      sync: {
        role: 'main',
        nodeId: 'main-create-tool-test',
        allowedNodes: [],
      },
    } as TimConfig;

    const result = await createPlanTool(
      {
        title: 'Main Tool Plan',
        goal: 'Test goal',
      },
      context
    );

    const { plan } = await resolvePlanByNumericId(11, tempDir);
    expect(plan.id).toBe(11);
    expect(plan.title).toBe('Main Tool Plan');
    expect(result.data).toEqual({ id: 11, path: 'plan 11' });
  });

  test('creates plan with parent references and updates the parent in DB', async () => {
    const parentUuid = crypto.randomUUID();
    await seedPlan({
      id: 1,
      uuid: parentUuid,
      title: 'Parent Plan',
      goal: 'Parent goal',
      epic: true,
      status: 'done',
    });

    const result = await createPlanTool(
      {
        title: 'Child Plan',
        goal: 'Child goal',
        details: '',
        priority: 'medium',
        parent: 1,
      },
      context
    );

    const { plan: childPlan } = await resolvePlanByNumericId(result.data?.id, tempDir);
    expect(childPlan.uuid).toMatch(UUID_REGEX);
    expect(childPlan.parent).toBe(1);
    expect(childPlan.references).toBeUndefined();

    const { plan: parentPlan } = await resolvePlanByNumericId(1, tempDir);
    expect(parentPlan.dependencies).toEqual([2]);
    expect(parentPlan.references).toBeUndefined();
    expect(parentPlan.status).toBe('in_progress');
  });

  test('reopens a reviewed parent when creating a child plan', async () => {
    await seedPlan({
      id: 1,
      uuid: crypto.randomUUID(),
      title: 'Reviewed Parent',
      goal: 'Parent goal',
      epic: true,
      status: 'reviewed',
      dependencies: [],
    });

    const result = await createPlanTool(
      {
        title: 'Child Plan',
        goal: 'Child goal',
        details: '',
        priority: 'medium',
        parent: 1,
      },
      context
    );

    const { plan: childPlan } = await resolvePlanByNumericId(result.data?.id, tempDir);
    const { plan: parentPlan } = await resolvePlanByNumericId(1, tempDir);

    expect(childPlan.parent).toBe(1);
    expect(parentPlan.dependencies).toEqual([2]);
    expect(parentPlan.status).toBe('in_progress');
  });

  test('rolls back child create and parent status update when parent batch fails', async () => {
    await seedPlan({
      id: 1,
      uuid: crypto.randomUUID(),
      title: 'Done Parent',
      goal: 'Parent goal',
      status: 'done',
      dependencies: [],
    });

    setApplyBatchOperationHookForTesting((index) => {
      if (index === 1) {
        throw new Error('injected create plan batch failure');
      }
    });

    await expect(
      createPlanTool(
        {
          title: 'Child Plan',
          goal: 'Child goal',
          details: '',
          priority: 'medium',
          parent: 1,
        },
        context
      )
    ).rejects.toThrow('injected create plan batch failure');

    setApplyBatchOperationHookForTesting(null);
    const { plan: parentPlan } = await resolvePlanByNumericId(1, tempDir);
    expect(parentPlan.status).toBe('done');
    expect(parentPlan.dependencies ?? []).toEqual([]);

    const projectContext = await resolveProjectContext(tempDir);
    expect(getPlanByPlanId(getDatabase(), projectContext.projectId, 2)).toBeNull();
  });

  test('creates plan with dependsOn references from DB-backed dependency plans', async () => {
    await seedPlan({
      id: 1,
      title: 'Dependency 1',
      goal: 'Goal',
    });
    await seedPlan({
      id: 2,
      title: 'Dependency 2',
      goal: 'Goal',
    });

    await createPlanTool(
      {
        title: 'Plan With Deps',
        goal: 'Goal',
        details: '',
        priority: 'medium',
        dependsOn: [1, 2],
      },
      context
    );

    const { plan } = await resolvePlanByNumericId(3, tempDir);
    const { plan: dep1 } = await resolvePlanByNumericId(1, tempDir);
    const { plan: dep2 } = await resolvePlanByNumericId(2, tempDir);

    expect([...plan.dependencies].toSorted((a, b) => a - b)).toEqual([1, 2]);
    expect(plan.references).toBeUndefined();
    expect(dep1.uuid).toMatch(UUID_REGEX);
    expect(dep2.uuid).toMatch(UUID_REGEX);
    expect(dep1.uuid).not.toBe(dep2.uuid);
  });

  test('creates plan with discoveredFrom reference from the DB', async () => {
    await seedPlan({
      id: 1,
      title: 'Source Plan',
      goal: 'Goal',
      status: 'in_progress',
    });

    await createPlanTool(
      {
        title: 'Discovered Plan',
        goal: 'Goal',
        details: '',
        priority: 'medium',
        discoveredFrom: 1,
      },
      context
    );

    const { plan } = await resolvePlanByNumericId(2, tempDir);
    const { plan: sourcePlan } = await resolvePlanByNumericId(1, tempDir);

    expect(plan.discoveredFrom).toBe(1);
    expect(plan.references).toBeUndefined();
    expect(sourcePlan.uuid).toMatch(UUID_REGEX);
  });

  test('creates plan with basePlan reference from the DB', async () => {
    await seedPlan({
      id: 1,
      title: 'Base Plan',
      goal: 'Goal',
      status: 'in_progress',
    });

    await createPlanTool(
      {
        title: 'Stacked Plan',
        goal: 'Goal',
        details: '',
        priority: 'medium',
        basePlan: 1,
      },
      context
    );

    const { plan } = await resolvePlanByNumericId(2, tempDir);
    const { plan: basePlan } = await resolvePlanByNumericId(1, tempDir);

    expect(plan.basePlan).toBe(1);
    expect(plan.references).toBeUndefined();
    expect(basePlan.uuid).toMatch(UUID_REGEX);

    const projectContext = await resolveProjectContext(tempDir);
    const row = getPlanByPlanId(getDatabase(), projectContext.projectId, 2);
    expect(row?.base_plan_uuid).toBe(basePlan.uuid);
  });

  test('rejects basePlan equal to the newly assigned plan ID', async () => {
    await expect(
      createPlanTool(
        {
          title: 'Self Stacked Plan',
          goal: 'Goal',
          basePlan: 1,
        },
        context
      )
    ).rejects.toThrow('basePlan cannot refer to the plan being created (1)');
  });

  test('rejects basePlan pointing to a missing plan', async () => {
    await expect(
      createPlanTool(
        {
          title: 'Missing Base Plan',
          goal: 'Goal',
          basePlan: 999,
        },
        context
      )
    ).rejects.toThrow('Base plan 999 not found');
  });

  test('creates plan without references when no relationships exist', async () => {
    await createPlanTool(
      {
        title: 'Standalone Plan',
        goal: 'Goal',
        details: '',
        priority: 'medium',
      },
      context
    );

    const { plan } = await resolvePlanByNumericId(1, tempDir);
    expect(plan.uuid).toMatch(UUID_REGEX);
    expect(plan.references === undefined || Object.keys(plan.references).length === 0).toBe(true);
  });
});
