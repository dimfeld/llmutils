import { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, test } from 'vitest';
import type { TimConfig } from '../configSchema.js';
import { runMigrations } from '../db/migrations.js';
import { getOrCreateProject, type Project } from '../db/project.js';
import { getPlanByUuid, upsertPlanInTransaction } from '../db/plan.js';
import { getArtifactByUuid } from '../db/artifact.js';
import { getProjectSettingWithMetadata } from '../db/project_settings.js';
import { addPlanTaskOperation } from './operations.js';
import { SyncWriteConflictError, SyncWriteRejectedError } from './errors.js';
import {
  beginSyncBatch,
  writePlanArtifactAttach,
  writePlanArtifactHardDelete,
  writePlanArtifactRestore,
  writePlanArtifactSoftDelete,
  writePlanPatchText,
  writePlanSetStatus,
  writeProjectDelete,
  writeProjectSettingSet,
  writeProjectUpsert,
} from './write_router.js';

const PROJECT_UUID = '11111111-1111-4111-8111-111111111111';
const PLAN_UUID = '22222222-2222-4222-8222-222222222222';
const NODE_ID = 'router-node';

let db: Database;
let project: Project;

beforeEach(() => {
  db = new Database(':memory:');
  runMigrations(db);
  project = getOrCreateProject(db, 'github.com__example__repo', {
    uuid: PROJECT_UUID,
    highestPlanId: 10,
  });
  upsertPlanInTransaction(db, project.id, {
    uuid: PLAN_UUID,
    planId: 1,
    title: 'Router test plan',
    status: 'pending',
  });
});

function syncOperationRows() {
  return db
    .prepare('SELECT operation_type, origin_node_id FROM sync_operation ORDER BY rowid')
    .all() as Array<{ operation_type: string; origin_node_id: string }>;
}

describe('sync write router', () => {
  test('writes a project setting and records the operation', async () => {
    const config = { nodeId: NODE_ID } as TimConfig;

    await writeProjectSettingSet(db, config, project.id, 'color', '#3498db', 'latest');

    expect(getProjectSettingWithMetadata(db, project.id, 'color')).toMatchObject({
      value: '#3498db',
      revision: 1,
      updatedByNode: NODE_ID,
    });
    expect(syncOperationRows()).toEqual([
      { operation_type: 'project_setting.set', origin_node_id: NODE_ID },
    ]);
  });

  test('a write to an unknown plan throws SyncWriteRejectedError', async () => {
    const config = { nodeId: NODE_ID } as TimConfig;

    await expect(
      writePlanPatchText(db, config, PROJECT_UUID, {
        planUuid: '33333333-3333-4333-8333-333333333333',
        field: 'details',
        base: '',
        new: 'no target',
        baseRevision: 0,
      })
    ).rejects.toBeInstanceOf(SyncWriteRejectedError);
  });

  test('a write that conflicts throws SyncWriteConflictError and changes nothing', async () => {
    const config = { nodeId: NODE_ID } as TimConfig;
    db.prepare('UPDATE plan SET details = ?, revision = revision + 1 WHERE uuid = ?').run(
      'main edit\n',
      PLAN_UUID
    );

    await expect(
      writePlanPatchText(db, config, PROJECT_UUID, {
        planUuid: PLAN_UUID,
        field: 'details',
        base: 'base text\n',
        new: 'incoming edit\n',
        baseRevision: 1,
      })
    ).rejects.toBeInstanceOf(SyncWriteConflictError);

    expect(getPlanByUuid(db, PLAN_UUID)?.details).toBe('main edit\n');
    expect(syncOperationRows()).toEqual([]);
  });

  test('writes a plan status and records the operation', async () => {
    const config = { nodeId: NODE_ID } as TimConfig;
    const before = getPlanByUuid(db, PLAN_UUID)!;

    await writePlanSetStatus(db, config, PROJECT_UUID, PLAN_UUID, 'in_progress', before.revision);

    expect(getPlanByUuid(db, PLAN_UUID)).toMatchObject({
      status: 'in_progress',
      revision: before.revision + 1,
    });
    expect(syncOperationRows()).toEqual([
      { operation_type: 'plan.set_scalar', origin_node_id: NODE_ID },
    ]);
  });

  test.each(['persistent', 'main'])(
    'an old config with role %s applies a write at once',
    async (role) => {
      const config: TimConfig = {
        nodeId: NODE_ID,
        sync: { role, nodeId: NODE_ID, mainUrl: 'http://127.0.0.1:9', nodeToken: 'token' },
      };

      await writePlanSetStatus(db, config, PROJECT_UUID, PLAN_UUID, 'in_progress');

      expect(getPlanByUuid(db, PLAN_UUID)?.status).toBe('in_progress');
      expect(syncOperationRows()).toEqual([
        { operation_type: 'plan.set_scalar', origin_node_id: NODE_ID },
      ]);
    }
  );

  test('writes a project upsert and a project delete', async () => {
    const config: TimConfig = { nodeId: NODE_ID };

    await writeProjectUpsert(db, config, {
      projectUuid: PROJECT_UUID,
      repositoryId: project.repository_id,
      remoteUrl: project.remote_url,
      remoteLabel: 'new label',
      highestPlanId: project.highest_plan_id,
    });
    expect(db.prepare('SELECT remote_label FROM project').get()).toEqual({
      remote_label: 'new label',
    });

    await writeProjectDelete(db, config, { projectUuid: PROJECT_UUID });
    expect(db.prepare('SELECT COUNT(*) AS count FROM project').get()).toEqual({ count: 0 });
    expect(getPlanByUuid(db, PLAN_UUID)).toBeNull();
  });

  test('beginSyncBatch applies the batch', async () => {
    const config = { nodeId: NODE_ID } as TimConfig;
    const batch = await beginSyncBatch(db, config);
    batch.add((options) =>
      addPlanTaskOperation(
        PROJECT_UUID,
        { planUuid: PLAN_UUID, title: 'Local task A', description: 'a' },
        options
      )
    );
    batch.add((options) =>
      addPlanTaskOperation(
        PROJECT_UUID,
        { planUuid: PLAN_UUID, title: 'Local task B', description: 'b' },
        options
      )
    );

    const { operations, results } = await batch.commit();
    expect(results.map((result) => result.operationUuid)).toEqual(
      operations.map((operation) => operation.operationUuid)
    );
    expect(syncOperationRows()).toHaveLength(2);
    expect(
      db
        .prepare('SELECT title FROM plan_task WHERE plan_uuid = ? ORDER BY task_index')
        .all(PLAN_UUID)
    ).toEqual([{ title: 'Local task A' }, { title: 'Local task B' }]);
  });

  test('an empty batch does nothing', async () => {
    const batch = await beginSyncBatch(db, { nodeId: NODE_ID });

    expect(await batch.commit()).toEqual({ operations: [], results: [] });
    expect(syncOperationRows()).toEqual([]);
  });

  test('rejects empty plan UUIDs', async () => {
    const config = { nodeId: NODE_ID } as TimConfig;

    await expect(writePlanSetStatus(db, config, PROJECT_UUID, '', 'in_progress')).rejects.toThrow(
      'Invalid plan UUID'
    );

    expect(syncOperationRows()).toEqual([]);
  });
});

const ARTIFACT_UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('artifact write_router helpers', () => {
  const attachInput = {
    planUuid: PLAN_UUID,
    artifactUuid: ARTIFACT_UUID,
    filename: 'report.PDF',
    mimeType: 'application/pdf',
    size: 2048,
    sha256: 'deadbeef',
    message: 'initial upload',
  } as const;

  test('writePlanArtifactAttach inserts the artifact row', async () => {
    const config = { nodeId: NODE_ID } as TimConfig;

    await writePlanArtifactAttach(db, config, PROJECT_UUID, attachInput);

    const artifact = getArtifactByUuid(db, ARTIFACT_UUID);
    expect(artifact).toMatchObject({
      uuid: ARTIFACT_UUID,
      planUuid: PLAN_UUID,
      projectUuid: PROJECT_UUID,
      filename: 'report.PDF',
      mimeType: 'application/pdf',
      size: 2048,
      sha256: 'deadbeef',
      message: 'initial upload',
      deletedAt: null,
      revision: 1,
    });
    expect(artifact?.storagePath).toContain(`${ARTIFACT_UUID}.pdf`);
    expect(syncOperationRows()).toEqual([
      { operation_type: 'plan_artifact.attach', origin_node_id: NODE_ID },
    ]);
  });

  test('writePlanArtifactSoftDelete sets deleted_at on existing artifact', async () => {
    const config = { nodeId: NODE_ID } as TimConfig;

    await writePlanArtifactAttach(db, config, PROJECT_UUID, attachInput);
    await writePlanArtifactSoftDelete(db, config, PROJECT_UUID, {
      planUuid: PLAN_UUID,
      artifactUuid: ARTIFACT_UUID,
    });

    const artifact = getArtifactByUuid(db, ARTIFACT_UUID);
    expect(artifact?.deletedAt).not.toBeNull();
    expect(artifact?.revision).toBe(2);
    expect(syncOperationRows().at(-1)).toMatchObject({
      operation_type: 'plan_artifact.soft_delete',
    });
  });

  test('writePlanArtifactRestore clears deleted_at after soft-delete', async () => {
    const config = { nodeId: NODE_ID } as TimConfig;

    await writePlanArtifactAttach(db, config, PROJECT_UUID, attachInput);
    await writePlanArtifactSoftDelete(db, config, PROJECT_UUID, {
      planUuid: PLAN_UUID,
      artifactUuid: ARTIFACT_UUID,
    });

    await writePlanArtifactRestore(db, config, PROJECT_UUID, {
      planUuid: PLAN_UUID,
      artifactUuid: ARTIFACT_UUID,
    });

    const artifact = getArtifactByUuid(db, ARTIFACT_UUID);
    expect(artifact?.deletedAt).toBeNull();
    expect(artifact?.revision).toBe(3);
    expect(syncOperationRows().at(-1)).toMatchObject({
      operation_type: 'plan_artifact.restore',
    });
  });

  test('writePlanArtifactHardDelete removes artifact row and writes sync_tombstone', async () => {
    const config = { nodeId: NODE_ID } as TimConfig;

    await writePlanArtifactAttach(db, config, PROJECT_UUID, attachInput);
    await writePlanArtifactHardDelete(db, config, PROJECT_UUID, {
      planUuid: PLAN_UUID,
      artifactUuid: ARTIFACT_UUID,
    });

    expect(getArtifactByUuid(db, ARTIFACT_UUID)).toBeUndefined();
    expect(
      db
        .prepare('SELECT entity_key FROM sync_tombstone WHERE entity_type = ? AND entity_key = ?')
        .get('plan_artifact', ARTIFACT_UUID)
    ).toEqual({ entity_key: ARTIFACT_UUID });
    expect(syncOperationRows().at(-1)).toMatchObject({
      operation_type: 'plan_artifact.hard_delete',
    });
  });

  test('soft-delete then restore round-trip leaves deleted_at null', async () => {
    const config = { nodeId: NODE_ID } as TimConfig;

    await writePlanArtifactAttach(db, config, PROJECT_UUID, attachInput);
    await writePlanArtifactSoftDelete(db, config, PROJECT_UUID, {
      planUuid: PLAN_UUID,
      artifactUuid: ARTIFACT_UUID,
    });
    await writePlanArtifactRestore(db, config, PROJECT_UUID, {
      planUuid: PLAN_UUID,
      artifactUuid: ARTIFACT_UUID,
    });

    const artifact = getArtifactByUuid(db, ARTIFACT_UUID);
    expect(artifact?.deletedAt).toBeNull();
    expect(artifact?.revision).toBe(3);
    // No tombstone should have been written (only hard-delete creates one)
    expect(
      db
        .prepare('SELECT COUNT(*) AS count FROM sync_tombstone WHERE entity_type = ?')
        .get('plan_artifact')
    ).toEqual({ count: 0 });
  });
});
