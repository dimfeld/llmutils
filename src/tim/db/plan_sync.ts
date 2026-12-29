import { normalizePlanDetails } from '../plan_details.js';
import { statusSchema, type PlanSchemaInput, type PlanSchema } from '../planSchema.js';

type PlanReferences = {
  references?: Record<string, string>;
};

const VALID_PRIORITIES = new Set(['low', 'medium', 'high', 'urgent', 'maybe']);

function coercePlanStatus(value: unknown): PlanSchema['status'] {
  if (typeof value === 'string') {
    const parsed = statusSchema.safeParse(value);
    if (parsed.success) {
      return parsed.data;
    }
  }
  return 'pending';
}

function coercePlanPriority(value: unknown): 'low' | 'medium' | 'high' | 'urgent' | 'maybe' | null {
  if (typeof value === 'string' && VALID_PRIORITIES.has(value)) {
    return value as 'low' | 'medium' | 'high' | 'urgent' | 'maybe';
  }
  return null;
}

function getPlanReferenceUuid(
  plan: PlanReferences,
  planId: number,
  idToUuid?: Map<number, string>
): string | undefined {
  const refByStringId = plan.references?.[String(planId)];
  if (refByStringId) {
    return refByStringId;
  }

  return idToUuid?.get(planId);
}

export function toPlanUpsertInput(
  plan: PlanSchemaInput,
  idToUuid?: Map<number, string>
): {
  planId: number;
  uuid: string;
  title?: string | null;
  goal?: string | null;
  note?: string | null;
  details?: string | null;
  sourceCreatedAt?: string | null;
  sourceUpdatedAt?: string | null;
  sourceDocsUpdatedAt?: string | null;
  sourceLessonsAppliedAt?: string | null;
  sourceStructuralReviewAt?: string | null;
  status: PlanSchema['status'];
  priority?: 'low' | 'medium' | 'high' | 'urgent' | 'maybe' | null;
  branch?: string | null;
  simple?: boolean | null;
  tdd?: boolean | null;
  discoveredFrom?: number | null;
  discoveredFromUuid?: string | null;
  basePlanUuid?: string | null;
  issue?: string[] | null;
  pullRequest?: string[] | null;
  assignedTo?: string | null;
  baseBranch?: string | null;
  hostId?: string | null;
  baseCommit?: string | null;
  baseChangeId?: string | null;
  temp?: boolean | null;
  docs?: string[] | null;
  changedFiles?: string[] | null;
  planGeneratedAt?: string | null;
  reviewIssues?: PlanSchema['reviewIssues'] | null;
  parentUuid?: string | null;
  epic: boolean;
  tasks: Array<{
    uuid?: string;
    title: string;
    description: string;
    done?: boolean;
  }>;
  dependencyUuids: string[];
  tags: string[];
} {
  const parentUuid =
    typeof plan.parent === 'number'
      ? (getPlanReferenceUuid(plan, plan.parent, idToUuid) ?? null)
      : null;

  const dependencyUuids = [
    ...new Set(
      (plan.dependencies ?? [])
        .map((dependencyPlanId) => getPlanReferenceUuid(plan, dependencyPlanId, idToUuid))
        .filter((dependencyUuid): dependencyUuid is string => typeof dependencyUuid === 'string')
    ),
  ];
  const discoveredFromUuid =
    typeof plan.discoveredFrom === 'number'
      ? (getPlanReferenceUuid(plan, plan.discoveredFrom, idToUuid) ?? null)
      : null;
  const basePlanUuid =
    typeof plan.basePlan === 'number'
      ? (getPlanReferenceUuid(plan, plan.basePlan, idToUuid) ?? null)
      : null;

  return {
    planId: plan.id,
    uuid: plan.uuid!,
    title: plan.title ?? null,
    goal: plan.goal ?? null,
    note: plan.note ?? null,
    details: typeof plan.details === 'string' ? normalizePlanDetails(plan.details) : null,
    sourceCreatedAt: plan.createdAt ?? null,
    sourceUpdatedAt: plan.updatedAt ?? null,
    sourceDocsUpdatedAt: plan.docsUpdatedAt ?? null,
    sourceLessonsAppliedAt: plan.lessonsAppliedAt ?? null,
    sourceStructuralReviewAt: plan.structuralReviewAt ?? null,
    status: coercePlanStatus(plan.status),
    priority: coercePlanPriority(plan.priority),
    branch: plan.branch ?? null,
    simple: typeof plan.simple === 'boolean' ? plan.simple : null,
    tdd: typeof plan.tdd === 'boolean' ? plan.tdd : null,
    discoveredFrom: plan.discoveredFrom ?? null,
    discoveredFromUuid,
    basePlanUuid,
    issue: plan.issue ?? null,
    pullRequest: plan.pullRequest ?? null,
    assignedTo: plan.assignedTo ?? null,
    baseBranch: plan.baseBranch ?? null,
    hostId: plan.hostId ?? null,
    baseCommit: plan.baseCommit ?? null,
    baseChangeId: plan.baseChangeId ?? null,
    temp: typeof plan.temp === 'boolean' ? plan.temp : null,
    docs: plan.docs ?? null,
    changedFiles: plan.changedFiles ?? null,
    planGeneratedAt: plan.planGeneratedAt ?? null,
    reviewIssues: plan.reviewIssues ?? null,
    parentUuid,
    epic: plan.epic === true,
    tasks: (plan.tasks ?? []).map((task) => ({
      uuid: task.uuid,
      title: task.title,
      description: task.description ?? '',
      done: task.done,
    })),
    dependencyUuids,
    tags: plan.tags ?? [],
  };
}

/**
 * Plan sync no longer keeps cached state. Tests still call this between cases, so it stays
 * as a no-op.
 */
export function clearPlanSyncContext(): void {}
