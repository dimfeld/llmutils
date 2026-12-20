import type { Database } from 'bun:sqlite';
import { SQL_NOW_ISO_UTC } from '../db/sql_utils.js';

export type TombstoneEntityType = 'project' | 'plan' | 'task' | 'plan_artifact';

export function hasSyncTombstone(
  db: Database,
  entityType: TombstoneEntityType,
  entityKey: string
): boolean {
  return (
    db
      .prepare('SELECT 1 FROM sync_tombstone WHERE entity_type = ? AND entity_key = ?')
      .get(entityType, entityKey) !== null
  );
}

export function recordSyncTombstone(
  db: Database,
  input: {
    entityType: TombstoneEntityType;
    entityKey: string;
    projectUuid: string;
    planUuid?: string | null;
    deletionOperationUuid: string;
    deletedRevision: number | null;
    originNodeId: string;
  }
): void {
  db.prepare(
    `
      INSERT INTO sync_tombstone (
        entity_type,
        entity_key,
        project_uuid,
        plan_uuid,
        deletion_operation_uuid,
        deleted_revision,
        deleted_at,
        origin_node_id
      ) VALUES (?, ?, ?, ?, ?, ?, ${SQL_NOW_ISO_UTC}, ?)
      ON CONFLICT(entity_type, entity_key) DO UPDATE SET
        project_uuid = excluded.project_uuid,
        plan_uuid = excluded.plan_uuid,
        deletion_operation_uuid = excluded.deletion_operation_uuid,
        deleted_revision = excluded.deleted_revision,
        deleted_at = excluded.deleted_at,
        origin_node_id = excluded.origin_node_id
    `
  ).run(
    input.entityType,
    input.entityKey,
    input.projectUuid,
    input.planUuid ?? null,
    input.deletionOperationUuid,
    input.deletedRevision,
    input.originNodeId
  );
}
