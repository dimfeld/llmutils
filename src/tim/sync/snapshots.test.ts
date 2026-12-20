import { Database } from 'bun:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, test } from 'vitest';
import { getArtifactByUuid } from '../db/artifact.js';
import { runMigrations } from '../db/migrations.js';
import { getAssignment, importAssignment } from '../db/assignment.js';
import {
  getPlanByUuid,
  getPlanDependenciesByUuid,
  getPlanTagsByUuid,
  getPlanTasksByUuid,
  upsertPlanInTransaction,
  type UpsertPlanInput,
} from '../db/plan.js';
import { getOrCreateProject, getProjectByUuid } from '../db/project.js';
import { getProjectSettingWithMetadata } from '../db/project_settings.js';
import { applyOperation } from './apply.js';
import {
  buildArtifactAttachOperation,
  buildArtifactHardDeleteOperation,
  buildArtifactRestoreOperation,
  buildArtifactSoftDeleteOperation,
  deletePlanOperation,
  deleteProjectSettingOperation,
  setPlanScalarOperation,
  setProjectSettingOperation,
} from './operations.js';
import {
  EntitySnapshotSchema,
  loadSnapshot,
  mergeSnapshot,
  type PlanSnapshot,
} from './snapshots.js';

const PROJECT_UUID = '11111111-1111-4111-8111-111111111111';
const PLAN_UUID = '22222222-2222-4222-8222-222222222222';
const SECOND_PLAN_UUID = '22222222-2222-4222-8222-222222222223';
const TASK_UUID = '33333333-3333-4333-8333-333333333333';
const ARTIFACT_UUID = '44444444-4444-4444-8444-444444444444';
const NODE_A = 'node-a';

describe('snapshots', () => {
  test('loadSnapshot returns full schema-valid plan and project-setting payloads', async () => {
    const sourceDb = createDb();
    seedPlan(sourceDb);
    const setSetting = await setProjectSettingOperation(
      {
        projectUuid: PROJECT_UUID,
        setting: 'color',
        value: 'blue',
      },
      { originNodeId: NODE_A }
    );
    const deleteMissingSetting = await deleteProjectSettingOperation(
      {
        projectUuid: PROJECT_UUID,
        setting: 'missingSetting',
      },
      { originNodeId: NODE_A }
    );

    applyOperation(sourceDb, setSetting);
    applyOperation(sourceDb, deleteMissingSetting);
    expect(getProjectSettingWithMetadata(sourceDb, 1, 'color')).toMatchObject({
      value: 'blue',
      revision: 1,
      updatedByNode: NODE_A,
    });

    const snapshots = [
      `plan:${PLAN_UUID}`,
      `project_setting:${PROJECT_UUID}:color`,
      `project_setting:${PROJECT_UUID}:missingSetting`,
    ].map((key) => loadSnapshot(sourceDb, key));

    expect(() => snapshots.map((snapshot) => EntitySnapshotSchema.parse(snapshot))).not.toThrow();
    expect(snapshots).toHaveLength(3);
    const planSnapshot = snapshots.find((snapshot) => snapshot?.type === 'plan');
    expect(planSnapshot).toMatchObject({
      type: 'plan',
      projectUuid: PROJECT_UUID,
      plan: {
        uuid: PLAN_UUID,
        planId: 1,
        title: 'Sync plan',
        details: 'details',
        tasks: [{ uuid: TASK_UUID, revision: 1 }],
        dependencyUuids: [],
        tags: [],
        revision: 1,
      },
    });
    expect(snapshots).toContainEqual(
      expect.objectContaining({
        type: 'project_setting',
        projectUuid: PROJECT_UUID,
        setting: 'color',
        value: 'blue',
        revision: 1,
      })
    );
    expect(snapshots).toContainEqual({
      type: 'project_setting',
      projectUuid: PROJECT_UUID,
      setting: 'missingSetting',
      deleted: true,
    });
  });

  test('a project snapshot adopts the source UUID while preserving local project paths', async () => {
    const sourceDb = createDb();
    const targetDb = createDb();
    seedPlan(sourceDb);
    const localProject = getOrCreateProject(targetDb, 'github.com__example__repo', {
      uuid: '99999999-9999-4999-8999-999999999999',
      remoteUrl: 'https://github.com/example/repo.git',
      lastGitRoot: '/local/repo',
      externalConfigPath: '/local/repo/.tim/config/tim.yml',
      externalTasksDir: '/local/repo/tasks',
      remoteLabel: 'local-label',
    });
    mergeSnapshot(targetDb, loadSnapshot(sourceDb, `project:${PROJECT_UUID}`)!);

    expect(getProjectByUuid(targetDb, localProject.uuid)).toBeNull();
    expect(getProjectByUuid(targetDb, PROJECT_UUID)).toMatchObject({
      uuid: PROJECT_UUID,
      repository_id: 'github.com__example__repo',
      last_git_root: '/local/repo',
      external_config_path: '/local/repo/.tim/config/tim.yml',
      external_tasks_dir: '/local/repo/tasks',
    });
  });

  test('loadSnapshot returns never_existed for a plan key without row or tombstone', () => {
    const sourceDb = createDb();

    expect(loadSnapshot(sourceDb, `plan:${SECOND_PLAN_UUID}`)).toEqual({
      type: 'never_existed',
      entityKey: `plan:${SECOND_PLAN_UUID}`,
      targetType: 'plan',
      planUuid: SECOND_PLAN_UUID,
    });
  });

  test('plan snapshots include artifacts and merge applies soft-delete and restore state', async () => {
    const sourceDb = createDb();
    const targetDb = createDb();
    seedPlan(sourceDb);
    seedPlan(targetDb);

    await applyOperation(
      sourceDb,
      await buildArtifactAttachOperation(
        {
          projectUuid: PROJECT_UUID,
          planUuid: PLAN_UUID,
          artifactUuid: ARTIFACT_UUID,
          filename: 'capture.png',
          mimeType: 'image/png',
          size: 512,
          sha256: 'abc123',
          message: 'capture',
        },
        { originNodeId: NODE_A }
      )
    );
    const softDelete = await buildArtifactSoftDeleteOperation(
      { projectUuid: PROJECT_UUID, planUuid: PLAN_UUID, artifactUuid: ARTIFACT_UUID },
      { originNodeId: NODE_A }
    );
    applyOperation(sourceDb, softDelete);

    const deletedSnapshot = loadSnapshot(sourceDb, `plan:${PLAN_UUID}`);
    expect(deletedSnapshot).toMatchObject({
      type: 'plan',
      plan: {
        artifacts: [
          expect.objectContaining({
            uuid: ARTIFACT_UUID,
            deletedAt: softDelete.createdAt,
          }),
        ],
      },
    });

    mergeSnapshot(targetDb, deletedSnapshot!);
    expect(getArtifactByUuid(targetDb, ARTIFACT_UUID)?.deletedAt).toBe(softDelete.createdAt);

    await applyOperation(
      sourceDb,
      await buildArtifactRestoreOperation(
        { projectUuid: PROJECT_UUID, planUuid: PLAN_UUID, artifactUuid: ARTIFACT_UUID },
        { originNodeId: NODE_A }
      )
    );
    mergeSnapshot(targetDb, loadSnapshot(sourceDb, `plan:${PLAN_UUID}`)!);
    expect(getArtifactByUuid(targetDb, ARTIFACT_UUID)?.deletedAt).toBeNull();
  });

  test('plan snapshots carry structural review timestamps through merge', async () => {
    const sourceDb = createDb();
    const targetDb = createDb();
    seedPlan(sourceDb);
    seedPlan(targetDb);

    const timestamp = '2026-04-27T12:00:00.000Z';
    const operation = await setPlanScalarOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, field: 'structural_review_at', value: timestamp },
      { originNodeId: NODE_A }
    );
    applyOperation(sourceDb, operation);

    const snapshot = loadSnapshot(sourceDb, `plan:${PLAN_UUID}`);
    expect(snapshot).toMatchObject({
      type: 'plan',
      plan: { structuralReviewAt: timestamp },
    });

    mergeSnapshot(targetDb, snapshot!);
    expect(getPlanByUuid(targetDb, PLAN_UUID)?.structural_review_at).toBe(timestamp);

    const clearOperation = await setPlanScalarOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, field: 'structural_review_at', value: null },
      { originNodeId: NODE_A }
    );
    applyOperation(sourceDb, clearOperation);

    const clearedSnapshot = loadSnapshot(sourceDb, `plan:${PLAN_UUID}`);
    expect(clearedSnapshot).toMatchObject({
      type: 'plan',
      plan: { structuralReviewAt: null },
    });

    mergeSnapshot(targetDb, clearedSnapshot!);
    expect(getPlanByUuid(targetDb, PLAN_UUID)?.structural_review_at).toBeNull();
  });

  test('a plan merge creates a missing plan and localizes artifact paths', async () => {
    const sourceDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tim-main-artifacts-'));
    const targetDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tim-local-artifacts-'));
    const originalXdgDataHome = process.env.XDG_DATA_HOME;
    try {
      process.env.XDG_DATA_HOME = sourceDataDir;
      const sourceDb = createDb();
      const targetDb = createDb();
      seedPlan(sourceDb);
      getOrCreateProject(targetDb, 'github.com__example__repo', {
        uuid: PROJECT_UUID,
        highestPlanId: 10,
      });

      await applyOperation(
        sourceDb,
        await buildArtifactAttachOperation(
          {
            projectUuid: PROJECT_UUID,
            planUuid: PLAN_UUID,
            artifactUuid: ARTIFACT_UUID,
            filename: 'capture.PNG',
            mimeType: 'image/png',
            size: 512,
            sha256: 'abc123',
            message: 'capture',
          },
          { originNodeId: NODE_A }
        )
      );
      const snapshot = loadSnapshot(sourceDb, `plan:${PLAN_UUID}`);
      expect(getArtifactByUuid(sourceDb, ARTIFACT_UUID)?.storagePath).toContain(sourceDataDir);

      process.env.XDG_DATA_HOME = targetDataDir;
      mergeSnapshot(targetDb, snapshot!);

      expect(getPlanByUuid(targetDb, PLAN_UUID)).not.toBeNull();
      const artifact = getArtifactByUuid(targetDb, ARTIFACT_UUID);
      expect(artifact?.storagePath).toBe(
        path.join(
          targetDataDir,
          'tim',
          'artifacts',
          PROJECT_UUID,
          PLAN_UUID,
          `${ARTIFACT_UUID}.png`
        )
      );
    } finally {
      if (originalXdgDataHome === undefined) {
        delete process.env.XDG_DATA_HOME;
      } else {
        process.env.XDG_DATA_HOME = originalXdgDataHome;
      }
      fs.rmSync(sourceDataDir, { recursive: true, force: true });
      fs.rmSync(targetDataDir, { recursive: true, force: true });
    }
  });

  test('plan snapshot merge removes hard-deleted artifacts and records tombstone', async () => {
    const sourceDb = createDb();
    const targetDb = createDb();
    seedPlan(sourceDb);
    seedPlan(targetDb);

    const attachInput = {
      projectUuid: PROJECT_UUID,
      planUuid: PLAN_UUID,
      artifactUuid: ARTIFACT_UUID,
      filename: 'capture.png',
      mimeType: 'image/png',
      size: 512,
      sha256: 'abc123',
    };
    await applyOperation(
      sourceDb,
      await buildArtifactAttachOperation(attachInput, { originNodeId: NODE_A })
    );
    await applyOperation(
      targetDb,
      await buildArtifactAttachOperation(attachInput, { originNodeId: NODE_A })
    );
    const hardDelete = await buildArtifactHardDeleteOperation(
      { projectUuid: PROJECT_UUID, planUuid: PLAN_UUID, artifactUuid: ARTIFACT_UUID },
      { originNodeId: NODE_A }
    );
    await applyOperation(sourceDb, hardDelete);
    sourceDb
      .prepare('DELETE FROM sync_operation WHERE operation_uuid = ?')
      .run(hardDelete.operationUuid);

    const snapshot = loadSnapshot(sourceDb, `plan:${PLAN_UUID}`);
    expect(snapshot).toMatchObject({
      type: 'plan',
      plan: {
        artifacts: [],
        artifactTombstones: [expect.objectContaining({ artifactUuid: ARTIFACT_UUID })],
      },
    });

    mergeSnapshot(targetDb, snapshot!);

    expect(getArtifactByUuid(targetDb, ARTIFACT_UUID)).toBeUndefined();
    expect(
      targetDb
        .prepare(
          'SELECT entity_key, plan_uuid FROM sync_tombstone WHERE entity_type = ? AND entity_key = ?'
        )
        .get('plan_artifact', ARTIFACT_UUID)
    ).toEqual({ entity_key: ARTIFACT_UUID, plan_uuid: PLAN_UUID });
  });

  test('stale artifact tombstones in snapshot remove stale local artifact rows', async () => {
    const sourceDb = createDb();
    const targetDb = createDb();
    seedPlan(sourceDb);
    seedPlan(targetDb);

    const attachInput = {
      projectUuid: PROJECT_UUID,
      planUuid: PLAN_UUID,
      artifactUuid: ARTIFACT_UUID,
      filename: 'capture.png',
      mimeType: 'image/png',
      size: 512,
      sha256: 'abc123',
    };
    await applyOperation(
      targetDb,
      await buildArtifactAttachOperation(attachInput, { originNodeId: NODE_A })
    );
    await applyOperation(
      sourceDb,
      await buildArtifactAttachOperation(attachInput, { originNodeId: NODE_A })
    );
    await applyOperation(
      sourceDb,
      await buildArtifactHardDeleteOperation(
        { projectUuid: PROJECT_UUID, planUuid: PLAN_UUID, artifactUuid: ARTIFACT_UUID },
        { originNodeId: NODE_A }
      )
    );

    const snapshot = loadSnapshot(sourceDb, `plan:${PLAN_UUID}`);
    mergeSnapshot(targetDb, snapshot!);
    expect(getArtifactByUuid(targetDb, ARTIFACT_UUID)).toBeUndefined();
  });

  test('a deleted plan gives a plan_deleted snapshot, and merge removes the plan', async () => {
    const sourceDb = createDb();
    const targetDb = createDb();
    seedPlan(sourceDb);
    seedPlan(targetDb);
    const deletion = await deletePlanOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID },
      { originNodeId: NODE_A }
    );
    applyOperation(sourceDb, deletion);

    const snapshot = loadSnapshot(sourceDb, `plan:${PLAN_UUID}`);
    expect(snapshot).toMatchObject({
      type: 'plan_deleted',
      projectUuid: PROJECT_UUID,
      planUuid: PLAN_UUID,
    });

    mergeSnapshot(targetDb, snapshot!);
    expect(getPlanByUuid(targetDb, PLAN_UUID)).toBeNull();
  });

  test('a task key loads the snapshot of its plan', () => {
    const sourceDb = createDb();
    seedPlan(sourceDb);
    expect(loadSnapshot(sourceDb, `task:${TASK_UUID}`)).toMatchObject({
      type: 'plan',
      plan: { uuid: PLAN_UUID },
    });
  });

  test('a plan merge writes the rows of the plan with the revisions of the snapshot', () => {
    const db = createDb();
    seedPlan(db);
    seedPlan(db, { uuid: SECOND_PLAN_UUID, planId: 2, tasks: [] });

    const affected = mergeSnapshot(
      db,
      planSnapshot(db, {
        planId: 7,
        title: 'Merged title',
        revision: 9,
        parentUuid: SECOND_PLAN_UUID,
        basePlanUuid: SECOND_PLAN_UUID,
        dependencyUuids: [SECOND_PLAN_UUID],
        tags: ['merged'],
        tasks: [{ uuid: TASK_UUID, title: 'New', description: 'd', done: true, revision: 4 }],
      })
    );

    expect(affected).toEqual([PLAN_UUID]);
    expect(getPlanByUuid(db, PLAN_UUID)).toMatchObject({
      plan_id: 7,
      title: 'Merged title',
      revision: 9,
      parent_uuid: SECOND_PLAN_UUID,
      base_plan_uuid: SECOND_PLAN_UUID,
    });
    expect(getPlanTasksByUuid(db, PLAN_UUID)).toMatchObject([
      { title: 'New', done: 1, revision: 4 },
    ]);
    expect(getPlanTagsByUuid(db, PLAN_UUID).map((row) => row.tag)).toEqual(['merged']);
    expect(getPlanDependenciesByUuid(db, PLAN_UUID).map((row) => row.depends_on_uuid)).toEqual([
      SECOND_PLAN_UUID,
    ]);
  });

  test('a plan merge keeps the local-only fields and the review notes, also after a later write', async () => {
    const db = createDb();
    const note = { severity: 'note', category: 'guide', content: 'Local note' };
    const issue = { severity: 'major', category: 'bug', content: 'Shared issue' };
    const localFields = {
      base_commit: 'local-commit',
      base_change_id: 'local-change',
      docs_updated_at: '2026-01-02T00:00:00.000Z',
      lessons_applied_at: '2026-01-03T00:00:00.000Z',
    };
    seedPlan(db, {
      baseCommit: localFields.base_commit,
      baseChangeId: localFields.base_change_id,
      sourceDocsUpdatedAt: localFields.docs_updated_at,
      sourceLessonsAppliedAt: localFields.lessons_applied_at,
      reviewIssues: [note] as UpsertPlanInput['reviewIssues'],
    });

    mergeSnapshot(
      db,
      planSnapshot(db, { title: 'Merged title', revision: 5, reviewIssues: [issue] })
    );

    expect(getPlanByUuid(db, PLAN_UUID)).toMatchObject({ title: 'Merged title', ...localFields });
    expect(JSON.parse(getPlanByUuid(db, PLAN_UUID)!.review_issues!)).toEqual([issue, note]);

    const write = await setPlanScalarOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, field: 'priority', value: 'high' },
      { originNodeId: NODE_A }
    );
    applyOperation(db, write);
    expect(getPlanByUuid(db, PLAN_UUID)).toMatchObject({ priority: 'high', ...localFields });
    expect(JSON.parse(getPlanByUuid(db, PLAN_UUID)!.review_issues!)).toEqual([issue, note]);
  });

  test.each(['plan_deleted', 'never_existed'] as const)(
    'a %s merge removes the plan, its assignment, and the references of other plans',
    (type) => {
      const db = createDb();
      seedPlan(db);
      seedPlan(db, {
        uuid: SECOND_PLAN_UUID,
        planId: 2,
        tasks: [],
        parentUuid: PLAN_UUID,
        basePlanUuid: PLAN_UUID,
        dependencyUuids: [PLAN_UUID],
      });
      seedAssignment(db);

      const affected = mergeSnapshot(
        db,
        type === 'plan_deleted'
          ? {
              type,
              projectUuid: PROJECT_UUID,
              planUuid: PLAN_UUID,
              deletedAt: '2026-01-02T00:00:00.000Z',
            }
          : { type, entityKey: `plan:${PLAN_UUID}`, targetType: 'plan', planUuid: PLAN_UUID }
      );

      expect(affected.toSorted()).toEqual([PLAN_UUID, SECOND_PLAN_UUID]);
      expect(getPlanByUuid(db, PLAN_UUID)).toBeNull();
      expect(getPlanTasksByUuid(db, PLAN_UUID)).toEqual([]);
      expect(getPlanByUuid(db, SECOND_PLAN_UUID)).toMatchObject({
        parent_uuid: null,
        base_plan_uuid: null,
      });
      expect(getPlanDependenciesByUuid(db, SECOND_PLAN_UUID)).toEqual([]);
      expect(hasTombstone(db, 'plan', `plan:${PLAN_UUID}`)).toBe(true);
      if (type === 'plan_deleted') {
        const projectId = getProjectByUuid(db, PROJECT_UUID)!.id;
        expect(getAssignment(db, projectId, PLAN_UUID)).toBeNull();
      }

      // A later snapshot of the plan creates it again.
      mergeSnapshot(db, {
        type: 'plan',
        projectUuid: PROJECT_UUID,
        plan: emptySnapshotPlan({ title: 'Created again' }),
      });
      expect(getPlanByUuid(db, PLAN_UUID)?.title).toBe('Created again');
      expect(hasTombstone(db, 'plan', `plan:${PLAN_UUID}`)).toBe(false);
    }
  );

  test('a never_existed merge for a task removes the task from its plan', () => {
    const db = createDb();
    seedPlan(db);

    const affected = mergeSnapshot(db, {
      type: 'never_existed',
      entityKey: `task:${TASK_UUID}`,
      targetType: 'task',
      taskUuid: TASK_UUID,
    });

    expect(affected).toEqual([PLAN_UUID]);
    expect(getPlanTasksByUuid(db, PLAN_UUID)).toEqual([]);
    expect(hasTombstone(db, 'task', `task:${TASK_UUID}`)).toBe(true);
  });

  test.each([
    ['done', true],
    ['needs_review', true],
    ['review_deferred', true],
    ['reviewed', true],
    ['cancelled', true],
    ['in_progress', false],
  ] as const)('a plan merge with status %s removes the assignment: %s', (status, removed) => {
    const db = createDb();
    seedPlan(db);
    seedAssignment(db);

    mergeSnapshot(db, planSnapshot(db, { status, revision: 2 }));

    expect(getPlanByUuid(db, PLAN_UUID)?.status).toBe(status);
    const projectId = getProjectByUuid(db, PROJECT_UUID)!.id;
    expect(getAssignment(db, projectId, PLAN_UUID) === null).toBe(removed);
  });

  test('a project setting merge sets and deletes the visible setting', () => {
    const db = createDb();
    seedPlan(db);
    const projectId = getProjectByUuid(db, PROJECT_UUID)!.id;
    const setting = {
      type: 'project_setting',
      projectUuid: PROJECT_UUID,
      setting: 'color',
    } as const;

    mergeSnapshot(db, { ...setting, value: 'blue', revision: 3, updatedByNode: 'main' });
    expect(getProjectSettingWithMetadata(db, projectId, 'color')).toMatchObject({
      value: 'blue',
      revision: 3,
      updatedByNode: 'main',
    });

    mergeSnapshot(db, { ...setting, deleted: true });
    expect(getProjectSettingWithMetadata(db, projectId, 'color')).toBeNull();
  });

  test('an incomplete snapshot is rejected and changes nothing', () => {
    const db = createDb();
    seedPlan(db, { tags: ['local-tag'] });
    const projectId = getProjectByUuid(db, PROJECT_UUID)!.id;

    const incomplete = [
      {
        type: 'plan',
        projectUuid: PROJECT_UUID,
        plan: { uuid: PLAN_UUID, planId: 1, title: 'Partial', status: 'pending', revision: 2 },
      },
      { type: 'project_setting', projectUuid: PROJECT_UUID, setting: 'color', revision: 1 },
      { type: 'project_setting', projectUuid: PROJECT_UUID, setting: 'color', value: 'blue' },
    ];
    for (const snapshot of incomplete) {
      expect(() => mergeSnapshot(db, snapshot as never)).toThrow();
    }

    expect(getPlanByUuid(db, PLAN_UUID)?.title).toBe('Sync plan');
    expect(getPlanTasksByUuid(db, PLAN_UUID).map((task) => task.uuid)).toEqual([TASK_UUID]);
    expect(getPlanTagsByUuid(db, PLAN_UUID).map((row) => row.tag)).toEqual(['local-tag']);
    expect(getProjectSettingWithMetadata(db, projectId, 'color')).toBeNull();
  });
});

function emptySnapshotPlan(overrides: Partial<PlanSnapshot['plan']>): PlanSnapshot['plan'] {
  return {
    uuid: PLAN_UUID,
    planId: 1,
    title: null,
    goal: null,
    note: null,
    details: null,
    status: 'pending',
    priority: null,
    branch: null,
    simple: null,
    tdd: null,
    discoveredFrom: null,
    issue: null,
    pullRequest: null,
    assignedTo: null,
    baseBranch: null,
    temp: null,
    docs: null,
    changedFiles: null,
    planGeneratedAt: null,
    reviewIssues: null,
    parentUuid: null,
    epic: false,
    revision: 1,
    tasks: [],
    dependencyUuids: [],
    tags: [],
    ...overrides,
  };
}

function planSnapshot(db: Database, overrides: Partial<PlanSnapshot['plan']>): PlanSnapshot {
  const snapshot = loadSnapshot(db, `plan:${PLAN_UUID}`) as PlanSnapshot;
  return { ...snapshot, plan: { ...snapshot.plan, ...overrides } };
}

function hasTombstone(db: Database, entityType: string, entityKey: string): boolean {
  return (
    db
      .prepare('SELECT 1 FROM sync_tombstone WHERE entity_type = ? AND entity_key = ?')
      .get(entityType, entityKey) !== null
  );
}

function seedAssignment(db: Database): void {
  importAssignment(
    db,
    getProjectByUuid(db, PROJECT_UUID)!.id,
    PLAN_UUID,
    1,
    null,
    'agent',
    'in_progress',
    '2026-01-01T00:00:00.000Z',
    '2026-01-01T00:00:00.000Z'
  );
}

function createDb(): Database {
  const db = new Database(':memory:');
  runMigrations(db);
  return db;
}

function seedPlan(db: Database, overrides: Partial<UpsertPlanInput> = {}): void {
  const project = getOrCreateProject(db, 'github.com__example__repo', {
    uuid: PROJECT_UUID,
    highestPlanId: 10,
  });
  const plan: UpsertPlanInput = {
    uuid: PLAN_UUID,
    planId: 1,
    title: 'Sync plan',
    details: 'details',
    status: 'pending',
    tasks: [{ uuid: TASK_UUID, title: 'Task one', description: 'Do it' }],
    forceOverwrite: true,
    ...overrides,
  };
  upsertPlanInTransaction(db, project.id, plan);
}
