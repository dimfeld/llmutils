import type { Database } from 'bun:sqlite';
import {
  getArtifactExtension,
  removeArtifactFile,
  resolveArtifactPath,
} from '../artifacts/storage.js';
import { SyncWriteConflictError, SyncWriteRejectedError } from './errors.js';
import { hasSyncTombstone, recordSyncTombstone } from './tombstones.js';
import type { SyncOperationEnvelope, SyncOperationPayload } from './types.js';

export type ArtifactOperationPayload = Extract<
  SyncOperationPayload,
  {
    type:
      | 'plan_artifact.attach'
      | 'plan_artifact.soft_delete'
      | 'plan_artifact.restore'
      | 'plan_artifact.hard_delete';
  }
>;

export interface ArtifactSnapshotRow {
  uuid: string;
  planUuid: string;
  projectUuid: string;
  filename: string;
  mimeType: string;
  size: number;
  sha256: string;
  message: string | null;
  storagePath: string;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
  revision: number;
}

export interface ArtifactTombstoneSnapshotRow {
  artifactUuid: string;
  deletedAt: string;
}

interface ArtifactDbRow {
  uuid: string;
  plan_uuid: string;
  project_uuid: string;
  filename: string;
  mime_type: string;
  size: number;
  sha256: string;
  message: string | null;
  storage_path: string;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  revision: number;
}

function rowToArtifactSnapshot(row: ArtifactDbRow): ArtifactSnapshotRow {
  return {
    uuid: row.uuid,
    planUuid: row.plan_uuid,
    projectUuid: row.project_uuid,
    filename: row.filename,
    mimeType: row.mime_type,
    size: row.size,
    sha256: row.sha256,
    message: row.message,
    storagePath: row.storage_path,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revision: row.revision,
  };
}

export function listArtifactSnapshotsForPlan(
  db: Database,
  planUuid: string
): ArtifactSnapshotRow[] {
  const rows = db
    .prepare('SELECT * FROM plan_artifact WHERE plan_uuid = ? ORDER BY created_at, uuid')
    .all(planUuid) as ArtifactDbRow[];
  return rows.map(rowToArtifactSnapshot);
}

export function listArtifactTombstonesForPlan(
  db: Database,
  planUuid: string
): ArtifactTombstoneSnapshotRow[] {
  const rows = db
    .prepare(
      `
        SELECT entity_key, deleted_at
        FROM sync_tombstone
        WHERE entity_type = 'plan_artifact'
          AND plan_uuid = ?
        ORDER BY deleted_at, entity_key
      `
    )
    .all(planUuid) as Array<{
    entity_key: string;
    deleted_at: string;
  }>;

  return rows.map((row) => ({
    artifactUuid: row.entity_key,
    deletedAt: row.deleted_at,
  }));
}

export function replaceArtifactsForPlanSnapshot(
  db: Database,
  planUuid: string,
  artifacts: ArtifactSnapshotRow[]
): void {
  const existingRows = db
    .prepare('SELECT uuid, storage_path FROM plan_artifact WHERE plan_uuid = ?')
    .all(planUuid) as Array<{ uuid: string; storage_path: string }>;
  const incomingUuids = new Set(artifacts.map((artifact) => artifact.uuid));
  const removedStoragePaths: string[] = [];

  for (const existing of existingRows) {
    if (!incomingUuids.has(existing.uuid)) {
      db.prepare('DELETE FROM plan_artifact WHERE uuid = ?').run(existing.uuid);
      if (hasSyncTombstone(db, 'plan_artifact', existing.uuid)) {
        removedStoragePaths.push(existing.storage_path);
      }
    }
  }

  for (const artifact of artifacts) {
    upsertArtifactRow(db, localizeArtifactStoragePath(db, artifact));
  }
  scheduleArtifactFileRemoval(db, removedStoragePaths);
}

export function applyArtifactOperationToDb(
  db: Database,
  envelope: SyncOperationEnvelope & { op: ArtifactOperationPayload }
): void {
  const { op } = envelope;
  if (
    op.type !== 'plan_artifact.hard_delete' &&
    hasSyncTombstone(db, 'plan_artifact', op.artifactUuid)
  ) {
    throw new SyncWriteConflictError(
      `The artifact ${op.artifactUuid} was permanently deleted, so this change was not applied.`,
      {
        operationUuid: envelope.operationUuid,
        targetKey: envelope.targetKey,
        operationType: op.type,
        reason: 'deleted',
      }
    );
  }
  if (!db.prepare('SELECT 1 FROM plan WHERE uuid = ?').get(op.planUuid)) {
    throw rejected(envelope, `Unknown plan ${op.planUuid}`);
  }

  switch (op.type) {
    case 'plan_artifact.attach':
      applyArtifactAttach(db, { ...envelope, op });
      return;
    case 'plan_artifact.soft_delete':
      applyArtifactSoftDelete(db, { ...envelope, op });
      return;
    case 'plan_artifact.restore':
      applyArtifactRestore(db, { ...envelope, op });
      return;
    case 'plan_artifact.hard_delete':
      applyArtifactHardDelete(db, { ...envelope, op });
      return;
    default: {
      const exhaustive: never = op;
      return exhaustive;
    }
  }
}

function rejected(envelope: SyncOperationEnvelope, message: string): SyncWriteRejectedError {
  return new SyncWriteRejectedError(message, {
    operationUuid: envelope.operationUuid,
    targetKey: envelope.targetKey,
  });
}

function applyArtifactAttach(
  db: Database,
  envelope: SyncOperationEnvelope & {
    op: Extract<ArtifactOperationPayload, { type: 'plan_artifact.attach' }>;
  }
): void {
  const existing = db
    .prepare('SELECT plan_uuid, sha256, size FROM plan_artifact WHERE uuid = ?')
    .get(envelope.op.artifactUuid) as { plan_uuid: string; sha256: string; size: number } | null;
  if (existing) {
    if (
      existing.plan_uuid !== envelope.op.planUuid ||
      existing.sha256 !== envelope.op.sha256 ||
      existing.size !== envelope.op.size
    ) {
      throw rejected(
        envelope,
        `Divergent artifact attach for UUID ${envelope.op.artifactUuid}: ` +
          `existing { planUuid: ${existing.plan_uuid}, sha256: ${existing.sha256}, size: ${existing.size} } ` +
          `vs incoming { planUuid: ${envelope.op.planUuid}, sha256: ${envelope.op.sha256}, size: ${envelope.op.size} }`
      );
    }
    // The artifact is already attached.
    return;
  }

  upsertArtifactRow(db, {
    uuid: envelope.op.artifactUuid,
    planUuid: envelope.op.planUuid,
    projectUuid: envelope.op.projectUuid,
    filename: envelope.op.filename,
    mimeType: envelope.op.mimeType,
    size: envelope.op.size,
    sha256: envelope.op.sha256,
    message: envelope.op.message ?? null,
    storagePath: resolveArtifactPath(
      envelope.op.projectUuid,
      envelope.op.planUuid,
      envelope.op.artifactUuid,
      getArtifactExtension(envelope.op.filename),
      db
    ),
    deletedAt: null,
    createdAt: envelope.createdAt,
    updatedAt: envelope.createdAt,
    revision: 1,
  });
}

function applyArtifactSoftDelete(
  db: Database,
  envelope: SyncOperationEnvelope & {
    op: Extract<ArtifactOperationPayload, { type: 'plan_artifact.soft_delete' }>;
  }
): void {
  db.prepare(
    `
      UPDATE plan_artifact
      SET deleted_at = ?,
          updated_at = ?,
          revision = revision + 1
      WHERE uuid = ?
        AND plan_uuid = ?
        AND deleted_at IS NULL
    `
  ).run(envelope.createdAt, envelope.createdAt, envelope.op.artifactUuid, envelope.op.planUuid);
}

function applyArtifactRestore(
  db: Database,
  envelope: SyncOperationEnvelope & {
    op: Extract<ArtifactOperationPayload, { type: 'plan_artifact.restore' }>;
  }
): void {
  db.prepare(
    `
      UPDATE plan_artifact
      SET deleted_at = NULL,
          updated_at = ?,
          revision = revision + 1
      WHERE uuid = ?
        AND plan_uuid = ?
        AND deleted_at IS NOT NULL
    `
  ).run(envelope.createdAt, envelope.op.artifactUuid, envelope.op.planUuid);
}

function applyArtifactHardDelete(
  db: Database,
  envelope: SyncOperationEnvelope & {
    op: Extract<ArtifactOperationPayload, { type: 'plan_artifact.hard_delete' }>;
  }
): void {
  if (hasSyncTombstone(db, 'plan_artifact', envelope.op.artifactUuid)) {
    return;
  }

  const existing = db
    .prepare('SELECT plan_uuid, revision, storage_path FROM plan_artifact WHERE uuid = ?')
    .get(envelope.op.artifactUuid) as Pick<
    ArtifactDbRow,
    'plan_uuid' | 'revision' | 'storage_path'
  > | null;
  if (existing && existing.plan_uuid !== envelope.op.planUuid) {
    throw rejected(
      envelope,
      `Artifact ${envelope.op.artifactUuid} belongs to plan ${existing.plan_uuid}, not ${envelope.op.planUuid}`
    );
  }

  db.prepare('DELETE FROM plan_artifact WHERE uuid = ?').run(envelope.op.artifactUuid);
  recordSyncTombstone(db, {
    entityType: 'plan_artifact',
    entityKey: envelope.op.artifactUuid,
    projectUuid: envelope.op.projectUuid,
    planUuid: envelope.op.planUuid,
    deletionOperationUuid: envelope.operationUuid,
    deletedRevision: existing ? existing.revision + 1 : null,
    originNodeId: envelope.originNodeId,
  });
  if (existing) {
    scheduleArtifactFileRemoval(db, [existing.storage_path]);
  }
}

function upsertArtifactRow(db: Database, artifact: ArtifactSnapshotRow): void {
  db.prepare(
    `
      INSERT INTO plan_artifact (
        uuid,
        plan_uuid,
        project_uuid,
        filename,
        mime_type,
        size,
        sha256,
        message,
        storage_path,
        deleted_at,
        created_at,
        updated_at,
        revision
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(uuid) DO UPDATE SET
        plan_uuid = excluded.plan_uuid,
        project_uuid = excluded.project_uuid,
        filename = excluded.filename,
        mime_type = excluded.mime_type,
        size = excluded.size,
        sha256 = excluded.sha256,
        message = excluded.message,
        storage_path = excluded.storage_path,
        deleted_at = excluded.deleted_at,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        revision = excluded.revision
    `
  ).run(
    artifact.uuid,
    artifact.planUuid,
    artifact.projectUuid,
    artifact.filename,
    artifact.mimeType,
    artifact.size,
    artifact.sha256,
    artifact.message,
    artifact.storagePath,
    artifact.deletedAt,
    artifact.createdAt,
    artifact.updatedAt,
    artifact.revision
  );
}

/**
 * Removes artifact files after the current transaction. Transactions are synchronous, so the
 * transaction is complete when the microtask runs. If it was rolled back, the row of the artifact
 * exists again, and the file stays.
 */
function scheduleArtifactFileRemoval(db: Database, storagePaths: string[]): void {
  const uniquePaths = Array.from(new Set(storagePaths.filter(Boolean)));
  for (const storagePath of uniquePaths) {
    queueMicrotask(() => {
      void removeUnusedArtifactFile(db, storagePath).catch((error: unknown) => {
        console.warn(`Failed to remove artifact file ${storagePath}:`, error);
      });
    });
  }
}

async function removeUnusedArtifactFile(db: Database, storagePath: string): Promise<void> {
  if (!db.prepare('SELECT 1 FROM plan_artifact WHERE storage_path = ?').get(storagePath)) {
    await removeArtifactFile(storagePath);
  }
}

function localizeArtifactStoragePath(
  db: Database,
  artifact: ArtifactSnapshotRow
): ArtifactSnapshotRow {
  return {
    ...artifact,
    storagePath: resolveArtifactPath(
      artifact.projectUuid,
      artifact.planUuid,
      artifact.uuid,
      getArtifactExtension(artifact.filename),
      db
    ),
  };
}
