import type { Database } from 'bun:sqlite';
import { deleteProjectSetting, setProjectSetting } from '../db/project_settings.js';
import {
  getProject,
  isProjectKind,
  isProjectOrigin,
  type Project,
  getProjectByUuid,
  storeNewProjectAgentSetting,
} from '../db/project.js';
import { SQL_NOW_ISO_UTC } from '../db/sql_utils.js';
import type { ApplyOperationOptions, BaseRevisions, ProjectRow } from './apply_types.js';
import { applyArtifactOperationToDb } from './artifact_operations.js';
import { DbPlanAdapter } from './db_plan_adapter.js';
import { planKey, taskKey } from './entity_keys.js';
import {
  SyncWriteConflictError,
  SyncWriteRejectedError,
  type SyncWriteConflictReason,
} from './errors.js';
import {
  ApplyOperationToPreconditionError,
  applyOperationTo,
  type ApplyOperationToAdapter,
} from './operation_fold.js';
import { deleteProjectStateInTransaction } from './project_delete.js';
import { hasSyncTombstone, recordSyncTombstone } from './tombstones.js';
import type { SyncOperationEnvelope, SyncOperationPayload } from './types.js';

/**
 * Applies one valid operation in the transaction of the caller. Returns the numeric ID of the
 * plan that the operation created, if it creates one. Throws `SyncWriteConflictError` or
 * `SyncWriteRejectedError` when the operation cannot apply; the caller must then roll back.
 *
 * Operations change only project, plan, and project setting state. PR caches, webhooks, sessions,
 * workspaces, locks, launch locks, materialized files, and source history do not belong here.
 */
export function applyOperationInTransaction(
  db: Database,
  envelope: SyncOperationEnvelope,
  options: ApplyOperationOptions,
  baseRevisions: BaseRevisions
): number | undefined {
  const { op } = envelope;
  if (op.type === 'project.upsert') {
    const repositoryOwner = getProject(db, op.repositoryId);
    if (repositoryOwner && repositoryOwner.uuid !== op.projectUuid) {
      throw rejectedError(
        envelope,
        `Repository ${op.repositoryId} belongs to project ${repositoryOwner.uuid}, ` +
          `so an operation for project ${op.projectUuid} cannot use it`
      );
    }
    // A promotion is a new user-created project. Snapshot merges do not come through here.
    const promoted =
      op.origin === 'created' && getProjectByUuid(db, op.projectUuid)?.origin === 'discovered';
    const upserted = upsertSyncedProject(db, {
      uuid: op.projectUuid,
      repositoryId: op.repositoryId,
      remoteUrl: op.remoteUrl ?? null,
      remoteLabel: op.remoteLabel ?? null,
      highestPlanId: op.highestPlanId ?? 0,
      ...pickProjectMetadata(op),
    });
    if (promoted) storeNewProjectAgentSetting(db, upserted.id, true);
    return undefined;
  }

  const project = db
    .prepare('SELECT * FROM project WHERE uuid = ?')
    .get(envelope.projectUuid) as Project | null;
  if (op.type === 'project.delete') {
    if (project) {
      deleteProjectStateInTransaction(db, project);
      recordSyncTombstone(db, {
        entityType: 'project',
        entityKey: envelope.targetKey,
        projectUuid: envelope.projectUuid,
        deletionOperationUuid: envelope.operationUuid,
        deletedRevision: null,
        originNodeId: envelope.originNodeId,
      });
    }
    return undefined;
  }
  if (!project) {
    throw rejectedError(envelope, `Unknown project ${envelope.projectUuid}`);
  }

  if (op.type === 'project_setting.set' || op.type === 'project_setting.delete') {
    applyProjectSetting(db, project, { ...envelope, op });
    return undefined;
  }

  const deletedKey = findDeletedTarget(db, op);
  if (deletedKey) {
    if (op.type === 'plan.delete' || op.type === 'plan.remove_task') {
      return undefined;
    }
    throw deletedError(envelope, deletedKey);
  }

  switch (op.type) {
    case 'plan_artifact.attach':
    case 'plan_artifact.soft_delete':
    case 'plan_artifact.restore':
    case 'plan_artifact.hard_delete':
      applyArtifactOperationToDb(db, { ...envelope, op });
      return undefined;
    default:
      applyPlanOperation(db, project, { ...envelope, op }, options, baseRevisions);
      return createdPlanId(db, op);
  }
}

type PlanOperationPayload = Extract<SyncOperationPayload, { type: `plan.${string}` }>;

function applyPlanOperation(
  db: Database,
  project: ProjectRow,
  envelope: SyncOperationEnvelope & { op: PlanOperationPayload },
  options: ApplyOperationOptions,
  baseRevisions: BaseRevisions
): void {
  const adapter = new DbPlanAdapter(db, project, envelope);
  try {
    applyOperationTo(adapter, envelope, options, baseRevisions);
  } catch (error) {
    if (error instanceof ApplyOperationToPreconditionError) {
      throw toWriteError(db, adapter, envelope, error);
    }
    throw error;
  }
  adapter.flush();
}

function createdPlanId(db: Database, op: PlanOperationPayload): number | undefined {
  const planUuid =
    op.type === 'plan.create'
      ? op.planUuid
      : op.type === 'plan.promote_task'
        ? op.newPlanUuid
        : undefined;
  if (!planUuid) {
    return undefined;
  }
  const row = db.prepare('SELECT plan_id FROM plan WHERE uuid = ?').get(planUuid) as {
    plan_id: number;
  } | null;
  return row?.plan_id;
}

/**
 * Returns the key of the deleted plan or task that the operation targets. A plan.create can use
 * the UUID of a deleted plan, and a plan or task that exists again is not deleted.
 */
function findDeletedTarget(
  db: Database,
  op: Extract<SyncOperationPayload, { type: `plan.${string}` | `plan_artifact.${string}` }>
): string | null {
  switch (op.type) {
    case 'plan.create':
      return null;
    case 'plan.promote_task':
      return isDeleted(db, 'plan', op.newPlanUuid) ? planKey(op.newPlanUuid) : null;
    case 'plan.add_task':
    case 'plan.update_task_text':
    case 'plan.mark_task_done':
    case 'plan.remove_task':
      if (isDeleted(db, 'plan', op.planUuid)) {
        return planKey(op.planUuid);
      }
      return isDeleted(db, 'task', op.taskUuid) ? taskKey(op.taskUuid) : null;
    default:
      return isDeleted(db, 'plan', op.planUuid) ? planKey(op.planUuid) : null;
  }
}

function isDeleted(db: Database, entityType: 'plan' | 'task', uuid: string): boolean {
  const table = entityType === 'plan' ? 'plan' : 'plan_task';
  return (
    hasSyncTombstone(db, entityType, `${entityType}:${uuid}`) &&
    db.prepare(`SELECT 1 FROM ${table} WHERE uuid = ?`).get(uuid) === null
  );
}

/**
 * Project metadata fields of an upsert. For each field, absent keeps the current value and
 * `null` clears it (`kind` and `origin` cannot be cleared).
 */
export interface ProjectMetadataInput {
  name?: string | null;
  description?: string | null;
  kind?: string;
  origin?: string;
  archivedAt?: string | null;
}

const PROJECT_METADATA_COLUMNS = {
  name: 'name',
  description: 'description',
  kind: 'kind',
  origin: 'origin',
  archivedAt: 'archived_at',
} as const satisfies Record<keyof ProjectMetadataInput, string>;

/** Copies only the metadata fields that are present, so that absent stays absent. */
export function pickProjectMetadata(source: ProjectMetadataInput): ProjectMetadataInput {
  const picked: ProjectMetadataInput = {};
  for (const key of Object.keys(PROJECT_METADATA_COLUMNS) as Array<keyof ProjectMetadataInput>) {
    if (source[key] !== undefined) {
      (picked as Record<string, unknown>)[key] = source[key];
    }
  }
  return picked;
}

function validateProjectMetadata(
  db: Database,
  input: ProjectMetadataInput,
  existingProjectId: number | null
): void {
  if (input.kind !== undefined && !isProjectKind(input.kind)) {
    throw new SyncWriteRejectedError(`Invalid project kind: ${String(input.kind)}`);
  }
  if (input.origin !== undefined && !isProjectOrigin(input.origin)) {
    throw new SyncWriteRejectedError(`Invalid project origin: ${String(input.origin)}`);
  }
  if (input.name) {
    const other = db
      .prepare('SELECT repository_id FROM project WHERE name = ? COLLATE NOCASE AND id IS NOT ?')
      .get(input.name, existingProjectId) as { repository_id: string } | null;
    if (other) {
      throw new SyncWriteRejectedError(
        `The project name "${input.name}" is in use by project ${other.repository_id}`
      );
    }
  }
}

/**
 * Writes the shared fields of a project. If a project with a different UUID has the repository ID,
 * that project gets the incoming UUID. Only the merge of a project snapshot can do this, because
 * the snapshot has the UUID of the authoritative database. `applyOperationInTransaction()` rejects
 * such an operation first, because artifact paths, tombstones, and the operation log contain the
 * UUID.
 */
export function upsertSyncedProject(
  db: Database,
  input: {
    uuid: string;
    repositoryId: string;
    remoteUrl: string | null;
    remoteLabel: string | null;
    highestPlanId: number;
  } & ProjectMetadataInput
): Project {
  const byUuid = db
    .prepare('SELECT * FROM project WHERE uuid = ?')
    .get(input.uuid) as Project | null;
  const byRepository = db
    .prepare('SELECT * FROM project WHERE repository_id = ?')
    .get(input.repositoryId) as Project | null;
  if (byUuid && byRepository && byUuid.id !== byRepository.id) {
    throw new SyncWriteRejectedError(
      `Project UUID ${input.uuid} and repository ${input.repositoryId} refer to different local projects`
    );
  }
  const existing = byUuid ?? byRepository;
  validateProjectMetadata(db, input, existing?.id ?? null);

  if (!existing) {
    db.prepare(
      `
        INSERT INTO project (
          uuid,
          repository_id,
          remote_url,
          last_git_root,
          external_config_path,
          external_tasks_dir,
          remote_label,
          highest_plan_id,
          name,
          description,
          kind,
          origin,
          archived_at,
          created_at,
          updated_at
        )
        VALUES (?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ${SQL_NOW_ISO_UTC}, ${SQL_NOW_ISO_UTC})
      `
    ).run(
      input.uuid,
      input.repositoryId,
      input.remoteUrl,
      input.remoteLabel,
      input.highestPlanId,
      input.name ?? null,
      input.description ?? null,
      input.kind ?? 'repository',
      input.origin ?? 'discovered',
      input.archivedAt ?? null
    );
  } else {
    const metadataAssignments: string[] = [];
    const metadataValues: Array<string | null> = [];
    for (const [key, column] of Object.entries(PROJECT_METADATA_COLUMNS) as Array<
      [keyof ProjectMetadataInput, string]
    >) {
      const value = input[key];
      // kind and origin always have a value, so null does not clear them.
      if (value === undefined || (value === null && (key === 'kind' || key === 'origin'))) {
        continue;
      }
      metadataAssignments.push(`${column} = ?`);
      metadataValues.push(value);
    }
    db.prepare(
      `
        UPDATE project
        SET uuid = ?,
            repository_id = ?,
            remote_url = ?,
            remote_label = ?,
            highest_plan_id = max(highest_plan_id, ?),
            ${metadataAssignments.map((assignment) => `${assignment},`).join('\n            ')}
            updated_at = ${SQL_NOW_ISO_UTC}
        WHERE id = ?
      `
    ).run(
      input.uuid,
      input.repositoryId,
      input.remoteUrl,
      input.remoteLabel,
      input.highestPlanId,
      ...metadataValues,
      existing.id
    );
  }
  const project = db
    .prepare('SELECT * FROM project WHERE uuid = ?')
    .get(input.uuid) as Project | null;
  if (!project) {
    throw new Error(`Project ${input.uuid} was not found after the upsert`);
  }
  return project;
}

function applyProjectSetting(
  db: Database,
  project: ProjectRow,
  envelope: SyncOperationEnvelope & {
    op: Extract<SyncOperationPayload, { type: 'project_setting.set' | 'project_setting.delete' }>;
  }
): void {
  const { op } = envelope;
  const row = db
    .prepare('SELECT value, revision FROM project_setting WHERE project_id = ? AND setting = ?')
    .get(project.id, op.setting) as { value: string; revision: number } | null;
  // A write that gives the value that the setting already has is not a conflict.
  if (op.type === 'project_setting.delete' ? !row : row?.value === JSON.stringify(op.value)) {
    return;
  }
  if (row && op.baseRevision !== undefined && op.baseRevision !== row.revision) {
    throw conflictError(
      envelope,
      'stale_revision',
      `The project setting "${op.setting}" changed after it was read, so nothing was saved. ` +
        'Load the current value and try again.'
    );
  }
  if (op.type === 'project_setting.delete') {
    deleteProjectSetting(db, project.id, op.setting);
    return;
  }
  setProjectSetting(db, project.id, op.setting, op.value, {
    updatedByNode: envelope.originNodeId,
  });
}

function toWriteError(
  db: Database,
  adapter: ApplyOperationToAdapter,
  envelope: SyncOperationEnvelope & { op: PlanOperationPayload },
  error: ApplyOperationToPreconditionError
): SyncWriteConflictError | SyncWriteRejectedError {
  switch (error.code) {
    case 'text_merge_failed':
    case 'stale_revision':
      return conflictError(
        envelope,
        error.code,
        `${describeConflict(adapter, envelope.op)} Nothing was applied.`,
        error
      );
    case 'unknown_entity': {
      const [entityType, uuid] = (error.entityKey ?? '').split(':');
      if ((entityType === 'plan' || entityType === 'task') && isDeleted(db, entityType, uuid)) {
        return deletedError(envelope, `${entityType}:${uuid}`);
      }
      return rejectedError(envelope, error.message, error);
    }
    default:
      return rejectedError(envelope, error.message, error);
  }
}

function describeConflict(adapter: ApplyOperationToAdapter, op: PlanOperationPayload): string {
  const planLabel = (planUuid: string): string =>
    `${adapter.getPlan(planUuid)?.plan_id ?? planUuid}`;
  const taskLabel = (planUuid: string, taskUuid: string): string =>
    `"${adapter.getTaskByUuid(taskUuid)?.title ?? taskUuid}" of plan ${planLabel(planUuid)}`;
  const overlap = 'changed in the same place as this edit, so the two changes cannot be merged.';

  switch (op.type) {
    case 'plan.patch_text':
      return `The ${op.field} of plan ${planLabel(op.planUuid)} ${overlap}`;
    case 'plan.update_task_text':
      return `The ${op.field} of task ${taskLabel(op.planUuid, op.taskUuid)} ${overlap}`;
    case 'plan.remove_task':
      return `Task ${taskLabel(op.planUuid, op.taskUuid)} changed after it was read, so it was not removed.`;
    case 'plan.delete':
      return `Plan ${planLabel(op.planUuid)} changed after it was read, so it was not deleted.`;
    case 'plan.promote_task':
      return `Plan ${planLabel(op.sourcePlanUuid)} changed after it was read, so its task was not promoted.`;
    case 'plan.set_parent':
      return `The parent of plan ${planLabel(op.planUuid)} changed after it was read, so the new parent was not set.`;
    default:
      return `The target of ${op.type} changed after it was read.`;
  }
}

function conflictFieldPath(op: SyncOperationPayload): string | undefined {
  switch (op.type) {
    case 'plan.set_scalar':
    case 'plan.patch_text':
    case 'plan.update_task_text':
      return op.field;
    case 'plan.add_list_item':
    case 'plan.remove_list_item':
      return op.list;
    case 'plan.add_task':
    case 'plan.mark_task_done':
    case 'plan.remove_task':
      return 'tasks';
    case 'plan.set_parent':
      return 'parent';
    case 'project_setting.set':
    case 'project_setting.delete':
      return op.setting;
    default:
      return undefined;
  }
}

function deletedError(envelope: SyncOperationEnvelope, deletedKey: string): SyncWriteConflictError {
  const [entityType, uuid] = deletedKey.split(':');
  return conflictError(
    envelope,
    'deleted',
    `The ${entityType} ${uuid} was deleted, so this change was not applied.`
  );
}

function conflictError(
  envelope: SyncOperationEnvelope,
  reason: SyncWriteConflictReason,
  message: string,
  cause?: unknown
): SyncWriteConflictError {
  return new SyncWriteConflictError(message, {
    operationUuid: envelope.operationUuid,
    targetKey: envelope.targetKey,
    operationType: envelope.op.type,
    fieldPath: conflictFieldPath(envelope.op),
    reason,
    cause,
  });
}

function rejectedError(
  envelope: SyncOperationEnvelope,
  message: string,
  cause?: unknown
): SyncWriteRejectedError {
  return new SyncWriteRejectedError(message, {
    operationUuid: envelope.operationUuid,
    targetKey: envelope.targetKey,
    cause,
  });
}
