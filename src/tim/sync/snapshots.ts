import type { Database } from 'bun:sqlite';
import * as z from 'zod/v4';
import {
  getPlanByUuid,
  getPlanDependenciesByUuid,
  getPlanTagsByUuid,
  getPlanTasksByUuid,
  deletePlanStateInTransaction,
  writePlanStateInTransaction,
  type PlanRow,
} from '../db/plan.js';
import { getProjectByUuid } from '../db/project.js';
import { planTimestampSchema } from '../planSchema.js';
import {
  deleteProjectSetting,
  getProjectSettingWithMetadata,
  setProjectSetting,
} from '../db/project_settings.js';
import { hasSyncTombstone, recordSyncTombstone } from './tombstones.js';
import { planKey, projectKey, taskKey } from './entity_keys.js';
import { deleteProjectStateInTransaction } from './project_delete.js';
import { upsertSyncedProject } from './apply_operation.js';
import {
  listArtifactSnapshotsForPlan,
  listArtifactTombstonesForPlan,
  replaceArtifactsForPlanSnapshot,
  type ArtifactSnapshotRow,
  type ArtifactTombstoneSnapshotRow,
} from './artifact_operations.js';

export interface PlanSnapshot {
  type: 'plan';
  projectUuid: string;
  plan: {
    uuid: string;
    planId: number;
    title: string | null;
    goal: string | null;
    note: string | null;
    details: string | null;
    status: PlanRow['status'];
    priority: PlanRow['priority'];
    branch: string | null;
    simple: boolean | null;
    tdd: boolean | null;
    discoveredFrom: string | null;
    basePlanUuid?: string | null;
    issue: string[] | null;
    pullRequest: string[] | null;
    assignedTo: string | null;
    baseBranch: string | null;
    temp: boolean | null;
    docs: string[] | null;
    changedFiles: string[] | null;
    planGeneratedAt: string | null;
    structuralReviewAt?: string | null;
    reviewIssues: unknown[] | null;
    parentUuid: string | null;
    epic: boolean;
    revision: number;
    tasks: Array<{
      uuid: string;
      title: string;
      description: string;
      done: boolean;
      revision: number;
    }>;
    dependencyUuids: string[];
    tags: string[];
    artifacts?: ArtifactSnapshotRow[];
    artifactTombstones?: ArtifactTombstoneSnapshotRow[];
  };
}

export interface ProjectSnapshot {
  type: 'project';
  project: {
    uuid: string;
    repositoryId: string;
    remoteUrl: string | null;
    remoteLabel: string | null;
    highestPlanId: number;
    name?: string | null;
    description?: string | null;
    kind?: 'repository' | 'directory';
    origin?: 'created' | 'discovered';
    archivedAt?: string | null;
  };
}

export interface DeletedPlanSnapshot {
  type: 'plan_deleted';
  projectUuid: string;
  planUuid: string;
  deletedAt: string;
}

export interface DeletedProjectSnapshot {
  type: 'project_deleted';
  projectUuid: string;
  deletedAt: string;
}

export type NeverExistedSnapshot =
  | {
      type: 'never_existed';
      entityKey: string;
      targetType: 'plan';
      planUuid: string;
    }
  | {
      type: 'never_existed';
      entityKey: string;
      targetType: 'task';
      taskUuid: string;
    };

export type ProjectSettingSnapshot =
  | {
      type: 'project_setting';
      projectUuid: string;
      setting: string;
      deleted: true;
    }
  | {
      type: 'project_setting';
      projectUuid: string;
      setting: string;
      deleted?: false;
      value: unknown;
      revision: number;
      updatedAt?: string | null;
      updatedByNode?: string | null;
    };

export type EntitySnapshot =
  | ProjectSnapshot
  | PlanSnapshot
  | DeletedPlanSnapshot
  | DeletedProjectSnapshot
  | NeverExistedSnapshot
  | ProjectSettingSnapshot;

const ProjectSnapshotSchema = z.object({
  type: z.literal('project'),
  project: z.object({
    uuid: z.string(),
    repositoryId: z.string().min(1),
    remoteUrl: z.string().nullable(),
    remoteLabel: z.string().nullable(),
    highestPlanId: z.number().int().nonnegative(),
    name: z.string().nullable().optional(),
    description: z.string().nullable().optional(),
    kind: z.enum(['repository', 'directory']).optional(),
    origin: z.enum(['created', 'discovered']).optional(),
    archivedAt: z.string().nullable().optional(),
  }),
}) satisfies z.ZodType<ProjectSnapshot>;

const PlanSnapshotSchema = z.object({
  type: z.literal('plan'),
  projectUuid: z.string(),
  plan: z.object({
    uuid: z.string(),
    planId: z.number(),
    title: z.string().nullable(),
    goal: z.string().nullable(),
    note: z.string().nullable(),
    details: z.string().nullable(),
    status: z.custom<PlanRow['status']>((value) => typeof value === 'string'),
    priority: z.custom<PlanRow['priority']>((value) => value === null || typeof value === 'string'),
    branch: z.string().nullable(),
    simple: z.boolean().nullable(),
    tdd: z.boolean().nullable(),
    discoveredFrom: z.string().nullable(),
    basePlanUuid: z.string().nullable().optional(),
    issue: z.array(z.string()).nullable(),
    pullRequest: z.array(z.string()).nullable(),
    assignedTo: z.string().nullable(),
    baseBranch: z.string().nullable(),
    temp: z.boolean().nullable(),
    docs: z.array(z.string()).nullable(),
    changedFiles: z.array(z.string()).nullable(),
    planGeneratedAt: z.string().nullable(),
    // UTC-only, matching plan validation, so a merged snapshot cannot carry a
    // timestamp that later fails local plan validation. Optional so snapshots
    // from nodes that predate the field still validate.
    structuralReviewAt: planTimestampSchema.nullable().optional(),
    reviewIssues: z.array(z.unknown()).nullable(),
    parentUuid: z.string().nullable(),
    epic: z.boolean(),
    revision: z.number(),
    tasks: z.array(
      z.object({
        uuid: z.string(),
        title: z.string(),
        description: z.string(),
        done: z.boolean(),
        revision: z.number(),
      })
    ),
    dependencyUuids: z.array(z.string()),
    tags: z.array(z.string()),
    artifacts: z
      .array(
        z.object({
          uuid: z.string(),
          planUuid: z.string(),
          projectUuid: z.string(),
          filename: z.string(),
          mimeType: z.string(),
          size: z.number(),
          sha256: z.string(),
          message: z.string().nullable(),
          storagePath: z.string(),
          deletedAt: z.string().nullable(),
          createdAt: z.string(),
          updatedAt: z.string(),
          revision: z.number(),
        })
      )
      .optional(),
    artifactTombstones: z
      .array(
        z.object({
          artifactUuid: z.string(),
          deletedAt: z.string(),
        })
      )
      .optional(),
  }),
}) satisfies z.ZodType<PlanSnapshot>;

const DeletedPlanSnapshotSchema = z.object({
  type: z.literal('plan_deleted'),
  projectUuid: z.string(),
  planUuid: z.string(),
  deletedAt: z.string(),
}) satisfies z.ZodType<DeletedPlanSnapshot>;

const DeletedProjectSnapshotSchema = z.object({
  type: z.literal('project_deleted'),
  projectUuid: z.string(),
  deletedAt: z.string(),
}) satisfies z.ZodType<DeletedProjectSnapshot>;

const NeverExistedSnapshotSchema = z.union([
  z.object({
    type: z.literal('never_existed'),
    entityKey: z.string(),
    targetType: z.literal('plan'),
    planUuid: z.string(),
  }),
  z.object({
    type: z.literal('never_existed'),
    entityKey: z.string(),
    targetType: z.literal('task'),
    taskUuid: z.string(),
  }),
]) satisfies z.ZodType<NeverExistedSnapshot>;

const ProjectSettingDeleteSnapshotSchema = z.object({
  type: z.literal('project_setting'),
  projectUuid: z.string(),
  setting: z.string(),
  deleted: z.literal(true),
});

const ProjectSettingSetSnapshotSchema = z.object({
  type: z.literal('project_setting'),
  projectUuid: z.string(),
  setting: z.string(),
  deleted: z.literal(false).optional(),
  value: z.unknown(),
  revision: z.number(),
  updatedAt: z.string().nullable().optional(),
  updatedByNode: z.string().nullable().optional(),
});

const ProjectSettingSnapshotSchema = z.union([
  ProjectSettingDeleteSnapshotSchema,
  ProjectSettingSetSnapshotSchema,
]) satisfies z.ZodType<ProjectSettingSnapshot>;

export const EntitySnapshotSchema = z.union([
  ProjectSnapshotSchema,
  PlanSnapshotSchema,
  DeletedPlanSnapshotSchema,
  DeletedProjectSnapshotSchema,
  NeverExistedSnapshotSchema,
  ProjectSettingSnapshotSchema,
]) satisfies z.ZodType<EntitySnapshot>;

/**
 * Merges one entity snapshot from another database into this one, in one transaction.
 * Returns the UUIDs of the plans that can have changes.
 *
 * Snapshots do not contain the fields that belong to one machine: base_commit,
 * base_change_id, docs_updated_at, lessons_applied_at, and review issues with severity
 * `note`. The merge keeps the local values of these fields.
 */
export function mergeSnapshot(db: Database, snapshot: EntitySnapshot): string[] {
  const parsedSnapshot = EntitySnapshotSchema.parse(snapshot);
  const merge = db.transaction((nextSnapshot: EntitySnapshot): string[] => {
    return writeSnapshot(db, nextSnapshot);
  });
  return merge.immediate(parsedSnapshot);
}

function writeSnapshot(db: Database, snapshot: EntitySnapshot): string[] {
  if (snapshot.type === 'never_existed') {
    return writeNeverExistedSnapshot(db, snapshot);
  }

  if (snapshot.type === 'project') {
    upsertSyncedProject(db, snapshot.project);
    return [];
  }

  if (snapshot.type === 'plan_deleted') {
    const project = getProjectByUuid(db, snapshot.projectUuid);
    const changedPlanUuids = deletePlanAndReferences(db, snapshot.planUuid);
    if (project) {
      recordSyncTombstone(db, {
        entityType: 'plan',
        entityKey: planKey(snapshot.planUuid),
        projectUuid: snapshot.projectUuid,
        deletionOperationUuid: `snapshot-delete:${snapshot.planUuid}`,
        deletedRevision: null,
        originNodeId: 'snapshot',
      });
    }
    return changedPlanUuids;
  }

  if (snapshot.type === 'project_deleted') {
    const project = getProjectByUuid(db, snapshot.projectUuid);
    if (!project) {
      return [];
    }
    const planUuids = (
      db.prepare('SELECT uuid FROM plan WHERE project_id = ?').all(project.id) as Array<{
        uuid: string;
      }>
    ).map((row) => row.uuid);
    deleteProjectStateInTransaction(db, project);
    return planUuids;
  }

  if (snapshot.type === 'project_setting') {
    const project = getProjectByUuid(db, snapshot.projectUuid);
    if (!project) {
      return [];
    }
    if (snapshot.deleted) {
      deleteProjectSetting(db, project.id, snapshot.setting);
      return [];
    }
    setProjectSetting(db, project.id, snapshot.setting, snapshot.value, {
      revision: snapshot.revision,
      updatedAt: snapshot.updatedAt ?? null,
      updatedByNode: snapshot.updatedByNode ?? null,
    });
    return [];
  }

  return mergePlanSnapshot(db, snapshot);
}

function mergePlanSnapshot(db: Database, snapshot: PlanSnapshot): string[] {
  const project = getProjectByUuid(db, snapshot.projectUuid);
  if (!project) {
    return [];
  }
  const { plan } = snapshot;
  const clearTombstone = db.prepare(
    'DELETE FROM sync_tombstone WHERE entity_type = ? AND entity_key = ?'
  );
  clearTombstone.run('plan', planKey(plan.uuid));
  for (const task of plan.tasks) {
    clearTombstone.run('task', taskKey(task.uuid));
  }
  writePlanStateInTransaction(db, {
    plan: toPlanRow(db, project.id, plan),
    tasks: plan.tasks.map((task, index) => ({
      uuid: task.uuid,
      plan_uuid: plan.uuid,
      task_index: index,
      title: task.title,
      description: task.description,
      done: task.done ? 1 : 0,
      revision: task.revision,
    })),
    dependencyUuids: plan.dependencyUuids.filter((uuid) => !isDeletedPlan(db, uuid)),
    tags: plan.tags,
  });

  const artifacts = plan.artifacts ?? [];
  const artifactUuids = new Set(artifacts.map((artifact) => artifact.uuid));
  for (const artifactUuid of artifactUuids) {
    clearTombstone.run('plan_artifact', artifactUuid);
  }
  for (const { artifactUuid } of plan.artifactTombstones ?? []) {
    if (artifactUuids.has(artifactUuid)) {
      continue;
    }
    recordSyncTombstone(db, {
      entityType: 'plan_artifact',
      entityKey: artifactUuid,
      projectUuid: snapshot.projectUuid,
      planUuid: plan.uuid,
      deletionOperationUuid: `snapshot-artifact-delete:${artifactUuid}`,
      deletedRevision: null,
      originNodeId: 'snapshot',
    });
  }
  // plan_artifact has a foreign key to the plan table, so write the artifacts after the plan.
  // The artifact tombstones above tell which files of removed rows to delete.
  replaceArtifactsForPlanSnapshot(db, plan.uuid, artifacts);
  // The plan files of these plans contain the numeric ID of this plan.
  return [plan.uuid, ...findReferringPlanUuids(db, plan.uuid)];
}

/** The fields that the snapshot does not contain keep their local values. */
function toPlanRow(db: Database, projectId: number, plan: PlanSnapshot['plan']): PlanRow {
  const localPlan = getPlanByUuid(db, plan.uuid);
  const now = new Date().toISOString();
  const withoutDeleted = (uuid: string | null | undefined): string | null =>
    uuid && !isDeletedPlan(db, uuid) ? uuid : null;
  const row: PlanRow = {
    uuid: plan.uuid,
    project_id: projectId,
    plan_id: plan.planId,
    title: plan.title,
    goal: plan.goal,
    note: plan.note,
    details: plan.details,
    status: plan.status,
    priority: plan.priority,
    branch: plan.branch,
    simple: toNullableInteger(plan.simple),
    tdd: toNullableInteger(plan.tdd),
    discovered_from: resolvePlanId(db, projectId, plan.discoveredFrom),
    issue: toNullableJson(plan.issue),
    pull_request: toNullableJson(plan.pullRequest),
    assigned_to: plan.assignedTo,
    base_branch: plan.baseBranch,
    base_commit: localPlan?.base_commit ?? null,
    base_change_id: localPlan?.base_change_id ?? null,
    temp: toNullableInteger(plan.temp),
    docs: toNullableJson(plan.docs),
    changed_files: toNullableJson(plan.changedFiles),
    plan_generated_at: plan.planGeneratedAt,
    review_issues: toNullableJson(withLocalReviewNotes(plan.reviewIssues, localPlan)),
    docs_updated_at: localPlan?.docs_updated_at ?? null,
    lessons_applied_at: localPlan?.lessons_applied_at ?? null,
    structural_review_at: plan.structuralReviewAt ?? null,
    parent_uuid: withoutDeleted(plan.parentUuid),
    base_plan_uuid: withoutDeleted(plan.basePlanUuid),
    epic: plan.epic ? 1 : 0,
    revision: plan.revision,
    created_at: localPlan?.created_at ?? now,
    updated_at: localPlan?.updated_at ?? now,
  };
  const changed =
    localPlan &&
    (Object.keys(row) as Array<keyof PlanRow>).some((column) => row[column] !== localPlan[column]);
  return changed ? { ...row, updated_at: now } : row;
}

function writeNeverExistedSnapshot(db: Database, snapshot: NeverExistedSnapshot): string[] {
  const planUuid =
    snapshot.targetType === 'plan' ? snapshot.planUuid : findOwningPlanUuid(db, snapshot.taskUuid);
  if (!planUuid) {
    return [];
  }
  const projectUuid = findPlanProjectUuid(db, planUuid);
  if (projectUuid) {
    const targetUuid = snapshot.targetType === 'plan' ? planUuid : snapshot.taskUuid;
    recordSyncTombstone(db, {
      entityType: snapshot.targetType,
      entityKey: snapshot.targetType === 'plan' ? planKey(targetUuid) : taskKey(targetUuid),
      projectUuid,
      deletionOperationUuid: `snapshot-never-existed:${targetUuid}`,
      deletedRevision: null,
      originNodeId: 'snapshot',
    });
  }
  if (snapshot.targetType === 'plan') {
    return deletePlanAndReferences(db, planUuid);
  }
  db.prepare('DELETE FROM plan_task WHERE uuid = ?').run(snapshot.taskUuid);
  return [planUuid];
}

/**
 * Deletes a plan, and the references that other plans have to it. The revisions of the other
 * plans stay, because only their snapshots set them. Returns the UUIDs of all these plans.
 */
function deletePlanAndReferences(db: Database, planUuid: string): string[] {
  const referringPlanUuids = findReferringPlanUuids(db, planUuid);
  deletePlanStateInTransaction(db, planUuid);
  db.prepare('UPDATE plan SET parent_uuid = NULL WHERE parent_uuid = ?').run(planUuid);
  db.prepare('UPDATE plan SET base_plan_uuid = NULL WHERE base_plan_uuid = ?').run(planUuid);
  return [planUuid, ...referringPlanUuids];
}

/** The other plans that have this plan as their parent, base plan, or dependency. */
function findReferringPlanUuids(db: Database, planUuid: string): string[] {
  const rows = db
    .prepare(
      `
        SELECT plan_uuid FROM plan_dependency WHERE depends_on_uuid = ?1
        UNION
        SELECT uuid FROM plan WHERE parent_uuid = ?1 OR base_plan_uuid = ?1
      `
    )
    .all(planUuid) as Array<{ plan_uuid: string }>;
  return rows.map((row) => row.plan_uuid).filter((uuid) => uuid !== planUuid);
}

function isDeletedPlan(db: Database, planUuid: string): boolean {
  return hasSyncTombstone(db, 'plan', planKey(planUuid));
}

function isReviewNote(issue: unknown): boolean {
  return (
    issue != null && typeof issue === 'object' && 'severity' in issue && issue.severity === 'note'
  );
}

/** Review guide notes are not in snapshots. Add the local notes to the incoming issues. */
function withLocalReviewNotes(
  incoming: unknown[] | null,
  localPlan: PlanRow | null
): unknown[] | null {
  const notes = parseUnknownArray(localPlan?.review_issues ?? null)?.filter(isReviewNote) ?? [];
  return notes.length > 0 ? [...(incoming ?? []), ...notes] : incoming;
}

function resolvePlanId(db: Database, projectId: number, planUuid: string | null): number | null {
  if (!planUuid) {
    return null;
  }
  const row = db
    .prepare('SELECT plan_id FROM plan WHERE project_id = ? AND uuid = ?')
    .get(projectId, planUuid) as { plan_id: number } | null;
  return row?.plan_id ?? null;
}

function findPlanProjectUuid(db: Database, planUuid: string): string | null {
  const row = db
    .prepare(
      'SELECT project.uuid FROM plan JOIN project ON project.id = plan.project_id WHERE plan.uuid = ?'
    )
    .get(planUuid) as { uuid: string } | null;
  return row?.uuid ?? null;
}

function findOwningPlanUuid(db: Database, taskUuid: string): string | null {
  const row = db.prepare('SELECT plan_uuid FROM plan_task WHERE uuid = ?').get(taskUuid) as {
    plan_uuid: string;
  } | null;
  return row?.plan_uuid ?? null;
}

export function loadSnapshot(db: Database, entityKey: string): EntitySnapshot | null {
  if (entityKey.startsWith('project:')) {
    return loadProjectSnapshot(db, entityKey.slice('project:'.length));
  }
  if (entityKey.startsWith('plan:')) {
    return loadPlanSnapshot(db, entityKey.slice('plan:'.length));
  }
  if (entityKey.startsWith('task:')) {
    return loadTaskSnapshot(db, entityKey.slice('task:'.length));
  }
  if (entityKey.startsWith('project_setting:')) {
    return loadProjectSettingSnapshot(db, entityKey);
  }
  return null;
}

function loadProjectSnapshot(db: Database, projectUuid: string): EntitySnapshot | null {
  const project = getProjectByUuid(db, projectUuid);
  if (project) {
    return {
      type: 'project',
      project: {
        uuid: project.uuid,
        repositoryId: project.repository_id,
        remoteUrl: project.remote_url,
        remoteLabel: project.remote_label,
        highestPlanId: project.highest_plan_id,
        name: project.name,
        description: project.description,
        kind: project.kind ?? undefined,
        origin: project.origin ?? undefined,
        archivedAt: project.archived_at,
      },
    };
  }
  const tombstone = db
    .prepare(
      "SELECT deleted_at FROM sync_tombstone WHERE entity_type = 'project' AND entity_key = ?"
    )
    .get(projectKey(projectUuid)) as { deleted_at: string } | null;
  return tombstone
    ? { type: 'project_deleted', projectUuid, deletedAt: tombstone.deleted_at }
    : null;
}

function loadPlanSnapshot(db: Database, planUuid: string): EntitySnapshot | null {
  const plan = getPlanByUuid(db, planUuid);
  if (!plan) {
    return loadDeletedPlanSnapshot(db, planUuid);
  }
  const project = db.prepare('SELECT uuid FROM project WHERE id = ?').get(plan.project_id) as {
    uuid: string;
  } | null;
  if (!project) {
    return null;
  }

  return {
    type: 'plan',
    projectUuid: project.uuid,
    plan: {
      uuid: plan.uuid,
      planId: plan.plan_id,
      title: plan.title,
      goal: plan.goal,
      note: plan.note,
      details: plan.details,
      status: plan.status,
      priority: plan.priority,
      branch: plan.branch,
      simple: nullableBoolean(plan.simple),
      tdd: nullableBoolean(plan.tdd),
      discoveredFrom: resolveDiscoveredFromUuid(db, plan.project_id, plan.discovered_from),
      basePlanUuid: plan.base_plan_uuid,
      issue: parseStringArray(plan.issue),
      pullRequest: parseStringArray(plan.pull_request),
      assignedTo: plan.assigned_to,
      baseBranch: plan.base_branch,
      temp: nullableBoolean(plan.temp),
      docs: parseStringArray(plan.docs),
      changedFiles: parseStringArray(plan.changed_files),
      planGeneratedAt: plan.plan_generated_at,
      structuralReviewAt: plan.structural_review_at,
      // Review guide notes are local-only annotations; omit them from sync payloads.
      reviewIssues:
        parseUnknownArray(plan.review_issues)?.filter((issue) => !isReviewNote(issue)) ?? null,
      parentUuid: plan.parent_uuid,
      epic: Boolean(plan.epic),
      revision: plan.revision,
      tasks: getPlanTasksByUuid(db, planUuid).map((task) => {
        if (!task.uuid) {
          throw new Error(`Plan task ${task.id} for plan ${planUuid} is missing a UUID`);
        }
        return {
          uuid: task.uuid,
          title: task.title,
          description: task.description,
          done: Boolean(task.done),
          revision: task.revision,
        };
      }),
      dependencyUuids: getPlanDependenciesByUuid(db, planUuid).map(
        (dependency) => dependency.depends_on_uuid
      ),
      tags: getPlanTagsByUuid(db, planUuid).map((tag) => tag.tag),
      artifacts: listArtifactSnapshotsForPlan(db, planUuid),
      artifactTombstones: listArtifactTombstonesForPlan(db, planUuid),
    },
  };
}

function loadDeletedPlanSnapshot(db: Database, planUuid: string): EntitySnapshot | null {
  const entityKey = `plan:${planUuid}`;
  const tombstone = db
    .prepare(
      `
        SELECT project_uuid, deleted_at
        FROM sync_tombstone
        WHERE entity_type = 'plan'
          AND entity_key = ?
      `
    )
    .get(entityKey) as { project_uuid: string; deleted_at: string } | null;
  if (!tombstone) {
    return {
      type: 'never_existed',
      entityKey,
      targetType: 'plan',
      planUuid,
    };
  }
  return {
    type: 'plan_deleted',
    projectUuid: tombstone.project_uuid,
    planUuid,
    deletedAt: tombstone.deleted_at,
  };
}

function resolveDiscoveredFromUuid(
  db: Database,
  projectId: number,
  discoveredFrom: number | null
): string | null {
  if (discoveredFrom === null) {
    return null;
  }
  const row = db
    .prepare('SELECT uuid FROM plan WHERE project_id = ? AND plan_id = ?')
    .get(projectId, discoveredFrom) as { uuid: string } | null;
  return row?.uuid ?? null;
}

function loadTaskSnapshot(db: Database, taskUuid: string): EntitySnapshot | null {
  const task = db.prepare('SELECT plan_uuid FROM plan_task WHERE uuid = ?').get(taskUuid) as {
    plan_uuid: string;
  } | null;
  if (task) {
    return loadPlanSnapshot(db, task.plan_uuid);
  }

  const entityKey = `task:${taskUuid}`;
  const tombstone = db
    .prepare(
      `
        SELECT 1
        FROM sync_tombstone
        WHERE entity_type = 'task'
          AND entity_key = ?
      `
    )
    .get(entityKey);
  if (tombstone) {
    return null;
  }

  return {
    type: 'never_existed',
    entityKey,
    targetType: 'task',
    taskUuid,
  };
}

function loadProjectSettingSnapshot(db: Database, entityKey: string): EntitySnapshot | null {
  const [, projectUuid, setting] = entityKey.split(':');
  if (!projectUuid || !setting) {
    return null;
  }
  const project = getProjectByUuid(db, projectUuid);
  if (!project) {
    return null;
  }
  const row = getProjectSettingWithMetadata(db, project.id, setting);
  if (!row) {
    return { type: 'project_setting', projectUuid, setting, deleted: true };
  }
  return {
    type: 'project_setting',
    projectUuid,
    setting,
    value: row.value,
    revision: row.revision,
    updatedAt: row.updatedAt,
    updatedByNode: row.updatedByNode,
  };
}

function toNullableInteger(value: boolean | null): number | null {
  return value === null ? null : Number(value);
}

function toNullableJson(value: unknown[] | null): string | null {
  return value === null ? null : JSON.stringify(value);
}

function nullableBoolean(value: number | null): boolean | null {
  return value === null ? null : Boolean(value);
}

function parseStringArray(value: string | null): string[] | null {
  if (!value) {
    return null;
  }
  const parsed = JSON.parse(value) as unknown;
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
    throw new Error(`Expected string array JSON, received ${value}`);
  }
  return parsed;
}

function parseUnknownArray(value: string | null): unknown[] | null {
  if (!value) {
    return null;
  }
  const parsed = JSON.parse(value) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error(`Expected array JSON, received ${value}`);
  }
  return parsed;
}
