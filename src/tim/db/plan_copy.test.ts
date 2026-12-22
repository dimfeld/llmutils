import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, test } from 'vitest';

import { openDatabase } from './database.js';
import { deletePlan, nonSyncedUpsertPlan } from './plan.js';
import {
  deletePlanCopyProject,
  getPlanCopyProject,
  getPlanCopyTokens,
  increasePlanCopyGeneration,
  listPlanCopyProjects,
  setPlanCopyRefreshed,
  setPlanCopyToken,
} from './plan_copy.js';
import { getOrCreateProject } from './project.js';

const PLAN_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PLAN_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

let db: Database;

beforeEach(() => {
  db = openDatabase(':memory:');
  const project = getOrCreateProject(db, 'github.com__acme__app', { origin: 'created' });
  nonSyncedUpsertPlan(db, project.id, { uuid: PLAN_A, planId: 1, title: 'A' });
  nonSyncedUpsertPlan(db, project.id, { uuid: PLAN_B, planId: 2, title: 'B' });
});

afterEach(() => {
  db.close(false);
});

test('the generation starts at 0 and increases for one project', () => {
  expect(getPlanCopyProject(db, 'app')).toEqual({
    project_uuid: 'app',
    version: null,
    generation: 0,
    last_refreshed_at: null,
  });
  expect(increasePlanCopyGeneration(db, 'app')).toBe(1);
  expect(increasePlanCopyGeneration(db, 'app')).toBe(2);
  expect(increasePlanCopyGeneration(db, 'other')).toBe(1);
  expect([...listPlanCopyProjects(db).values()].map((row) => row.generation)).toEqual([2, 1]);
});

test('a refresh stores the time, and keeps the version when it is not given', () => {
  setPlanCopyRefreshed(db, 'app', 'v1');
  expect(listPlanCopyProjects(db).size).toBe(0);

  increasePlanCopyGeneration(db, 'app');
  setPlanCopyRefreshed(db, 'app', 'v1');
  setPlanCopyRefreshed(db, 'app');
  expect(getPlanCopyProject(db, 'app')).toMatchObject({
    version: 'v1',
    last_refreshed_at: expect.any(String),
  });
  setPlanCopyRefreshed(db, 'app', null);
  expect(getPlanCopyProject(db, 'app').version).toBeNull();
});

test('a token belongs to one project, and a plan delete removes it', () => {
  setPlanCopyToken(db, { planUuid: PLAN_A, projectUuid: 'app', versionToken: '1' });
  setPlanCopyToken(db, { planUuid: PLAN_B, projectUuid: 'app', versionToken: '1' });
  setPlanCopyToken(db, { planUuid: PLAN_B, projectUuid: 'other', versionToken: '2' });
  expect(getPlanCopyTokens(db, 'app')).toEqual(new Map([[PLAN_A, '1']]));
  expect(getPlanCopyTokens(db, 'other')).toEqual(new Map([[PLAN_B, '2']]));

  deletePlan(db, PLAN_A);
  expect(getPlanCopyTokens(db, 'app').size).toBe(0);
});

test('a delete of the project state removes the row and the tokens of only this project', () => {
  for (const [projectUuid, planUuid] of [
    ['app', PLAN_A],
    ['other', PLAN_B],
  ]) {
    increasePlanCopyGeneration(db, projectUuid);
    setPlanCopyToken(db, { planUuid, projectUuid, versionToken: '1' });
  }
  deletePlanCopyProject(db, 'app');
  expect([...listPlanCopyProjects(db).keys()]).toEqual(['other']);
  expect(getPlanCopyTokens(db, 'app').size).toBe(0);
  expect(getPlanCopyTokens(db, 'other').size).toBe(1);
});
