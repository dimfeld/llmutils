import type { Database } from 'bun:sqlite';
import { applyOperationInTransaction } from './apply_operation.js';
import type {
  ApplyBatchOptions,
  ApplyBatchResult,
  ApplyOperationOptions,
  ApplyOperationResult,
  BaseRevisions,
} from './apply_types.js';
import { SyncWriteRejectedError } from './errors.js';
import { getRecordedResult, recordAppliedOperation } from './operation_log.js';
import { getBaseRevisionPlanUuid, getBaseRevisionTaskUuid } from './operation_metadata.js';
import {
  assertValidBatchEnvelope,
  assertValidEnvelope,
  type SyncOperationBatchEnvelope,
  type SyncOperationEnvelope,
} from './types.js';

export type {
  ApplyBatchOptions,
  ApplyBatchResult,
  ApplyOperationOptions,
  ApplyOperationResult,
} from './apply_types.js';

/** Applies one operation. See `applyBatch()`. */
export function applyOperation(
  db: Database,
  operation: SyncOperationEnvelope,
  options: ApplyOperationOptions = {}
): ApplyOperationResult {
  return applyWrite(db, [assertValidEnvelope(operation)], null, options)[0];
}

/**
 * Applies all operations of a batch and records them in the operation log, in one immediate
 * transaction. On a failure, nothing changes, and the function throws one of these errors:
 *
 * - `SyncWriteConflictError`: the data changed and the batch cannot be merged with the change.
 * - `SyncWriteRejectedError`: an operation is not valid.
 * - The error of the precondition or of SQLite, without a change.
 *
 * A batch that was applied before returns its recorded result and does nothing.
 *
 * The caller can have an open transaction. The batch is then a savepoint: a failure removes only
 * the changes of the batch, and a rollback of the caller also removes an applied batch.
 */
export function applyBatch(
  db: Database,
  batchInput: SyncOperationBatchEnvelope,
  { precondition, ...options }: ApplyBatchOptions = {}
): ApplyBatchResult {
  const batch = assertValidBatchEnvelope(batchInput);
  return {
    batchId: batch.batchId,
    results: applyWrite(db, batch.operations, batch.batchId, options, precondition),
  };
}

function applyWrite(
  db: Database,
  operations: SyncOperationEnvelope[],
  batchId: string | null,
  options: ApplyOperationOptions,
  precondition?: () => void
): ApplyOperationResult[] {
  return db
    .transaction((): ApplyOperationResult[] => {
      // The check must be in the same transaction as the changes. If not, two processes that
      // send the same write at the same time could both apply it.
      const replay = getReplayResults(db, operations);
      if (replay) {
        return replay;
      }

      // The precondition can change rows, so run it before the revisions are read.
      precondition?.();
      const baseRevisions = readBaseRevisions(db, operations);
      const appliedAt = new Date().toISOString();
      return operations.map((operation) => {
        const resolvedNumericPlanId = applyOperationInTransaction(
          db,
          operation,
          options,
          baseRevisions
        );
        recordAppliedOperation(db, operation, { batchId, appliedAt, resolvedNumericPlanId });
        return { operationUuid: operation.operationUuid, resolvedNumericPlanId };
      });
    })
    .immediate();
}

function getReplayResults(
  db: Database,
  operations: SyncOperationEnvelope[]
): ApplyOperationResult[] | null {
  const recorded = operations
    .map((operation) => getRecordedResult(db, operation.operationUuid))
    .filter((result) => result !== null);
  if (recorded.length === 0) {
    return null;
  }
  if (recorded.length < operations.length) {
    throw new SyncWriteRejectedError(
      `Only ${recorded.length} of the ${operations.length} operations of this write were applied before. ` +
        'A write must be sent again with the same operations. Nothing was applied.',
      { operationUuid: recorded[0].operationUuid }
    );
  }
  return recorded;
}

function readBaseRevisions(db: Database, operations: SyncOperationEnvelope[]): BaseRevisions {
  const readRevisions = (
    table: 'plan' | 'plan_task',
    uuids: Array<string | null>
  ): Map<string, number> => {
    const statement = db.prepare(`SELECT revision FROM ${table} WHERE uuid = ?`);
    const revisions = new Map<string, number>();
    for (const uuid of new Set(uuids)) {
      const row = uuid ? (statement.get(uuid) as { revision: number } | null) : null;
      if (uuid && row) {
        revisions.set(uuid, row.revision);
      }
    }
    return revisions;
  };
  return {
    plans: readRevisions(
      'plan',
      operations.map((operation) => getBaseRevisionPlanUuid(operation.op))
    ),
    tasks: readRevisions(
      'plan_task',
      operations.map((operation) => getBaseRevisionTaskUuid(operation.op))
    ),
  };
}
