import { describe, expect, test, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { markPlanComplete, markStepDone, markTaskDone, setTaskDone } from './mark_done.js';
import { closeDatabaseForTesting } from '../db/database.js';
import { clearPlanSyncContext } from '../db/plan_sync.js';
import { readPlanFile, resolvePlanByNumericId, writePlanFile } from '../plans.js';
import { getMaterializedPlanPath } from '../plan_materialize.js';
import type { PlanSchema } from '../planSchema.js';

describe('markStepDone', () => {
  let tempDir: string;
  let tasksDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    closeDatabaseForTesting();
    clearPlanSyncContext();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-test-'));
    tasksDir = path.join(tempDir, 'tasks');
    await fs.mkdir(tasksDir, { recursive: true });
  });

  afterEach(async () => {
    closeDatabaseForTesting();
    clearPlanSyncContext();
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  test('marks current task as done', async () => {
    const plan: PlanSchema = {
      id: 1,
      title: 'Test Plan',
      goal: 'Test goal',
      details: 'Test details',
      status: 'in_progress',
      tasks: [
        {
          title: 'Task 1',
          description: 'Do first task',
          done: false,
        },
        {
          title: 'Task 2',
          description: 'Do second task',
          done: false,
        },
      ],
    };

    const planPath = path.join(tasksDir, '1.yml');
    await writePlanFile(planPath, plan, { cwdForIdentity: tempDir });

    const result = await markStepDone(1, {}, undefined, tempDir, {});

    expect(result.planComplete).toBe(false);

    const updatedPlan = await readPlanFile(getMaterializedPlanPath(tempDir, 1));
    expect(updatedPlan.tasks[0].done).toBe(true);
    expect(updatedPlan.tasks[1].done).toBe(false);
  });

  test('completes plan when marking last task', async () => {
    const plan: PlanSchema = {
      id: 1,
      title: 'Test Plan',
      goal: 'Test goal',
      details: 'Test details',
      status: 'in_progress',
      tasks: [
        {
          title: 'Task 1',
          description: 'Do task',
          done: false,
        },
      ],
    };

    const planPath = path.join(tasksDir, '1.yml');
    await writePlanFile(planPath, plan, { cwdForIdentity: tempDir });

    const result = await markStepDone(1, {}, undefined, tempDir, {});

    expect(result.planComplete).toBe(true);
    expect(result.status).toBe('needs_review');

    const updatedPlan = await readPlanFile(getMaterializedPlanPath(tempDir, 1));
    expect(updatedPlan.status).toBe('needs_review');
    expect(updatedPlan.tasks[0].done).toBe(true);
  });

  test('uses done when configured as the autocomplete status', async () => {
    const plan: PlanSchema = {
      id: 1,
      title: 'Test Plan',
      goal: 'Test goal',
      details: 'Test details',
      status: 'in_progress',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
    };

    const planPath = path.join(tasksDir, '1.yml');
    await writePlanFile(planPath, plan, { cwdForIdentity: tempDir });

    const result = await markStepDone(1, {}, undefined, tempDir, {
      planAutocompleteStatus: 'done',
    } as any);

    expect(result.planComplete).toBe(true);
    expect(result.status).toBe('done');

    const updatedPlan = await readPlanFile(getMaterializedPlanPath(tempDir, 1));
    expect(updatedPlan.status).toBe('done');
  });

  test('does not auto-complete an in_progress plan with no tasks', async () => {
    const plan: PlanSchema = {
      id: 1,
      title: 'Test Plan',
      goal: 'Test goal',
      details: 'Test details',
      status: 'in_progress',
      tasks: [],
    };

    const planPath = path.join(tasksDir, '1.yml');
    await writePlanFile(planPath, plan, { cwdForIdentity: tempDir });

    const result = await markStepDone(1, {}, undefined, tempDir, {});

    expect(result.planComplete).toBe(false);
    expect(result.status).toBe('in_progress');
    // markStepDone returns early when there are no tasks, without writing the plan file
    // so we just verify the result directly instead of reading from materialized path
  });

  test('handles plan with no pending tasks', async () => {
    const plan: PlanSchema = {
      id: 1,
      title: 'Test Plan',
      goal: 'Test goal',
      details: 'Test details',
      status: 'done',
      tasks: [
        {
          title: 'Task 1',
          description: 'Already done',
          done: true,
        },
      ],
    };

    const planPath = path.join(tasksDir, '1.yml');
    await writePlanFile(planPath, plan, { cwdForIdentity: tempDir });

    const result = await markStepDone(1, {}, undefined, tempDir, {});

    expect(result.planComplete).toBe(true);
    expect(result.message).toBe('All tasks in the plan are already done.');
    expect(result.status).toBe('done');
  });

  test('auto-completes a stale plan when all tasks are already done', async () => {
    const plan: PlanSchema = {
      id: 1,
      title: 'Stale Plan',
      goal: 'Test goal',
      details: 'Test details',
      status: 'pending',
      tasks: [
        {
          title: 'Task 1',
          description: 'Already done',
          done: true,
        },
        {
          title: 'Task 2',
          description: 'Also done',
          done: true,
        },
      ],
    };

    const planPath = path.join(tasksDir, '1.yml');
    await writePlanFile(planPath, plan, { cwdForIdentity: tempDir });

    const result = await markStepDone(1, {}, undefined, tempDir, {});

    expect(result.planComplete).toBe(true);
    expect(result.status).toBe('needs_review');

    const updatedPlan = await readPlanFile(getMaterializedPlanPath(tempDir, 1));
    expect(updatedPlan.status).toBe('needs_review');
    expect(updatedPlan.tasks.every((task) => task.done)).toBe(true);
  });
});

describe('markTaskDone', () => {
  let tempDir: string;
  let tasksDir: string;

  beforeEach(async () => {
    closeDatabaseForTesting();
    clearPlanSyncContext();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-test-'));
    tasksDir = path.join(tempDir, 'tasks');
    await fs.mkdir(tasksDir, { recursive: true });
  });

  afterEach(async () => {
    closeDatabaseForTesting();
    clearPlanSyncContext();
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  test('marks specific task as done by index', async () => {
    const plan: PlanSchema = {
      id: 1,
      title: 'Test Plan',
      goal: 'Test goal',
      details: 'Test details',
      status: 'in_progress',
      tasks: [
        {
          title: 'Task 1',
          description: 'First task',
          done: false,
        },
        {
          title: 'Task 2',
          description: 'Second task',
          done: false,
        },
      ],
    };

    const planPath = path.join(tasksDir, '1.yml');
    await writePlanFile(planPath, plan, { cwdForIdentity: tempDir });

    const result = await markTaskDone(1, 1, {}, tempDir, {});

    expect(result.planComplete).toBe(false);

    const updatedPlan = await readPlanFile(getMaterializedPlanPath(tempDir, 1));
    expect(updatedPlan.tasks[0].done).toBe(false);
    expect(updatedPlan.tasks[1].done).toBe(true);
  });

  test('auto-completes a stale plan when the targeted final task is already done', async () => {
    const plan: PlanSchema = {
      id: 1,
      title: 'Stale Final Task Plan',
      goal: 'Test goal',
      details: 'Test details',
      status: 'in_progress',
      tasks: [
        {
          title: 'Task 1',
          description: 'Already done',
          done: true,
        },
        {
          title: 'Task 2',
          description: 'Final done task',
          done: true,
        },
      ],
    };

    const planPath = path.join(tasksDir, '1.yml');
    await writePlanFile(planPath, plan, { cwdForIdentity: tempDir });

    const result = await markTaskDone(1, 1, {}, tempDir, {});

    expect(result.planComplete).toBe(true);
    expect(result.status).toBe('needs_review');

    const updatedPlan = await readPlanFile(getMaterializedPlanPath(tempDir, 1));
    expect(updatedPlan.status).toBe('needs_review');
    expect(updatedPlan.tasks[1].done).toBe(true);
  });

  test('returns error for invalid task index', async () => {
    const plan: PlanSchema = {
      id: 1,
      title: 'Test Plan',
      goal: 'Test goal',
      details: 'Test details',
      status: 'in_progress',
      tasks: [
        {
          title: 'Task 1',
          description: 'First task',
          done: false,
        },
      ],
    };

    const planPath = path.join(tasksDir, '1.yml');
    await writePlanFile(planPath, plan, { cwdForIdentity: tempDir });

    await expect(markTaskDone(1, 5, {}, tempDir, {})).rejects.toThrow();
  });
});

describe('setTaskDone', () => {
  let tempDir: string;
  let tasksDir: string;

  beforeEach(async () => {
    closeDatabaseForTesting();
    clearPlanSyncContext();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-test-'));
    tasksDir = path.join(tempDir, 'tasks');
    await fs.mkdir(tasksDir, { recursive: true });
  });

  afterEach(async () => {
    closeDatabaseForTesting();
    clearPlanSyncContext();
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  test('marks task as done by title', async () => {
    const plan: PlanSchema = {
      id: 1,
      title: 'Test Plan',
      goal: 'Test goal',
      details: 'Test details',
      status: 'in_progress',
      tasks: [
        {
          title: 'Task 1',
          description: 'First task',
          done: false,
        },
        {
          title: 'Task 2',
          description: 'Second task',
          done: false,
        },
      ],
    };

    const planPath = path.join(tasksDir, '1.yml');
    await writePlanFile(planPath, plan, { cwdForIdentity: tempDir });

    const result = await setTaskDone(1, { title: 'Task 2' }, tempDir, {});

    expect(result.planComplete).toBe(false);

    const updatedPlan = await readPlanFile(getMaterializedPlanPath(tempDir, 1));
    expect(updatedPlan.tasks[0].done).toBe(false);
    expect(updatedPlan.tasks[1].done).toBe(true);
  });

  test('returns error for non-existent task title', async () => {
    const plan: PlanSchema = {
      id: 1,
      title: 'Test Plan',
      goal: 'Test goal',
      details: 'Test details',
      status: 'in_progress',
      tasks: [
        {
          title: 'Task 1',
          description: 'First task',
          done: false,
        },
      ],
    };

    const planPath = path.join(tasksDir, '1.yml');
    await writePlanFile(planPath, plan, { cwdForIdentity: tempDir });

    await expect(setTaskDone(1, { title: 'Nonexistent Task' }, tempDir, {})).rejects.toThrow(
      'Follow-up item with title "Nonexistent Task" not found in plan'
    );
  });

  test('marks task as done by unique prefix', async () => {
    const plan: PlanSchema = {
      id: 1,
      title: 'Test Plan',
      goal: 'Test goal',
      details: 'Test details',
      status: 'in_progress',
      tasks: [
        {
          title: 'Implement feature A',
          description: 'First task',
          done: false,
        },
        {
          title: 'Write tests for feature A',
          description: 'Second task',
          done: false,
        },
      ],
    };

    const planPath = path.join(tasksDir, '1.yml');
    await writePlanFile(planPath, plan, { cwdForIdentity: tempDir });

    // "Implement" only matches one task
    const result = await setTaskDone(1, { title: 'Implement' }, tempDir, {});

    expect(result.planComplete).toBe(false);

    const updatedPlan = await readPlanFile(getMaterializedPlanPath(tempDir, 1));
    expect(updatedPlan.tasks[0].done).toBe(true);
    expect(updatedPlan.tasks[1].done).toBe(false);
  });

  test('returns error when prefix matches multiple tasks', async () => {
    const plan: PlanSchema = {
      id: 1,
      title: 'Test Plan',
      goal: 'Test goal',
      details: 'Test details',
      status: 'in_progress',
      tasks: [
        {
          title: 'Task: implement feature',
          description: 'First task',
          done: false,
        },
        {
          title: 'Task: write tests',
          description: 'Second task',
          done: false,
        },
      ],
    };

    const planPath = path.join(tasksDir, '1.yml');
    await writePlanFile(planPath, plan, { cwdForIdentity: tempDir });

    // "Task" matches both tasks
    await expect(setTaskDone(1, { title: 'Task' }, tempDir, {})).rejects.toThrow(
      /Multiple follow-up items match prefix/
    );
  });

  test('prefers exact match over prefix match', async () => {
    const plan: PlanSchema = {
      id: 1,
      title: 'Test Plan',
      goal: 'Test goal',
      details: 'Test details',
      status: 'in_progress',
      tasks: [
        {
          title: 'Task',
          description: 'First task',
          done: false,
        },
        {
          title: 'Task extended',
          description: 'Second task',
          done: false,
        },
      ],
    };

    const planPath = path.join(tasksDir, '1.yml');
    await writePlanFile(planPath, plan, { cwdForIdentity: tempDir });

    // "Task" exactly matches the first task
    const result = await setTaskDone(1, { title: 'Task' }, tempDir, {});

    expect(result.planComplete).toBe(false);

    const updatedPlan = await readPlanFile(getMaterializedPlanPath(tempDir, 1));
    expect(updatedPlan.tasks[0].done).toBe(true);
    expect(updatedPlan.tasks[1].done).toBe(false);
  });
});

describe('setTaskDone completion', () => {
  let tempDir: string;
  let tasksDir: string;

  beforeEach(async () => {
    closeDatabaseForTesting();
    clearPlanSyncContext();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-test-'));
    tasksDir = path.join(tempDir, 'tasks');
    await fs.mkdir(tasksDir, { recursive: true });
  });

  afterEach(async () => {
    closeDatabaseForTesting();
    clearPlanSyncContext();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('marking the last open item done sets the completion status', async () => {
    await writePlanFile(
      path.join(tasksDir, '1.yml'),
      {
        id: 1,
        title: 'Plan',
        goal: 'Goal',
        status: 'in_progress',
        tasks: [
          { title: 'Done item', description: '', done: true },
          { title: 'Open item', description: '', done: false },
        ],
      },
      { cwdForIdentity: tempDir }
    );

    const result = await setTaskDone(1, { title: 'Open item' }, tempDir, {});

    expect(result.planComplete).toBe(true);
    expect(result.status).toBe('needs_review');
    const { plan } = await resolvePlanByNumericId(1, tempDir);
    expect(plan.status).toBe('needs_review');
    expect(plan.tasks.every((task) => task.done)).toBe(true);
  });

  test('reports an item that is already done', async () => {
    await writePlanFile(
      path.join(tasksDir, '1.yml'),
      {
        id: 1,
        title: 'Plan',
        goal: 'Goal',
        status: 'in_progress',
        tasks: [
          { title: 'Done item', description: '', done: true },
          { title: 'Open item', description: '', done: false },
        ],
      },
      { cwdForIdentity: tempDir }
    );

    const result = await setTaskDone(1, { title: 'Done item' }, tempDir, {});
    expect(result.message).toBe('Follow-up item "Done item" is already marked as done.');
  });
});

describe('markPlanComplete', () => {
  let tempDir: string;
  let tasksDir: string;
  let originalCwd: string;
  let originalXdg: string | undefined;

  async function writePlan(plan: PlanSchema): Promise<void> {
    await writePlanFile(path.join(tasksDir, `${plan.id}.yml`), plan, { cwdForIdentity: tempDir });
  }

  async function readPlan(planId: number): Promise<PlanSchema> {
    return (await resolvePlanByNumericId(planId, tempDir)).plan;
  }

  beforeEach(async () => {
    closeDatabaseForTesting();
    clearPlanSyncContext();
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-mark-complete-')));
    tasksDir = path.join(tempDir, 'tasks');
    await fs.mkdir(tasksDir, { recursive: true });
    originalXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'config');
    originalCwd = process.cwd();

    // A git repo with one committed file and one modified file, so changedFiles has content.
    await Bun.$`git init -b main`.cwd(tempDir).quiet();
    await Bun.$`git remote add origin https://example.com/acme/mark-complete.git`
      .cwd(tempDir)
      .quiet();
    await fs.writeFile(path.join(tempDir, 'src.ts'), 'export const a = 1;\n');
    await Bun.$`git add src.ts`.cwd(tempDir).quiet();
    await Bun.$`git -c user.email=t@example.com -c user.name=Test commit -m init`
      .cwd(tempDir)
      .quiet();
    await fs.writeFile(path.join(tempDir, 'src.ts'), 'export const a = 2;\n');
    process.chdir(tempDir);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    if (originalXdg === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdg;
    }
    closeDatabaseForTesting();
    clearPlanSyncContext();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('completes a taskless in_progress plan and updates changedFiles', async () => {
    await writePlan({
      id: 1,
      title: 'Taskless',
      goal: 'Goal',
      status: 'in_progress',
      baseBranch: 'main',
      tasks: [],
    });

    const result = await markPlanComplete(1, {}, tempDir, {});

    expect(result.planComplete).toBe(true);
    expect(result.status).toBe('needs_review');
    const plan = await readPlan(1);
    expect(plan.status).toBe('needs_review');
    expect(plan.changedFiles).toEqual(['src.ts']);
  });

  test('uses the configured planAutocompleteStatus', async () => {
    await writePlan({ id: 1, title: 'Taskless', goal: 'Goal', status: 'in_progress', tasks: [] });

    const result = await markPlanComplete(1, {}, tempDir, {
      planAutocompleteStatus: 'done',
    } as any);

    expect(result.status).toBe('done');
    expect((await readPlan(1)).status).toBe('done');
  });

  test('refuses while a follow-up item is open and changes nothing', async () => {
    await writePlan({
      id: 1,
      title: 'Open items',
      goal: 'Goal',
      status: 'in_progress',
      baseBranch: 'main',
      tasks: [
        { title: 'Finished item', description: '', done: true },
        { title: 'Fix the null check', description: 'details', done: false },
      ],
    });
    const before = await readPlan(1);

    await expect(markPlanComplete(1, {}, tempDir, {})).rejects.toThrow(
      /Plan 1 has 1 open follow-up item:\n {2}- "Fix the null check"\n.*tim follow-up done.*tim follow-up remove/
    );

    const after = await readPlan(1);
    expect(after.status).toBe('in_progress');
    expect(after.changedFiles).toEqual(before.changedFiles);
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(after.tasks.map((task) => task.done)).toEqual([true, false]);
  });

  test('completes a plan whose items are all done', async () => {
    await writePlan({
      id: 1,
      title: 'All done items',
      goal: 'Goal',
      status: 'in_progress',
      tasks: [{ title: 'Finished item', description: '', done: true }],
    });

    const result = await markPlanComplete(1, {}, tempDir, {});
    expect(result.status).toBe('needs_review');
    expect((await readPlan(1)).status).toBe('needs_review');
  });

  test('runs the parent cascade when the last child completes', async () => {
    await writePlan({
      id: 1,
      title: 'Parent',
      goal: 'Goal',
      status: 'in_progress',
      epic: true,
      tasks: [],
    });
    await writePlan({
      id: 2,
      title: 'Done sibling',
      goal: 'Goal',
      status: 'done',
      parent: 1,
      tasks: [],
    });
    await writePlan({
      id: 3,
      title: 'Child',
      goal: 'Goal',
      status: 'in_progress',
      parent: 1,
      tasks: [],
    });

    await markPlanComplete(3, {}, tempDir, { paths: { tasks: tasksDir } });

    expect((await readPlan(3)).status).toBe('needs_review');
    expect((await readPlan(1)).status).toBe('needs_review');
  });

  test('does not rewrite a plan that is already complete', async () => {
    await writePlan({
      id: 1,
      title: 'Already complete',
      goal: 'Goal',
      status: 'needs_review',
      baseBranch: 'main',
      tasks: [],
    });
    const before = await readPlan(1);

    const result = await markPlanComplete(1, {}, tempDir, {
      planAutocompleteStatus: 'done',
    } as any);

    expect(result.status).toBe('needs_review');
    expect(result.message).toContain('already complete');
    const after = await readPlan(1);
    expect(after.status).toBe('needs_review');
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(after.changedFiles).toEqual(before.changedFiles);
  });
});
