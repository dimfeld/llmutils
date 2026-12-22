import type { Database } from 'bun:sqlite';
import type { TimConfig } from '../configSchema.js';
import { getProjectById, getProjectByUuid } from '../db/project.js';
import { getProjectSettingWithMetadata } from '../db/project_settings.js';
import type { PlanRow } from '../db/plan.js';
import { getPlanByUuid, getPlanTasksByUuid } from '../db/plan.js';
import { getPlanServer } from '../plan_server/mode.js';
import { sendPlanWrite } from '../plan_server/write.js';
import {
  applyBatch,
  applyOperation,
  type ApplyOperationOptions,
  type ApplyOperationResult,
} from './apply.js';
import { getLocalNodeId } from './config.js';
import {
  addPlanDependencyOperation,
  addPlanListItemOperation,
  addPlanTagOperation,
  addPlanTaskOperation,
  buildArtifactAttachOperation,
  buildArtifactHardDeleteOperation,
  buildArtifactRestoreOperation,
  buildArtifactSoftDeleteOperation,
  createPlanOperation,
  deletePlanOperation,
  deleteProjectOperation,
  deleteProjectSettingOperation,
  markPlanTaskDoneOperation,
  patchPlanTextOperation,
  promotePlanTaskOperation,
  removePlanTaskOperation,
  removePlanDependencyOperation,
  removePlanListItemOperation,
  removePlanTagOperation,
  setPlanParentOperation,
  setPlanScalarOperation,
  setProjectSettingOperation,
  upsertProjectOperation,
  updatePlanTaskTextOperation,
  type SyncOperationConstructorOptions,
} from './operations.js';
import type {
  SyncArtifactAttachPayload,
  SyncArtifactHardDeletePayload,
  SyncArtifactRestorePayload,
  SyncArtifactSoftDeletePayload,
  SyncOperationEnvelope,
  SyncPlanCreatePayload,
  SyncPlanCreateTask,
  SyncPlanListName,
  SyncProjectDeletePayload,
  SyncProjectUpsertPayload,
  SyncReviewIssueValue,
} from './types.js';
import { createBatchEnvelope } from './types.js';

/*
 * Plan, task, setting, project, and artifact writes go through this module and the operation
 * engine. The router has two modes, and the database handle selects the mode:
 *
 * - Local: the engine changes this database.
 * - Remote: `getPlanServer(db)` returns a client, so this database is only a copy. The router sends
 *   the operations to the server, where the engine changes the database. Then it updates the copy.
 *
 * For the operations, only `routeSyncOperation()` and `commit()` look at the mode. Do not check it in
 * other functions of this module.
 *
 * Only these sites write plan rows with direct SQL. On a remote host, only the last one changes
 * server data in the copy:
 *
 * - setPlanBaseTracking, clearPlanBaseTracking, and updatePlanBaseTrackingLocalOnly in
 *   src/tim/db/plan.ts: the machine-local columns base_commit and base_change_id. The last one also
 *   sets updated_at. Remote host: the two columns stay local, and updated_at does not change.
 * - alignTaskOrderWithMaterializedFileLocalOnly in src/tim/plan_materialize.ts: the task order, the
 *   plan revision, and a preserved updated_at, for a plan file that has no shadow file. There is no
 *   operation that moves a task. Remote host: skipped.
 * - removeUuidlessLegacyPlanRows in src/tim/commands/import/import_helpers.ts: old rows with
 *   an empty UUID, as the precondition of the import batch. Remote host: skipped.
 * - the `tim sync backfill-uuids` command in src/tim/commands/backfill-uuids.ts: missing UUIDs.
 *   Remote host: refused.
 * - refreshPlanData and mergePlanWriteResponse in src/tim/plan_server/refresh.ts: the copy of the
 *   server data on a remote host. They use mergeSnapshot, and direct SQL for project rows and old
 *   plan tombstones.
 *
 * docs/plan-operations-guide.md has the same list.
 */

export interface SyncWriteResult {
  operation: SyncOperationEnvelope;
  result: ApplyOperationResult;
}

/** Both lists are empty when the batch had no operations. */
export interface SyncBatchWriteResult {
  operations: SyncOperationEnvelope[];
  results: ApplyOperationResult[];
}

type OperationBuilder = (
  options: SyncOperationConstructorOptions
) => Promise<SyncOperationEnvelope>;

export interface RouteSyncOperationOptions {
  applyOptions?: ApplyOperationOptions;
}

export interface RouteSyncBatchOptions extends RouteSyncOperationOptions {
  reason?: string;
  /**
   * Runs in the same transaction as the batch, before the first operation. If it throws, or
   * if the batch rolls back, its own writes also roll back. A function cannot go to the server,
   * so `commit()` refuses a precondition in the remote mode.
   */
  precondition?: () => void;
}

/**
 * Builds one operation and applies it. Throws `SyncWriteConflictError` or
 * `SyncWriteRejectedError`, and changes nothing, when the operation cannot apply.
 */
export async function routeSyncOperation(
  db: Database,
  config: TimConfig,
  buildOperation: OperationBuilder,
  options: RouteSyncOperationOptions = {}
): Promise<SyncWriteResult> {
  const originNodeId = await getLocalNodeId(config);
  const operation = await buildOperation({ originNodeId });
  const server = getPlanServer(db);
  if (server) {
    const batch = createBatchEnvelope({ originNodeId, operations: [operation] });
    const [result] = await sendPlanWrite(db, server, batch, options.applyOptions);
    return { operation, result };
  }
  return { operation, result: applyOperation(db, operation, options.applyOptions) };
}

/**
 * Collects operations and applies all of them in one transaction. `commit()` throws
 * `SyncWriteConflictError` or `SyncWriteRejectedError`, and changes nothing, when one of them
 * cannot apply.
 */
export async function beginSyncBatch(
  db: Database,
  config: TimConfig,
  options: RouteSyncBatchOptions = {}
) {
  const originNodeId = await getLocalNodeId(config);
  const builders: OperationBuilder[] = [];
  return {
    add(builder: OperationBuilder): void {
      builders.push(builder);
    },
    async commit(): Promise<SyncBatchWriteResult> {
      if (builders.length === 0) {
        return { operations: [], results: [] };
      }
      const server = getPlanServer(db);
      if (server && options.precondition) {
        throw new Error('A write with a precondition cannot go to the tim server.');
      }
      const operations: SyncOperationEnvelope[] = [];
      for (const builder of builders) {
        operations.push(await builder({ originNodeId }));
      }
      const batch = createBatchEnvelope({ originNodeId, reason: options.reason, operations });
      if (server) {
        const results = await sendPlanWrite(db, server, batch, options.applyOptions);
        return { operations: batch.operations, results };
      }
      const { results } = applyBatch(db, batch, {
        ...options.applyOptions,
        precondition: options.precondition,
      });
      return { operations: batch.operations, results };
    },
  };
}

export type SyncBatchHandle = Awaited<ReturnType<typeof beginSyncBatch>>;

export function getProjectUuidForId(db: Database, projectId: number): string {
  const project = getProjectById(db, projectId);
  if (!project) {
    throw new Error(`Project ${projectId} not found`);
  }
  return project.uuid;
}

export function getProjectIdForUuid(db: Database, projectUuid: string): number {
  const project = getProjectByUuid(db, projectUuid);
  if (!project) {
    throw new Error(`Project ${projectUuid} not found`);
  }
  return project.id;
}

type ProjectOperationBuilder<Input> = (
  projectUuid: string,
  input: Input,
  options: SyncOperationConstructorOptions
) => Promise<SyncOperationEnvelope>;

function writeProjectOperation<Input>(
  db: Database,
  config: TimConfig,
  projectUuid: string,
  input: Input,
  build: ProjectOperationBuilder<Input>
): Promise<SyncWriteResult> {
  return routeSyncOperation(db, config, (options) => build(projectUuid, input, options));
}

function addProjectOperationToBatch<Input>(
  batch: SyncBatchHandle,
  projectUuid: string,
  input: Input,
  build: ProjectOperationBuilder<Input>
): void {
  batch.add((options) => build(projectUuid, input, options));
}

function defineProjectOperationRoutes<Input>(build: ProjectOperationBuilder<Input>) {
  return {
    write(
      db: Database,
      config: TimConfig,
      projectUuid: string,
      input: Input
    ): Promise<SyncWriteResult> {
      return writeProjectOperation(db, config, projectUuid, input, build);
    },
    addToBatch(batch: SyncBatchHandle, projectUuid: string, input: Input): void {
      addProjectOperationToBatch(batch, projectUuid, input, build);
    },
  };
}

export async function writePlanCreate(
  db: Database,
  config: TimConfig,
  input: Omit<SyncPlanCreatePayload, 'type' | 'tasks'> & {
    projectUuid: string;
    tasks?: Array<Omit<SyncPlanCreateTask, 'taskUuid'> & { taskUuid?: string }>;
  }
): Promise<SyncWriteResult> {
  return routeSyncOperation(db, config, (options) => createPlanOperation(input, options));
}

export function addPlanCreateToBatch(
  batch: SyncBatchHandle,
  input: Omit<SyncPlanCreatePayload, 'type' | 'tasks'> & {
    projectUuid: string;
    tasks?: Array<Omit<SyncPlanCreateTask, 'taskUuid'> & { taskUuid?: string }>;
  }
): void {
  batch.add((options) => createPlanOperation(input, options));
}

const planSetScalarRoutes = defineProjectOperationRoutes(setPlanScalarOperation);
export const writePlanSetScalar = planSetScalarRoutes.write;
export const addPlanSetScalarToBatch = planSetScalarRoutes.addToBatch;

export async function writePlanSetStatus(
  db: Database,
  config: TimConfig,
  projectUuid: string,
  planUuid: string,
  status: PlanRow['status'],
  baseRevision?: number
): Promise<SyncWriteResult> {
  return writePlanSetScalar(db, config, projectUuid, {
    planUuid,
    field: 'status',
    value: status,
    baseRevision,
  });
}

const planPatchTextRoutes = defineProjectOperationRoutes(patchPlanTextOperation);
export const writePlanPatchText = planPatchTextRoutes.write;
export const addPlanPatchTextToBatch = planPatchTextRoutes.addToBatch;

export async function writePlanPatchTextFromCurrent(
  db: Database,
  config: TimConfig,
  projectUuid: string,
  planUuid: string,
  field: Parameters<typeof patchPlanTextOperation>[1]['field'],
  nextValue: string
): Promise<SyncWriteResult> {
  const plan = getPlanByUuid(db, planUuid);
  if (!plan) {
    throw new Error(`Plan ${planUuid} not found`);
  }
  const current = (plan[field] ?? '').toString();
  return writePlanPatchText(db, config, projectUuid, {
    planUuid,
    field,
    base: current,
    new: nextValue,
    baseRevision: plan.revision,
  });
}

const planAddTaskRoutes = defineProjectOperationRoutes(addPlanTaskOperation);
export const writePlanAddTask = planAddTaskRoutes.write;
export const addPlanAddTaskToBatch = planAddTaskRoutes.addToBatch;

const planUpdateTaskTextRoutes = defineProjectOperationRoutes(updatePlanTaskTextOperation);
export const writePlanUpdateTaskText = planUpdateTaskTextRoutes.write;
export const addPlanUpdateTaskTextToBatch = planUpdateTaskTextRoutes.addToBatch;

export async function writePlanUpdateTaskTextFromCurrent(
  db: Database,
  config: TimConfig,
  projectUuid: string,
  planUuid: string,
  taskUuid: string,
  field: Parameters<typeof updatePlanTaskTextOperation>[1]['field'],
  nextValue: string
): Promise<SyncWriteResult> {
  const task = getPlanTasksByUuid(db, planUuid).find((candidate) => candidate.uuid === taskUuid);
  if (!task) {
    throw new Error(`Task ${taskUuid} not found in plan ${planUuid}`);
  }
  const current = (task[field] ?? '').toString();
  return writePlanUpdateTaskText(db, config, projectUuid, {
    planUuid,
    taskUuid,
    field,
    base: current,
    new: nextValue,
    baseRevision: task.revision,
  });
}

const planMarkTaskDoneRoutes = defineProjectOperationRoutes(markPlanTaskDoneOperation);
export const writePlanMarkTaskDone = planMarkTaskDoneRoutes.write;
export const addPlanMarkTaskDoneToBatch = planMarkTaskDoneRoutes.addToBatch;

const planRemoveTaskRoutes = defineProjectOperationRoutes(removePlanTaskOperation);
export const writePlanRemoveTask = planRemoveTaskRoutes.write;
export const addPlanRemoveTaskToBatch = planRemoveTaskRoutes.addToBatch;

const planAddDependencyRoutes = defineProjectOperationRoutes(addPlanDependencyOperation);
export const writePlanAddDependency = planAddDependencyRoutes.write;
export const addPlanAddDependencyToBatch = planAddDependencyRoutes.addToBatch;

const planRemoveDependencyRoutes = defineProjectOperationRoutes(removePlanDependencyOperation);
export const writePlanRemoveDependency = planRemoveDependencyRoutes.write;
export const addPlanRemoveDependencyToBatch = planRemoveDependencyRoutes.addToBatch;

const planAddTagRoutes = defineProjectOperationRoutes(addPlanTagOperation);
export const writePlanAddTag = planAddTagRoutes.write;
export const addPlanAddTagToBatch = planAddTagRoutes.addToBatch;

const planRemoveTagRoutes = defineProjectOperationRoutes(removePlanTagOperation);
export const writePlanRemoveTag = planRemoveTagRoutes.write;
export const addPlanRemoveTagToBatch = planRemoveTagRoutes.addToBatch;

export async function writePlanListAdd(
  db: Database,
  config: TimConfig,
  projectUuid: string,
  input:
    | { planUuid: string; list: 'reviewIssues'; value: SyncReviewIssueValue }
    | { planUuid: string; list: Exclude<SyncPlanListName, 'reviewIssues'>; value: string }
): Promise<SyncWriteResult> {
  return writeProjectOperation(db, config, projectUuid, input as never, addPlanListItemOperation);
}

export function addPlanListAddToBatch(
  batch: SyncBatchHandle,
  projectUuid: string,
  input:
    | { planUuid: string; list: 'reviewIssues'; value: SyncReviewIssueValue }
    | { planUuid: string; list: Exclude<SyncPlanListName, 'reviewIssues'>; value: string }
): void {
  addProjectOperationToBatch(batch, projectUuid, input as never, addPlanListItemOperation);
}

export async function writePlanListRemove(
  db: Database,
  config: TimConfig,
  projectUuid: string,
  input:
    | { planUuid: string; list: 'reviewIssues'; value: SyncReviewIssueValue }
    | { planUuid: string; list: Exclude<SyncPlanListName, 'reviewIssues'>; value: string }
): Promise<SyncWriteResult> {
  return writeProjectOperation(
    db,
    config,
    projectUuid,
    input as never,
    removePlanListItemOperation
  );
}

export function addPlanListRemoveToBatch(
  batch: SyncBatchHandle,
  projectUuid: string,
  input:
    | { planUuid: string; list: 'reviewIssues'; value: SyncReviewIssueValue }
    | { planUuid: string; list: Exclude<SyncPlanListName, 'reviewIssues'>; value: string }
): void {
  addProjectOperationToBatch(batch, projectUuid, input as never, removePlanListItemOperation);
}

const planSetParentRoutes = defineProjectOperationRoutes(setPlanParentOperation);
export const writePlanSetParent = planSetParentRoutes.write;
export const addPlanSetParentToBatch = planSetParentRoutes.addToBatch;

const planDeleteRoutes = defineProjectOperationRoutes(deletePlanOperation);
export const writePlanDelete = planDeleteRoutes.write;
export const addPlanDeleteToBatch = planDeleteRoutes.addToBatch;

export async function writePlanArtifactAttach(
  db: Database,
  config: TimConfig,
  projectUuid: string,
  input: Omit<SyncArtifactAttachPayload, 'type' | 'projectUuid' | 'artifactUuid'> & {
    artifactUuid?: string;
  }
): Promise<SyncWriteResult> {
  return routeSyncOperation(db, config, (options) =>
    buildArtifactAttachOperation({ projectUuid, ...input }, options)
  );
}

export function addPlanArtifactAttachToBatch(
  batch: SyncBatchHandle,
  projectUuid: string,
  input: Omit<SyncArtifactAttachPayload, 'type' | 'projectUuid' | 'artifactUuid'> & {
    artifactUuid?: string;
  }
): void {
  batch.add((options) => buildArtifactAttachOperation({ projectUuid, ...input }, options));
}

export async function writePlanArtifactSoftDelete(
  db: Database,
  config: TimConfig,
  projectUuid: string,
  input: Omit<SyncArtifactSoftDeletePayload, 'type' | 'projectUuid'>
): Promise<SyncWriteResult> {
  return routeSyncOperation(db, config, (options) =>
    buildArtifactSoftDeleteOperation({ projectUuid, ...input }, options)
  );
}

export function addPlanArtifactSoftDeleteToBatch(
  batch: SyncBatchHandle,
  projectUuid: string,
  input: Omit<SyncArtifactSoftDeletePayload, 'type' | 'projectUuid'>
): void {
  batch.add((options) => buildArtifactSoftDeleteOperation({ projectUuid, ...input }, options));
}

export async function writePlanArtifactRestore(
  db: Database,
  config: TimConfig,
  projectUuid: string,
  input: Omit<SyncArtifactRestorePayload, 'type' | 'projectUuid'>
): Promise<SyncWriteResult> {
  return routeSyncOperation(db, config, (options) =>
    buildArtifactRestoreOperation({ projectUuid, ...input }, options)
  );
}

export function addPlanArtifactRestoreToBatch(
  batch: SyncBatchHandle,
  projectUuid: string,
  input: Omit<SyncArtifactRestorePayload, 'type' | 'projectUuid'>
): void {
  batch.add((options) => buildArtifactRestoreOperation({ projectUuid, ...input }, options));
}

export async function writePlanArtifactHardDelete(
  db: Database,
  config: TimConfig,
  projectUuid: string,
  input: Omit<SyncArtifactHardDeletePayload, 'type' | 'projectUuid'>
): Promise<SyncWriteResult> {
  return routeSyncOperation(db, config, (options) =>
    buildArtifactHardDeleteOperation({ projectUuid, ...input }, options)
  );
}

export function addPlanArtifactHardDeleteToBatch(
  batch: SyncBatchHandle,
  projectUuid: string,
  input: Omit<SyncArtifactHardDeletePayload, 'type' | 'projectUuid'>
): void {
  batch.add((options) => buildArtifactHardDeleteOperation({ projectUuid, ...input }, options));
}

export async function writeProjectDelete(
  db: Database,
  config: TimConfig,
  input: Omit<SyncProjectDeletePayload, 'type'>
): Promise<SyncWriteResult> {
  return routeSyncOperation(db, config, (options) => deleteProjectOperation(input, options));
}

export async function writeProjectUpsert(
  db: Database,
  config: TimConfig,
  input: Omit<SyncProjectUpsertPayload, 'type'>
): Promise<SyncWriteResult> {
  return routeSyncOperation(db, config, (options) => upsertProjectOperation(input, options));
}

/** Project metadata fields that `writeProjectUpdate` can change. */
export type ProjectUpdateFields = Pick<
  SyncProjectUpsertPayload,
  'name' | 'description' | 'kind' | 'origin' | 'archivedAt'
>;

/**
 * Changes only the given metadata fields of a project. The other fields keep their current
 * values. A `null` field clears it.
 */
export async function writeProjectUpdate(
  db: Database,
  config: TimConfig,
  projectUuid: string,
  fields: ProjectUpdateFields
): Promise<SyncWriteResult> {
  const project = getProjectByUuid(db, projectUuid);
  if (!project) {
    throw new Error(`Project ${projectUuid} not found`);
  }
  return writeProjectUpsert(db, config, {
    projectUuid,
    repositoryId: project.repository_id,
    remoteUrl: project.remote_url,
    remoteLabel: project.remote_label,
    highestPlanId: project.highest_plan_id,
    ...fields,
  });
}

export async function writePlanPromoteTask(
  db: Database,
  config: TimConfig,
  projectUuid: string,
  input: Parameters<typeof promotePlanTaskOperation>[1]
): Promise<SyncWriteResult> {
  return writeProjectOperation(db, config, projectUuid, input, promotePlanTaskOperation);
}

export async function writeProjectSettingSet(
  db: Database,
  config: TimConfig,
  projectId: number,
  setting: string,
  value: unknown,
  baseRevision: number | 'latest'
): Promise<SyncWriteResult> {
  if (value === undefined) {
    throw new Error('Cannot set a project setting to undefined. Use writeProjectSettingDelete.');
  }
  const projectUuid = getProjectUuidForId(db, projectId);
  const metadata =
    baseRevision === 'latest' ? getProjectSettingWithMetadata(db, projectId, setting) : null;
  return routeSyncOperation(db, config, (options) =>
    setProjectSettingOperation(
      {
        projectUuid,
        setting,
        value,
        baseRevision: baseRevision === 'latest' ? metadata?.revision : baseRevision,
      },
      options
    )
  );
}

export async function writeProjectSettingDelete(
  db: Database,
  config: TimConfig,
  projectId: number,
  setting: string,
  baseRevision: number | 'latest'
): Promise<SyncWriteResult> {
  const projectUuid = getProjectUuidForId(db, projectId);
  const metadata =
    baseRevision === 'latest' ? getProjectSettingWithMetadata(db, projectId, setting) : null;
  return routeSyncOperation(db, config, (options) =>
    deleteProjectSettingOperation(
      {
        projectUuid,
        setting,
        baseRevision: baseRevision === 'latest' ? metadata?.revision : baseRevision,
      },
      options
    )
  );
}
