import * as z from 'zod/v4';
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

const SYNC_WRITE_CONFLICT_REASONS = [
  /** The text changed in the same place. */
  'text_merge_failed',
  /** The target changed after the caller read it. */
  'stale_revision',
  /** The target was deleted. */
  'deleted',
] as const;

export type SyncWriteConflictReason = (typeof SYNC_WRITE_CONFLICT_REASONS)[number];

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

/**
 * The class and the fields of a write error, for a remote host. It has all fields except `cause`.
 * For a new field in one of the classes, change this schema and the two functions below.
 */
export const syncWriteErrorDataSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('conflict'),
    operationUuid: z.string(),
    targetKey: z.string(),
    operationType: z.string(),
    reason: z.enum(SYNC_WRITE_CONFLICT_REASONS),
    fieldPath: z.string().optional(),
  }),
  z.object({
    kind: z.literal('rejected'),
    operationUuid: z.string().optional(),
    targetKey: z.string().optional(),
  }),
  z.object({
    kind: z.literal('validation'),
    operationUuid: z.string().optional(),
    issues: z.array(z.custom<ZodIssue>((value) => typeof value === 'object' && value !== null)),
  }),
]);
export type SyncWriteErrorData = z.infer<typeof syncWriteErrorDataSchema>;

export function toSyncWriteErrorData(
  err: SyncWriteConflictError | SyncWriteRejectedError
): SyncWriteErrorData {
  if (err instanceof SyncWriteConflictError) {
    const { operationUuid, targetKey, operationType, reason, fieldPath } = err;
    return { kind: 'conflict', operationUuid, targetKey, operationType, reason, fieldPath };
  }
  if (err instanceof SyncValidationError) {
    return { kind: 'validation', operationUuid: err.operationUuid, issues: err.issues };
  }
  return { kind: 'rejected', operationUuid: err.operationUuid, targetKey: err.targetKey };
}

/** Makes the error again from its message and the result of `toSyncWriteErrorData()`. */
export function fromSyncWriteErrorData(
  message: string,
  data: SyncWriteErrorData
): SyncWriteConflictError | SyncWriteRejectedError {
  switch (data.kind) {
    case 'conflict':
      return new SyncWriteConflictError(message, data);
    case 'validation':
      return new SyncValidationError(message, data);
    case 'rejected':
      return new SyncWriteRejectedError(message, data);
  }
}
