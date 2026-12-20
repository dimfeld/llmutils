import { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { getAssignment, importAssignment } from '../db/assignment.js';
import { MAX_ARTIFACT_BYTES } from '../artifacts/constants.js';
import { getArtifactByUuid } from '../db/artifact.js';
import { runMigrations } from '../db/migrations.js';
import { getOrCreateProject, getProject, getProjectByUuid, type Project } from '../db/project.js';
import {
  getPlanByUuid,
  getPlanDependenciesByUuid,
  getPlanTagsByUuid,
  getPlanTasksByUuid,
  nonSyncedUpsertPlan,
  upsertPlanInTransaction,
  type UpsertPlanInput,
} from '../db/plan.js';
import { applyBatch, applyOperation } from './apply.js';
import {
  SyncWriteConflictError,
  SyncWriteRejectedError,
  type SyncWriteConflictReason,
} from './errors.js';
import { loadSnapshot, mergeSnapshot } from './snapshots.js';
import {
  addPlanDependencyOperation,
  addPlanListItemOperation,
  addPlanTagOperation,
  addPlanTaskOperation,
  buildArtifactAttachOperation,
  buildArtifactHardDeleteOperation,
  buildArtifactRestoreOperation,
  buildArtifactSoftDeleteOperation,
  createPlanOperation,
  deletePlanOperation,
  deleteProjectOperation,
  deleteProjectSettingOperation,
  markPlanTaskDoneOperation,
  patchPlanTextOperation,
  promotePlanTaskOperation,
  removePlanDependencyOperation,
  removePlanListItemOperation,
  removePlanTagOperation,
  setPlanParentOperation,
  setPlanScalarOperation,
  setProjectSettingOperation,
  upsertProjectOperation,
  updatePlanTaskTextOperation,
} from './operations.js';
import { createBatchEnvelope, type SyncOperationEnvelope } from './types.js';

const PROJECT_UUID = '11111111-1111-4111-8111-111111111111';
const PLAN_UUID = '22222222-2222-4222-8222-222222222222';
const OTHER_PLAN_UUID = '33333333-3333-4333-8333-333333333333';
const THIRD_PLAN_UUID = '44444444-4444-4444-8444-444444444444';
const TASK_UUID = '55555555-5555-4555-8555-555555555555';
const TASK_UUID_2 = '66666666-6666-4666-8666-666666666666';
const TASK_UUID_3 = '77777777-7777-4777-8777-777777777777';
const TASK_UUID_4 = '88888888-8888-4888-8888-888888888888';
const ARTIFACT_UUID = '99999999-9999-4999-8999-999999999999';
const NODE_A = 'node-a';
const NODE_B = 'node-b';

let db: Database;
let project: Project;

beforeEach(() => {
  db = new Database(':memory:');
  runMigrations(db);
  project = getOrCreateProject(db, 'github.com__example__repo', {
    uuid: PROJECT_UUID,
    highestPlanId: 10,
  });
});

describe('project operations', () => {
  test('project.upsert creates the shared project fields', async () => {
    db.prepare('DELETE FROM project WHERE uuid = ?').run(PROJECT_UUID);

    const operation = await upsertProjectOperation(
      {
        projectUuid: PROJECT_UUID,
        repositoryId: 'github.com__example__repo',
        remoteUrl: 'https://github.com/example/repo.git',
        remoteLabel: 'example/repo',
        highestPlanId: 7,
      },
      { originNodeId: NODE_A }
    );
    applyOperation(db, operation);

    expect(getProjectByUuid(db, PROJECT_UUID)).toMatchObject({
      uuid: PROJECT_UUID,
      repository_id: 'github.com__example__repo',
      remote_url: 'https://github.com/example/repo.git',
      remote_label: 'example/repo',
      highest_plan_id: 7,
      last_git_root: null,
      external_config_path: null,
      external_tasks_dir: null,
    });
  });

  test('project.upsert adopts an existing repository row while preserving local paths', async () => {
    const localUuid = '99999999-9999-4999-8999-999999999999';
    db.prepare(
      `
        UPDATE project
        SET uuid = ?,
            last_git_root = '/local/repo',
            external_config_path = '/local/repo/.tim/config/tim.yml',
            external_tasks_dir = '/local/repo/tasks'
        WHERE uuid = ?
      `
    ).run(localUuid, PROJECT_UUID);

    applyOperation(
      db,
      await upsertProjectOperation(
        {
          projectUuid: PROJECT_UUID,
          repositoryId: 'github.com__example__repo',
          remoteUrl: null,
          remoteLabel: null,
          highestPlanId: 3,
        },
        { originNodeId: NODE_A }
      )
    );

    expect(getProjectByUuid(db, localUuid)).toBeNull();
    expect(getProject(db, 'github.com__example__repo')).toMatchObject({
      uuid: PROJECT_UUID,
      last_git_root: '/local/repo',
      external_config_path: '/local/repo/.tim/config/tim.yml',
      external_tasks_dir: '/local/repo/tasks',
    });
  });

  test('project.delete removes the state of the project', async () => {
    seedPlan();
    await applyOperation(
      db,
      await setProjectSettingOperation(
        { projectUuid: PROJECT_UUID, setting: 'color', value: 'blue' },
        { originNodeId: NODE_A }
      )
    );

    const operation = await deleteProjectOperation(
      { projectUuid: PROJECT_UUID },
      { originNodeId: NODE_A }
    );
    applyOperation(db, operation);

    expect(countRows('project')).toBe(0);
    expect(countRows('plan')).toBe(0);
    expect(countRows('plan_task')).toBe(0);
    expect(countRows('project_setting')).toBe(0);
    expect(countRows('sync_operation')).toBe(2);
    expect(loadSnapshot(db, `plan:${PLAN_UUID}`)?.type).not.toBe('plan');
    expect(loadSnapshot(db, `project:${PROJECT_UUID}`)).toMatchObject({
      type: 'project_deleted',
      projectUuid: PROJECT_UUID,
    });
  });
});

describe('plan_artifact operations', () => {
  test('attach inserts the artifact metadata', async () => {
    seedPlan();

    const operation = await buildArtifactAttachOperation(
      {
        projectUuid: PROJECT_UUID,
        planUuid: PLAN_UUID,
        artifactUuid: ARTIFACT_UUID,
        filename: 'screenshot.PNG',
        mimeType: 'image/png',
        size: 1234,
        sha256: 'abc123',
        message: 'before fix',
      },
      { originNodeId: NODE_A }
    );

    applyOperation(db, operation);
    const artifact = getArtifactByUuid(db, ARTIFACT_UUID);

    expect(artifact).toMatchObject({
      uuid: ARTIFACT_UUID,
      planUuid: PLAN_UUID,
      projectUuid: PROJECT_UUID,
      filename: 'screenshot.PNG',
      mimeType: 'image/png',
      size: 1234,
      sha256: 'abc123',
      message: 'before fix',
      deletedAt: null,
      revision: 1,
    });
    expect(artifact?.storagePath).toContain(`${ARTIFACT_UUID}.png`);
  });

  test('rejects oversized artifact attach metadata before inserting a row', () => {
    seedPlan();

    expect(() =>
      applyOperation(db, {
        operationUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        projectUuid: PROJECT_UUID,
        originNodeId: NODE_A,
        createdAt: '2026-04-27T12:00:00.000Z',
        targetType: 'plan',
        targetKey: `plan:${PLAN_UUID}`,
        op: {
          type: 'plan_artifact.attach',
          projectUuid: PROJECT_UUID,
          planUuid: PLAN_UUID,
          artifactUuid: ARTIFACT_UUID,
          filename: 'too-large.bin',
          mimeType: 'application/octet-stream',
          size: MAX_ARTIFACT_BYTES + 1,
          sha256: 'oversized',
        },
      } as const)
    ).toThrow(SyncWriteRejectedError);

    expect(getArtifactByUuid(db, ARTIFACT_UUID)).toBeUndefined();
  });

  test('soft-delete, restore, and hard-delete update artifact state and tombstones', async () => {
    seedPlan();
    await applyOperation(
      db,
      await buildArtifactAttachOperation(
        {
          projectUuid: PROJECT_UUID,
          planUuid: PLAN_UUID,
          artifactUuid: ARTIFACT_UUID,
          filename: 'log.txt',
          mimeType: 'text/plain',
          size: 64,
          sha256: 'def456',
        },
        { originNodeId: NODE_A }
      )
    );

    const softDelete = await buildArtifactSoftDeleteOperation(
      { projectUuid: PROJECT_UUID, planUuid: PLAN_UUID, artifactUuid: ARTIFACT_UUID },
      { originNodeId: NODE_A }
    );
    applyOperation(db, softDelete);
    expect(getArtifactByUuid(db, ARTIFACT_UUID)?.deletedAt).toBe(softDelete.createdAt);
    expect(getArtifactByUuid(db, ARTIFACT_UUID)?.revision).toBe(2);

    const restore = await buildArtifactRestoreOperation(
      { projectUuid: PROJECT_UUID, planUuid: PLAN_UUID, artifactUuid: ARTIFACT_UUID },
      { originNodeId: NODE_A }
    );
    applyOperation(db, restore);
    expect(getArtifactByUuid(db, ARTIFACT_UUID)?.deletedAt).toBeNull();
    const storagePath = getArtifactByUuid(db, ARTIFACT_UUID)!.storagePath;
    await fs.mkdir(path.dirname(storagePath), { recursive: true });
    await fs.writeFile(storagePath, 'artifact bytes');

    const hardDelete = await buildArtifactHardDeleteOperation(
      { projectUuid: PROJECT_UUID, planUuid: PLAN_UUID, artifactUuid: ARTIFACT_UUID },
      { originNodeId: NODE_A }
    );
    applyOperation(db, hardDelete);

    expect(getArtifactByUuid(db, ARTIFACT_UUID)).toBeUndefined();
    expect(
      db
        .prepare('SELECT entity_key FROM sync_tombstone WHERE entity_type = ? AND entity_key = ?')
        .get('plan_artifact', ARTIFACT_UUID)
    ).toEqual({ entity_key: ARTIFACT_UUID });
    await vi.waitFor(async () => {
      await expect(fs.stat(storagePath)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  test('snapshot merge keeps files for artifacts omitted without a tombstone', async () => {
    seedPlan();
    await applyOperation(
      db,
      await buildArtifactAttachOperation(
        {
          projectUuid: PROJECT_UUID,
          planUuid: PLAN_UUID,
          artifactUuid: ARTIFACT_UUID,
          filename: 'old.log',
          mimeType: 'text/plain',
          size: 3,
          sha256: 'old',
        },
        { originNodeId: NODE_A }
      )
    );
    const storagePath = getArtifactByUuid(db, ARTIFACT_UUID)!.storagePath;
    await fs.mkdir(path.dirname(storagePath), { recursive: true });
    await fs.writeFile(storagePath, 'old');

    const snapshot = loadSnapshot(db, `plan:${PLAN_UUID}`);
    if (!snapshot || snapshot.type !== 'plan') {
      throw new Error('Expected plan snapshot');
    }
    snapshot.plan.artifacts = [];
    mergeSnapshot(db, snapshot);

    expect(getArtifactByUuid(db, ARTIFACT_UUID)).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(fs.stat(storagePath)).resolves.toMatchObject({ size: 3 });
  });

  test('snapshot merge removes files for artifacts omitted with a tombstone', async () => {
    seedPlan();
    await applyOperation(
      db,
      await buildArtifactAttachOperation(
        {
          projectUuid: PROJECT_UUID,
          planUuid: PLAN_UUID,
          artifactUuid: ARTIFACT_UUID,
          filename: 'old.log',
          mimeType: 'text/plain',
          size: 3,
          sha256: 'old',
        },
        { originNodeId: NODE_A }
      )
    );
    const storagePath = getArtifactByUuid(db, ARTIFACT_UUID)!.storagePath;
    await fs.mkdir(path.dirname(storagePath), { recursive: true });
    await fs.writeFile(storagePath, 'old');

    const snapshot = loadSnapshot(db, `plan:${PLAN_UUID}`);
    if (!snapshot || snapshot.type !== 'plan') {
      throw new Error('Expected plan snapshot');
    }
    snapshot.plan.artifacts = [];
    snapshot.plan.artifactTombstones = [
      { artifactUuid: ARTIFACT_UUID, deletedAt: '2026-01-01T00:00:00.000Z' },
    ];
    mergeSnapshot(db, snapshot);

    expect(getArtifactByUuid(db, ARTIFACT_UUID)).toBeUndefined();
    await vi.waitFor(async () => {
      await expect(fs.stat(storagePath)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  test('snapshot merge clears stale artifact tombstones for included UUIDs', async () => {
    seedPlan();
    await applyOperation(
      db,
      await buildArtifactAttachOperation(
        {
          projectUuid: PROJECT_UUID,
          planUuid: PLAN_UUID,
          artifactUuid: ARTIFACT_UUID,
          filename: 'capture.png',
          mimeType: 'image/png',
          size: 12,
          sha256: 'hash',
        },
        { originNodeId: NODE_A }
      )
    );
    db.prepare(
      `
        INSERT INTO sync_tombstone (
          entity_type,
          entity_key,
          project_uuid,
          plan_uuid,
          deletion_operation_uuid,
          deleted_at,
          origin_node_id
        ) VALUES ('plan_artifact', ?, ?, ?, ?, '2026-01-01T00:00:00.000Z', ?)
      `
    ).run(ARTIFACT_UUID, PROJECT_UUID, PLAN_UUID, 'stale-delete', NODE_B);

    const snapshot = loadSnapshot(db, `plan:${PLAN_UUID}`);
    if (!snapshot || snapshot.type !== 'plan') {
      throw new Error('Expected plan snapshot');
    }
    mergeSnapshot(db, snapshot);

    expect(
      db
        .prepare('SELECT entity_key FROM sync_tombstone WHERE entity_type = ? AND entity_key = ?')
        .get('plan_artifact', ARTIFACT_UUID)
    ).toBeNull();

    const softDelete = await buildArtifactSoftDeleteOperation(
      { projectUuid: PROJECT_UUID, planUuid: PLAN_UUID, artifactUuid: ARTIFACT_UUID },
      { originNodeId: NODE_A }
    );
    expect(() => applyOperation(db, softDelete)).not.toThrow();
    expect(getArtifactByUuid(db, ARTIFACT_UUID)?.deletedAt).toBe(softDelete.createdAt);
  });

  test('a hard delete of a missing artifact records one tombstone, and a new attach is refused', async () => {
    seedPlan();
    const hardDelete = await buildArtifactHardDeleteOperation(
      { projectUuid: PROJECT_UUID, planUuid: PLAN_UUID, artifactUuid: ARTIFACT_UUID },
      { originNodeId: NODE_A }
    );
    applyOperation(db, hardDelete);

    expect(
      db
        .prepare('SELECT entity_key FROM sync_tombstone WHERE entity_type = ? AND entity_key = ?')
        .get('plan_artifact', ARTIFACT_UUID)
    ).toEqual({ entity_key: ARTIFACT_UUID });

    const repeatedHardDelete = await buildArtifactHardDeleteOperation(
      { projectUuid: PROJECT_UUID, planUuid: PLAN_UUID, artifactUuid: ARTIFACT_UUID },
      { originNodeId: NODE_A }
    );
    applyOperation(db, repeatedHardDelete);

    expect(
      (
        db
          .prepare(
            'SELECT COUNT(*) AS count FROM sync_tombstone WHERE entity_type = ? AND entity_key = ?'
          )
          .get('plan_artifact', ARTIFACT_UUID) as { count: number }
      ).count
    ).toBe(1);

    const staleAttach = await buildArtifactAttachOperation(
      {
        projectUuid: PROJECT_UUID,
        planUuid: PLAN_UUID,
        artifactUuid: ARTIFACT_UUID,
        filename: 'stale.png',
        mimeType: 'image/png',
        size: 12,
        sha256: 'stale',
      },
      { originNodeId: NODE_A }
    );

    expectConflict(staleAttach, { reason: 'deleted', message: /permanently deleted/ });
  });

  test('duplicate artifact hard-delete does not rewrite an existing tombstone', async () => {
    seedPlan();
    seedPlan(OTHER_PLAN_UUID, 2, TASK_UUID_2);
    const hardDelete = await buildArtifactHardDeleteOperation(
      { projectUuid: PROJECT_UUID, planUuid: PLAN_UUID, artifactUuid: ARTIFACT_UUID },
      { originNodeId: NODE_A }
    );
    applyOperation(db, hardDelete);
    const originalTombstone = db
      .prepare(
        `
          SELECT plan_uuid, deletion_operation_uuid, origin_node_id
          FROM sync_tombstone
          WHERE entity_type = ? AND entity_key = ?
        `
      )
      .get('plan_artifact', ARTIFACT_UUID);

    const duplicateHardDelete = await buildArtifactHardDeleteOperation(
      { projectUuid: PROJECT_UUID, planUuid: OTHER_PLAN_UUID, artifactUuid: ARTIFACT_UUID },
      { originNodeId: NODE_B }
    );
    applyOperation(db, duplicateHardDelete);

    expect(
      db
        .prepare(
          `
            SELECT plan_uuid, deletion_operation_uuid, origin_node_id
            FROM sync_tombstone
            WHERE entity_type = ? AND entity_key = ?
          `
        )
        .get('plan_artifact', ARTIFACT_UUID)
    ).toEqual(originalTombstone);
  });

  test('artifact hard-delete validates the owning plan uuid', async () => {
    seedPlan();
    seedPlan(OTHER_PLAN_UUID, 2, TASK_UUID_2);
    applyOperation(
      db,
      await buildArtifactAttachOperation(
        {
          projectUuid: PROJECT_UUID,
          planUuid: OTHER_PLAN_UUID,
          artifactUuid: ARTIFACT_UUID,
          filename: 'other-plan.txt',
          mimeType: 'text/plain',
          size: 64,
          sha256: 'abc123',
        },
        { originNodeId: NODE_A }
      )
    );

    const mismatchedHardDelete = await buildArtifactHardDeleteOperation(
      { projectUuid: PROJECT_UUID, planUuid: PLAN_UUID, artifactUuid: ARTIFACT_UUID },
      { originNodeId: NODE_A }
    );

    expect(() => applyOperation(db, mismatchedHardDelete)).toThrow(SyncWriteRejectedError);
    expect(getArtifactByUuid(db, ARTIFACT_UUID)).toMatchObject({ planUuid: OTHER_PLAN_UUID });
  });

  test('artifact operations refuse unknown and deleted plans', async () => {
    const unknownPlanAttach = await buildArtifactAttachOperation(
      {
        projectUuid: PROJECT_UUID,
        planUuid: OTHER_PLAN_UUID,
        artifactUuid: ARTIFACT_UUID,
        filename: 'missing-plan.log',
        mimeType: 'text/plain',
        size: 12,
        sha256: 'abc123',
      },
      { originNodeId: NODE_A }
    );
    expect(() => applyOperation(db, unknownPlanAttach)).toThrow(SyncWriteRejectedError);

    seedPlan();
    applyOperation(
      db,
      await deletePlanOperation(PROJECT_UUID, { planUuid: PLAN_UUID }, { originNodeId: NODE_A })
    );
    const tombstonedPlanAttach = await buildArtifactAttachOperation(
      {
        projectUuid: PROJECT_UUID,
        planUuid: PLAN_UUID,
        artifactUuid: ARTIFACT_UUID,
        filename: 'tombstoned-plan.log',
        mimeType: 'text/plain',
        size: 12,
        sha256: 'def456',
      },
      { originNodeId: NODE_A }
    );
    expectConflict(tombstonedPlanAttach, { reason: 'deleted', message: /was deleted/ });
  });

  test('a second soft delete changes nothing', async () => {
    seedPlan();
    applyOperation(
      db,
      await buildArtifactAttachOperation(
        {
          projectUuid: PROJECT_UUID,
          planUuid: PLAN_UUID,
          artifactUuid: ARTIFACT_UUID,
          filename: 'log.txt',
          mimeType: 'text/plain',
          size: 64,
          sha256: 'def456',
        },
        { originNodeId: NODE_A }
      )
    );
    const firstSoftDelete = await buildArtifactSoftDeleteOperation(
      { projectUuid: PROJECT_UUID, planUuid: PLAN_UUID, artifactUuid: ARTIFACT_UUID },
      { originNodeId: NODE_A }
    );
    applyOperation(db, firstSoftDelete);

    const secondSoftDelete = await buildArtifactSoftDeleteOperation(
      { projectUuid: PROJECT_UUID, planUuid: PLAN_UUID, artifactUuid: ARTIFACT_UUID },
      { originNodeId: NODE_A }
    );
    const before = getArtifactByUuid(db, ARTIFACT_UUID);
    applyOperation(db, secondSoftDelete);
    expect(getArtifactByUuid(db, ARTIFACT_UUID)).toEqual(before);
  });

  test('an attach with the same UUID and other content is rejected', async () => {
    seedPlan();
    await applyOperation(
      db,
      await buildArtifactAttachOperation(
        {
          projectUuid: PROJECT_UUID,
          planUuid: PLAN_UUID,
          artifactUuid: ARTIFACT_UUID,
          filename: 'original.png',
          mimeType: 'image/png',
          size: 100,
          sha256: 'original-hash',
        },
        { originNodeId: NODE_A }
      )
    );

    const divergentSha = await buildArtifactAttachOperation(
      {
        projectUuid: PROJECT_UUID,
        planUuid: PLAN_UUID,
        artifactUuid: ARTIFACT_UUID,
        filename: 'original.png',
        mimeType: 'image/png',
        size: 100,
        sha256: 'tampered-hash',
      },
      { originNodeId: NODE_B }
    );
    expect(() => applyOperation(db, divergentSha)).toThrow(SyncWriteRejectedError);

    const divergentSize = await buildArtifactAttachOperation(
      {
        projectUuid: PROJECT_UUID,
        planUuid: PLAN_UUID,
        artifactUuid: ARTIFACT_UUID,
        filename: 'original.png',
        mimeType: 'image/png',
        size: 999,
        sha256: 'original-hash',
      },
      { originNodeId: NODE_B }
    );
    expect(() => applyOperation(db, divergentSize)).toThrow(SyncWriteRejectedError);

    // Existing row preserved.
    expect(getArtifactByUuid(db, ARTIFACT_UUID)).toMatchObject({
      sha256: 'original-hash',
      size: 100,
    });
  });

  test('a second attach of an artifact does not overwrite its newer state', async () => {
    seedPlan();
    const attachInput = {
      projectUuid: PROJECT_UUID,
      planUuid: PLAN_UUID,
      artifactUuid: ARTIFACT_UUID,
      filename: 'capture.png',
      mimeType: 'image/png',
      size: 512,
      sha256: 'abc123',
    };
    applyOperation(db, await buildArtifactAttachOperation(attachInput, { originNodeId: NODE_A }));
    db.prepare(
      `
        UPDATE plan_artifact
        SET deleted_at = ?, updated_at = ?, revision = 3
        WHERE uuid = ?
      `
    ).run('2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z', ARTIFACT_UUID);

    const staleAttach = await buildArtifactAttachOperation(attachInput, {
      originNodeId: NODE_A,
    });
    applyOperation(db, staleAttach);

    expect(getArtifactByUuid(db, ARTIFACT_UUID)).toMatchObject({
      deletedAt: '2026-01-02T00:00:00.000Z',
      revision: 3,
    });
  });
});

function seedPlan(uuid = PLAN_UUID, planId = 1, taskUuid = TASK_UUID): void {
  seedPlanRow({
    uuid,
    planId,
    title: `Plan ${planId}`,
    details: 'alpha\nbeta\ngamma\n',
    status: 'pending',
    tasks: [{ uuid: taskUuid, title: 'Task one', description: 'old description' }],
    forceOverwrite: true,
  });
}

function seedPlanRow(input: UpsertPlanInput): void {
  upsertPlanInTransaction(db, project.id, input);
}

function seedAssignment(planUuid = PLAN_UUID): void {
  importAssignment(
    db,
    project.id,
    planUuid,
    1,
    null,
    'agent',
    'in_progress',
    '2026-01-01T00:00:00.000Z',
    '2026-01-01T00:00:00.000Z'
  );
}

function countRows(table: string): number {
  return (db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;
}

/** Expects that the operation is refused as a conflict and that no table changes. */
function expectConflict(
  operation: SyncOperationEnvelope,
  expected: { reason: SyncWriteConflictReason; message: RegExp; fieldPath?: string }
): void {
  const before = db.serialize();
  let error: unknown;
  try {
    applyOperation(db, operation);
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(SyncWriteConflictError);
  expect(error).toMatchObject({
    reason: expected.reason,
    message: expect.stringMatching(expected.message),
    fieldPath: expected.fieldPath,
    operationUuid: operation.operationUuid,
    targetKey: operation.targetKey,
  });
  expect(db.serialize().equals(before)).toBe(true);
}

function planRowCounts() {
  return {
    plan: countRows('plan'),
    planTask: countRows('plan_task'),
    planTag: countRows('plan_tag'),
    planDependency: countRows('plan_dependency'),
    syncOperation: countRows('sync_operation'),
  };
}

function highestPlanId(targetDb = db): number {
  return (
    targetDb.prepare('SELECT highest_plan_id FROM project WHERE uuid = ?').get(PROJECT_UUID) as {
      highest_plan_id: number;
    }
  ).highest_plan_id;
}

describe('plan operations', () => {
  test('an operation keeps the local base tracking fields of the visible row', async () => {
    seedPlan();
    db.prepare('UPDATE plan SET base_commit = ?, base_change_id = ? WHERE uuid = ?').run(
      'local-commit',
      'local-change',
      PLAN_UUID
    );
    const op = await setPlanScalarOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, field: 'base_branch', value: 'feature' },
      { originNodeId: NODE_A }
    );

    applyOperation(db, op);
    expect(getPlanByUuid(db, PLAN_UUID)).toMatchObject({
      base_branch: 'feature',
      base_commit: 'local-commit',
      base_change_id: 'local-change',
    });
  });

  test('one batch creates a parent and its child', async () => {
    const parent = await createPlanOperation(
      { projectUuid: PROJECT_UUID, planUuid: OTHER_PLAN_UUID, numericPlanId: 11, title: 'Parent' },
      { originNodeId: NODE_A }
    );
    const child = await createPlanOperation(
      {
        projectUuid: PROJECT_UUID,
        planUuid: PLAN_UUID,
        numericPlanId: 12,
        title: 'Child',
        parentUuid: OTHER_PLAN_UUID,
      },
      { originNodeId: NODE_A }
    );

    applyBatch(db, createBatchEnvelope({ originNodeId: NODE_A, operations: [parent, child] }));

    expect(getPlanByUuid(db, OTHER_PLAN_UUID)).toMatchObject({ title: 'Parent', revision: 2 });
    expect(getPlanByUuid(db, PLAN_UUID)).toMatchObject({
      title: 'Child',
      parent_uuid: OTHER_PLAN_UUID,
      revision: 1,
    });
    expect(
      getPlanDependenciesByUuid(db, OTHER_PLAN_UUID).map((row) => row.depends_on_uuid)
    ).toEqual([PLAN_UUID]);
  });

  test('plan.delete removes the parent, base plan, and dependency references of other plans', async () => {
    seedPlan();
    seedPlanRow({
      uuid: OTHER_PLAN_UUID,
      planId: 2,
      title: 'Child',
      parentUuid: PLAN_UUID,
      forceOverwrite: true,
    });
    seedPlanRow({
      uuid: THIRD_PLAN_UUID,
      planId: 3,
      title: 'Stacked plan',
      basePlanUuid: PLAN_UUID,
      dependencyUuids: [PLAN_UUID],
      forceOverwrite: true,
    });

    const deletion = await deletePlanOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID },
      { originNodeId: NODE_A }
    );
    applyOperation(db, deletion);

    const expectNoReferences = (): void => {
      expect(getPlanByUuid(db, OTHER_PLAN_UUID)?.parent_uuid).toBeNull();
      expect(getPlanByUuid(db, THIRD_PLAN_UUID)?.base_plan_uuid).toBeNull();
      expect(getPlanDependenciesByUuid(db, THIRD_PLAN_UUID)).toEqual([]);
    };
    expectNoReferences();
    expect(getPlanByUuid(db, OTHER_PLAN_UUID)?.revision).toBe(2);
    expect(getPlanByUuid(db, THIRD_PLAN_UUID)?.revision).toBe(2);

    // A later write of these plans does not bring the references back.
    for (const planUuid of [OTHER_PLAN_UUID, THIRD_PLAN_UUID]) {
      const write = await setPlanScalarOperation(
        PROJECT_UUID,
        { planUuid, field: 'status', value: 'in_progress' },
        { originNodeId: NODE_A }
      );
      applyOperation(db, write);
    }
    expectNoReferences();
  });

  test('an operation and a snapshot merge keep needs_attention', async () => {
    seedPlan();
    const operation = await setPlanScalarOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, field: 'status', value: 'needs_attention' },
      { originNodeId: NODE_A }
    );
    applyOperation(db, operation);
    expect(getPlanByUuid(db, PLAN_UUID)?.status).toBe('needs_attention');
    const snapshot = loadSnapshot(db, `plan:${PLAN_UUID}`);
    expect(snapshot).toMatchObject({ type: 'plan', plan: { status: 'needs_attention' } });
    if (!snapshot) throw new Error('Expected a snapshot');
    mergeSnapshot(db, snapshot);
    expect(getPlanByUuid(db, PLAN_UUID)?.status).toBe('needs_attention');
  });

  test('a stale scalar write applies, and the last writer wins', async () => {
    seedPlan();
    const op = await setPlanScalarOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, field: 'status', value: 'in_progress', baseRevision: 0 },
      { originNodeId: NODE_A }
    );

    applyOperation(db, op);

    expect(getPlanByUuid(db, PLAN_UUID)?.status).toBe('in_progress');
  });

  test('plan.add_dependency rejects a cycle that is in the stored dependencies', async () => {
    seedPlan();
    seedPlan(OTHER_PLAN_UUID, 2, TASK_UUID_2);
    db.prepare('INSERT INTO plan_dependency (plan_uuid, depends_on_uuid) VALUES (?, ?)').run(
      OTHER_PLAN_UUID,
      PLAN_UUID
    );
    const op = await addPlanDependencyOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, dependsOnPlanUuid: OTHER_PLAN_UUID },
      { originNodeId: NODE_A }
    );

    expect(() => applyOperation(db, op)).toThrow(SyncWriteRejectedError);
  });

  test('plan.set_scalar rejects unknown base_plan_uuid references', async () => {
    seedPlan();
    const unknownPlanUuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const op = await setPlanScalarOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, field: 'base_plan_uuid', value: unknownPlanUuid },
      { originNodeId: NODE_A }
    );

    expect(() => applyOperation(db, op)).toThrow(SyncWriteRejectedError);
  });

  test('plan.set_scalar sets and clears structural_review_at', async () => {
    seedPlan();
    const timestamp = '2026-04-27T12:00:00.000Z';
    const setOperation = await setPlanScalarOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, field: 'structural_review_at', value: timestamp },
      { originNodeId: NODE_A }
    );

    applyOperation(db, setOperation);
    expect(getPlanByUuid(db, PLAN_UUID)?.structural_review_at).toBe(timestamp);

    const clearOperation = await setPlanScalarOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, field: 'structural_review_at', value: null },
      { originNodeId: NODE_A }
    );

    applyOperation(db, clearOperation);
    expect(getPlanByUuid(db, PLAN_UUID)?.structural_review_at).toBeNull();
  });

  test('one batch can change two scalars with the same baseRevision', async () => {
    seedPlan();
    const status = await setPlanScalarOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, field: 'status', value: 'in_progress', baseRevision: 1 },
      { originNodeId: NODE_A }
    );
    const priority = await setPlanScalarOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, field: 'priority', value: 'high', baseRevision: 1 },
      { originNodeId: NODE_A }
    );

    applyBatch(
      db,
      createBatchEnvelope({
        batchId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa101',
        originNodeId: NODE_A,
        operations: [status, priority],
      })
    );

    expect(getPlanByUuid(db, PLAN_UUID)).toMatchObject({
      status: 'in_progress',
      priority: 'high',
      revision: 3,
    });
  });

  test('one batch can change a scalar and the parent with the same baseRevision', async () => {
    seedPlan();
    seedPlan(OTHER_PLAN_UUID, 2, TASK_UUID_2);
    const status = await setPlanScalarOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, field: 'status', value: 'in_progress', baseRevision: 1 },
      { originNodeId: NODE_A }
    );
    const parent = await setPlanParentOperation(
      PROJECT_UUID,
      {
        planUuid: PLAN_UUID,
        newParentUuid: OTHER_PLAN_UUID,
        previousParentUuid: null,
        baseRevision: 1,
      },
      { originNodeId: NODE_A }
    );

    applyBatch(
      db,
      createBatchEnvelope({
        batchId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa102',
        originNodeId: NODE_A,
        operations: [status, parent],
      })
    );

    expect(getPlanByUuid(db, PLAN_UUID)).toMatchObject({
      status: 'in_progress',
      parent_uuid: OTHER_PLAN_UUID,
      revision: 3,
    });
    expect(
      getPlanDependenciesByUuid(db, OTHER_PLAN_UUID).map((row) => row.depends_on_uuid)
    ).toEqual([PLAN_UUID]);
  });

  test('a batch with stale scalar revisions applies', async () => {
    seedPlan();
    const status = await setPlanScalarOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, field: 'status', value: 'in_progress', baseRevision: 0 },
      { originNodeId: NODE_A }
    );
    const priority = await setPlanScalarOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, field: 'priority', value: 'high', baseRevision: 0 },
      { originNodeId: NODE_A }
    );

    applyBatch(
      db,
      createBatchEnvelope({
        batchId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa104',
        originNodeId: NODE_A,
        operations: [status, priority],
      })
    );

    expect(getPlanByUuid(db, PLAN_UUID)).toMatchObject({
      status: 'in_progress',
      priority: 'high',
      revision: 3,
    });
  });

  test('stale plan text revisions merge when concurrent changes do not overlap', async () => {
    const base = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\n';
    seedPlanRow({
      uuid: PLAN_UUID,
      planId: 1,
      title: 'Plan 1',
      details: base,
      status: 'pending',
      tasks: [{ uuid: TASK_UUID, title: 'Task one', description: 'old description' }],
      forceOverwrite: true,
    });
    const concurrent = await patchPlanTextOperation(
      PROJECT_UUID,
      {
        planUuid: PLAN_UUID,
        field: 'details',
        base,
        new: 'one updated\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\n',
        baseRevision: 1,
      },
      { originNodeId: NODE_A }
    );
    applyOperation(db, concurrent);

    const stale = await patchPlanTextOperation(
      PROJECT_UUID,
      {
        planUuid: PLAN_UUID,
        field: 'details',
        base,
        new: 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten updated\n',
        baseRevision: 1,
      },
      { originNodeId: NODE_A }
    );
    applyOperation(db, stale);

    expect(getPlanByUuid(db, PLAN_UUID)).toMatchObject({
      details: 'one updated\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten updated',
      revision: 3,
    });
  });

  test('stale plan text edits conflict when they overlap', async () => {
    seedPlan();
    const concurrent = await patchPlanTextOperation(
      PROJECT_UUID,
      {
        planUuid: PLAN_UUID,
        field: 'details',
        base: 'alpha\nbeta\ngamma\n',
        new: 'alpha\nbeta from current\ngamma\n',
        baseRevision: 1,
      },
      { originNodeId: NODE_A }
    );
    applyOperation(db, concurrent);

    const stale = await patchPlanTextOperation(
      PROJECT_UUID,
      {
        planUuid: PLAN_UUID,
        field: 'details',
        base: 'alpha\nbeta\ngamma\n',
        new: 'alpha\nbeta from incoming\ngamma\n',
        baseRevision: 1,
      },
      { originNodeId: NODE_A }
    );
    expectConflict(stale, {
      reason: 'text_merge_failed',
      message: /^The details of plan 1 changed in the same place.*Nothing was applied\.$/,
      fieldPath: 'details',
    });
    expect(getPlanByUuid(db, PLAN_UUID)).toMatchObject({
      details: 'alpha\nbeta from current\ngamma',
      revision: 2,
    });
  });

  test('one batch can change two task texts with the same baseRevision', async () => {
    seedPlan();
    const title = await updatePlanTaskTextOperation(
      PROJECT_UUID,
      {
        planUuid: PLAN_UUID,
        taskUuid: TASK_UUID,
        field: 'title',
        base: 'Task one',
        new: 'Renamed task',
        baseRevision: 1,
      },
      { originNodeId: NODE_A }
    );
    const description = await updatePlanTaskTextOperation(
      PROJECT_UUID,
      {
        planUuid: PLAN_UUID,
        taskUuid: TASK_UUID,
        field: 'description',
        base: 'old description',
        new: 'new description',
        baseRevision: 1,
      },
      { originNodeId: NODE_A }
    );

    applyBatch(
      db,
      createBatchEnvelope({
        batchId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa105',
        originNodeId: NODE_A,
        operations: [title, description],
      })
    );

    const task = getPlanTasksByUuid(db, PLAN_UUID)[0];
    expect(task).toMatchObject({
      title: 'Renamed task',
      description: 'new description',
      revision: 3,
    });
  });

  test('task text operations merge by field with stale task revisions', async () => {
    seedPlan();
    const title = await updatePlanTaskTextOperation(
      PROJECT_UUID,
      {
        planUuid: PLAN_UUID,
        taskUuid: TASK_UUID,
        field: 'title',
        base: 'Task one',
        new: 'Renamed task',
        baseRevision: 1,
      },
      { originNodeId: NODE_A }
    );
    const description = await updatePlanTaskTextOperation(
      PROJECT_UUID,
      {
        planUuid: PLAN_UUID,
        taskUuid: TASK_UUID,
        field: 'description',
        base: 'old description',
        new: 'new description',
        baseRevision: 1,
      },
      { originNodeId: NODE_A }
    );

    applyOperation(db, title);
    applyOperation(db, description);
    expect(getPlanTasksByUuid(db, PLAN_UUID)[0]).toMatchObject({
      title: 'Renamed task',
      description: 'new description',
      revision: 3,
    });
  });

  test('set_parent accepts an unrelated stale plan revision when the prior parent still matches', async () => {
    seedPlan();
    seedPlan(OTHER_PLAN_UUID, 2, TASK_UUID_2);
    const status = await setPlanScalarOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, field: 'status', value: 'in_progress', baseRevision: 1 },
      { originNodeId: NODE_A }
    );
    const parent = await setPlanParentOperation(
      PROJECT_UUID,
      {
        planUuid: PLAN_UUID,
        newParentUuid: OTHER_PLAN_UUID,
        previousParentUuid: null,
        baseRevision: 1,
      },
      { originNodeId: NODE_A }
    );

    applyOperation(db, status);
    applyOperation(db, parent);
    expect(getPlanByUuid(db, PLAN_UUID)).toMatchObject({
      status: 'in_progress',
      parent_uuid: OTHER_PLAN_UUID,
      revision: 3,
    });
  });

  test('plan.set_scalar cleans local assignment when status reaches cleanup state', async () => {
    seedPlan();
    seedAssignment();
    const op = await setPlanScalarOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, field: 'status', value: 'done' },
      { originNodeId: NODE_A }
    );

    applyOperation(db, op);

    expect(getAssignment(db, project.id, PLAN_UUID)).toBeNull();
  });

  test('plan.set_scalar preserves local assignment for non-cleanup status transition', async () => {
    seedPlan();
    seedAssignment();
    const op = await setPlanScalarOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, field: 'status', value: 'in_progress' },
      { originNodeId: NODE_A }
    );

    applyOperation(db, op);

    expect(getAssignment(db, project.id, PLAN_UUID)).not.toBeNull();
  });

  test('plan.set_scalar cleans local assignment when status transitions to reviewed', async () => {
    seedPlan();
    seedAssignment();
    const op = await setPlanScalarOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, field: 'status', value: 'reviewed' },
      { originNodeId: NODE_A }
    );

    applyOperation(db, op);

    expect(getAssignment(db, project.id, PLAN_UUID)).toBeNull();
  });

  test.each(['simple', 'tdd', 'temp', 'epic'] as const)(
    'plan.set_scalar treats false %s as an unchanged boolean',
    async (field) => {
      seedPlanRow({
        uuid: PLAN_UUID,
        planId: 1,
        title: 'Boolean scalar plan',
        status: 'pending',
        [field]: false,
        forceOverwrite: true,
      });
      const before = getPlanByUuid(db, PLAN_UUID)!;
      const op = await setPlanScalarOperation(
        PROJECT_UUID,
        { planUuid: PLAN_UUID, field, value: false },
        { originNodeId: NODE_A }
      );

      applyOperation(db, op);

      expect(getPlanByUuid(db, PLAN_UUID)).toMatchObject({
        [field]: 0,
        revision: before.revision,
      });
    }
  );

  test('plan.delete cleans local assignment for deleted plan', async () => {
    seedPlan();
    seedAssignment();
    const op = await deletePlanOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID },
      { originNodeId: NODE_A }
    );

    applyOperation(db, op);

    expect(getAssignment(db, project.id, PLAN_UUID)).toBeNull();
  });

  test('plan.create with embedded tasks is atomic and idempotent', async () => {
    const op = await createPlanOperation(
      {
        projectUuid: PROJECT_UUID,
        planUuid: PLAN_UUID,
        numericPlanId: 20,
        title: 'Offline plan',
        goal: 'Converge',
        tags: ['sync'],
        tasks: [{ taskUuid: TASK_UUID, title: 'Initial task', description: 'Do it' }],
      },
      { originNodeId: NODE_A }
    );

    const first = applyOperation(db, op);
    const second = applyOperation(db, op);

    expect(second).toEqual(first);
    expect(getPlanByUuid(db, PLAN_UUID)?.revision).toBe(1);
    expect(db.prepare('SELECT COUNT(*) AS count FROM plan_task').get()).toMatchObject({ count: 1 });
    expect(getPlanTagsByUuid(db, PLAN_UUID).map((tag) => tag.tag)).toEqual(['sync']);
  });

  test('plan.create preserves non-conflicting numericPlanId and advances project high-water mark', async () => {
    const op = await createPlanOperation(
      {
        projectUuid: PROJECT_UUID,
        planUuid: PLAN_UUID,
        numericPlanId: 42,
        title: 'Offline plan',
      },
      { originNodeId: NODE_A }
    );

    const result = applyOperation(db, op);

    expect(result.resolvedNumericPlanId).toBe(42);
    expect(getPlanByUuid(db, PLAN_UUID)?.plan_id).toBe(42);
    expect(highestPlanId()).toBe(42);
  });

  test('plan.create renumbers a conflicting numericPlanId', async () => {
    db.prepare('UPDATE project SET highest_plan_id = 5 WHERE id = ?').run(project.id);
    seedPlan(OTHER_PLAN_UUID, 5, TASK_UUID_2);
    const op = await createPlanOperation(
      {
        projectUuid: PROJECT_UUID,
        planUuid: PLAN_UUID,
        numericPlanId: 5,
        title: 'Renumbered plan',
      },
      { originNodeId: NODE_A }
    );

    const result = applyOperation(db, op);

    expect(result.resolvedNumericPlanId).toBe(6);
    expect(getPlanByUuid(db, PLAN_UUID)?.plan_id).toBe(6);
    expect(getPlanByUuid(db, OTHER_PLAN_UUID)?.plan_id).toBe(5);
    expect(highestPlanId()).toBe(6);
  });

  test('plan.create idempotent replay keeps the renumbered numericPlanId', async () => {
    db.prepare('UPDATE project SET highest_plan_id = 5 WHERE id = ?').run(project.id);
    seedPlan(OTHER_PLAN_UUID, 5);
    const op = await createPlanOperation(
      {
        projectUuid: PROJECT_UUID,
        planUuid: PLAN_UUID,
        numericPlanId: 5,
        title: 'Replay plan',
      },
      { originNodeId: NODE_A }
    );

    const first = applyOperation(db, op);
    const second = applyOperation(db, op);

    expect(second).toEqual(first);
    expect(second.resolvedNumericPlanId).toBe(6);
    expect(getPlanByUuid(db, PLAN_UUID)?.plan_id).toBe(6);
    expect(
      db.prepare('SELECT COUNT(*) AS count FROM plan WHERE uuid = ?').get(PLAN_UUID) as {
        count: number;
      }
    ).toMatchObject({ count: 1 });
  });

  test('plan.create keeps a reserved ID that equals project.highest_plan_id', async () => {
    // The creator got ID 10 from reserveNextPlanId(), which also set highest_plan_id to 10.
    db.prepare('UPDATE project SET highest_plan_id = 10 WHERE id = ?').run(project.id);

    const op = await createPlanOperation(
      {
        projectUuid: PROJECT_UUID,
        planUuid: PLAN_UUID,
        numericPlanId: 10,
        title: 'Reserved ID',
      },
      { originNodeId: NODE_A }
    );

    const result = applyOperation(db, op);

    expect(result.resolvedNumericPlanId).toBe(10);
    expect(getPlanByUuid(db, PLAN_UUID)?.plan_id).toBe(10);
    expect(highestPlanId()).toBe(10);
  });

  test('plan.create renumber honors project.highest_plan_id ahead of MAX(plan_id)', async () => {
    // Simulate a CLI command that called reserveNextPlanId (advancing
    // highest_plan_id) but has not yet inserted its plan row. A conflicting
    // plan.create must not pick the same reserved ID.
    seedPlan(OTHER_PLAN_UUID, 5);
    db.prepare('UPDATE project SET highest_plan_id = 10 WHERE id = ?').run(project.id);

    const op = await createPlanOperation(
      {
        projectUuid: PROJECT_UUID,
        planUuid: PLAN_UUID,
        numericPlanId: 5,
        title: 'Renumbered above highest',
      },
      { originNodeId: NODE_A }
    );

    const result = applyOperation(db, op);

    expect(result.resolvedNumericPlanId).toBe(11);
    expect(getPlanByUuid(db, PLAN_UUID)?.plan_id).toBe(11);
    expect(getPlanByUuid(db, OTHER_PLAN_UUID)?.plan_id).toBe(5);
    expect(highestPlanId()).toBe(11);
  });

  test('plan.create with a parent increases the revision of the parent', async () => {
    seedPlan(OTHER_PLAN_UUID, 2);
    const parentBefore = getPlanByUuid(db, OTHER_PLAN_UUID)?.revision;
    const op = await createPlanOperation(
      {
        projectUuid: PROJECT_UUID,
        planUuid: PLAN_UUID,
        numericPlanId: 20,
        title: 'Child plan',
        parentUuid: OTHER_PLAN_UUID,
      },
      { originNodeId: NODE_A }
    );

    applyOperation(db, op);

    expect(getPlanByUuid(db, PLAN_UUID)?.revision).toBe(1);
    expect(getPlanByUuid(db, OTHER_PLAN_UUID)?.revision).toBe((parentBefore ?? 0) + 1);
    expect(
      db
        .prepare(
          'SELECT COUNT(*) AS count FROM plan_dependency WHERE plan_uuid = ? AND depends_on_uuid = ?'
        )
        .get(OTHER_PLAN_UUID, PLAN_UUID)
    ).toEqual({ count: 1 });
  });

  test('plan.create with a parent does not change a parent that already has the dependency', async () => {
    seedPlan(OTHER_PLAN_UUID, 2);
    db.prepare('INSERT INTO plan_dependency (plan_uuid, depends_on_uuid) VALUES (?, ?)').run(
      OTHER_PLAN_UUID,
      PLAN_UUID
    );
    const parentBefore = getPlanByUuid(db, OTHER_PLAN_UUID);
    const op = await createPlanOperation(
      {
        projectUuid: PROJECT_UUID,
        planUuid: PLAN_UUID,
        numericPlanId: 20,
        title: 'Child plan',
        parentUuid: OTHER_PLAN_UUID,
      },
      { originNodeId: NODE_A }
    );

    applyOperation(db, op);

    expect(getPlanByUuid(db, PLAN_UUID)?.parent_uuid).toBe(OTHER_PLAN_UUID);
    expect(getPlanByUuid(db, OTHER_PLAN_UUID)).toEqual(parentBefore);
  });

  test('two operations that were prepared in one order apply in the other order', async () => {
    seedPlan();
    const opA = await addPlanTagOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, tag: 'a' },
      { originNodeId: NODE_A }
    );
    const opB = await addPlanTagOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, tag: 'b' },
      { originNodeId: NODE_B }
    );

    applyOperation(db, opB);
    applyOperation(db, opA);

    expect(getPlanTagsByUuid(db, PLAN_UUID).map((tag) => tag.tag)).toEqual(['a', 'b']);
    expect(db.prepare('SELECT origin_node_id FROM sync_operation ORDER BY rowid').all()).toEqual([
      { origin_node_id: NODE_B },
      { origin_node_id: NODE_A },
    ]);
  });

  test('a stale status write and a repeated tag write apply', async () => {
    seedPlan();
    const statusOp = await setPlanScalarOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, field: 'status', value: 'in_progress', baseRevision: 0 },
      { originNodeId: NODE_A }
    );
    const tagOp = await addPlanTagOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, tag: 'sync' },
      { originNodeId: NODE_A }
    );

    applyOperation(db, statusOp);
    applyOperation(db, tagOp);
    applyOperation(db, tagOp);

    expect(getPlanByUuid(db, PLAN_UUID)?.status).toBe('in_progress');
  });

  test('a stale scalar write of the current value changes nothing', async () => {
    seedPlan();
    const statusOp = await setPlanScalarOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, field: 'status', value: 'pending', baseRevision: 0 },
      { originNodeId: NODE_A }
    );

    applyOperation(db, statusOp);

    expect(getPlanByUuid(db, PLAN_UUID)?.status).toBe('pending');
  });

  test('a stale text write of the current value is not a conflict', async () => {
    seedPlan();
    const details = getPlanByUuid(db, PLAN_UUID)!.details!;
    const detailsOp = await patchPlanTextOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, field: 'details', base: 'old\n', new: details, baseRevision: 0 },
      { originNodeId: NODE_A }
    );

    applyOperation(db, detailsOp);

    expect(getPlanByUuid(db, PLAN_UUID)?.details).toBe(details);
  });

  test('an unknown project and an unknown plan are rejected', async () => {
    const unknownProject = await addPlanTagOperation(
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      { planUuid: PLAN_UUID, tag: 'sync' },
      { originNodeId: NODE_A }
    );
    expect(() => applyOperation(db, unknownProject)).toThrow(SyncWriteRejectedError);

    const unknownPlan = await addPlanTagOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, tag: 'sync' },
      { originNodeId: NODE_A }
    );
    expect(() => applyOperation(db, unknownPlan)).toThrow(SyncWriteRejectedError);
  });

  test('text patch applies directly and cleanly merges non-overlapping current edits', async () => {
    seedPlan();
    const direct = await patchPlanTextOperation(
      PROJECT_UUID,
      {
        planUuid: PLAN_UUID,
        field: 'details',
        base: 'alpha\nbeta\ngamma\n',
        new: 'alpha\nBETA\ngamma\n',
      },
      { originNodeId: NODE_A }
    );
    applyOperation(db, direct);

    db.prepare(
      "UPDATE plan SET details = details || '\ndelta\n', revision = revision + 1 WHERE uuid = ?"
    ).run(PLAN_UUID);
    const clean = await patchPlanTextOperation(
      PROJECT_UUID,
      {
        planUuid: PLAN_UUID,
        field: 'details',
        base: 'alpha\nBETA\ngamma\n',
        new: 'ALPHA\nBETA\ngamma\n',
      },
      { originNodeId: NODE_A }
    );
    applyOperation(db, clean);

    expect(getPlanByUuid(db, PLAN_UUID)?.details).toBe('ALPHA\nBETA\ngamma\ndelta');
  });

  test('pure insertion merges over concurrent append', async () => {
    seedPlan();
    db.prepare('UPDATE plan SET details = ?, revision = revision + 1 WHERE uuid = ?').run(
      'A\nC\nD\n',
      PLAN_UUID
    );
    const op = await patchPlanTextOperation(
      PROJECT_UUID,
      {
        planUuid: PLAN_UUID,
        field: 'details',
        base: 'A\nC\n',
        new: 'A\nB\nC\n',
      },
      { originNodeId: NODE_A }
    );

    applyOperation(db, op);

    expect(getPlanByUuid(db, PLAN_UUID)?.details).toBe('A\nB\nC\nD');
  });

  test('pure insertion merges over concurrent prefix-prepend', async () => {
    seedPlan();
    db.prepare('UPDATE plan SET details = ?, revision = revision + 1 WHERE uuid = ?').run(
      'Z\nA\nC\n',
      PLAN_UUID
    );
    const op = await patchPlanTextOperation(
      PROJECT_UUID,
      {
        planUuid: PLAN_UUID,
        field: 'details',
        base: 'A\nC\n',
        new: 'A\nB\nC\n',
      },
      { originNodeId: NODE_A }
    );

    applyOperation(db, op);

    expect(getPlanByUuid(db, PLAN_UUID)?.details).toBe('Z\nA\nB\nC');
  });

  test('deletion merges over concurrent independent edit', async () => {
    seedPlan();
    db.prepare('UPDATE plan SET details = ?, revision = revision + 1 WHERE uuid = ?').run(
      'alpha\nbeta\ngamma\ndelta\n',
      PLAN_UUID
    );
    const op = await patchPlanTextOperation(
      PROJECT_UUID,
      {
        planUuid: PLAN_UUID,
        field: 'details',
        base: 'alpha\nbeta\ngamma\n',
        new: 'alpha\ngamma\n',
      },
      { originNodeId: NODE_A }
    );

    applyOperation(db, op);

    expect(getPlanByUuid(db, PLAN_UUID)?.details).toBe('alpha\ngamma\ndelta');
  });

  test('vacuous text patch is a no-op over concurrent edits', async () => {
    seedPlan();
    db.prepare('UPDATE plan SET details = ?, revision = revision + 1 WHERE uuid = ?').run(
      'main changed\n',
      PLAN_UUID
    );
    const beforeRevision = getPlanByUuid(db, PLAN_UUID)?.revision;
    const op = await patchPlanTextOperation(
      PROJECT_UUID,
      {
        planUuid: PLAN_UUID,
        field: 'details',
        base: 'alpha\nbeta\ngamma\n',
        new: 'alpha\nbeta\ngamma\n',
      },
      { originNodeId: NODE_A }
    );

    applyOperation(db, op);

    expect(getPlanByUuid(db, PLAN_UUID)?.details).toBe('main changed\n');
    expect(getPlanByUuid(db, PLAN_UUID)?.revision).toBe(beforeRevision);
  });

  test('purely additive appended divergence merges when context is independent', async () => {
    seedPlan();
    db.prepare('UPDATE plan SET details = ?, revision = revision + 1 WHERE uuid = ?').run(
      'A\ncurrent tail\n',
      PLAN_UUID
    );
    const op = await patchPlanTextOperation(
      PROJECT_UUID,
      {
        planUuid: PLAN_UUID,
        field: 'details',
        base: 'A\n',
        new: 'A\nincoming tail\n',
      },
      { originNodeId: NODE_A }
    );

    applyOperation(db, op);

    expect(getPlanByUuid(db, PLAN_UUID)?.details).toBe('A\nincoming tail\ncurrent tail');
  });

  test('a text edit that overlaps a direct change of the database conflicts', async () => {
    seedPlan();
    db.prepare('UPDATE plan SET details = ?, revision = revision + 1 WHERE uuid = ?').run(
      'alpha\nmain edit\ngamma\n',
      PLAN_UUID
    );
    const op = await patchPlanTextOperation(
      PROJECT_UUID,
      {
        planUuid: PLAN_UUID,
        field: 'details',
        base: 'alpha\nbeta\ngamma\n',
        new: 'alpha\nremote edit\ngamma\n',
      },
      { originNodeId: NODE_A }
    );

    expectConflict(op, {
      reason: 'text_merge_failed',
      message: /^The details of plan 1 changed in the same place/,
      fieldPath: 'details',
    });
    expect(getPlanByUuid(db, PLAN_UUID)?.details).toBe('alpha\nmain edit\ngamma\n');
  });

  test('a rejected plan.create with an unknown parent or dependency writes nothing', async () => {
    const unknownParent = await createPlanOperation(
      {
        projectUuid: PROJECT_UUID,
        planUuid: PLAN_UUID,
        numericPlanId: 20,
        title: 'Invalid parent',
        parentUuid: OTHER_PLAN_UUID,
        tags: ['should-not-write'],
        tasks: [{ taskUuid: TASK_UUID, title: 'Should not write' }],
      },
      { originNodeId: NODE_A }
    );

    expect(() => applyOperation(db, unknownParent)).toThrow(SyncWriteRejectedError);
    expect(planRowCounts()).toEqual({
      plan: 0,
      planTask: 0,
      planTag: 0,
      planDependency: 0,
      syncOperation: 0,
    });

    const unknownDependency = await createPlanOperation(
      {
        projectUuid: PROJECT_UUID,
        planUuid: OTHER_PLAN_UUID,
        numericPlanId: 21,
        title: 'Invalid dependency',
        dependencies: [THIRD_PLAN_UUID],
        tags: ['should-not-write'],
        tasks: [{ taskUuid: TASK_UUID_2, title: 'Should not write' }],
      },
      { originNodeId: NODE_A }
    );

    expect(() => applyOperation(db, unknownDependency)).toThrow(SyncWriteRejectedError);
    expect(planRowCounts()).toEqual({
      plan: 0,
      planTask: 0,
      planTag: 0,
      planDependency: 0,
      syncOperation: 0,
    });
  });

  test('a rejected plan.create with a cycle writes nothing', async () => {
    seedPlanRow({
      uuid: OTHER_PLAN_UUID,
      planId: 2,
      title: 'Parent',
      status: 'pending',
      forceOverwrite: true,
    });
    const before = planRowCounts();
    const op = await createPlanOperation(
      {
        projectUuid: PROJECT_UUID,
        planUuid: PLAN_UUID,
        numericPlanId: 20,
        title: 'Cyclic child',
        parentUuid: OTHER_PLAN_UUID,
        dependencies: [OTHER_PLAN_UUID],
        tags: ['should-not-write'],
        tasks: [{ taskUuid: TASK_UUID, title: 'Should not write' }],
      },
      { originNodeId: NODE_A }
    );

    expect(() => applyOperation(db, op)).toThrow(SyncWriteRejectedError);
    expect(planRowCounts()).toEqual(before);
  });

  test('plan.create with duplicate task UUIDs is rejected and writes nothing', async () => {
    const op = await createPlanOperation(
      {
        projectUuid: PROJECT_UUID,
        planUuid: PLAN_UUID,
        numericPlanId: 20,
        title: 'Duplicate tasks',
        tasks: [
          { taskUuid: TASK_UUID, title: 'Task one' },
          { taskUuid: TASK_UUID, title: 'Task two' },
        ],
      },
      { originNodeId: NODE_A }
    );

    expect(() => applyOperation(db, op)).toThrow(SyncWriteRejectedError);
    expect(planRowCounts()).toEqual({
      plan: 0,
      planTask: 0,
      planTag: 0,
      planDependency: 0,
      syncOperation: 0,
    });
  });

  test('plan.delete records a tombstone, and a later edit is a conflict', async () => {
    seedPlan();
    const del = await deletePlanOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID },
      { originNodeId: NODE_A }
    );
    applyOperation(db, del);
    const edit = await patchPlanTextOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, field: 'details', base: 'old', new: 'new' },
      { originNodeId: NODE_A }
    );
    expectConflict(edit, {
      reason: 'deleted',
      message: /^The plan .* was deleted/,
      fieldPath: 'details',
    });

    expect(
      db.prepare('SELECT * FROM sync_tombstone WHERE entity_type = ?').all('plan')
    ).toMatchObject([
      {
        entity_key: `plan:${PLAN_UUID}`,
        deletion_operation_uuid: del.operationUuid,
        deleted_revision: 2,
        origin_node_id: NODE_A,
      },
    ]);
  });

  test('plan.add_task to a deleted plan is a conflict', async () => {
    seedPlan();
    const del = await deletePlanOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID },
      { originNodeId: NODE_A }
    );
    applyOperation(db, del);
    const add = await addPlanTaskOperation(
      PROJECT_UUID,
      {
        planUuid: PLAN_UUID,
        taskUuid: TASK_UUID_2,
        title: 'Recovered task',
        description: 'work done offline',
      },
      { originNodeId: NODE_A }
    );

    expectConflict(add, {
      reason: 'deleted',
      message: /^The plan .* was deleted/,
      fieldPath: 'tasks',
    });
  });

  test('plan.create clears a plan tombstone so task ops can apply after resurrect', async () => {
    seedPlan();
    const del = await deletePlanOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID },
      { originNodeId: NODE_A }
    );
    applyOperation(db, del);

    const resurrect = await createPlanOperation(
      {
        projectUuid: PROJECT_UUID,
        planUuid: PLAN_UUID,
        numericPlanId: 30,
        title: 'Resurrected plan',
      },
      { originNodeId: NODE_A }
    );
    applyOperation(db, resurrect);
    expect(
      db
        .prepare('SELECT * FROM sync_tombstone WHERE entity_type = ? AND entity_key = ?')
        .get('plan', `plan:${PLAN_UUID}`)
    ).toBeNull();

    const add = await addPlanTaskOperation(
      PROJECT_UUID,
      {
        planUuid: PLAN_UUID,
        taskUuid: TASK_UUID_2,
        title: 'Task after resurrect',
        description: '',
      },
      { originNodeId: NODE_A }
    );
    applyOperation(db, add);

    expect(getPlanTasksByUuid(db, PLAN_UUID).map((task) => task.uuid)).toContain(TASK_UUID_2);
  });

  test('plan.update_task_text in a deleted plan is a conflict', async () => {
    seedPlan();
    const del = await deletePlanOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID },
      { originNodeId: NODE_A }
    );
    applyOperation(db, del);
    const edit = await updatePlanTaskTextOperation(
      PROJECT_UUID,
      {
        planUuid: PLAN_UUID,
        taskUuid: TASK_UUID,
        field: 'description',
        base: 'old description',
        new: 'updated description',
      },
      { originNodeId: NODE_A }
    );

    expectConflict(edit, {
      reason: 'deleted',
      message: /^The plan .* was deleted/,
      fieldPath: 'description',
    });
  });

  test('plan.mark_task_done in a deleted plan is a conflict', async () => {
    seedPlan();
    const del = await deletePlanOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID },
      { originNodeId: NODE_A }
    );
    applyOperation(db, del);
    const op = await markPlanTaskDoneOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, taskUuid: TASK_UUID, done: true },
      { originNodeId: NODE_A }
    );

    expectConflict(op, {
      reason: 'deleted',
      message: /^The plan .* was deleted/,
      fieldPath: 'tasks',
    });
  });

  test('plan.add_dependency to a deleted plan is a conflict', async () => {
    seedPlan();
    seedPlanRow({
      uuid: OTHER_PLAN_UUID,
      planId: 2,
      title: 'Other',
      status: 'pending',
      forceOverwrite: true,
    });
    const del = await deletePlanOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID },
      { originNodeId: NODE_A }
    );
    applyOperation(db, del);
    const dep = await addPlanDependencyOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, dependsOnPlanUuid: OTHER_PLAN_UUID },
      { originNodeId: NODE_A }
    );

    expectConflict(dep, { reason: 'deleted', message: /^The plan .* was deleted/ });
  });

  test('plan.mark_task_done applies, bumps plan revision, and is idempotent by UUID', async () => {
    seedPlan();
    const op = await markPlanTaskDoneOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, taskUuid: TASK_UUID, done: true },
      { originNodeId: NODE_A }
    );

    const first = applyOperation(db, op);
    const planRevAfterFirst = (
      db.prepare('SELECT revision FROM plan WHERE uuid = ?').get(PLAN_UUID) as { revision: number }
    ).revision;
    const second = applyOperation(db, op); // replay

    expect(second).toEqual(first); // same idempotent result
    const task = db
      .prepare('SELECT done, revision FROM plan_task WHERE uuid = ?')
      .get(TASK_UUID) as { done: number; revision: number };
    expect(task.done).toBe(1);
    // Replay must not bump revisions
    const planRevAfterSecond = (
      db.prepare('SELECT revision FROM plan WHERE uuid = ?').get(PLAN_UUID) as { revision: number }
    ).revision;
    expect(planRevAfterSecond).toBe(planRevAfterFirst);
  });

  test('plan.add_task is idempotent by task UUID', async () => {
    seedPlan();
    const op = await addPlanTaskOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, taskUuid: TASK_UUID_2, title: 'New task', description: 'details' },
      { originNodeId: NODE_A }
    );

    applyOperation(db, op);
    applyOperation(db, op); // replay

    expect(db.prepare('SELECT COUNT(*) AS count FROM plan_task').get()).toMatchObject({ count: 2 });
  });

  test('plan.add_task inserts at the beginning without task_index collisions', async () => {
    seedPlan();
    db.prepare(
      'INSERT INTO plan_task (uuid, plan_uuid, task_index, title, description, done, revision) VALUES (?, ?, ?, ?, ?, 0, 1)'
    ).run(TASK_UUID_3, PLAN_UUID, 1, 'Second task', '');
    const op = await addPlanTaskOperation(
      PROJECT_UUID,
      {
        planUuid: PLAN_UUID,
        taskUuid: TASK_UUID_2,
        taskIndex: 0,
        title: 'Inserted first',
      },
      { originNodeId: NODE_A }
    );

    applyOperation(db, op);

    expect(getPlanTasksByUuid(db, PLAN_UUID).map((task) => [task.uuid, task.task_index])).toEqual([
      [TASK_UUID_2, 0],
      [TASK_UUID, 1],
      [TASK_UUID_3, 2],
    ]);
  });

  test('plan.add_task inserts in the middle without task_index collisions', async () => {
    seedPlan();
    db.prepare(
      'INSERT INTO plan_task (uuid, plan_uuid, task_index, title, description, done, revision) VALUES (?, ?, ?, ?, ?, 0, 1)'
    ).run(TASK_UUID_2, PLAN_UUID, 1, 'Second task', '');
    db.prepare(
      'INSERT INTO plan_task (uuid, plan_uuid, task_index, title, description, done, revision) VALUES (?, ?, ?, ?, ?, 0, 1)'
    ).run(TASK_UUID_3, PLAN_UUID, 2, 'Third task', '');
    const op = await addPlanTaskOperation(
      PROJECT_UUID,
      {
        planUuid: PLAN_UUID,
        taskUuid: TASK_UUID_4,
        taskIndex: 1,
        title: 'Inserted middle',
      },
      { originNodeId: NODE_A }
    );

    applyOperation(db, op);

    expect(getPlanTasksByUuid(db, PLAN_UUID).map((task) => [task.uuid, task.task_index])).toEqual([
      [TASK_UUID, 0],
      [TASK_UUID_4, 1],
      [TASK_UUID_2, 2],
      [TASK_UUID_3, 3],
    ]);
  });

  test('plan.remove_tag is idempotent', async () => {
    seedPlan();
    db.prepare('INSERT OR IGNORE INTO plan_tag (plan_uuid, tag) VALUES (?, ?)').run(
      PLAN_UUID,
      'old-tag'
    );

    const op = await removePlanTagOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, tag: 'old-tag' },
      { originNodeId: NODE_A }
    );
    applyOperation(db, op);
    applyOperation(db, op); // replay

    expect(getPlanTagsByUuid(db, PLAN_UUID).map((t) => t.tag)).not.toContain('old-tag');
  });

  test('plan.remove_dependency applies and is idempotent', async () => {
    seedPlan();
    seedPlanRow({
      uuid: OTHER_PLAN_UUID,
      planId: 2,
      title: 'Other',
      status: 'pending',
      forceOverwrite: true,
    });
    db.prepare('INSERT INTO plan_dependency (plan_uuid, depends_on_uuid) VALUES (?, ?)').run(
      PLAN_UUID,
      OTHER_PLAN_UUID
    );

    const op = await removePlanDependencyOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, dependsOnPlanUuid: OTHER_PLAN_UUID },
      { originNodeId: NODE_A }
    );
    applyOperation(db, op);
    applyOperation(db, op); // replay

    const row = db
      .prepare('SELECT * FROM plan_dependency WHERE plan_uuid = ? AND depends_on_uuid = ?')
      .get(PLAN_UUID, OTHER_PLAN_UUID);
    expect(row).toBeNull();
  });

  test('plan.remove_list_item removes an existing item and is idempotent', async () => {
    seedPlan();
    const issue = { severity: 'minor' as const, category: 'style', content: 'Lint error' };
    db.prepare('UPDATE plan SET review_issues = ? WHERE uuid = ?').run(
      JSON.stringify([issue]),
      PLAN_UUID
    );

    const op = await removePlanListItemOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, list: 'reviewIssues', value: issue },
      { originNodeId: NODE_A }
    );
    applyOperation(db, op);
    applyOperation(db, op); // replay

    const plan = getPlanByUuid(db, PLAN_UUID);
    expect(JSON.parse(plan?.review_issues ?? 'null')).toBeNull();
  });

  test('plan.add_list_item allows duplicate primitive values', async () => {
    seedPlan();
    db.prepare('UPDATE plan SET issue = ? WHERE uuid = ?').run(
      JSON.stringify(['https://example.com/1']),
      PLAN_UUID
    );

    const op = await addPlanListItemOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, list: 'issue', value: 'https://example.com/1' },
      { originNodeId: NODE_A }
    );

    applyOperation(db, op);

    expect(JSON.parse(getPlanByUuid(db, PLAN_UUID)?.issue ?? '[]')).toEqual([
      'https://example.com/1',
      'https://example.com/1',
    ]);
  });

  test('plan.remove_list_item removes one duplicate primitive occurrence', async () => {
    seedPlan();
    db.prepare('UPDATE plan SET issue = ? WHERE uuid = ?').run(
      JSON.stringify(['https://example.com/1', 'https://example.com/1']),
      PLAN_UUID
    );

    const op = await removePlanListItemOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, list: 'issue', value: 'https://example.com/1' },
      { originNodeId: NODE_A }
    );

    applyOperation(db, op);

    expect(JSON.parse(getPlanByUuid(db, PLAN_UUID)?.issue ?? '[]')).toEqual([
      'https://example.com/1',
    ]);
  });

  test('plan.add_list_item does not duplicate an existing logical item', async () => {
    seedPlan();
    const issue = { severity: 'minor' as const, category: 'style', content: 'Lint error' };
    const first = await addPlanListItemOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, list: 'reviewIssues', value: issue },
      { originNodeId: NODE_A }
    );
    const second = await addPlanListItemOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, list: 'reviewIssues', value: issue },
      { originNodeId: NODE_A }
    );

    applyOperation(db, first);
    applyOperation(db, second);
    applyOperation(db, second); // replay

    const plan = getPlanByUuid(db, PLAN_UUID);
    expect(JSON.parse(plan?.review_issues ?? '[]')).toEqual([issue]);
  });

  test('plan.add_list_item compares object values with canonical key ordering', async () => {
    seedPlan();
    const existingIssue = { content: 'Fix this', category: 'bug', severity: 'major' };
    db.prepare('UPDATE plan SET review_issues = ? WHERE uuid = ?').run(
      JSON.stringify([existingIssue]),
      PLAN_UUID
    );
    const op = await addPlanListItemOperation(
      PROJECT_UUID,
      {
        planUuid: PLAN_UUID,
        list: 'reviewIssues',
        value: { severity: 'major', category: 'bug', content: 'Fix this' },
      },
      { originNodeId: NODE_A }
    );

    applyOperation(db, op);

    expect(JSON.parse(getPlanByUuid(db, PLAN_UUID)?.review_issues ?? '[]')).toEqual([
      existingIssue,
    ]);
  });

  test('plan.remove_list_item matches stored item using canonical key ordering', async () => {
    seedPlan();
    const storedIssue = { content: 'Fix this', category: 'bug', severity: 'major' as const };
    db.prepare('UPDATE plan SET review_issues = ? WHERE uuid = ?').run(
      JSON.stringify([storedIssue]),
      PLAN_UUID
    );

    const op = await removePlanListItemOperation(
      PROJECT_UUID,
      {
        planUuid: PLAN_UUID,
        list: 'reviewIssues',
        value: { severity: 'major' as const, category: 'bug', content: 'Fix this' },
      },
      { originNodeId: NODE_A }
    );

    applyOperation(db, op);

    expect(JSON.parse(getPlanByUuid(db, PLAN_UUID)?.review_issues ?? 'null')).toBeNull();
  });

  test('plan.update_task_text merges cleanly', async () => {
    seedPlan();
    const op = await updatePlanTaskTextOperation(
      PROJECT_UUID,
      {
        planUuid: PLAN_UUID,
        taskUuid: TASK_UUID,
        field: 'description',
        base: 'old description',
        new: 'new description',
      },
      { originNodeId: NODE_A }
    );
    applyOperation(db, op);
    const task = db.prepare('SELECT description FROM plan_task WHERE uuid = ?').get(TASK_UUID) as {
      description: string;
    };

    expect(task.description).toBe('new description');
  });

  test('an overlapping plan.update_task_text is a conflict', async () => {
    seedPlan();
    db.prepare('UPDATE plan_task SET description = ?, revision = revision + 1 WHERE uuid = ?').run(
      'other edit',
      TASK_UUID
    );

    const op = await updatePlanTaskTextOperation(
      PROJECT_UUID,
      {
        planUuid: PLAN_UUID,
        taskUuid: TASK_UUID,
        field: 'description',
        base: 'old description',
        new: 'this edit',
      },
      { originNodeId: NODE_A }
    );
    expectConflict(op, {
      reason: 'text_merge_failed',
      message: /^The description of task "Task one" of plan 1 changed in the same place/,
      fieldPath: 'description',
    });
  });

  test('plan.set_parent updates parent_uuid and dependency edges', async () => {
    seedPlan();
    seedPlanRow({
      uuid: OTHER_PLAN_UUID,
      planId: 2,
      title: 'Parent plan',
      status: 'pending',
      forceOverwrite: true,
    });

    const op = await setPlanParentOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, newParentUuid: OTHER_PLAN_UUID },
      { originNodeId: NODE_A }
    );
    applyOperation(db, op);

    const child = db.prepare('SELECT parent_uuid FROM plan WHERE uuid = ?').get(PLAN_UUID) as {
      parent_uuid: string | null;
    };
    const dep = db
      .prepare('SELECT * FROM plan_dependency WHERE plan_uuid = ? AND depends_on_uuid = ?')
      .get(OTHER_PLAN_UUID, PLAN_UUID);

    expect(child.parent_uuid).toBe(OTHER_PLAN_UUID);
    expect(dep).not.toBeNull();
  });

  test('plan.create with parent also listed in dependencies rejects cyclically', async () => {
    seedPlanRow({
      uuid: OTHER_PLAN_UUID,
      planId: 2,
      title: 'Parent',
      status: 'pending',
      forceOverwrite: true,
    });
    const before = planRowCounts();
    const op = await createPlanOperation(
      {
        projectUuid: PROJECT_UUID,
        planUuid: PLAN_UUID,
        numericPlanId: 20,
        title: 'Cyclic child',
        parentUuid: OTHER_PLAN_UUID,
        dependencies: [OTHER_PLAN_UUID],
      },
      { originNodeId: NODE_A }
    );

    expect(() => applyOperation(db, op)).toThrow(SyncWriteRejectedError);
    expect(planRowCounts()).toEqual(before);
  });

  test('set_parent rejects when child already depends on the new parent via plan_dependency', async () => {
    seedPlan();
    seedPlanRow({
      uuid: OTHER_PLAN_UUID,
      planId: 2,
      title: 'Parent plan',
      status: 'pending',
      forceOverwrite: true,
    });
    db.prepare('INSERT INTO plan_dependency (plan_uuid, depends_on_uuid) VALUES (?, ?)').run(
      PLAN_UUID,
      OTHER_PLAN_UUID
    );
    const before = planRowCounts();

    const op = await setPlanParentOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, newParentUuid: OTHER_PLAN_UUID },
      { originNodeId: NODE_A }
    );

    expect(() => applyOperation(db, op)).toThrow(SyncWriteRejectedError);
    expect(planRowCounts()).toEqual(before);
    expect(getPlanByUuid(db, PLAN_UUID)?.parent_uuid).toBeNull();
  });

  test('plan.set_parent removes old parent dependency when changing parent', async () => {
    seedPlan();
    seedPlanRow({
      uuid: OTHER_PLAN_UUID,
      planId: 2,
      title: 'Old parent',
      status: 'pending',
      forceOverwrite: true,
    });
    seedPlanRow({
      uuid: THIRD_PLAN_UUID,
      planId: 3,
      title: 'New parent',
      status: 'pending',
      forceOverwrite: true,
    });

    // Set initial parent
    const setOld = await setPlanParentOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, newParentUuid: OTHER_PLAN_UUID },
      { originNodeId: NODE_A }
    );
    applyOperation(db, setOld);

    // Change to new parent
    const setNew = await setPlanParentOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, newParentUuid: THIRD_PLAN_UUID },
      { originNodeId: NODE_A }
    );
    applyOperation(db, setNew);

    const oldDep = db
      .prepare('SELECT * FROM plan_dependency WHERE plan_uuid = ? AND depends_on_uuid = ?')
      .get(OTHER_PLAN_UUID, PLAN_UUID);
    const newDep = db
      .prepare('SELECT * FROM plan_dependency WHERE plan_uuid = ? AND depends_on_uuid = ?')
      .get(THIRD_PLAN_UUID, PLAN_UUID);
    const child = db.prepare('SELECT parent_uuid FROM plan WHERE uuid = ?').get(PLAN_UUID) as {
      parent_uuid: string;
    };

    expect(oldDep).toBeNull();
    expect(newDep).not.toBeNull();
    expect(child.parent_uuid).toBe(THIRD_PLAN_UUID);
  });

  test('plan.add_dependency cycle detection rejects circular deps', async () => {
    seedPlan();
    seedPlanRow({
      uuid: OTHER_PLAN_UUID,
      planId: 2,
      title: 'Other',
      status: 'pending',
      forceOverwrite: true,
    });

    // PLAN depends on OTHER
    const dep1 = await addPlanDependencyOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID, dependsOnPlanUuid: OTHER_PLAN_UUID },
      { originNodeId: NODE_A }
    );
    applyOperation(db, dep1);

    // Now try OTHER depends on PLAN (creates cycle)
    const cycleDep = await addPlanDependencyOperation(
      PROJECT_UUID,
      { planUuid: OTHER_PLAN_UUID, dependsOnPlanUuid: PLAN_UUID },
      { originNodeId: NODE_A }
    );
    expect(() => applyOperation(db, cycleDep)).toThrow(SyncWriteRejectedError);
  });

  test('plan.promote_task creates new plan and marks source task done', async () => {
    seedPlan();
    const NEW_PLAN_UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001';

    const op = await promotePlanTaskOperation(
      PROJECT_UUID,
      {
        sourcePlanUuid: PLAN_UUID,
        taskUuid: TASK_UUID,
        newPlanUuid: NEW_PLAN_UUID,
        numericPlanId: 42,
        title: 'Promoted plan',
        description: 'Promoted from task',
        tags: [],
        dependencies: [],
      },
      { originNodeId: NODE_A }
    );
    applyOperation(db, op);

    const newPlan = getPlanByUuid(db, NEW_PLAN_UUID);
    expect(newPlan).not.toBeNull();
    expect(newPlan?.title).toBe('Promoted plan');
    const task = db.prepare('SELECT done FROM plan_task WHERE uuid = ?').get(TASK_UUID) as {
      done: number;
    };
    expect(task.done).toBe(1);
  });

  test('plan.promote_task renumbers a conflicting numericPlanId', async () => {
    db.prepare('UPDATE project SET highest_plan_id = 5 WHERE id = ?').run(project.id);
    seedPlan(PLAN_UUID, 1);
    seedPlan(OTHER_PLAN_UUID, 5, TASK_UUID_2);
    const NEW_PLAN_UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000003';

    const op = await promotePlanTaskOperation(
      PROJECT_UUID,
      {
        sourcePlanUuid: PLAN_UUID,
        taskUuid: TASK_UUID,
        newPlanUuid: NEW_PLAN_UUID,
        numericPlanId: 5,
        title: 'Promoted plan',
        description: 'Promoted from task',
        tags: [],
        dependencies: [],
      },
      { originNodeId: NODE_A }
    );
    const result = applyOperation(db, op);

    expect(result.resolvedNumericPlanId).toBe(6);
    expect(getPlanByUuid(db, NEW_PLAN_UUID)?.plan_id).toBe(6);
    expect(getPlanByUuid(db, OTHER_PLAN_UUID)?.plan_id).toBe(5);
  });

  test('plan.promote_task is idempotent when new plan already exists', async () => {
    seedPlan();
    const NEW_PLAN_UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000002';

    const op = await promotePlanTaskOperation(
      PROJECT_UUID,
      {
        sourcePlanUuid: PLAN_UUID,
        taskUuid: TASK_UUID,
        newPlanUuid: NEW_PLAN_UUID,
        numericPlanId: 43,
        title: 'Promoted plan',
        description: 'From task',
        tags: [],
        dependencies: [],
      },
      { originNodeId: NODE_A }
    );
    applyOperation(db, op);
    const second = applyOperation(db, op); // replay

    expect(second).toEqual(applyOperation(db, op));
    expect(
      db.prepare('SELECT COUNT(*) AS count FROM plan WHERE uuid = ?').get(NEW_PLAN_UUID) as {
        count: number;
      }
    ).toMatchObject({ count: 1 });
  });

  test('project_setting.delete applies and is idempotent', async () => {
    // First set the setting
    const setOp = await setProjectSettingOperation(
      { projectUuid: PROJECT_UUID, setting: 'color', value: 'green' },
      { originNodeId: NODE_A }
    );
    applyOperation(db, setOp);

    // Delete it
    const delOp = await deleteProjectSettingOperation(
      { projectUuid: PROJECT_UUID, setting: 'color' },
      { originNodeId: NODE_A }
    );
    applyOperation(db, delOp);
    applyOperation(db, delOp); // replay - should be no-op

    const row = db.prepare('SELECT * FROM project_setting WHERE setting = ?').get('color');
    expect(row).toBeNull();
  });

  test('project_setting.delete with a stale baseRevision is a conflict', async () => {
    const setOp = await setProjectSettingOperation(
      { projectUuid: PROJECT_UUID, setting: 'color', value: 'green' },
      { originNodeId: NODE_A }
    );
    applyOperation(db, setOp);
    // Advance the revision
    db.prepare('UPDATE project_setting SET revision = revision + 1 WHERE setting = ?').run('color');

    const delOp = await deleteProjectSettingOperation(
      { projectUuid: PROJECT_UUID, setting: 'color', baseRevision: 0 },
      { originNodeId: NODE_A }
    );
    expectConflict(delOp, {
      reason: 'stale_revision',
      message: /^The project setting "color" changed after it was read/,
      fieldPath: 'color',
    });
  });

  test('stale project setting set is accepted as a no-op when incoming already matches current', async () => {
    const setOp = await setProjectSettingOperation(
      { projectUuid: PROJECT_UUID, setting: 'color', value: 'green' },
      { originNodeId: NODE_A }
    );
    applyOperation(db, setOp);
    db.prepare('UPDATE project_setting SET revision = revision + 1 WHERE setting = ?').run('color');

    const staleSameValueOp = await setProjectSettingOperation(
      { projectUuid: PROJECT_UUID, setting: 'color', value: 'green', baseRevision: 0 },
      { originNodeId: NODE_A }
    );
    applyOperation(db, staleSameValueOp);

    expect(db.prepare('SELECT value FROM project_setting WHERE setting = ?').get('color')).toEqual({
      value: '"green"',
    });
  });

  test('task tombstones are recorded for each task when a plan is deleted', async () => {
    seedPlan(); // seeds 1 task with TASK_UUID
    // Add a second task
    db.prepare(
      'INSERT INTO plan_task (uuid, plan_uuid, task_index, title, description, done, revision) VALUES (?, ?, ?, ?, ?, 0, 1)'
    ).run(TASK_UUID_2, PLAN_UUID, 1, 'Second task', '');

    const del = await deletePlanOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID },
      { originNodeId: NODE_A }
    );
    applyOperation(db, del);

    const tombstones = db
      .prepare('SELECT entity_type, entity_key FROM sync_tombstone ORDER BY entity_key')
      .all() as Array<{ entity_type: string; entity_key: string }>;

    expect(tombstones).toHaveLength(3); // 1 plan + 2 tasks
    const planTombstone = tombstones.find((t) => t.entity_type === 'plan');
    const taskTombstones = tombstones.filter((t) => t.entity_type === 'task');
    expect(planTombstone?.entity_key).toBe(`plan:${PLAN_UUID}`);
    expect(taskTombstones.map((t) => t.entity_key).toSorted()).toEqual(
      [`task:${TASK_UUID}`, `task:${TASK_UUID_2}`].toSorted()
    );
  });

  test('plan.delete increases the revision of each plan that depended on it', async () => {
    seedPlan(PLAN_UUID, 1);
    seedPlanRow({
      uuid: OTHER_PLAN_UUID,
      planId: 2,
      title: 'Dependent one',
      status: 'pending',
      forceOverwrite: true,
    });
    seedPlanRow({
      uuid: THIRD_PLAN_UUID,
      planId: 3,
      title: 'Dependent two',
      status: 'pending',
      forceOverwrite: true,
    });
    db.prepare('INSERT INTO plan_dependency (plan_uuid, depends_on_uuid) VALUES (?, ?)').run(
      OTHER_PLAN_UUID,
      PLAN_UUID
    );
    db.prepare('INSERT INTO plan_dependency (plan_uuid, depends_on_uuid) VALUES (?, ?)').run(
      THIRD_PLAN_UUID,
      PLAN_UUID
    );
    const otherBefore = getPlanByUuid(db, OTHER_PLAN_UUID)?.revision;
    const thirdBefore = getPlanByUuid(db, THIRD_PLAN_UUID)?.revision;
    const op = await deletePlanOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID },
      { originNodeId: NODE_A }
    );

    applyOperation(db, op);

    expect(getPlanByUuid(db, OTHER_PLAN_UUID)?.revision).toBe((otherBefore ?? 0) + 1);
    expect(getPlanByUuid(db, THIRD_PLAN_UUID)?.revision).toBe((thirdBefore ?? 0) + 1);
    expect(
      db
        .prepare('SELECT COUNT(*) AS count FROM plan_dependency WHERE depends_on_uuid = ?')
        .get(PLAN_UUID)
    ).toEqual({ count: 0 });
  });

  test('a replay of plan.delete does not change dependent plans', async () => {
    seedPlan(PLAN_UUID, 1);
    seedPlanRow({
      uuid: OTHER_PLAN_UUID,
      planId: 2,
      title: 'Dependent one',
      status: 'pending',
      forceOverwrite: true,
    });
    db.prepare('INSERT INTO plan_dependency (plan_uuid, depends_on_uuid) VALUES (?, ?)').run(
      OTHER_PLAN_UUID,
      PLAN_UUID
    );
    const op = await deletePlanOperation(
      PROJECT_UUID,
      { planUuid: PLAN_UUID },
      { originNodeId: NODE_A }
    );

    const first = applyOperation(db, op);
    const revisionAfterFirst = getPlanByUuid(db, OTHER_PLAN_UUID)?.revision;
    const second = applyOperation(db, op);

    expect(second).toEqual(first);
    expect(getPlanByUuid(db, OTHER_PLAN_UUID)?.revision).toBe(revisionAfterFirst);
  });

  test('project_setting.set with a stale baseRevision is a conflict', async () => {
    const setting = await setProjectSettingOperation(
      { projectUuid: PROJECT_UUID, setting: 'color', value: 'blue' },
      { originNodeId: NODE_A }
    );
    applyOperation(db, setting);
    const stale = await setProjectSettingOperation(
      { projectUuid: PROJECT_UUID, setting: 'color', value: 'red', baseRevision: 0 },
      { originNodeId: NODE_A }
    );
    expectConflict(stale, {
      reason: 'stale_revision',
      message: /^The project setting "color" changed after it was read/,
      fieldPath: 'color',
    });
  });
});
