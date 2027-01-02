import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { openDatabase } from '$tim/db/database.js';
import { upsertPlanInTransaction } from '$tim/db/plan.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { invokeQuery } from '#lib/test-utils/invoke_command.js';

let currentDb: Database;

vi.mock('#lib/server/init.js', () => ({
  getServerContext: async () => ({ db: currentDb }),
}));

import { getPlanFileLinkTargets } from './plan_file_links.remote.js';

describe('getPlanFileLinkTargets', () => {
  beforeEach(() => {
    currentDb = openDatabase(':memory:');
  });

  afterEach(() => {
    currentDb.close(false);
  });

  test('uses only the plans of the given project', async () => {
    const addProject = (name: string): number =>
      getOrCreateProject(currentDb, `github.com__acme__${name}`, { origin: 'created' }).id;
    const addPlan = (projectId: number, planId: number, uuid: string): void => {
      upsertPlanInTransaction(currentDb, projectId, { uuid, planId, title: uuid });
    };
    const app = addProject('app');
    const other = addProject('other');
    addPlan(other, 5, 'other-5');
    addPlan(app, 5, 'app-5');
    addPlan(other, 6, 'other-6');

    await expect(
      invokeQuery(getPlanFileLinkTargets, { projectId: app, planNumbers: [5, 6] })
    ).resolves.toEqual({ 5: `/projects/${app}/plans/app-5` });
  });
});
