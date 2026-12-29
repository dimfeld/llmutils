import type { Database } from 'bun:sqlite';
import { SQL_NOW_ISO_UTC } from './sql_utils.js';
import type { TimConfig } from '../configSchema.js';
import type { PlanSchema } from '../planSchema.js';
import { getProjectById } from './project.js';
import { getPlanServer } from '../plan_server/mode.js';
import {
  isPlannedFromParts,
  isRunnableFromParts,
  isWorkCompleteStatus,
} from '../plans/plan_state_utils.js';

// Code that changes plan state must route writes through sync/write_router.ts. The engine uses
// writePlanStateInTransaction(), which writes the revisions that it gets. The upsert helpers below
// increase the revisions themselves. They are for tests.

export interface PlanRow {
  uuid: string;
  project_id: number;
  plan_id: number;
  title: string | null;
  goal: string | null;
  note: string | null;
  details: string | null;
  status: PlanSchema['status'];
  priority: 'low' | 'medium' | 'high' | 'urgent' | 'maybe' | null;
  branch: string | null;
  host_id: string | null;
  simple: number | null;
  tdd: number | null;
  discovered_from: number | null;
  issue: string | null;
  pull_request: string | null;
  assigned_to: string | null;
  base_branch: string | null;
  base_commit: string | null;
  base_change_id: string | null;
  temp: number | null;
  docs: string | null;
  changed_files: string | null;
  plan_generated_at: string | null;
  review_issues: string | null;
  docs_updated_at: string | null;
  lessons_applied_at: string | null;
  structural_review_at: string | null;
  parent_uuid: string | null;
  base_plan_uuid: string | null;
  epic: number;
  revision: number;
  created_at: string;
  updated_at: string;
}

export interface PlanTaskRow {
  id: number;
  uuid: string | null;
  plan_uuid: string;
  task_index: number;
  title: string;
  description: string;
  done: number;
  revision: number;
}

export interface PlanDependencyRow {
  plan_uuid: string;
  depends_on_uuid: string;
}

export interface ChildPlanSummaryRow {
  uuid: string;
  planId: number;
  title: string | null;
  status: PlanSchema['status'];
  displayStatus: PlanSchema['status'] | 'ready' | 'blocked' | 'recently_done';
  taskCount: number;
  doneTaskCount: number;
  planned: boolean;
  simple: boolean;
  dependencies: string[];
  basePlanUuid?: string;
  parentUuid?: string;
}

const RECENTLY_DONE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function isRecentlyDone(updatedAt: string, now = Date.now()): boolean {
  const updatedAtMs = Date.parse(updatedAt);
  if (!Number.isFinite(updatedAtMs)) {
    return false;
  }

  return now - updatedAtMs <= RECENTLY_DONE_WINDOW_MS;
}

function computeChildDisplayStatus(
  child: Pick<PlanRow, 'epic' | 'status' | 'updated_at' | 'simple' | 'plan_generated_at'> & {
    taskCount: number;
  },
  dependencyUuids: string[],
  planByUuid: ReadonlyMap<string, Pick<PlanRow, 'status'>>
): ChildPlanSummaryRow['displayStatus'] {
  if (
    !child.epic &&
    (child.status === 'pending' || child.status === 'queued' || child.status === 'in_progress')
  ) {
    const hasUnresolvedDependency = dependencyUuids.some((dependencyUuid) => {
      const dependencyPlan = planByUuid.get(dependencyUuid);
      return dependencyPlan == null || !isWorkCompleteStatus(dependencyPlan.status);
    });

    if (hasUnresolvedDependency) {
      return 'blocked';
    }
  }

  if (child.status === 'done' && isRecentlyDone(child.updated_at)) {
    return 'recently_done';
  }

  if (
    child.status === 'pending' &&
    isRunnableFromParts(child.plan_generated_at, child.taskCount, child.simple === 1)
  ) {
    return 'ready';
  }

  return child.status;
}

export interface PlanTagRow {
  plan_uuid: string;
  tag: string;
}

export interface UpsertPlanInput {
  uuid: string;
  planId: number;
  title?: string | null;
  goal?: string | null;
  note?: string | null;
  details?: string | null;
  sourceCreatedAt?: string | null;
  sourceUpdatedAt?: string | null;
  sourceDocsUpdatedAt?: string | null;
  sourceLessonsAppliedAt?: string | null;
  sourceStructuralReviewAt?: string | null;
  forceOverwrite?: boolean;
  status?: PlanSchema['status'];
  priority?: 'low' | 'medium' | 'high' | 'urgent' | 'maybe' | null;
  branch?: string | null;
  hostId?: string | null;
  simple?: boolean | null;
  tdd?: boolean | null;
  discoveredFrom?: number | null;
  issue?: string[] | null;
  pullRequest?: string[] | null;
  assignedTo?: string | null;
  baseBranch?: string | null;
  baseCommit?: string | null;
  baseChangeId?: string | null;
  temp?: boolean | null;
  docs?: string[] | null;
  changedFiles?: string[] | null;
  planGeneratedAt?: string | null;
  reviewIssues?: PlanSchema['reviewIssues'] | null;
  parentUuid?: string | null;
  basePlanUuid?: string | null;
  epic?: boolean;
  tasks?: Array<{
    uuid?: string;
    title: string;
    description: string;
    done?: boolean;
  }>;
  dependencyUuids?: string[];
  tags?: string[];
}

function parseTimestamp(value: string | null | undefined): number | null {
  if (!value) {
    return null;
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    return null;
  }
  return parsed;
}

function replacePlanTasks(
  db: Database,
  planUuid: string,
  tasks: NonNullable<UpsertPlanInput['tasks']>
): boolean {
  const existingTasks = getPlanTasksByUuid(db, planUuid);
  const existingByUuid = new Map(
    existingTasks
      .filter((task): task is PlanTaskRow & { uuid: string } => typeof task.uuid === 'string')
      .map((task) => [task.uuid, task])
  );

  const normalizedTasks = tasks.map((task, index) => {
    const existing = task.uuid ? existingByUuid.get(task.uuid) : undefined;
    const done = task.done ? 1 : 0;
    const unchanged =
      existing &&
      existing.title === task.title &&
      existing.description === task.description &&
      existing.done === done &&
      existing.task_index === index;

    return {
      uuid: task.uuid ?? crypto.randomUUID(),
      title: task.title,
      description: task.description,
      done,
      revision: existing ? (unchanged ? existing.revision : existing.revision + 1) : 1,
    };
  });

  const changed =
    existingTasks.length !== normalizedTasks.length ||
    normalizedTasks.some((task, index) => {
      const existing = existingTasks[index];
      return (
        !existing ||
        existing.uuid !== task.uuid ||
        existing.task_index !== index ||
        existing.title !== task.title ||
        existing.description !== task.description ||
        existing.done !== task.done ||
        existing.revision !== task.revision
      );
    });

  if (!changed) {
    return false;
  }

  db.prepare('DELETE FROM plan_task WHERE plan_uuid = ?').run(planUuid);

  if (normalizedTasks.length === 0) {
    return true;
  }

  const insertTask = db.prepare(
    `
    INSERT INTO plan_task (
      uuid,
      plan_uuid,
      task_index,
      title,
      description,
      done,
      revision
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `
  );
  normalizedTasks.forEach((task, index) => {
    insertTask.run(
      task.uuid,
      planUuid,
      index,
      task.title,
      task.description,
      task.done,
      task.revision
    );
  });

  return true;
}

function replacePlanDependencies(
  db: Database,
  planUuid: string,
  dependencyUuids: string[]
): boolean {
  const nextDependencyUuids = [...new Set(dependencyUuids)].toSorted();
  const existingDependencyUuids = getPlanDependenciesByUuid(db, planUuid).map(
    (dependency) => dependency.depends_on_uuid
  );
  if (
    existingDependencyUuids.length === nextDependencyUuids.length &&
    existingDependencyUuids.every(
      (dependencyUuid, index) => dependencyUuid === nextDependencyUuids[index]
    )
  ) {
    return false;
  }

  db.prepare('DELETE FROM plan_dependency WHERE plan_uuid = ?').run(planUuid);

  if (nextDependencyUuids.length === 0) {
    return true;
  }

  const insertDependency = db.prepare(
    `
    INSERT INTO plan_dependency (
      plan_uuid,
      depends_on_uuid
    ) VALUES (?, ?)
  `
  );
  for (const dependencyUuid of nextDependencyUuids) {
    insertDependency.run(planUuid, dependencyUuid);
  }

  return true;
}

function replacePlanTags(db: Database, planUuid: string, tags: string[]): boolean {
  const nextTags = [...new Set(tags)].toSorted();
  const existingTags = getPlanTagsByUuid(db, planUuid).map((tag) => tag.tag);
  if (
    existingTags.length === nextTags.length &&
    existingTags.every((tag, index) => tag === nextTags[index])
  ) {
    return false;
  }

  db.prepare('DELETE FROM plan_tag WHERE plan_uuid = ?').run(planUuid);

  if (nextTags.length === 0) {
    return true;
  }

  const insertTag = db.prepare(
    `
    INSERT INTO plan_tag (
      plan_uuid,
      tag
    ) VALUES (?, ?)
  `
  );
  for (const tag of nextTags) {
    insertTag.run(planUuid, tag);
  }

  return true;
}

export interface PlanState {
  plan: PlanRow;
  tasks: Array<Omit<PlanTaskRow, 'id'>>;
  dependencyUuids: string[];
  tags: string[];
}

/** Deletes a plan and the dependencies that other plans have on it. */
export function deletePlanStateInTransaction(db: Database, planUuid: string): void {
  db.prepare('DELETE FROM plan_dependency WHERE plan_uuid = ?1 OR depends_on_uuid = ?1').run(
    planUuid
  );
  db.prepare('DELETE FROM plan_tag WHERE plan_uuid = ?').run(planUuid);
  db.prepare('DELETE FROM plan_task WHERE plan_uuid = ?').run(planUuid);
  db.prepare('DELETE FROM plan WHERE uuid = ?').run(planUuid);
}

/**
 * Writes the complete state of a plan, with the revisions, the created_at, and the updated_at that
 * the state has. A caller that changes only some fields must thus give the stored created_at.
 * An existing plan row is updated and not replaced, because a delete of the row also deletes the
 * artifacts, PR links, and plan reviews that refer to it.
 */
export function writePlanStateInTransaction(db: Database, state: PlanState): void {
  const { plan } = state;
  db.prepare(
    `
      INSERT INTO plan (
        uuid, project_id, plan_id, title, goal, note, details, status, priority,
        branch, host_id, simple, tdd, discovered_from, issue, pull_request, assigned_to,
        base_branch, base_commit, base_change_id, temp, docs, changed_files,
        plan_generated_at, review_issues, docs_updated_at, lessons_applied_at,
        structural_review_at,
        parent_uuid, base_plan_uuid, epic, revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(uuid) DO UPDATE SET
        project_id = excluded.project_id,
        plan_id = excluded.plan_id,
        title = excluded.title,
        goal = excluded.goal,
        note = excluded.note,
        details = excluded.details,
        status = excluded.status,
        priority = excluded.priority,
        branch = excluded.branch,
        host_id = excluded.host_id,
        simple = excluded.simple,
        tdd = excluded.tdd,
        discovered_from = excluded.discovered_from,
        issue = excluded.issue,
        pull_request = excluded.pull_request,
        assigned_to = excluded.assigned_to,
        base_branch = excluded.base_branch,
        base_commit = excluded.base_commit,
        base_change_id = excluded.base_change_id,
        temp = excluded.temp,
        docs = excluded.docs,
        changed_files = excluded.changed_files,
        plan_generated_at = excluded.plan_generated_at,
        review_issues = excluded.review_issues,
        docs_updated_at = excluded.docs_updated_at,
        lessons_applied_at = excluded.lessons_applied_at,
        structural_review_at = excluded.structural_review_at,
        parent_uuid = excluded.parent_uuid,
        base_plan_uuid = excluded.base_plan_uuid,
        epic = excluded.epic,
        revision = excluded.revision,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at
    `
  ).run(
    plan.uuid,
    plan.project_id,
    plan.plan_id,
    plan.title,
    plan.goal,
    plan.note,
    plan.details,
    plan.status,
    plan.priority,
    plan.branch,
    plan.host_id,
    plan.simple,
    plan.tdd,
    plan.discovered_from,
    plan.issue,
    plan.pull_request,
    plan.assigned_to,
    plan.base_branch,
    plan.base_commit,
    plan.base_change_id,
    plan.temp,
    plan.docs,
    plan.changed_files,
    plan.plan_generated_at,
    plan.review_issues,
    plan.docs_updated_at,
    plan.lessons_applied_at,
    plan.structural_review_at,
    plan.parent_uuid,
    plan.base_plan_uuid,
    plan.epic,
    plan.revision,
    plan.created_at,
    plan.updated_at
  );

  writePlanTasks(db, plan.uuid, state.tasks);
  replacePlanDependencies(db, plan.uuid, state.dependencyUuids);
  replacePlanTags(db, plan.uuid, state.tags);
}

function writePlanTasks(db: Database, planUuid: string, tasks: PlanState['tasks']): void {
  const taskUuids = new Set(tasks.map((task) => task.uuid));
  const deleteTask = db.prepare('DELETE FROM plan_task WHERE id = ?');
  for (const existing of getPlanTasksByUuid(db, planUuid)) {
    if (!taskUuids.has(existing.uuid)) {
      deleteTask.run(existing.id);
    }
  }
  // (plan_uuid, task_index) is unique, so move the old indexes out of the way first.
  db.prepare('UPDATE plan_task SET task_index = -task_index - 1 WHERE plan_uuid = ?').run(planUuid);
  const update = db.prepare(
    `UPDATE plan_task SET task_index = ?, title = ?, description = ?, done = ?, revision = ?
     WHERE uuid = ? AND plan_uuid = ?`
  );
  const insert = db.prepare(
    `INSERT INTO plan_task (task_index, title, description, done, revision, uuid, plan_uuid)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  for (const task of tasks) {
    if (!task.uuid) {
      throw new Error(`A task of plan ${planUuid} has no UUID`);
    }
    const values = [
      task.task_index,
      task.title,
      task.description,
      task.done,
      task.revision,
      task.uuid,
      planUuid,
    ];
    if (update.run(...values).changes === 0) {
      insert.run(...values);
    }
  }
}

type PlanWriteValues = {
  project_id: number;
  plan_id: number;
  title: string | null;
  goal: string | null;
  note: string | null;
  details: string | null;
  status: PlanSchema['status'];
  priority: 'low' | 'medium' | 'high' | 'urgent' | 'maybe' | null;
  branch: string | null;
  host_id: string | null;
  simple: number | null;
  tdd: number | null;
  discovered_from: number | null;
  issue: string | null;
  pull_request: string | null;
  assigned_to: string | null;
  base_branch: string | null;
  base_commit: string | null;
  base_change_id: string | null;
  temp: number | null;
  docs: string | null;
  changed_files: string | null;
  plan_generated_at: string | null;
  review_issues: string | null;
  docs_updated_at: string | null;
  lessons_applied_at: string | null;
  structural_review_at: string | null;
  parent_uuid: string | null;
  base_plan_uuid: string | null;
  epic: number;
};

function planWriteValues(projectId: number, input: UpsertPlanInput): PlanWriteValues {
  return {
    project_id: projectId,
    plan_id: input.planId,
    title: input.title ?? null,
    goal: input.goal ?? null,
    note: input.note ?? null,
    details: input.details ?? null,
    status: input.status ?? 'pending',
    priority: input.priority ?? null,
    branch: input.branch ?? null,
    host_id: input.hostId ?? null,
    simple: typeof input.simple === 'boolean' ? (input.simple ? 1 : 0) : null,
    tdd: typeof input.tdd === 'boolean' ? (input.tdd ? 1 : 0) : null,
    discovered_from: input.discoveredFrom ?? null,
    issue: input.issue ? JSON.stringify(input.issue) : null,
    pull_request: input.pullRequest ? JSON.stringify(input.pullRequest) : null,
    assigned_to: input.assignedTo ?? null,
    base_branch: input.baseBranch ?? null,
    base_commit: input.baseCommit ?? null,
    base_change_id: input.baseChangeId ?? null,
    temp: typeof input.temp === 'boolean' ? (input.temp ? 1 : 0) : null,
    docs: input.docs ? JSON.stringify(input.docs) : null,
    changed_files: input.changedFiles ? JSON.stringify(input.changedFiles) : null,
    plan_generated_at: input.planGeneratedAt ?? null,
    review_issues: input.reviewIssues ? JSON.stringify(input.reviewIssues) : null,
    docs_updated_at: input.sourceDocsUpdatedAt ?? null,
    lessons_applied_at: input.sourceLessonsAppliedAt ?? null,
    structural_review_at: input.sourceStructuralReviewAt ?? null,
    parent_uuid: input.parentUuid ?? null,
    base_plan_uuid: input.basePlanUuid ?? null,
    epic: input.epic ? 1 : 0,
  };
}

function planRowMatches(existing: PlanRow, values: PlanWriteValues): boolean {
  return (Object.keys(values) as Array<keyof PlanWriteValues>).every(
    (key) => existing[key] === values[key]
  );
}

/** Increases the revision of the plan and of each task that changes. */
export function upsertPlanInTransaction(
  db: Database,
  projectId: number,
  input: UpsertPlanInput
): PlanRow {
  const existing = getPlanByUuid(db, input.uuid);
  const incomingTimestamp = parseTimestamp(input.sourceUpdatedAt);
  const effectiveUpdatedAt = incomingTimestamp === null ? null : (input.sourceUpdatedAt ?? null);
  const incomingCreatedAt = parseTimestamp(input.sourceCreatedAt);
  const effectiveCreatedAt = incomingCreatedAt === null ? null : (input.sourceCreatedAt ?? null);
  if (existing && input.forceOverwrite !== true) {
    const existingTimestamp = parseTimestamp(existing.updated_at);
    if (
      incomingTimestamp !== null &&
      existingTimestamp !== null &&
      incomingTimestamp < existingTimestamp
    ) {
      return existing;
    }
  }

  const values = planWriteValues(projectId, input);
  let planRowChanged = false;

  if (!existing) {
    db.prepare(
      `
      INSERT INTO plan (
        uuid,
        project_id,
        plan_id,
        title,
        goal,
        note,
        details,
        status,
        priority,
        branch,
        host_id,
        simple,
        tdd,
        discovered_from,
        issue,
        pull_request,
        assigned_to,
        base_branch,
        base_commit,
        base_change_id,
        temp,
        docs,
        changed_files,
        plan_generated_at,
        review_issues,
        docs_updated_at,
        lessons_applied_at,
        structural_review_at,
        parent_uuid,
        base_plan_uuid,
        epic,
        revision,
        created_at,
        updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        COALESCE(?, ${SQL_NOW_ISO_UTC}), COALESCE(?, ${SQL_NOW_ISO_UTC})
      )
    `
    ).run(
      input.uuid,
      values.project_id,
      values.plan_id,
      values.title,
      values.goal,
      values.note,
      values.details,
      values.status,
      values.priority,
      values.branch,
      values.host_id,
      values.simple,
      values.tdd,
      values.discovered_from,
      values.issue,
      values.pull_request,
      values.assigned_to,
      values.base_branch,
      values.base_commit,
      values.base_change_id,
      values.temp,
      values.docs,
      values.changed_files,
      values.plan_generated_at,
      values.review_issues,
      values.docs_updated_at,
      values.lessons_applied_at,
      values.structural_review_at,
      values.parent_uuid,
      values.base_plan_uuid,
      values.epic,
      1,
      effectiveCreatedAt,
      effectiveUpdatedAt
    );
  } else if (!planRowMatches(existing, values)) {
    planRowChanged = true;
    db.prepare(
      `
      UPDATE plan SET
        project_id = ?,
        plan_id = ?,
        title = ?,
        goal = ?,
        note = ?,
        details = ?,
        status = ?,
        priority = ?,
        branch = ?,
        host_id = ?,
        simple = ?,
        tdd = ?,
        discovered_from = ?,
        issue = ?,
        pull_request = ?,
        assigned_to = ?,
        base_branch = ?,
        base_commit = ?,
        base_change_id = ?,
        temp = ?,
        docs = ?,
        changed_files = ?,
        plan_generated_at = ?,
        review_issues = ?,
        docs_updated_at = ?,
        lessons_applied_at = ?,
        structural_review_at = ?,
        parent_uuid = ?,
        base_plan_uuid = ?,
        epic = ?,
        revision = ?,
        updated_at = COALESCE(?, ${SQL_NOW_ISO_UTC})
      WHERE uuid = ?
    `
    ).run(
      values.project_id,
      values.plan_id,
      values.title,
      values.goal,
      values.note,
      values.details,
      values.status,
      values.priority,
      values.branch,
      values.host_id,
      values.simple,
      values.tdd,
      values.discovered_from,
      values.issue,
      values.pull_request,
      values.assigned_to,
      values.base_branch,
      values.base_commit,
      values.base_change_id,
      values.temp,
      values.docs,
      values.changed_files,
      values.plan_generated_at,
      values.review_issues,
      values.docs_updated_at,
      values.lessons_applied_at,
      values.structural_review_at,
      values.parent_uuid,
      values.base_plan_uuid,
      values.epic,
      existing.revision + 1,
      effectiveUpdatedAt,
      input.uuid
    );
  }

  const tasksChanged = replacePlanTasks(db, input.uuid, input.tasks ?? []);
  const dependenciesChanged = replacePlanDependencies(db, input.uuid, input.dependencyUuids ?? []);
  const tagsChanged = replacePlanTags(db, input.uuid, input.tags ?? []);

  if (existing && !planRowChanged && (tasksChanged || dependenciesChanged || tagsChanged)) {
    increasePlanRevision(db, input.uuid);
  }

  const row = getPlanByUuid(db, input.uuid);
  if (!row) {
    throw new Error(`Failed to upsert plan ${input.uuid}`);
  }

  return row;
}

/**
 * Writes plan rows directly, without an operation. Code that changes plan state must use
 * sync/write_router.ts.
 */
export function nonSyncedUpsertPlan(
  db: Database,
  projectId: number,
  input: UpsertPlanInput
): PlanRow {
  return db.transaction(() => upsertPlanInTransaction(db, projectId, input)).immediate();
}

/**
 * Writes task rows directly, without an operation. Code that changes plan state must use
 * sync/write_router.ts.
 */
export function upsertPlanTasks(
  db: Database,
  planUuid: string,
  tasks: NonNullable<UpsertPlanInput['tasks']>
): void {
  db.transaction((): void => {
    if (replacePlanTasks(db, planUuid, tasks)) {
      increasePlanRevision(db, planUuid);
    }
  }).immediate();
}

/**
 * Writes dependency rows directly, without an operation. Code that changes plan state must use
 * sync/write_router.ts.
 */
export function upsertPlanDependencies(
  db: Database,
  planUuid: string,
  dependencyUuids: string[]
): void {
  db.transaction((): void => {
    if (replacePlanDependencies(db, planUuid, dependencyUuids)) {
      increasePlanRevision(db, planUuid);
    }
  }).immediate();
}

function increasePlanRevision(db: Database, planUuid: string): void {
  db.prepare(
    `UPDATE plan SET revision = revision + 1, updated_at = ${SQL_NOW_ISO_UTC} WHERE uuid = ?`
  ).run(planUuid);
}

/** Parse a plan's stored `issue` column (a JSON array of issue URLs). */
export function parsePlanIssueUrls(value: string | null | undefined): string[] {
  if (!value) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const urls = parsed
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean);
    return [...new Set(urls)];
  } catch {
    return [];
  }
}

/**
 * The issue URLs that apply to a plan: the plan's own issues, or the parent plan's issues when
 * the plan has none.
 */
export function resolvePlanIssueUrls(
  planIssue: string | null | undefined,
  parentIssue: string | null | undefined
): string[] {
  const own = parsePlanIssueUrls(planIssue);
  return own.length > 0 ? own : parsePlanIssueUrls(parentIssue);
}

export function getPlanByUuid(db: Database, uuid: string): PlanRow | null {
  return (db.prepare('SELECT * FROM plan WHERE uuid = ?').get(uuid) as PlanRow | null) ?? null;
}

export function getPlansByProject(db: Database, projectId: number): PlanRow[] {
  return db
    .prepare('SELECT * FROM plan WHERE project_id = ? ORDER BY plan_id, uuid')
    .all(projectId) as PlanRow[];
}

export function getPlansByParentUuid(
  db: Database,
  projectId: number,
  parentUuid: string
): PlanRow[] {
  return db
    .prepare('SELECT * FROM plan WHERE project_id = ? AND parent_uuid = ? ORDER BY plan_id, uuid')
    .all(projectId, parentUuid) as PlanRow[];
}

export function getChildPlansForEpic(db: Database, epicUuid: string): ChildPlanSummaryRow[] {
  const rows = db
    .prepare(
      `
      SELECT
        p.uuid,
        p.plan_id AS planId,
        p.title,
        p.status,
        p.epic,
        p.simple,
        p.plan_generated_at,
        p.updated_at,
        p.base_plan_uuid AS basePlanUuid,
        p.parent_uuid AS parentUuid,
        COUNT(pt.id) AS taskCount,
        COALESCE(SUM(CASE WHEN pt.done = 1 THEN 1 ELSE 0 END), 0) AS doneTaskCount
      FROM plan p
      LEFT JOIN plan_task pt ON pt.plan_uuid = p.uuid
      WHERE p.parent_uuid = ?
      GROUP BY p.uuid
      ORDER BY p.plan_id, p.uuid
    `
    )
    .all(epicUuid) as Array<
    Omit<
      ChildPlanSummaryRow,
      'dependencies' | 'basePlanUuid' | 'displayStatus' | 'simple' | 'planned'
    > & {
      epic: number;
      simple: number | null;
      plan_generated_at: string | null;
      updated_at: string;
      basePlanUuid: string | null;
      parentUuid: string | null;
    }
  >;

  if (rows.length === 0) {
    return [];
  }

  const dependenciesByPlanUuid = new Map<string, string[]>();
  const dependencyRows = db
    .prepare(
      `
      SELECT pd.plan_uuid, pd.depends_on_uuid
      FROM plan_dependency pd
      INNER JOIN plan p ON p.uuid = pd.plan_uuid
      WHERE p.parent_uuid = ?
      ORDER BY pd.plan_uuid, pd.depends_on_uuid
    `
    )
    .all(epicUuid) as PlanDependencyRow[];

  for (const dependency of dependencyRows) {
    const dependencies = dependenciesByPlanUuid.get(dependency.plan_uuid) ?? [];
    dependencies.push(dependency.depends_on_uuid);
    dependenciesByPlanUuid.set(dependency.plan_uuid, dependencies);
  }

  const planByUuid = new Map<string, Pick<PlanRow, 'status'>>();
  for (const row of rows) {
    planByUuid.set(row.uuid, { status: row.status });
  }

  const missingDependencyUuids = [
    ...new Set(
      [
        ...dependencyRows.map((dependency) => dependency.depends_on_uuid),
        ...rows.map((row) => row.basePlanUuid).filter((basePlanUuid) => basePlanUuid != null),
      ]
        .filter((dependencyUuid) => dependencyUuid != null)
        .filter((dependencyUuid) => !planByUuid.has(dependencyUuid))
    ),
  ];

  if (missingDependencyUuids.length > 0) {
    const placeholders = missingDependencyUuids.map(() => '?').join(', ');
    const dependencyPlans = db
      .prepare(`SELECT * FROM plan WHERE uuid IN (${placeholders})`)
      .all(...missingDependencyUuids) as PlanRow[];
    for (const dependencyPlan of dependencyPlans) {
      planByUuid.set(dependencyPlan.uuid, dependencyPlan);
    }
  }

  return rows.map((row) => {
    const dependencies = dependenciesByPlanUuid.get(row.uuid) ?? [];
    const displayStatusDependencyUuids =
      row.basePlanUuid == null ? dependencies : [...dependencies, row.basePlanUuid];
    return {
      uuid: row.uuid,
      planId: row.planId,
      title: row.title,
      status: row.status,
      displayStatus: computeChildDisplayStatus(row, displayStatusDependencyUuids, planByUuid),
      taskCount: row.taskCount,
      doneTaskCount: row.doneTaskCount,
      planned: isPlannedFromParts(row.plan_generated_at, row.taskCount),
      simple: row.simple === 1,
      dependencies,
      basePlanUuid: row.basePlanUuid ?? undefined,
      parentUuid: row.parentUuid ?? undefined,
    };
  });
}

async function setSyncedPlanScalar(
  db: Database,
  config: TimConfig,
  planUuid: string,
  field: 'branch' | 'base_branch' | 'base_plan_uuid',
  value: string | null
): Promise<void> {
  const plan = getPlanByUuid(db, planUuid);
  if (!plan) {
    return;
  }
  const project = getProjectById(db, plan.project_id);
  if (!project) {
    return;
  }
  const { writePlanSetScalar } = await import('../sync/write_router.js');
  await writePlanSetScalar(db, config, project.uuid, {
    planUuid,
    field,
    value,
    baseRevision: plan.revision,
  });
}

export async function setPlanBranch(
  db: Database,
  config: TimConfig,
  planUuid: string,
  branch: string
): Promise<void> {
  await setSyncedPlanScalar(db, config, planUuid, 'branch', branch);
}

export async function setPlanBasePlan(
  db: Database,
  config: TimConfig,
  planUuid: string,
  basePlanUuid: string | null
): Promise<void> {
  await setSyncedPlanScalar(db, config, planUuid, 'base_plan_uuid', basePlanUuid);
}

export type PlanBaseTrackingUpdate = {
  baseBranch?: string | null;
  baseCommit?: string | null;
  baseChangeId?: string | null;
};

export async function setPlanBaseTracking(
  db: Database,
  config: TimConfig,
  planUuid: string,
  update: PlanBaseTrackingUpdate
): Promise<void> {
  await setPlanBaseTrackingInternal(db, config, planUuid, update);
}

async function setPlanBaseTrackingInternal(
  db: Database,
  config: TimConfig,
  planUuid: string,
  update: PlanBaseTrackingUpdate
): Promise<void> {
  // baseCommit and baseChangeId are intentionally local-only machine tracking fields.
  // Apply them first so that if the baseBranch write fails afterward,
  // the local-only columns are still in a consistent state with each other.
  // branch/baseBranch are plan fields that operations carry, so they go through the write router.
  const updates: string[] = [];
  const values: Array<string | null> = [];

  if (update.baseCommit !== undefined) {
    updates.push('base_commit = ?');
    values.push(update.baseCommit ?? null);
  }
  if (update.baseChangeId !== undefined) {
    updates.push('base_change_id = ?');
    values.push(update.baseChangeId ?? null);
  }

  if (updates.length > 0) {
    db.prepare(`UPDATE plan SET ${updates.join(', ')} WHERE uuid = ?`).run(...values, planUuid);
  }

  if (update.baseBranch !== undefined) {
    await setSyncedPlanScalar(db, config, planUuid, 'base_branch', update.baseBranch ?? null);
  }
}

export async function clearPlanBaseTracking(
  db: Database,
  config: TimConfig,
  planUuid: string
): Promise<void> {
  // baseCommit/baseChangeId are local-only; apply them first so a sync-routing
  // failure on the baseBranch clear leaves the local-only columns consistent.
  db.prepare(
    `UPDATE plan
     SET base_commit = NULL,
         base_change_id = NULL
     WHERE uuid = ?`
  ).run(planUuid);
  await setSyncedPlanScalar(db, config, planUuid, 'base_branch', null);
}

/**
 * Writes the machine-local base commit and change ID of a plan file or a plan write. On a remote
 * host, `updated_at` belongs to the server, so the options have no effect there.
 */
export function updatePlanBaseTrackingLocalOnly(
  db: Database,
  planUuid: string,
  baseCommit: string | null,
  baseChangeId: string | null,
  options: { skipUpdatedAt?: boolean; sourceUpdatedAt?: string | null } = {}
): void {
  const keepUpdatedAt = options.skipUpdatedAt === true || getPlanServer(db) !== null;
  // Direct SQL: the base commit and change ID are machine-local, and no operation carries them.
  db.prepare(
    `UPDATE plan
     SET base_commit = ?,
         base_change_id = ?,
         updated_at = CASE WHEN ? THEN updated_at ELSE COALESCE(?, ${SQL_NOW_ISO_UTC}) END
     WHERE uuid = ?`
  ).run(baseCommit, baseChangeId, keepUpdatedAt ? 1 : 0, options.sourceUpdatedAt ?? null, planUuid);
}

export function getPlanByPlanId(db: Database, projectId: number, planId: number): PlanRow | null {
  const rows = db
    .prepare('SELECT * FROM plan WHERE project_id = ? AND plan_id = ? ORDER BY uuid')
    .all(projectId, planId) as PlanRow[];

  if (rows.length > 1) {
    throw new Error(`Multiple plans found for project ${projectId} with plan ID ${planId}`);
  }

  return rows[0] ?? null;
}

export function getPlanTasksByUuid(db: Database, planUuid: string): PlanTaskRow[] {
  return db
    .prepare('SELECT * FROM plan_task WHERE plan_uuid = ? ORDER BY task_index, id')
    .all(planUuid) as PlanTaskRow[];
}

export function getPlanTasksByProject(db: Database, projectId: number): PlanTaskRow[] {
  return db
    .prepare(
      `
      SELECT pt.*
      FROM plan_task pt
      INNER JOIN plan p ON p.uuid = pt.plan_uuid
      WHERE p.project_id = ?
      ORDER BY pt.plan_uuid, pt.task_index, pt.id
    `
    )
    .all(projectId) as PlanTaskRow[];
}

export function getPlanDependenciesByProject(db: Database, projectId: number): PlanDependencyRow[] {
  return db
    .prepare(
      `
      SELECT pd.plan_uuid, pd.depends_on_uuid
      FROM plan_dependency pd
      INNER JOIN plan p ON p.uuid = pd.plan_uuid
      WHERE p.project_id = ?
      ORDER BY pd.plan_uuid, pd.depends_on_uuid
    `
    )
    .all(projectId) as PlanDependencyRow[];
}

export function getPlanDependenciesByUuid(db: Database, planUuid: string): PlanDependencyRow[] {
  return db
    .prepare(
      `
      SELECT plan_uuid, depends_on_uuid
      FROM plan_dependency
      WHERE plan_uuid = ?
      ORDER BY depends_on_uuid
    `
    )
    .all(planUuid) as PlanDependencyRow[];
}

export function getPlanTagsByUuid(db: Database, planUuid: string): PlanTagRow[] {
  return db
    .prepare('SELECT * FROM plan_tag WHERE plan_uuid = ? ORDER BY tag')
    .all(planUuid) as PlanTagRow[];
}

export function getPlanTagsByProject(db: Database, projectId: number): PlanTagRow[] {
  return db
    .prepare(
      `
      SELECT pt.*
      FROM plan_tag pt
      INNER JOIN plan p ON p.uuid = pt.plan_uuid
      WHERE p.project_id = ?
      ORDER BY pt.plan_uuid, pt.tag
    `
    )
    .all(projectId) as PlanTagRow[];
}

/**
 * Deletes a plan directly, without an operation. Code that changes plan state must use
 * sync/write_router.ts.
 */
export function deletePlan(db: Database, uuid: string): boolean {
  return db.prepare('DELETE FROM plan WHERE uuid = ?').run(uuid).changes > 0;
}

export function getPlansNotInSet(db: Database, projectId: number, uuids: Set<string>): PlanRow[] {
  const uuidList = [...uuids];
  if (uuidList.length === 0) {
    return getPlansByProject(db, projectId);
  }

  // Avoid SQLITE_MAX_VARIABLE_NUMBER limits for large UUID sets.
  db.run('CREATE TEMP TABLE IF NOT EXISTS _prune_keep_uuids (uuid TEXT PRIMARY KEY)');
  try {
    db.run('DELETE FROM _prune_keep_uuids');

    const insertStmt = db.prepare('INSERT OR IGNORE INTO _prune_keep_uuids (uuid) VALUES (?)');
    for (const uuid of uuidList) {
      insertStmt.run(uuid);
    }

    return db
      .prepare(
        `
        SELECT p.*
        FROM plan p
        WHERE p.project_id = ?
          AND p.uuid NOT IN (SELECT uuid FROM _prune_keep_uuids)
        ORDER BY p.plan_id, p.uuid
      `
      )
      .all(projectId) as PlanRow[];
  } finally {
    db.run('DROP TABLE IF EXISTS _prune_keep_uuids');
  }
}
