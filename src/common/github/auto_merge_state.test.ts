import { describe, expect, test } from 'vitest';

import { toStoredAutoMerge } from './auto_merge_state.js';

describe('toStoredAutoMerge', () => {
  const now = '2026-03-20T02:00:00.000Z';

  test('keeps the stored value when the state was not fetched', () => {
    expect(toStoredAutoMerge(undefined, null, now)).toBeUndefined();
  });

  test('clears the state when auto-merge is off', () => {
    expect(toStoredAutoMerge(null, '2026-03-20T01:00:00.000Z', now)).toBeNull();
  });

  test('uses the GitHub time and an uppercase merge method', () => {
    expect(
      toStoredAutoMerge({ enabledAt: '2026-03-20T01:30:00.000Z', mergeMethod: 'squash' }, null, now)
    ).toEqual({ enabledAt: '2026-03-20T01:30:00.000Z', mergeMethod: 'SQUASH' });
  });

  test('falls back to the previous time, then to now, when GitHub gives no time', () => {
    expect(
      toStoredAutoMerge({ enabledAt: null, mergeMethod: null }, '2026-03-20T01:00:00.000Z', now)
    ).toEqual({ enabledAt: '2026-03-20T01:00:00.000Z', mergeMethod: null });
    expect(toStoredAutoMerge({ enabledAt: null, mergeMethod: 'MERGE' }, null, now)).toEqual({
      enabledAt: now,
      mergeMethod: 'MERGE',
    });
  });
});
