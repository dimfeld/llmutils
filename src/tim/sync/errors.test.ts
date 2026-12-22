import { describe, expect, test } from 'vitest';
import {
  fromSyncWriteErrorData,
  SyncValidationError,
  SyncWriteConflictError,
  syncWriteErrorDataSchema,
  SyncWriteRejectedError,
  toSyncWriteErrorData,
} from './errors.js';
import { SyncOperationPayloadSchema } from './types.js';

describe('sync error classes', () => {
  test('SyncValidationError is a SyncWriteRejectedError with its own name', () => {
    const err = new SyncValidationError('bad payload', { issues: [] });
    expect(err).toBeInstanceOf(SyncWriteRejectedError);
    expect(err.name).toBe('SyncValidationError');
    expect(err.message).toBe('bad payload');
    expect(err.issues).toEqual([]);
    expect(err.operationUuid).toBeUndefined();
  });

  test('SyncValidationError carries Zod issues from a real parse failure', () => {
    let issues: import('zod/v4').ZodIssue[] = [];
    const result = SyncOperationPayloadSchema.safeParse({
      type: 'plan.add_tag',
      planUuid: 'not-a-uuid',
      tag: '',
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      issues = result.error.issues;
    }
    expect(issues.length).toBeGreaterThan(0);

    const err = new SyncValidationError('failed', { operationUuid: 'op-1', issues });
    expect(err.issues).toHaveLength(issues.length);
    expect(err.operationUuid).toBe('op-1');
    expect(err.issues[0]).toHaveProperty('message');
  });
});

describe('write error data', () => {
  const zodResult = SyncOperationPayloadSchema.safeParse({ type: 'plan.add_tag', tag: '' });

  test.each([
    [
      'a conflict with a field',
      new SyncWriteConflictError('The details changed', {
        operationUuid: 'op-1',
        targetKey: 'plan:1',
        operationType: 'plan.patch_text',
        reason: 'text_merge_failed',
        fieldPath: 'details',
      }),
    ],
    [
      'a conflict without a field',
      new SyncWriteConflictError('The plan was deleted', {
        operationUuid: 'op-1',
        targetKey: 'plan:1',
        operationType: 'plan.add_tag',
        reason: 'deleted',
      }),
    ],
    [
      'a rejection',
      new SyncWriteRejectedError('Unknown plan', { operationUuid: 'op-1', targetKey: 'plan:1' }),
    ],
    ['a rejection without fields', new SyncWriteRejectedError('Not valid')],
    [
      'a validation error',
      new SyncValidationError('Invalid operation', {
        operationUuid: 'op-1',
        issues: zodResult.error!.issues,
      }),
    ],
  ])('%s is the same after its transfer as JSON', (_name, err) => {
    const data = syncWriteErrorDataSchema.parse(
      JSON.parse(JSON.stringify(toSyncWriteErrorData(err)))
    );
    const copy = fromSyncWriteErrorData(err.message, data);
    expect(copy.constructor).toBe(err.constructor);
    expect(copy.message).toBe(err.message);
    expect({ ...copy }).toEqual({ ...err });
  });
});
