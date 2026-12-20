import type { Database } from 'bun:sqlite';
import type { ApplyOperationResult } from './apply_types.js';
import type { SyncOperationEnvelope } from './types.js';

/** Returns the recorded result of an operation, or null if it was not applied. */
export function getRecordedResult(
  db: Database,
  operationUuid: string
): ApplyOperationResult | null {
  const row = db
    .prepare('SELECT resolved_plan_id FROM sync_operation WHERE operation_uuid = ?')
    .get(operationUuid) as { resolved_plan_id: number | null } | null;
  return row ? { operationUuid, resolvedNumericPlanId: row.resolved_plan_id ?? undefined } : null;
}

/** Records an applied operation, in the transaction of its write. */
export function recordAppliedOperation(
  db: Database,
  operation: SyncOperationEnvelope,
  options: { batchId: string | null; appliedAt: string; resolvedNumericPlanId?: number }
): void {
  db.prepare(
    `
      INSERT INTO sync_operation (
        operation_uuid,
        batch_id,
        project_uuid,
        origin_node_id,
        target_key,
        operation_type,
        payload,
        resolved_plan_id,
        created_at,
        applied_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `
  ).run(
    operation.operationUuid,
    options.batchId,
    operation.projectUuid,
    operation.originNodeId,
    operation.targetKey,
    operation.op.type,
    JSON.stringify(operation.op),
    options.resolvedNumericPlanId ?? null,
    operation.createdAt,
    options.appliedAt
  );
}
