import type { PrAutoMergeState } from './pr_status.js';

/**
 * Converts fetched auto-merge state to the cache input. Undefined (not fetched) keeps the
 * stored value. When GitHub gives no enable time, the previous time or `now` is used, because
 * the cache uses the time to mean "auto-merge is on".
 */
export function toStoredAutoMerge(
  autoMerge: PrAutoMergeState | null | undefined,
  previousEnabledAt: string | null | undefined,
  now: string
): { enabledAt: string; mergeMethod: string | null } | null | undefined {
  if (autoMerge === undefined) {
    return undefined;
  }
  if (autoMerge === null) {
    return null;
  }
  return {
    enabledAt: autoMerge.enabledAt ?? previousEnabledAt ?? now,
    mergeMethod: autoMerge.mergeMethod ? autoMerge.mergeMethod.toUpperCase() : null,
  };
}
