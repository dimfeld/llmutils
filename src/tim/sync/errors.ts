import type { ZodIssue } from 'zod/v4';

/** A write is not valid, for example because its target does not exist. Nothing was applied. */
export class SyncWriteRejectedError extends Error {
  override readonly name: string = 'SyncWriteRejectedError';
  readonly operationUuid?: string;
  readonly targetKey?: string;

  constructor(
    message: string,
    options: { operationUuid?: string; targetKey?: string; cause?: unknown } = {}
  ) {
    super(message, { cause: options.cause });
    this.operationUuid = options.operationUuid;
    this.targetKey = options.targetKey;
  }
}

/** An operation, payload, or batch does not match its schema. */
export class SyncValidationError extends SyncWriteRejectedError {
  override readonly name = 'SyncValidationError';
  readonly issues: ZodIssue[];

  constructor(message: string, options: { operationUuid?: string; issues: ZodIssue[] }) {
    super(message, { operationUuid: options.operationUuid });
    this.issues = options.issues;
  }
}

export type SyncWriteConflictReason =
  /** The text changed in the same place. */
  | 'text_merge_failed'
  /** The target changed after the caller read it. */
  | 'stale_revision'
  /** The target was deleted. */
  | 'deleted';

/** The data changed after the caller read it, and the write cannot be merged. Nothing was applied. */
export class SyncWriteConflictError extends Error {
  override readonly name = 'SyncWriteConflictError';
  readonly operationUuid: string;
  readonly targetKey: string;
  readonly operationType: string;
  readonly reason: SyncWriteConflictReason;
  /** The plan field, task field, or project setting that has the conflict, if there is one. */
  readonly fieldPath?: string;

  constructor(
    message: string,
    options: {
      operationUuid: string;
      targetKey: string;
      operationType: string;
      reason: SyncWriteConflictReason;
      fieldPath?: string;
      cause?: unknown;
    }
  ) {
    super(message, { cause: options.cause });
    this.operationUuid = options.operationUuid;
    this.targetKey = options.targetKey;
    this.operationType = options.operationType;
    this.reason = options.reason;
    this.fieldPath = options.fieldPath;
  }
}
