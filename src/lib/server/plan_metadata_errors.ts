import { ApplyOperationToPreconditionError } from '$tim/sync/operation_fold.js';
import { SyncWriteConflictError, SyncWriteRejectedError } from '$tim/sync/errors.js';

export type PlanMetadataErrorKind =
  | 'validation_failed'
  | 'not_found'
  | 'project_mismatch'
  | 'invalid_reference'
  | 'cycle_detected'
  | 'sync_conflict';

export interface PlanMetadataErrorPayload {
  kind: PlanMetadataErrorKind;
  message: string;
  field?: string;
}

export interface PlanMetadataRemoteError {
  status: number;
  body: PlanMetadataErrorPayload;
}

export class PlanMetadataValidationError extends Error {
  readonly kind: PlanMetadataErrorKind;
  readonly field?: string;

  constructor(kind: PlanMetadataErrorKind, message: string, field?: string) {
    super(message);
    this.name = 'PlanMetadataValidationError';
    this.kind = kind;
    this.field = field;
  }
}

export function planMetadataHttpStatus(kind: PlanMetadataErrorKind): number {
  switch (kind) {
    case 'validation_failed':
    case 'invalid_reference':
    case 'project_mismatch':
      return 400;
    case 'not_found':
      return 404;
    case 'cycle_detected':
    case 'sync_conflict':
      return 409;
    default:
      return 500;
  }
}

export function toPlanMetadataRemoteError(error: unknown): PlanMetadataRemoteError | null {
  if (error instanceof PlanMetadataValidationError) {
    return buildRemoteError(error.kind, error.message, error.field);
  }

  if (error instanceof SyncWriteConflictError) {
    return buildRemoteError('sync_conflict', error.message, error.fieldPath);
  }

  if (error instanceof SyncWriteRejectedError) {
    const isCycle =
      error.cause instanceof ApplyOperationToPreconditionError && error.cause.code === 'cycle';
    return buildRemoteError(isCycle ? 'cycle_detected' : 'validation_failed', error.message);
  }

  return null;
}

function buildRemoteError(
  kind: PlanMetadataErrorKind,
  message: string,
  field?: string
): PlanMetadataRemoteError {
  return {
    status: planMetadataHttpStatus(kind),
    body: {
      kind,
      message,
      ...(field ? { field } : {}),
    },
  };
}
