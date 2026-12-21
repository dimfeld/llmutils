import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import { invokeQuery } from '$lib/test-utils/invoke_command.js';
import { DATABASE_FILENAME, openDatabase } from '$tim/db/database.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { nonSyncedUpsertPlan, upsertPlanTasks } from '$tim/db/plan.js';

let currentDb: Database;

vi.mock('$lib/server/init.js', () => ({
  getServerContext: async () => ({
    config: {} as never,
    db: currentDb,
  }),
}));

describe('plan open follow-up count remote function', () => {
  let tempDir: string;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-plan-task-counts-remote-test-'));
  });

  beforeEach(() => {
    currentDb = openDatabase(path.join(tempDir, `${crypto.randomUUID()}-${DATABASE_FILENAME}`));
    const project = getOrCreateProject(currentDb, 'repo-plan-task-counts-remote', {
      origin: 'created',
    });

    nonSyncedUpsertPlan(currentDb, project.id, {
      uuid: 'plan-with-tasks',
      planId: 1,
      title: 'Plan with tasks',
      filename: '1.plan.md',
    });
    upsertPlanTasks(currentDb, 'plan-with-tasks', [
      { title: 'done task', done: true, description: 'complete this' },
      { title: 'todo task', done: false, description: 'finish this' },
      { title: 'second done task', done: true, description: 'also complete this' },
    ]);

    nonSyncedUpsertPlan(currentDb, project.id, {
      uuid: 'plan-without-tasks',
      planId: 2,
      title: 'Plan without tasks',
      filename: '2.plan.md',
    });
  });

  afterEach(() => {
    currentDb.close(false);
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('returns the open follow-up count for a plan', async () => {
    const { getPlanOpenFollowUpCount } = await import('./plan_task_counts.remote.js');

    await expect(
      invokeQuery(getPlanOpenFollowUpCount, { planUuid: 'plan-with-tasks' })
    ).resolves.toEqual({ open: 1 });
  });

  test('returns zero for a plan without follow-up items', async () => {
    const { getPlanOpenFollowUpCount } = await import('./plan_task_counts.remote.js');

    await expect(
      invokeQuery(getPlanOpenFollowUpCount, { planUuid: 'plan-without-tasks' })
    ).resolves.toEqual({ open: 0 });
  });

  test('throws 404 for an unknown plan', async () => {
    const { getPlanOpenFollowUpCount } = await import('./plan_task_counts.remote.js');

    await expect(
      invokeQuery(getPlanOpenFollowUpCount, { planUuid: 'missing-plan' })
    ).rejects.toMatchObject({
      status: 404,
      body: { message: 'Plan not found' },
    });
  });
});
