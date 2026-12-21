import { statusSchema } from '../planSchema.js';
import type { PlanSchema } from '../planSchema.js';
import type { PlanRow } from '../db/plan.js';
import * as z from 'zod/v4';

/**
 * Type for plan status values
 */
export type PlanStatus = z.infer<typeof statusSchema>;

/**
 * Returns whether a plan is planned. A timestamp is the explicit marker, while
 * existing plans with tasks stay planned as a legacy fallback.
 */
export function isPlanPlanned(plan: Pick<PlanSchema, 'planGeneratedAt' | 'tasks'>): boolean {
  return isPlannedFromParts(plan.planGeneratedAt, plan.tasks?.length ?? 0);
}

/**
 * Returns whether a plan can run. A simple plan is runnable without being
 * planned; task presence remains the legacy fallback for planned state.
 */
export function isPlanRunnable(
  plan: Pick<PlanSchema, 'planGeneratedAt' | 'tasks' | 'simple'>
): boolean {
  return isPlanPlanned(plan) || plan.simple === true;
}

/**
 * Parts-based variant of isPlanPlanned for database rows and summaries. A
 * non-empty timestamp is the explicit marker; tasks are the legacy fallback.
 */
export function isPlannedFromParts(
  planGeneratedAt: string | null | undefined,
  taskCount: number
): boolean {
  return (planGeneratedAt?.length ?? 0) > 0 || taskCount > 0;
}

/**
 * Parts-based variant of isPlanRunnable. A simple plan is runnable, but it is
 * not planned unless it has a timestamp or tasks from the legacy fallback.
 */
export function isRunnableFromParts(
  planGeneratedAt: string | null | undefined,
  taskCount: number,
  simple: boolean
): boolean {
  return isPlannedFromParts(planGeneratedAt, taskCount) || simple;
}

/** Checks whether a database plan row is planned, including the legacy task fallback. */
export function isPlanRowPlanned(
  row: Pick<PlanRow, 'plan_generated_at'>,
  taskCount: number
): boolean {
  return isPlannedFromParts(row.plan_generated_at, taskCount);
}

/**
 * Checks whether a database plan row can run. Simple makes it runnable but not
 * planned; tasks remain the legacy fallback for planned state.
 */
export function isPlanRowRunnable(
  row: Pick<PlanRow, 'plan_generated_at' | 'simple'>,
  taskCount: number
): boolean {
  return isRunnableFromParts(row.plan_generated_at, taskCount, row.simple === 1);
}

/**
 * Checks if a plan is in 'pending' status.
 * @param plan - The plan to check
 * @returns true if the plan status is 'pending' or not set (defaults to 'pending')
 */
export function isPlanPending(plan: PlanSchema): boolean {
  const status = plan.status || 'pending';
  return status === 'pending';
}

/**
 * Checks if a plan is in 'in_progress' status.
 * @param plan - The plan to check
 * @returns true if the plan status is 'in_progress'
 */
export function isPlanInProgress(plan: PlanSchema): boolean {
  return plan.status === 'in_progress';
}

/**
 * Checks if a plan is in 'done' status.
 * @param plan - The plan to check
 * @returns true if the plan status is 'done'
 */
export function isPlanDone(plan: PlanSchema): boolean {
  return plan.status === 'done';
}

/**
 * Checks if a plan is in 'cancelled' status.
 * @param plan - The plan to check
 * @returns true if the plan status is 'cancelled'
 */
export function isPlanCancelled(plan: PlanSchema): boolean {
  return plan.status === 'cancelled';
}

/**
 * Checks if a plan is in 'deferred' status.
 * @param plan - The plan to check
 * @returns true if the plan status is 'deferred'
 */
export function isPlanDeferred(plan: PlanSchema): boolean {
  return plan.status === 'deferred';
}

/**
 * Checks if a plan is actionable (pending, queued, or in_progress).
 * Actionable plans are those that can have work performed on them.
 * @param plan - The plan to check
 * @returns true if the plan status is pending, queued, or in_progress
 */
export function isPlanActionable(plan: PlanSchema): boolean {
  return isPlanPending(plan) || plan.status === 'queued' || isPlanInProgress(plan);
}

/**
 * Checks if a plan lifecycle is fully complete (either 'done', 'cancelled', or 'deferred').
 * This intentionally does not include 'needs_review', 'review_deferred', or 'reviewed'; use isWorkComplete() when a
 * plan should stop blocking dependents or stop receiving active work.
 * @param plan - The plan to check
 * @returns true if the plan status is 'done', 'cancelled', or 'deferred'
 */
export function isPlanComplete(plan: PlanSchema): boolean {
  const status = plan.status;
  return status === 'done' || status === 'cancelled' || status === 'deferred';
}

/**
 * Checks if implementation work is complete and the plan should no longer block dependents or
 * have active work performed on it. Unlike isPlanComplete(), this includes 'needs_review',
 * 'review_deferred', and 'reviewed'.
 * @param plan - The plan to check
 * @returns true if the plan status is 'done', 'cancelled', 'needs_review', 'review_deferred', or 'reviewed'
 */
export function isWorkComplete(plan: Pick<PlanSchema, 'status'>): boolean {
  return isWorkCompleteStatus(plan.status);
}

/**
 * Status-string variant of isWorkComplete() for DB rows and other raw status sources.
 * @param status - The raw status value to check
 * @returns true if the status is 'done', 'cancelled', 'needs_review', 'review_deferred', or 'reviewed'
 */
export function isWorkCompleteStatus(status: string | null | undefined): boolean {
  return (
    status === 'done' ||
    status === 'cancelled' ||
    status === 'needs_review' ||
    status === 'review_deferred' ||
    status === 'reviewed'
  );
}

/** Any plan-like value with follow-up items (stored in the `tasks` array). */
type FollowUpItemsSource = { tasks?: ReadonlyArray<{ done?: boolean }> };

/**
 * Returns whether the plan has at least one follow-up item that is not done.
 * A plan with no items has no open follow-up items.
 */
export function hasOpenFollowUpItems(plan: FollowUpItemsSource): boolean {
  return (plan.tasks ?? []).some((task) => task.done !== true);
}

/**
 * Returns whether the plan is an epic with no open follow-up items of its own.
 * Such an epic has no implementation work and can be finished directly.
 */
export function isEpicWithoutOpenFollowUpItems(
  plan: FollowUpItemsSource & { epic?: boolean }
): boolean {
  return plan.epic === true && !hasOpenFollowUpItems(plan);
}

/**
 * Statuses representing auto-completed work that should be reopened to
 * 'in_progress' when new unfinished work (a new child dependency, or a newly
 * actionable task) is introduced. Intentionally EXCLUDES the manually-terminal
 * statuses 'cancelled' and 'deferred', which must not be auto-reopened.
 */
export function isReopenableCompletedStatus(status: string | null | undefined): boolean {
  return (
    status === 'done' ||
    status === 'needs_review' ||
    status === 'review_deferred' ||
    status === 'reviewed'
  );
}

/**
 * Gets the status to use when plan work is auto-completed.
 * @param config - Partial config containing the optional auto-complete target
 * @returns The configured completion status, defaulting to 'needs_review'
 */
export function getCompletionStatus(config: {
  planAutocompleteStatus?: 'needs_review' | 'done';
}): PlanStatus {
  return config.planAutocompleteStatus ?? 'needs_review';
}

/**
 * Gets the display name for a plan status.
 * @param status - The status value
 * @returns A human-readable display name for the status
 */
export function getStatusDisplayName(status: PlanStatus | undefined): string {
  switch (status) {
    case 'pending':
      return 'Pending';
    case 'queued':
      return 'Queued';
    case 'in_progress':
      return 'In Progress';
    case 'done':
      return 'Done';
    case 'cancelled':
      return 'Cancelled';
    case 'deferred':
      return 'Deferred';
    case 'needs_attention':
      return 'Needs Attention';
    case 'needs_review':
      return 'Needs Review';
    case 'review_deferred':
      return 'Review deferred';
    case 'reviewed':
      return 'Reviewed';
    default:
      return 'Pending'; // Default for undefined status
  }
}

/**
 * Validates if a string is a valid plan status.
 * @param status - The status string to validate
 * @returns true if the status is valid
 */
export function isValidPlanStatus(status: string): status is PlanStatus {
  const result = statusSchema.safeParse(status);
  return result.success;
}

/**
 * Converts nullable/untrusted status text into a valid plan status.
 * @param status - Status value from persisted records
 * @returns Valid PlanStatus when recognized; otherwise undefined
 */
export function normalizePlanStatus(status: string | null): PlanStatus | undefined {
  if (!status) {
    return undefined;
  }
  return isValidPlanStatus(status) ? status : undefined;
}
