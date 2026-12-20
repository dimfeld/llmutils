import { describe, expect, test } from 'vitest';
import { SyncValidationError, SyncWriteRejectedError } from './errors.js';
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
