import type { PlanDependencyRow, PlanRow, PlanTagRow, PlanTaskRow } from '../db/plan.js';
import * as diff from 'diff';
import type { SyncOperationEnvelope, SyncOperationPayload } from './types.js';
import type { ApplyOperationOptions, BaseRevisions, ProjectRow } from './apply_types.js';
import { planKey, taskKey } from './entity_keys.js';

export const PLAN_TEXT_COLUMNS = {
  title: 'title',
  goal: 'goal',
  note: 'note',
  details: 'details',
} as const;
export const TASK_TEXT_COLUMNS = {
  title: 'title',
  description: 'description',
} as const;
export const LIST_COLUMNS = {
  issue: 'issue',
  pullRequest: 'pull_request',
  docs: 'docs',
  changedFiles: 'changed_files',
  reviewIssues: 'review_issues',
} as const;

export function canonicalJsonStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).toSorted(([a], [b]) =>
      a.localeCompare(b)
    );
    return `{${entries
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJsonStringify(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function mergeText(current: string, base: string, incoming: string): string | null {
  const merged = mergeTextExact(current, base, incoming);
  if (merged !== null) {
    return merged;
  }
  // Plan file parsers remove trailing whitespace from details, so a base that
  // comes from a materialized file can differ from the stored text only at the
  // end. Such a difference is not a conflict.
  const trimmedCurrent = current.trimEnd();
  const trimmedMerge = mergeTextExact(trimmedCurrent, base.trimEnd(), incoming.trimEnd());
  // Keep no-op patches as no-ops instead of rewriting only the trailing whitespace.
  return trimmedMerge === trimmedCurrent ? current : trimmedMerge;
}

function mergeTextExact(current: string, base: string, incoming: string): string | null {
  // Contract: no-op patches keep the current value, clean patches from base to
  // incoming are applied to current, and failed patch application means conflict.
  // If current already has the incoming text, ignoring trailing whitespace, keep
  // current: the patch could otherwise apply again and duplicate the text. An
  // unchanged current (equal to base) still accepts a whitespace-only change.
  if (base === incoming) {
    return current;
  }
  if (current === base) {
    return incoming;
  }
  if (current.trimEnd() === incoming.trimEnd()) {
    return current;
  }
  const patch = diff.createPatch('field', base, incoming, '', '', { context: 3 });
  const merged = diff.applyPatch(current, patch, { fuzzFactor: 0 });
  return merged === false ? null : merged;
}

export function parseJsonArray(value: string | null): unknown[] {
  if (!value) {
    return [];
  }
  const parsed = JSON.parse(value) as unknown;
  return Array.isArray(parsed) ? parsed : [];
}

export type ApplyOperationToPlan = PlanRow;
export type ApplyOperationToTask = Omit<PlanTaskRow, 'id'> & { id?: number };

export interface ApplyOperationToAdapter {
  readonly project: ProjectRow;
  getPlan(planUuid: string): ApplyOperationToPlan | null;
  getTaskByUuid(taskUuid: string): ApplyOperationToTask | null;
  setPlan(plan: ApplyOperationToPlan): void;
  deletePlan(planUuid: string): void;
  getTasks(planUuid: string): ApplyOperationToTask[];
  setTasks(planUuid: string, tasks: ApplyOperationToTask[]): void;
  getDependencies(planUuid: string): PlanDependencyRow[];
  setDependencies(planUuid: string, dependencies: PlanDependencyRow[]): void;
  getTags(planUuid: string): PlanTagRow[];
  setTags(planUuid: string, tags: PlanTagRow[]): void;
  resolveLocalPlanId(planUuid: string | null | undefined): number | null;
  resolvePlanCreateNumericPlanId(requestedPlanId: number | undefined): number;
  onPlanDeleted(planUuid: string): void;
  onTaskDeleted(taskUuid: string, revision: number): void;
}

export type ApplyOperationToPreconditionCode =
  | 'stale_revision'
  | 'text_merge_failed'
  | 'unknown_entity'
  | 'cycle'
  | 'invalid_operation';

export class ApplyOperationToPreconditionError extends Error {
  constructor(
    message: string,
    readonly code: ApplyOperationToPreconditionCode = 'invalid_operation',
    /** The key of the plan or task that the operation needs, for the code `unknown_entity`. */
    readonly entityKey?: string
  ) {
    super(message);
    this.name = 'ApplyOperationToPreconditionError';
  }
}

export function applyOperationToPrecondition(
  message: string,
  code?: ApplyOperationToPreconditionCode,
  entityKey?: string
): never {
  throw new ApplyOperationToPreconditionError(message, code, entityKey);
}

/**
 * Applies one plan operation to the plan state that the adapter holds. A stale base revision
 * is a conflict only for the operation types in revisionMismatchIsConflict(), and only
 * when the value is not already applied.
 */
export function applyOperationTo(
  adapter: ApplyOperationToAdapter,
  envelope: SyncOperationEnvelope,
  options: ApplyOperationOptions,
  baseRevisions: BaseRevisions
): void {
  const op = envelope.op;
  if ('baseRevision' in op && typeof op.baseRevision === 'number') {
    const currentRevision = getBaselineRevision(adapter, op, baseRevisions);
    if (
      currentRevision !== null &&
      currentRevision !== op.baseRevision &&
      revisionMismatchIsConflict(adapter, op) &&
      !incomingValueAlreadyApplied(adapter, op)
    ) {
      applyOperationToPrecondition(
        `Expected revision ${op.baseRevision}, but the revision is ${currentRevision}`,
        'stale_revision'
      );
    }
  }
  validateAdapterPlanOperation(adapter, envelope);

  switch (op.type) {
    case 'plan.create':
      return applyOperationToPlanCreate(
        adapter,
        envelope as SyncOperationEnvelope & {
          op: Extract<SyncOperationPayload, { type: 'plan.create' }>;
        },
        options
      );
    case 'plan.set_scalar':
      return applyOperationToPlanScalar(
        adapter,
        envelope as SyncOperationEnvelope & {
          op: Extract<SyncOperationPayload, { type: 'plan.set_scalar' }>;
        },
        options
      );
    case 'plan.patch_text':
      return applyOperationToPlanText(
        adapter,
        envelope as SyncOperationEnvelope & {
          op: Extract<SyncOperationPayload, { type: 'plan.patch_text' }>;
        },
        options
      );
    case 'plan.add_task':
      return applyOperationToAddTask(
        adapter,
        envelope as SyncOperationEnvelope & {
          op: Extract<SyncOperationPayload, { type: 'plan.add_task' }>;
        },
        options
      );
    case 'plan.update_task_text':
      return applyOperationToTaskText(
        adapter,
        envelope as SyncOperationEnvelope & {
          op: Extract<SyncOperationPayload, { type: 'plan.update_task_text' }>;
        },
        options
      );
    case 'plan.mark_task_done':
      return applyOperationToMarkTaskDone(
        adapter,
        envelope as SyncOperationEnvelope & {
          op: Extract<SyncOperationPayload, { type: 'plan.mark_task_done' }>;
        },
        options
      );
    case 'plan.remove_task':
      return applyOperationToRemoveTask(
        adapter,
        envelope as SyncOperationEnvelope & {
          op: Extract<SyncOperationPayload, { type: 'plan.remove_task' }>;
        },
        options
      );
    case 'plan.add_dependency':
    case 'plan.remove_dependency':
      return applyOperationToDependency(
        adapter,
        envelope as SyncOperationEnvelope & {
          op: Extract<
            SyncOperationPayload,
            { type: 'plan.add_dependency' | 'plan.remove_dependency' }
          >;
        },
        options
      );
    case 'plan.add_tag':
    case 'plan.remove_tag':
      return applyOperationToTag(
        adapter,
        envelope as SyncOperationEnvelope & {
          op: Extract<SyncOperationPayload, { type: 'plan.add_tag' | 'plan.remove_tag' }>;
        },
        options
      );
    case 'plan.add_list_item':
    case 'plan.remove_list_item':
      return applyOperationToListItem(
        adapter,
        envelope as SyncOperationEnvelope & {
          op: Extract<
            SyncOperationPayload,
            { type: 'plan.add_list_item' | 'plan.remove_list_item' }
          >;
        },
        options
      );
    case 'plan.delete':
      return applyOperationToPlanDelete(
        adapter,
        envelope as SyncOperationEnvelope & {
          op: Extract<SyncOperationPayload, { type: 'plan.delete' }>;
        }
      );
    case 'plan.set_parent':
      return applyOperationToSetParent(
        adapter,
        envelope as SyncOperationEnvelope & {
          op: Extract<SyncOperationPayload, { type: 'plan.set_parent' }>;
        },
        options
      );
    case 'plan.promote_task':
      return applyOperationToPromoteTask(
        adapter,
        envelope as SyncOperationEnvelope & {
          op: Extract<SyncOperationPayload, { type: 'plan.promote_task' }>;
        },
        options
      );
    case 'project_setting.set':
    case 'project_setting.delete':
    case 'project.upsert':
    case 'project.delete':
      throw new Error(
        'applyOperationTo does not handle project/project_setting operations; use the entity-specific apply code instead'
      );
    case 'plan_artifact.attach':
    case 'plan_artifact.soft_delete':
    case 'plan_artifact.restore':
    case 'plan_artifact.hard_delete':
      // src/tim/sync/artifact_operations.ts writes the artifact rows.
      // The plan-state fold has no in-memory plan/task/tag state to update here.
      return;
    default: {
      const exhaustive: never = op;
      return exhaustive;
    }
  }
}

function revisionMismatchIsConflict(
  adapter: ApplyOperationToAdapter,
  op: Extract<SyncOperationPayload, { baseRevision?: number }>
): boolean {
  switch (op.type) {
    case 'plan.set_scalar':
      // Scalars use last-writer-wins ordering. A revision can
      // advance because any other field, list, or task on the plan changed.
      return false;
    case 'plan.patch_text':
    case 'plan.update_task_text':
      // Text operations carry their actual base value. Let mergeText decide
      // whether the concurrent edits overlap instead of rejecting on revision.
      return false;
    case 'plan.set_parent':
      return !parentPrestateMatches(adapter, op);
    case 'plan.remove_task':
    case 'plan.delete':
    case 'plan.promote_task':
      return true;
    default:
      return false;
  }
}

/**
 * The revision that a `baseRevision` must match: the revision before the first operation of the
 * write, or the current revision of a plan or task that the same write created. Returns null for
 * operations without a revision check.
 */
function getBaselineRevision(
  adapter: ApplyOperationToAdapter,
  op: Extract<SyncOperationPayload, { baseRevision?: number }>,
  baseRevisions: BaseRevisions
): number | null {
  switch (op.type) {
    case 'plan.update_task_text':
    case 'plan.remove_task': {
      requireAdapterPlan(adapter, op.planUuid);
      const task = requireAdapterTask(adapter, op.taskUuid, op.planUuid);
      return baseRevisions.tasks.get(op.taskUuid) ?? task.revision;
    }
    case 'plan.promote_task': {
      const plan = requireAdapterPlan(adapter, op.sourcePlanUuid);
      return baseRevisions.plans.get(op.sourcePlanUuid) ?? plan.revision;
    }
    case 'plan.set_scalar':
    case 'plan.patch_text':
    case 'plan.delete':
    case 'plan.set_parent': {
      const plan = requireAdapterPlan(adapter, op.planUuid);
      return baseRevisions.plans.get(op.planUuid) ?? plan.revision;
    }
    default:
      return null;
  }
}

function incomingValueAlreadyApplied(
  adapter: ApplyOperationToAdapter,
  op: Extract<SyncOperationPayload, { baseRevision?: number }>
): boolean {
  switch (op.type) {
    case 'plan.set_scalar': {
      const plan = adapter.getPlan(op.planUuid);
      if (!plan) {
        return false;
      }
      const current = (plan as unknown as Record<string, unknown>)[op.field];
      const incoming = normalizePlanScalarAdapterValue(adapter, op.field, op.value);
      return current === incoming;
    }
    case 'plan.patch_text': {
      const plan = adapter.getPlan(op.planUuid);
      if (!plan) {
        return false;
      }
      const column = PLAN_TEXT_COLUMNS[op.field];
      return (plan[column] ?? '').toString() === op.new;
    }
    case 'plan.update_task_text': {
      const task = adapter.getTasks(op.planUuid).find((item) => item.uuid === op.taskUuid);
      if (!task) {
        return false;
      }
      const column = TASK_TEXT_COLUMNS[op.field];
      return (task[column] ?? '') === op.new;
    }
    case 'plan.set_parent':
      return (adapter.getPlan(op.planUuid)?.parent_uuid ?? null) === (op.newParentUuid ?? null);
    default:
      return false;
  }
}

function parentPrestateMatches(
  adapter: ApplyOperationToAdapter,
  op: Extract<SyncOperationPayload, { type: 'plan.set_parent' }>
): boolean {
  if (!('previousParentUuid' in op)) {
    return false;
  }
  return (adapter.getPlan(op.planUuid)?.parent_uuid ?? null) === (op.previousParentUuid ?? null);
}

function normalizePlanScalarAdapterValue(
  adapter: ApplyOperationToAdapter,
  field: Extract<SyncOperationPayload, { type: 'plan.set_scalar' }>['field'],
  value: Extract<SyncOperationPayload, { type: 'plan.set_scalar' }>['value']
): unknown {
  if (field === 'epic' || field === 'simple' || field === 'tdd' || field === 'temp') {
    if (value === null || value === undefined) {
      return null;
    }
    return value ? 1 : 0;
  }
  if (field === 'discovered_from') {
    return adapter.resolveLocalPlanId(value as string | null);
  }
  if (field === 'base_plan_uuid') {
    return value;
  }
  return value;
}

export function clonePlanWithBump(
  plan: ApplyOperationToPlan,
  patch: Partial<ApplyOperationToPlan>,
  options: ApplyOperationOptions = {}
): ApplyOperationToPlan {
  return {
    ...plan,
    ...patch,
    revision: patch.revision ?? plan.revision + 1,
    updated_at: options.skipUpdatedAt
      ? plan.updated_at
      : (options.sourceUpdatedAt ?? new Date().toISOString()),
  };
}

export function requireAdapterPlan(
  adapter: ApplyOperationToAdapter,
  planUuid: string
): ApplyOperationToPlan {
  const plan = adapter.getPlan(planUuid);
  if (!plan || plan.project_id !== adapter.project.id) {
    applyOperationToPrecondition(`Unknown plan ${planUuid}`, 'unknown_entity', planKey(planUuid));
  }
  return plan;
}

export function requireAdapterTask(
  adapter: ApplyOperationToAdapter,
  taskUuid: string,
  planUuid: string
): ApplyOperationToTask {
  const task = adapter.getTasks(planUuid).find((item) => item.uuid === taskUuid);
  if (!task) {
    applyOperationToPrecondition(`Unknown task ${taskUuid}`, 'unknown_entity', taskKey(taskUuid));
  }
  return task;
}

function validateAdapterPlanOperation(
  adapter: ApplyOperationToAdapter,
  envelope: SyncOperationEnvelope
): void {
  const op = envelope.op;
  switch (op.type) {
    case 'plan.create': {
      if (adapter.getPlan(op.planUuid)) {
        return;
      }
      const taskUuids = new Set<string>();
      for (const task of op.tasks) {
        if (taskUuids.has(task.taskUuid) || adapter.getTaskByUuid(task.taskUuid)) {
          applyOperationToPrecondition('Duplicate task UUIDs in plan.create');
        }
        taskUuids.add(task.taskUuid);
      }
      if (op.parentUuid) {
        requireAdapterPlan(adapter, op.parentUuid);
        validateAdapterParentEdge(adapter, op.parentUuid, op.planUuid);
      }
      if (op.discoveredFrom) {
        requireAdapterPlan(adapter, op.discoveredFrom);
      }
      if (op.basePlanUuid) {
        requireAdapterPlan(adapter, op.basePlanUuid);
      }
      if (op.dependencies.some((dependencyUuid) => dependencyUuid === op.planUuid)) {
        applyOperationToPrecondition('Adding dependency would create a cycle', 'cycle');
      }
      for (const dependencyUuid of new Set(op.dependencies)) {
        requireAdapterPlan(adapter, dependencyUuid);
        if (dependencyReachesAdapter(adapter, dependencyUuid, op.planUuid)) {
          applyOperationToPrecondition('Adding dependency would create a cycle', 'cycle');
        }
        if (
          op.parentUuid &&
          (dependencyUuid === op.parentUuid ||
            dependencyReachesAdapter(adapter, dependencyUuid, op.parentUuid))
        ) {
          applyOperationToPrecondition('Setting parent would create a dependency cycle', 'cycle');
        }
      }
      return;
    }
    case 'plan.set_scalar':
      if (op.field === 'discovered_from' && typeof op.value === 'string') {
        requireAdapterPlan(adapter, op.value);
      }
      if (op.field === 'base_plan_uuid' && typeof op.value === 'string') {
        requireAdapterPlan(adapter, op.value);
      }
      return;
    case 'plan.add_task': {
      requireAdapterPlan(adapter, op.planUuid);
      const existing = adapter.getTaskByUuid(op.taskUuid);
      if (existing) {
        applyOperationToPrecondition(`Duplicate task UUID ${op.taskUuid}`);
      }
      return;
    }
    case 'plan.add_dependency':
      requireAdapterPlan(adapter, op.planUuid);
      requireAdapterPlan(adapter, op.dependsOnPlanUuid);
      if (
        op.planUuid === op.dependsOnPlanUuid ||
        dependencyReachesAdapter(adapter, op.dependsOnPlanUuid, op.planUuid)
      ) {
        applyOperationToPrecondition('Adding dependency would create a cycle', 'cycle');
      }
      return;
    case 'plan.remove_dependency':
      requireAdapterPlan(adapter, op.planUuid);
      requireAdapterPlan(adapter, op.dependsOnPlanUuid);
      return;
    case 'plan.set_parent':
      requireAdapterPlan(adapter, op.planUuid);
      if (op.newParentUuid) {
        requireAdapterPlan(adapter, op.newParentUuid);
        validateAdapterParentEdge(adapter, op.newParentUuid, op.planUuid);
      }
      return;
    case 'plan.promote_task':
      requireAdapterPlan(adapter, op.sourcePlanUuid);
      requireAdapterTask(adapter, op.taskUuid, op.sourcePlanUuid);
      if (adapter.getPlan(op.newPlanUuid)) {
        return;
      }
      if (op.parentUuid) {
        requireAdapterPlan(adapter, op.parentUuid);
        validateAdapterParentEdge(adapter, op.parentUuid, op.newPlanUuid);
      }
      for (const dependencyUuid of new Set(op.dependencies)) {
        requireAdapterPlan(adapter, dependencyUuid);
        if (
          dependencyUuid === op.newPlanUuid ||
          dependencyReachesAdapter(adapter, dependencyUuid, op.newPlanUuid)
        ) {
          applyOperationToPrecondition('Adding dependency would create a cycle', 'cycle');
        }
      }
      return;
    default:
      return;
  }
}

function dependencyReachesAdapter(
  adapter: ApplyOperationToAdapter,
  startPlanUuid: string,
  targetPlanUuid: string
): boolean {
  const visited = new Set<string>();
  const stack = [startPlanUuid];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === targetPlanUuid) {
      return true;
    }
    if (visited.has(current)) {
      continue;
    }
    visited.add(current);
    stack.push(...adapter.getDependencies(current).map((row) => row.depends_on_uuid));
  }
  return false;
}

function parentChainReachesAdapter(
  adapter: ApplyOperationToAdapter,
  startParentUuid: string,
  targetPlanUuid: string
): boolean {
  let current: string | null = startParentUuid;
  const visited = new Set<string>();
  while (current) {
    if (current === targetPlanUuid) {
      return true;
    }
    if (visited.has(current)) {
      return false;
    }
    visited.add(current);
    current = adapter.getPlan(current)?.parent_uuid ?? null;
  }
  return false;
}

function validateAdapterParentEdge(
  adapter: ApplyOperationToAdapter,
  parentUuid: string,
  childUuid: string
): void {
  if (
    parentUuid === childUuid ||
    parentChainReachesAdapter(adapter, parentUuid, childUuid) ||
    dependencyReachesAdapter(adapter, childUuid, parentUuid)
  ) {
    applyOperationToPrecondition('Setting parent would create a cycle', 'cycle');
  }
}

function applyOperationToPlanCreate(
  adapter: ApplyOperationToAdapter,
  envelope: SyncOperationEnvelope & { op: Extract<SyncOperationPayload, { type: 'plan.create' }> },
  options: ApplyOperationOptions
): void {
  const op = envelope.op;
  if (adapter.getPlan(op.planUuid)) {
    return;
  }
  if (op.parentUuid) {
    requireAdapterPlan(adapter, op.parentUuid);
  }
  if (op.discoveredFrom) {
    requireAdapterPlan(adapter, op.discoveredFrom);
  }
  if (op.basePlanUuid) {
    requireAdapterPlan(adapter, op.basePlanUuid);
  }
  for (const dependencyUuid of new Set(op.dependencies)) {
    requireAdapterPlan(adapter, dependencyUuid);
  }
  const plan: ApplyOperationToPlan = {
    uuid: op.planUuid,
    project_id: adapter.project.id,
    plan_id: adapter.resolvePlanCreateNumericPlanId(op.numericPlanId),
    title: op.title,
    goal: op.goal ?? null,
    note: op.note ?? null,
    details: op.details ?? null,
    status: op.status ?? 'pending',
    priority: op.priority ?? null,
    branch: op.branch ?? null,
    simple: typeof op.simple === 'boolean' ? (op.simple ? 1 : 0) : null,
    tdd: typeof op.tdd === 'boolean' ? (op.tdd ? 1 : 0) : null,
    discovered_from: adapter.resolveLocalPlanId(op.discoveredFrom),
    base_plan_uuid: op.basePlanUuid ?? null,
    issue: JSON.stringify(op.issue),
    pull_request: JSON.stringify(op.pullRequest),
    assigned_to: op.assignedTo ?? null,
    base_branch: op.baseBranch ?? null,
    host_id: op.hostId ?? null,
    base_commit: null,
    base_change_id: null,
    temp: typeof op.temp === 'boolean' ? (op.temp ? 1 : 0) : null,
    docs: JSON.stringify(op.docs),
    changed_files: JSON.stringify(op.changedFiles),
    plan_generated_at: op.planGeneratedAt ?? null,
    review_issues: JSON.stringify(op.reviewIssues),
    docs_updated_at: op.docsUpdatedAt ?? null,
    lessons_applied_at: op.lessonsAppliedAt ?? null,
    structural_review_at: op.structuralReviewAt ?? null,
    parent_uuid: op.parentUuid ?? null,
    epic: op.epic ? 1 : 0,
    revision: 1,
    created_at: options.sourceCreatedAt ?? new Date().toISOString(),
    updated_at: options.sourceUpdatedAt ?? new Date().toISOString(),
  };
  adapter.setPlan(plan);
  adapter.setTasks(
    op.planUuid,
    op.tasks.map((task, index) => ({
      uuid: task.taskUuid,
      plan_uuid: op.planUuid,
      task_index: index,
      title: task.title,
      description: task.description,
      done: task.done ? 1 : 0,
      revision: 1,
    }))
  );
  adapter.setTags(
    op.planUuid,
    [...new Set(op.tags)].map((tag) => ({ plan_uuid: op.planUuid, tag }))
  );
  adapter.setDependencies(
    op.planUuid,
    [...new Set(op.dependencies)].map((dependsOnUuid) => ({
      plan_uuid: op.planUuid,
      depends_on_uuid: dependsOnUuid,
    }))
  );
  if (op.parentUuid) {
    const deps = adapter.getDependencies(op.parentUuid);
    if (!deps.some((dep) => dep.depends_on_uuid === op.planUuid)) {
      adapter.setDependencies(op.parentUuid, [
        ...deps,
        { plan_uuid: op.parentUuid, depends_on_uuid: op.planUuid },
      ]);
      const parent = requireAdapterPlan(adapter, op.parentUuid);
      adapter.setPlan(clonePlanWithBump(parent, {}, options));
    }
  }
}

function applyOperationToPlanScalar(
  adapter: ApplyOperationToAdapter,
  envelope: SyncOperationEnvelope & {
    op: Extract<SyncOperationPayload, { type: 'plan.set_scalar' }>;
  },
  options: ApplyOperationOptions
): void {
  const plan = requireAdapterPlan(adapter, envelope.op.planUuid);
  const value = normalizePlanScalarAdapterValue(adapter, envelope.op.field, envelope.op.value);
  if ((plan as unknown as Record<string, unknown>)[envelope.op.field] === value) {
    return;
  }
  adapter.setPlan(clonePlanWithBump(plan, { [envelope.op.field]: value }, options));
}

function applyOperationToPlanText(
  adapter: ApplyOperationToAdapter,
  envelope: SyncOperationEnvelope & {
    op: Extract<SyncOperationPayload, { type: 'plan.patch_text' }>;
  },
  options: ApplyOperationOptions
): void {
  const plan = requireAdapterPlan(adapter, envelope.op.planUuid);
  const column = PLAN_TEXT_COLUMNS[envelope.op.field];
  const current = (plan[column] ?? '').toString();
  const merged = mergeText(current, envelope.op.base, envelope.op.new);
  if (merged === null) {
    applyOperationToPrecondition('text merge failed', 'text_merge_failed');
  }
  if (merged === current) {
    return;
  }
  adapter.setPlan(clonePlanWithBump(plan, { [column]: merged }, options));
}

function applyOperationToAddTask(
  adapter: ApplyOperationToAdapter,
  envelope: SyncOperationEnvelope & {
    op: Extract<SyncOperationPayload, { type: 'plan.add_task' }>;
  },
  options: ApplyOperationOptions
): void {
  const plan = requireAdapterPlan(adapter, envelope.op.planUuid);
  const tasks = adapter.getTasks(envelope.op.planUuid);
  if (tasks.some((task) => task.uuid === envelope.op.taskUuid)) {
    return;
  }
  const index = envelope.op.taskIndex ?? tasks.length;
  const shifted = tasks.map((task) =>
    task.task_index >= index ? { ...task, task_index: task.task_index + 1 } : task
  );
  adapter.setTasks(
    envelope.op.planUuid,
    [
      ...shifted,
      {
        uuid: envelope.op.taskUuid,
        plan_uuid: envelope.op.planUuid,
        task_index: index,
        title: envelope.op.title,
        description: envelope.op.description ?? '',
        done: envelope.op.done ? 1 : 0,
        revision: 1,
      },
    ].toSorted((a, b) => a.task_index - b.task_index)
  );
  adapter.setPlan(clonePlanWithBump(plan, {}, options));
}

function applyOperationToTaskText(
  adapter: ApplyOperationToAdapter,
  envelope: SyncOperationEnvelope & {
    op: Extract<SyncOperationPayload, { type: 'plan.update_task_text' }>;
  },
  options: ApplyOperationOptions
): void {
  const plan = requireAdapterPlan(adapter, envelope.op.planUuid);
  const tasks = adapter.getTasks(envelope.op.planUuid);
  const task = requireAdapterTask(adapter, envelope.op.taskUuid, envelope.op.planUuid);
  const column = TASK_TEXT_COLUMNS[envelope.op.field];
  const current = task[column] ?? '';
  const merged = mergeText(current, envelope.op.base, envelope.op.new);
  if (merged === null) {
    applyOperationToPrecondition('text merge failed', 'text_merge_failed');
  }
  if (merged === current) {
    return;
  }
  adapter.setTasks(
    envelope.op.planUuid,
    tasks.map((item) =>
      item.uuid === envelope.op.taskUuid
        ? { ...item, [column]: merged, revision: item.revision + 1 }
        : item
    )
  );
  adapter.setPlan(clonePlanWithBump(plan, {}, options));
}

function applyOperationToMarkTaskDone(
  adapter: ApplyOperationToAdapter,
  envelope: SyncOperationEnvelope & {
    op: Extract<SyncOperationPayload, { type: 'plan.mark_task_done' }>;
  },
  options: ApplyOperationOptions
): void {
  const plan = requireAdapterPlan(adapter, envelope.op.planUuid);
  const tasks = adapter.getTasks(envelope.op.planUuid);
  const task = requireAdapterTask(adapter, envelope.op.taskUuid, envelope.op.planUuid);
  const done = envelope.op.done ? 1 : 0;
  if (task.done === done) {
    return;
  }
  adapter.setTasks(
    envelope.op.planUuid,
    tasks.map((item) =>
      item.uuid === envelope.op.taskUuid ? { ...item, done, revision: item.revision + 1 } : item
    )
  );
  adapter.setPlan(clonePlanWithBump(plan, {}, options));
}

function applyOperationToRemoveTask(
  adapter: ApplyOperationToAdapter,
  envelope: SyncOperationEnvelope & {
    op: Extract<SyncOperationPayload, { type: 'plan.remove_task' }>;
  },
  options: ApplyOperationOptions
): void {
  const plan = requireAdapterPlan(adapter, envelope.op.planUuid);
  const tasks = adapter.getTasks(envelope.op.planUuid);
  const task = tasks.find((item) => item.uuid === envelope.op.taskUuid);
  if (!task) {
    return;
  }
  adapter.onTaskDeleted(envelope.op.taskUuid, task.revision);
  adapter.setTasks(
    envelope.op.planUuid,
    tasks
      .filter((item) => item.uuid !== envelope.op.taskUuid)
      .map((item) =>
        item.task_index > task.task_index ? { ...item, task_index: item.task_index - 1 } : item
      )
  );
  adapter.setPlan(clonePlanWithBump(plan, {}, options));
}

function applyOperationToDependency(
  adapter: ApplyOperationToAdapter,
  envelope: SyncOperationEnvelope & {
    op: Extract<SyncOperationPayload, { type: 'plan.add_dependency' | 'plan.remove_dependency' }>;
  },
  options: ApplyOperationOptions
): void {
  const plan = requireAdapterPlan(adapter, envelope.op.planUuid);
  requireAdapterPlan(adapter, envelope.op.dependsOnPlanUuid);
  const deps = adapter.getDependencies(envelope.op.planUuid);
  const exists = deps.some((dep) => dep.depends_on_uuid === envelope.op.dependsOnPlanUuid);
  const next =
    envelope.op.type === 'plan.add_dependency'
      ? exists
        ? deps
        : [
            ...deps,
            { plan_uuid: envelope.op.planUuid, depends_on_uuid: envelope.op.dependsOnPlanUuid },
          ]
      : deps.filter((dep) => dep.depends_on_uuid !== envelope.op.dependsOnPlanUuid);
  if (next === deps || next.length === deps.length) {
    return;
  }
  adapter.setDependencies(envelope.op.planUuid, next);
  adapter.setPlan(clonePlanWithBump(plan, {}, options));
}

function applyOperationToTag(
  adapter: ApplyOperationToAdapter,
  envelope: SyncOperationEnvelope & {
    op: Extract<SyncOperationPayload, { type: 'plan.add_tag' | 'plan.remove_tag' }>;
  },
  options: ApplyOperationOptions
): void {
  const plan = requireAdapterPlan(adapter, envelope.op.planUuid);
  const tags = adapter.getTags(envelope.op.planUuid);
  const exists = tags.some((tag) => tag.tag === envelope.op.tag);
  const next =
    envelope.op.type === 'plan.add_tag'
      ? exists
        ? tags
        : [...tags, { plan_uuid: envelope.op.planUuid, tag: envelope.op.tag }]
      : tags.filter((tag) => tag.tag !== envelope.op.tag);
  if (next === tags || next.length === tags.length) {
    return;
  }
  adapter.setTags(envelope.op.planUuid, next);
  adapter.setPlan(clonePlanWithBump(plan, {}, options));
}

function applyOperationToListItem(
  adapter: ApplyOperationToAdapter,
  envelope: SyncOperationEnvelope & {
    op: Extract<SyncOperationPayload, { type: 'plan.add_list_item' | 'plan.remove_list_item' }>;
  },
  options: ApplyOperationOptions
): void {
  const plan = requireAdapterPlan(adapter, envelope.op.planUuid);
  const column = LIST_COLUMNS[envelope.op.list];
  const current = parseJsonArray(plan[column]);
  const valueText = canonicalJsonStringify(envelope.op.value);
  const index = current.findIndex((item) => canonicalJsonStringify(item) === valueText);
  // Primitive (string) list items allow duplicates; object items deduplicate on identity.
  const isPrimitive = typeof envelope.op.value !== 'object' || envelope.op.value === null;
  const next =
    envelope.op.type === 'plan.add_list_item'
      ? isPrimitive || index === -1
        ? [...current, envelope.op.value]
        : current
      : index === -1
        ? current
        : current.filter((_, itemIndex) => itemIndex !== index);
  if (next === current) {
    return;
  }
  adapter.setPlan(
    clonePlanWithBump(plan, { [column]: next.length === 0 ? null : JSON.stringify(next) }, options)
  );
}

function applyOperationToPlanDelete(
  adapter: ApplyOperationToAdapter,
  envelope: SyncOperationEnvelope & { op: Extract<SyncOperationPayload, { type: 'plan.delete' }> }
): void {
  requireAdapterPlan(adapter, envelope.op.planUuid);
  adapter.onPlanDeleted(envelope.op.planUuid);
  adapter.deletePlan(envelope.op.planUuid);
}

function applyOperationToSetParent(
  adapter: ApplyOperationToAdapter,
  envelope: SyncOperationEnvelope & {
    op: Extract<SyncOperationPayload, { type: 'plan.set_parent' }>;
  },
  options: ApplyOperationOptions
): void {
  const plan = requireAdapterPlan(adapter, envelope.op.planUuid);
  if (envelope.op.newParentUuid) {
    requireAdapterPlan(adapter, envelope.op.newParentUuid);
  }
  if (plan.parent_uuid === envelope.op.newParentUuid) {
    return;
  }
  const oldParentUuid = plan.parent_uuid;
  adapter.setPlan(clonePlanWithBump(plan, { parent_uuid: envelope.op.newParentUuid }, options));
  if (oldParentUuid) {
    const oldDeps = adapter.getDependencies(oldParentUuid);
    const nextOldDeps = oldDeps.filter((dep) => dep.depends_on_uuid !== envelope.op.planUuid);
    if (nextOldDeps.length !== oldDeps.length) {
      adapter.setDependencies(oldParentUuid, nextOldDeps);
      const oldParent = requireAdapterPlan(adapter, oldParentUuid);
      adapter.setPlan(clonePlanWithBump(oldParent, {}, options));
    }
  }
  if (envelope.op.newParentUuid) {
    const newDeps = adapter.getDependencies(envelope.op.newParentUuid);
    if (!newDeps.some((dep) => dep.depends_on_uuid === envelope.op.planUuid)) {
      adapter.setDependencies(envelope.op.newParentUuid, [
        ...newDeps,
        { plan_uuid: envelope.op.newParentUuid, depends_on_uuid: envelope.op.planUuid },
      ]);
      const newParent = requireAdapterPlan(adapter, envelope.op.newParentUuid);
      adapter.setPlan(clonePlanWithBump(newParent, {}, options));
    }
  }
}

function applyOperationToPromoteTask(
  adapter: ApplyOperationToAdapter,
  envelope: SyncOperationEnvelope & {
    op: Extract<SyncOperationPayload, { type: 'plan.promote_task' }>;
  },
  options: ApplyOperationOptions
): void {
  const sourcePlan = requireAdapterPlan(adapter, envelope.op.sourcePlanUuid);
  const tasks = adapter.getTasks(envelope.op.sourcePlanUuid);
  requireAdapterTask(adapter, envelope.op.taskUuid, envelope.op.sourcePlanUuid);
  if (adapter.getPlan(envelope.op.newPlanUuid)) {
    return;
  }
  const createEnvelope = {
    ...envelope,
    targetKey: `plan:${envelope.op.newPlanUuid}`,
    op: {
      type: 'plan.create' as const,
      planUuid: envelope.op.newPlanUuid,
      numericPlanId: envelope.op.numericPlanId,
      title: envelope.op.title,
      details: envelope.op.description,
      parentUuid: envelope.op.parentUuid,
      issue: [],
      pullRequest: [],
      docs: [],
      changedFiles: [],
      reviewIssues: [],
      tags: envelope.op.tags,
      dependencies: envelope.op.dependencies,
      tasks: [],
    },
  };
  applyOperationToPlanCreate(adapter, createEnvelope, options);
  adapter.setTasks(
    envelope.op.sourcePlanUuid,
    tasks.map((item) =>
      item.uuid === envelope.op.taskUuid && item.done !== 1
        ? { ...item, done: 1, revision: item.revision + 1 }
        : item
    )
  );
  adapter.setPlan(clonePlanWithBump(sourcePlan, {}, options));
}
