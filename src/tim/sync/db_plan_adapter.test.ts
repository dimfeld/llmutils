import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { claimAssignment } from '../db/assignment.js';
import { openDatabase } from '../db/database.js';
import { getPlanByUuid, getPlanTasksByUuid, upsertPlanInTransaction } from '../db/plan.js';
import { getOrCreateProject } from '../db/project.js';
import { createReview } from '../db/review.js';
import { applyOperation } from './apply.js';
import {
  addPlanDependencyOperation,
  addPlanListItemOperation,
  addPlanTagOperation,
  addPlanTaskOperation,
  buildArtifactAttachOperation,
  createPlanOperation,
  deletePlanOperation,
  markPlanTaskDoneOperation,
  patchPlanTextOperation,
  promotePlanTaskOperation,
  removePlanDependencyOperation,
  removePlanListItemOperation,
  removePlanTagOperation,
  removePlanTaskOperation,
  setPlanParentOperation,
  setPlanScalarOperation,
  updatePlanTaskTextOperation,
} from './operations.js';
import { loadSnapshot, mergeSnapshot, type PlanSnapshot } from './snapshots.js';
import type { SyncOperationEnvelope } from './types.js';

const PROJECT_UUID = '11111111-1111-4111-8111-111111111111';
const PLAN_UUID = '22222222-2222-4222-8222-222222222222';
const OTHER_UUID = '33333333-3333-4333-8333-333333333333';
const THIRD_UUID = '44444444-4444-4444-8444-444444444444';
const NEW_UUID = '55555555-5555-4555-8555-555555555555';
const TASK_UUID = '66666666-6666-4666-8666-666666666666';
const SECOND_TASK_UUID = '77777777-7777-4777-8777-777777777777';
const ARTIFACT_UUID = '88888888-8888-4888-8888-888888888888';
const OPTIONS = { originNodeId: 'node' };

let db: Database;

beforeEach(async () => {
  db = openDatabase(':memory:');
  const project = getOrCreateProject(db, 'repo', { uuid: PROJECT_UUID, highestPlanId: 3 });
  upsertPlanInTransaction(db, project.id, { uuid: OTHER_UUID, planId: 2, title: 'Other' });
  upsertPlanInTransaction(db, project.id, { uuid: THIRD_UUID, planId: 3, title: 'Third' });
  // The plan refers to the plan OTHER_UUID in each possible way, and each column has a value.
  upsertPlanInTransaction(db, project.id, {
    uuid: PLAN_UUID,
    planId: 1,
    title: 'Title',
    goal: 'Goal',
    note: 'Note',
    details: 'Details',
    sourceCreatedAt: '2026-01-01T00:00:00.000Z',
    sourceUpdatedAt: '2026-01-02T00:00:00.000Z',
    sourceDocsUpdatedAt: '2026-01-03T00:00:00.000Z',
    sourceLessonsAppliedAt: '2026-01-04T00:00:00.000Z',
    sourceStructuralReviewAt: '2026-01-05T00:00:00.000Z',
    status: 'in_progress',
    priority: 'high',
    branch: 'branch',
    simple: true,
    tdd: true,
    discoveredFrom: 3,
    issue: ['https://example.com/1'],
    pullRequest: ['https://github.com/o/r/pull/1'],
    assignedTo: 'user',
    baseBranch: 'base',
    baseCommit: 'commit',
    baseChangeId: 'change',
    temp: true,
    docs: ['docs/a.md'],
    changedFiles: ['a.ts'],
    planGeneratedAt: '2026-01-06T00:00:00.000Z',
    reviewIssues: [{ severity: 'note', category: 'other', content: 'Note', file: 'a.ts', line: 1 }],
    parentUuid: OTHER_UUID,
    basePlanUuid: OTHER_UUID,
    epic: true,
    tasks: [
      { uuid: TASK_UUID, title: 'First', description: 'One' },
      { uuid: SECOND_TASK_UUID, title: 'Second', description: 'Two' },
    ],
    dependencyUuids: [OTHER_UUID],
    tags: ['tag'],
  });

  claimAssignment(db, project.id, PLAN_UUID, 1, null, 'user');
  createReview(db, { projectId: project.id, planUuid: PLAN_UUID });
  db.run(`INSERT INTO pr_status (id, pr_url, owner, repo, pr_number, state, draft, last_fetched_at)
          VALUES (1, 'https://github.com/o/r/pull/1', 'o', 'r', 1, 'open', 0, 'now')`);
  db.run('INSERT INTO plan_pr (plan_uuid, pr_status_id) VALUES (?, 1)', [PLAN_UUID]);
  const artifact = {
    projectUuid: PROJECT_UUID,
    planUuid: PLAN_UUID,
    artifactUuid: ARTIFACT_UUID,
    filename: 'a.txt',
    mimeType: 'text/plain',
    size: 1,
    sha256: 'hash',
  };
  applyOperation(db, await buildArtifactAttachOperation(artifact, OPTIONS));
});

afterEach(() => {
  db.close(false);
});

/** The rows that a delete of the plan row also deletes or changes. */
function readRelatedRows(): unknown[][] {
  return ['assignment', 'review', 'plan_pr', 'plan_artifact'].map((table) =>
    db.query(`SELECT * FROM ${table} WHERE plan_uuid = '${PLAN_UUID}'`).all()
  );
}

type PlanChange = {
  operation: () => Promise<SyncOperationEnvelope>;
  /** The changed columns of the plan row, other than `revision` and `updated_at`. */
  columns?: Record<string, unknown>;
};

const target = { planUuid: PLAN_UUID };
const changes: Record<string, PlanChange> = {
  'plan.set_scalar': {
    operation: () =>
      setPlanScalarOperation(PROJECT_UUID, { ...target, field: 'priority', value: 'low' }, OPTIONS),
    columns: { priority: 'low' },
  },
  'plan.patch_text': {
    operation: () =>
      patchPlanTextOperation(
        PROJECT_UUID,
        { ...target, field: 'title', base: 'Title', new: 'New title' },
        OPTIONS
      ),
    columns: { title: 'New title' },
  },
  'plan.add_task': {
    operation: () =>
      addPlanTaskOperation(
        PROJECT_UUID,
        { ...target, title: 'Inserted', description: '', taskIndex: 0 },
        OPTIONS
      ),
  },
  'plan.update_task_text': {
    operation: () =>
      updatePlanTaskTextOperation(
        PROJECT_UUID,
        { ...target, taskUuid: TASK_UUID, field: 'title', base: 'First', new: 'Changed' },
        OPTIONS
      ),
  },
  'plan.mark_task_done': {
    operation: () =>
      markPlanTaskDoneOperation(
        PROJECT_UUID,
        { ...target, taskUuid: TASK_UUID, done: true },
        OPTIONS
      ),
  },
  'plan.remove_task': {
    operation: () =>
      removePlanTaskOperation(PROJECT_UUID, { ...target, taskUuid: TASK_UUID }, OPTIONS),
  },
  'plan.add_dependency': {
    operation: () =>
      addPlanDependencyOperation(
        PROJECT_UUID,
        { ...target, dependsOnPlanUuid: THIRD_UUID },
        OPTIONS
      ),
  },
  'plan.remove_dependency': {
    operation: () =>
      removePlanDependencyOperation(
        PROJECT_UUID,
        { ...target, dependsOnPlanUuid: OTHER_UUID },
        OPTIONS
      ),
  },
  'plan.add_tag': {
    operation: () => addPlanTagOperation(PROJECT_UUID, { ...target, tag: 'new' }, OPTIONS),
  },
  'plan.remove_tag': {
    operation: () => removePlanTagOperation(PROJECT_UUID, { ...target, tag: 'tag' }, OPTIONS),
  },
  'plan.add_list_item': {
    operation: () =>
      addPlanListItemOperation(
        PROJECT_UUID,
        { ...target, list: 'docs', value: 'docs/b.md' },
        OPTIONS
      ),
    columns: { docs: '["docs/a.md","docs/b.md"]' },
  },
  'plan.remove_list_item': {
    operation: () =>
      removePlanListItemOperation(
        PROJECT_UUID,
        { ...target, list: 'docs', value: 'docs/a.md' },
        OPTIONS
      ),
    columns: { docs: null },
  },
  'plan.set_parent': {
    operation: () =>
      setPlanParentOperation(PROJECT_UUID, { ...target, newParentUuid: null }, OPTIONS),
    columns: { parent_uuid: null },
  },
  'plan.promote_task': {
    operation: () =>
      promotePlanTaskOperation(
        PROJECT_UUID,
        {
          sourcePlanUuid: PLAN_UUID,
          taskUuid: TASK_UUID,
          newPlanUuid: NEW_UUID,
          title: 'Promoted',
        },
        OPTIONS
      ),
  },
  'plan.create of a child plan': {
    operation: () =>
      createPlanOperation(
        {
          projectUuid: PROJECT_UUID,
          planUuid: NEW_UUID,
          numericPlanId: 4,
          title: 'Child',
          parentUuid: PLAN_UUID,
        },
        OPTIONS
      ),
  },
  'plan.delete of the parent, base plan, and dependency': {
    operation: () => deletePlanOperation(PROJECT_UUID, { planUuid: OTHER_UUID }, OPTIONS),
    columns: { parent_uuid: null, base_plan_uuid: null },
  },
};

describe('a write of a plan', () => {
  test.each(Object.entries(changes))(
    '%s increases the revision one time and keeps the related rows and the other columns',
    async (_name, { operation, columns = {} }) => {
      const plan = getPlanByUuid(db, PLAN_UUID)!;
      expect(Object.entries(plan).filter(([, value]) => value === null)).toEqual([]);
      const relatedRows = readRelatedRows();
      expect(relatedRows.map((rows) => rows.length)).toEqual([1, 1, 1, 1]);
      const taskIds = new Map(
        getPlanTasksByUuid(db, PLAN_UUID).map((task) => [task.uuid, task.id])
      );

      applyOperation(db, await operation());

      expect(getPlanByUuid(db, PLAN_UUID)).toEqual({
        ...plan,
        ...columns,
        revision: plan.revision + 1,
        updated_at: expect.any(String),
      });
      expect(readRelatedRows()).toEqual(relatedRows);
      for (const task of getPlanTasksByUuid(db, PLAN_UUID)) {
        expect(taskIds.get(task.uuid) ?? task.id).toBe(task.id);
      }
      expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
    }
  );

  test('a snapshot merge keeps the related rows and the fields that a snapshot does not have', () => {
    const plan = getPlanByUuid(db, PLAN_UUID)!;
    const relatedRows = readRelatedRows();
    const snapshot = loadSnapshot(db, `plan:${PLAN_UUID}`) as PlanSnapshot;

    // A snapshot without a change writes the same row.
    mergeSnapshot(db, snapshot);
    expect(getPlanByUuid(db, PLAN_UUID)).toEqual(plan);

    mergeSnapshot(db, { ...snapshot, plan: { ...snapshot.plan, title: 'Merged', revision: 8 } });
    expect(getPlanByUuid(db, PLAN_UUID)).toEqual({
      ...plan,
      title: 'Merged',
      revision: 8,
      updated_at: expect.any(String),
    });
    expect(readRelatedRows()).toEqual(relatedRows);
  });

  test('a snapshot merge drops references to deleted plans and uses the local plan numbers', async () => {
    const snapshot = loadSnapshot(db, `plan:${PLAN_UUID}`) as PlanSnapshot;
    expect(snapshot.plan.discoveredFrom).toBe(THIRD_UUID);
    applyOperation(db, await deletePlanOperation(PROJECT_UUID, { planUuid: OTHER_UUID }, OPTIONS));
    db.run('UPDATE plan SET plan_id = 30 WHERE uuid = ?', [THIRD_UUID]);

    mergeSnapshot(db, snapshot);

    expect(getPlanByUuid(db, PLAN_UUID)).toMatchObject({
      parent_uuid: null,
      base_plan_uuid: null,
      discovered_from: 30,
      revision: snapshot.plan.revision,
    });
    expect(db.query('SELECT * FROM plan_dependency').all()).toEqual([]);
  });
});
