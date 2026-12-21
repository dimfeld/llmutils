import type { TimConfig } from '$tim/configSchema.js';

export type DevelopmentWorkflow = NonNullable<TimConfig['developmentWorkflow']>;

const MERGEABLE_STATUSES = new Set(['needs_review', 'reviewed', 'done']);
const SKIPPED_STATUSES = new Set(['cancelled', 'deferred']);

/**
 * Whether the web UI offers "Merge to Main" for a plan. Uses the raw status of the plan. An epic is
 * eligible when all its child plans are complete (cancelled and deferred children do not count),
 * because the merge then merges all of them. `tim merge` checks the deeper levels.
 */
export function isPlanEligibleForMerge(
  plan:
    | { status: string; epic: boolean; children?: ReadonlyArray<{ status: string }> }
    | null
    | undefined,
  developmentWorkflow: DevelopmentWorkflow | undefined
): boolean {
  if (plan == null || developmentWorkflow !== 'trunk-based') {
    return false;
  }
  if (!plan.epic) {
    return MERGEABLE_STATUSES.has(plan.status);
  }
  if (SKIPPED_STATUSES.has(plan.status)) {
    return false;
  }
  const children = (plan.children ?? []).filter((child) => !SKIPPED_STATUSES.has(child.status));
  return children.length > 0 && children.every((child) => MERGEABLE_STATUSES.has(child.status));
}
