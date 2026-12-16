import type { TimConfig } from '$tim/configSchema.js';

export type DevelopmentWorkflow = NonNullable<TimConfig['developmentWorkflow']>;

/** Whether the web UI offers "Merge to Main" for a plan. Uses the raw status of the plan. */
export function isPlanEligibleForMerge(
  plan: { status: string; epic: boolean } | null | undefined,
  developmentWorkflow: DevelopmentWorkflow | undefined
): boolean {
  return (
    plan != null &&
    !plan.epic &&
    developmentWorkflow === 'trunk-based' &&
    (plan.status === 'needs_review' || plan.status === 'reviewed' || plan.status === 'done')
  );
}
