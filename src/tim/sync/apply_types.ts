export type ProjectRow = { id: number; uuid: string };

export interface ApplyOperationResult {
  operationUuid: string;
  /** The numeric ID of the plan that a plan.create or plan.promote_task operation made. */
  resolvedNumericPlanId?: number;
}

export interface ApplyBatchResult {
  batchId: string;
  /** One result for each operation, in the order of the batch. */
  results: ApplyOperationResult[];
}

export interface ApplyOperationOptions {
  /** Set to false to keep the plan assignment when an operation sets a work-complete status. */
  cleanupAssignmentsOnStatusChange?: boolean;
  skipUpdatedAt?: boolean;
  sourceCreatedAt?: string | null;
  sourceUpdatedAt?: string | null;
}

export interface ApplyBatchOptions extends ApplyOperationOptions {
  /** Runs in the transaction of the batch, before the first operation. */
  precondition?: () => void;
}

/**
 * The revisions of plans and tasks before the first operation of a write. All operations of a
 * write use the revisions that the caller read, but the stored revision increases with each
 * operation. The check of a `baseRevision` must thus use these values.
 */
export interface BaseRevisions {
  plans: Map<string, number>;
  tasks: Map<string, number>;
}
