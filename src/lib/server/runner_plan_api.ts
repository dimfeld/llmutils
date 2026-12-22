// The plan actions of the runner HTTP API. A remote host uses them to find and get the plan data
// that changed since its last request, and to write plan data. See `docs/runner.md`.
//
// Use only the `db` of the context here, and never `getDatabase()`.

import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';

import {
  artifactFileSizeSync,
  getArtifactExtension,
  resolveArtifactPath,
} from '$tim/artifacts/storage.js';
import { getArtifactByUuid } from '$tim/db/artifact.js';
import { getPlanByUuid } from '$tim/db/plan.js';
import { listLocationsForHost } from '$tim/db/project_host_location.js';
import {
  getOrCreateProject,
  getProject,
  getProjectByUuid,
  getProjectMaxPlanId,
  listProjects,
  reserveNextPlanIdForProject,
  type Project,
} from '$tim/db/project.js';
import {
  getProjectSettingsWithMetadata,
  getProjectSettingWithMetadata,
} from '$tim/db/project_settings.js';
import {
  PLAN_API_VERSION,
  type PlanManifestRequest,
  type PlanManifestResponse,
  type PlanSnapshotsRequest,
  type PlanSnapshotsResponse,
  type PlanWriteRequest,
  type PlanWriteResponse,
  type ProjectSettingSetSnapshot,
  type ReservePlanIdsRequest,
  type ReservePlanIdsResponse,
  type TrackedProject,
  type TrackedProjectResult,
  type VersionedPlanSnapshot,
} from '$tim/plan_server/api_schema.js';
import { applyBatch } from '$tim/sync/apply.js';
import { planKey, projectKey } from '$tim/sync/entity_keys.js';
import { SyncWriteRejectedError } from '$tim/sync/errors.js';
import {
  loadSnapshot,
  type ProjectSettingSnapshot,
  type ProjectSnapshot,
} from '$tim/sync/snapshots.js';
import { hasSyncTombstone } from '$tim/sync/tombstones.js';
import {
  assertValidBatchEnvelope,
  type SyncOperationEnvelope,
  type SyncOperationPayload,
} from '$tim/sync/types.js';

import type { RunnerApiContext } from './runner_api.js';
import { RunnerApiError } from './runner_api_error.js';

export interface ProjectState {
  project: ProjectSnapshot;
  /** In the order of the setting names. */
  settings: ProjectSettingSetSnapshot[];
  /** The version token of each plan UUID, in the order of the UUIDs. */
  planVersions: Map<string, string>;
  /** Changes when one of the other values changes. */
  version: string;
}

/**
 * Returns the version token of each plan of a project, in the order of the plan UUIDs. A token
 * changes when the snapshot of its plan changes. Artifact operations do not change the plan
 * revision, so the token also contains values from the artifact rows.
 */
export function loadPlanVersions(db: Database, projectId: number): Map<string, string> {
  const rows = db
    .prepare(
      `
        SELECT
          plan.uuid,
          plan.revision,
          plan.plan_id,
          plan.updated_at,
          COUNT(plan_artifact.uuid) AS artifact_count,
          COALESCE(SUM(plan_artifact.revision), 0) AS artifact_revisions,
          COALESCE(MAX(plan_artifact.updated_at), '') AS artifact_updated_at
        FROM plan
        LEFT JOIN plan_artifact ON plan_artifact.plan_uuid = plan.uuid
        WHERE plan.project_id = ?
        GROUP BY plan.uuid
        ORDER BY plan.uuid
      `
    )
    .all(projectId) as Array<{
    uuid: string;
    revision: number;
    plan_id: number;
    updated_at: string;
    artifact_count: number;
    artifact_revisions: number;
    artifact_updated_at: string;
  }>;
  return new Map(
    rows.map((row) => [
      row.uuid,
      [
        PLAN_API_VERSION,
        row.revision,
        row.plan_id,
        row.updated_at,
        row.artifact_count,
        row.artifact_revisions,
        row.artifact_updated_at,
      ].join('|'),
    ])
  );
}

function loadProjectSnapshot(db: Database, project: Project): ProjectSnapshot {
  const snapshot = loadSnapshot(db, projectKey(project.uuid));
  if (snapshot?.type !== 'project') {
    throw new Error(`Cannot load the snapshot of project ${project.uuid}`);
  }
  return snapshot;
}

/** The same values as `loadSnapshot()` for each setting, with one query. */
function loadSettingSnapshots(db: Database, project: Project): ProjectSettingSetSnapshot[] {
  return Object.entries(getProjectSettingsWithMetadata(db, project.id))
    .toSorted(([a], [b]) => (a < b ? -1 : 1))
    .map(([setting, metadata]) => ({
      type: 'project_setting',
      projectUuid: project.uuid,
      setting,
      ...metadata,
    }));
}

/** Call this in a transaction, so that all values are from the same state of the database. */
export function loadProjectState(db: Database, project: Project): ProjectState {
  const snapshot = loadProjectSnapshot(db, project);
  const settings = loadSettingSnapshots(db, project);
  const planVersions = loadPlanVersions(db, project.id);
  // A setting that was deleted and set again starts at revision 1, so use the complete settings.
  const version = createHash('sha256')
    .update(JSON.stringify([PLAN_API_VERSION, snapshot, settings, [...planVersions]]))
    .digest('hex');
  return { project: snapshot, settings, planVersions, version };
}

function findTrackedProject(db: Database, tracked: TrackedProject): Project | null {
  return 'projectUuid' in tracked
    ? getProjectByUuid(db, tracked.projectUuid)
    : getProject(db, tracked.repositoryId);
}

function getTrackedProjectResult(
  db: Database,
  project: Project | null,
  knownVersion: string | null
): TrackedProjectResult {
  if (!project) return { status: 'missing' };
  const { settings, planVersions, version } = loadProjectState(db, project);
  if (version === knownVersion) {
    return { status: 'unchanged', projectUuid: project.uuid, version };
  }
  return {
    status: 'changed',
    projectUuid: project.uuid,
    version,
    settings,
    plans: Array.from(planVersions, ([uuid, planVersion]) => ({ uuid, version: planVersion })),
  };
}

export function getPlanManifest(
  { db, host }: RunnerApiContext,
  request: PlanManifestRequest
): PlanManifestResponse {
  // One transaction, so that a write of a different process cannot come between the reads.
  return db.transaction((): PlanManifestResponse => {
    const tracked = request.trackedProjects.map((entry) => ({
      project: findTrackedProject(db, entry),
      knownVersion: entry.knownVersion,
    }));
    const trackedIds = new Set(tracked.map(({ project }) => project?.id));
    const locations = new Map(
      listLocationsForHost(db, host.host_id).map((location) => [location.project_id, location])
    );
    return {
      ok: true,
      projects: listProjects(db)
        .filter((project) => project.origin !== 'discovered' || trackedIds.has(project.id))
        .map((project) => {
          const location = locations.get(project.id);
          return {
            project: loadProjectSnapshot(db, project),
            location: location ? { path: location.path, state: location.state } : null,
          };
        }),
      trackedProjects: tracked.map(({ project, knownVersion }) =>
        getTrackedProjectResult(db, project, knownVersion)
      ),
    };
  })();
}

/**
 * Loads the snapshots of plans of one project, each with its version token. Call this in a
 * transaction, so that each token belongs to its snapshot.
 */
export function loadVersionedPlanSnapshots(
  db: Database,
  projectId: number,
  planUuids: string[]
): Pick<PlanSnapshotsResponse, 'plans' | 'missingPlanUuids'> {
  const versions = loadPlanVersions(db, projectId);
  const plans: VersionedPlanSnapshot[] = [];
  const missingPlanUuids: string[] = [];
  for (const uuid of new Set(planUuids)) {
    const version = versions.get(uuid);
    if (version === undefined) {
      missingPlanUuids.push(uuid);
      continue;
    }
    const snapshot = loadSnapshot(db, planKey(uuid));
    if (snapshot?.type !== 'plan') throw new Error(`Cannot load the snapshot of plan ${uuid}`);
    plans.push({ version, snapshot });
  }
  return { plans, missingPlanUuids };
}

export function getPlanSnapshots(
  { db }: RunnerApiContext,
  { projectUuid, planUuids }: PlanSnapshotsRequest
): PlanSnapshotsResponse {
  return db.transaction((): PlanSnapshotsResponse => {
    const project = getProjectByUuid(db, projectUuid);
    if (!project) return { ok: true, plans: [], missingPlanUuids: [...new Set(planUuids)] };
    return { ok: true, ...loadVersionedPlanSnapshots(db, project.id, planUuids) };
  })();
}

function projectNotFoundMessage(projectUuid: string): string {
  return `The server does not have the project ${projectUuid}. To create the project on the server, use \`tim project create --server\`.`;
}

/** The operations that a host cannot send, with the reason. */
const REFUSED_OPERATIONS: Partial<Record<SyncOperationPayload['type'], string>> = {
  'project.delete':
    'A remote host cannot delete a project. Run `tim project delete` on the server.',
};

function rejectOperation(operation: SyncOperationEnvelope, message: string): never {
  throw new SyncWriteRejectedError(message, {
    operationUuid: operation.operationUuid,
    targetKey: operation.targetKey,
  });
}

/**
 * Refuses a new artifact when its file is not in the storage directory. The upload already checked
 * the SHA-256. The engine decides about an artifact that exists or was deleted, so that a repeated
 * request gets its recorded result.
 */
function requireStoredArtifactFile(db: Database, operation: SyncOperationEnvelope): void {
  const { op } = operation;
  if (
    op.type !== 'plan_artifact.attach' ||
    getArtifactByUuid(db, op.artifactUuid) ||
    hasSyncTombstone(db, 'plan_artifact', op.artifactUuid)
  ) {
    return;
  }
  const storagePath = resolveArtifactPath(
    op.projectUuid,
    op.planUuid,
    op.artifactUuid,
    getArtifactExtension(op.filename),
    db
  );
  const storedSize = artifactFileSizeSync(storagePath);
  if (storedSize === op.size) return;
  rejectOperation(
    operation,
    storedSize === null
      ? `The server does not have the file of the artifact ${op.filename}. Upload the file first.`
      : `The file of the artifact ${op.filename} has ${storedSize} bytes on the server, and not ${op.size} bytes.`
  );
}

/** The plans that an operation names as its target, its source, or its new plan. */
function getNamedPlanUuids(op: SyncOperationPayload): string[] {
  if ('planUuid' in op) return [op.planUuid];
  return op.type === 'plan.promote_task' ? [op.sourcePlanUuid, op.newPlanUuid] : [];
}

function loadNamedSettings(
  db: Database,
  project: Project,
  operations: SyncOperationEnvelope[]
): ProjectSettingSnapshot[] {
  const names = operations.flatMap(({ op }) => ('setting' in op ? [op.setting] : []));
  return [...new Set(names)].map((setting) => {
    const metadata = getProjectSettingWithMetadata(db, project.id, setting);
    const identity = { type: 'project_setting', projectUuid: project.uuid, setting } as const;
    return metadata ? { ...identity, ...metadata } : { ...identity, deleted: true };
  });
}

/**
 * Applies one batch of operations, and returns the new state of the changed data.
 *
 * The response also contains the plans that the operations name but did not change. An operation
 * without an effect, or a batch that was applied before, changes no version token. But the copy of
 * the host can still have an old state of these plans.
 */
export function writePlanData(
  { db }: RunnerApiContext,
  { batch: batchInput, applyOptions }: PlanWriteRequest
): PlanWriteResponse {
  const batch = assertValidBatchEnvelope(batchInput);
  const { operations } = batch;
  for (const operation of operations) {
    const reason = REFUSED_OPERATIONS[operation.op.type];
    if (reason) rejectOperation(operation, reason);
  }
  const { projectUuid } = operations[0];

  // The response is made in the transaction, so an error there also rolls back the write. A host
  // can thus treat status 500 as "not saved".
  return db
    .transaction((): PlanWriteResponse => {
      const project = getProjectByUuid(db, projectUuid);
      if (!project) {
        return rejectOperation(operations[0], projectNotFoundMessage(projectUuid));
      }
      for (const operation of operations) requireStoredArtifactFile(db, operation);
      const before = loadPlanVersions(db, project.id);
      const { results } = applyBatch(db, batch, applyOptions);
      const after = loadPlanVersions(db, project.id);

      const named = operations.flatMap(({ op }) => getNamedPlanUuids(op));
      const changed = [...after.keys()].filter((uuid) => after.get(uuid) !== before.get(uuid));
      const deleted = [...before.keys()].filter((uuid) => !after.has(uuid));
      const { plans } = loadVersionedPlanSnapshots(db, project.id, [
        ...changed,
        ...named.filter((uuid) => after.has(uuid)),
      ]);
      return {
        ok: true,
        results,
        project: loadProjectSnapshot(db, project),
        plans,
        // A named plan can also belong to a different project. Such a plan is not deleted.
        deletedPlanUuids: [
          ...new Set([...deleted, ...named.filter((uuid) => !getPlanByUuid(db, uuid))]),
        ],
        settings: loadNamedSettings(db, project, operations),
      };
    })
    .immediate();
}

/**
 * Reserves plan IDs for new plans of a host. A discovered project becomes a created project, because
 * it now gets plans. The highest plan ID comes only from this database: the copy of a host can be old.
 */
export function reservePlanIds(
  { db }: RunnerApiContext,
  { projectUuid, count }: ReservePlanIdsRequest
): ReservePlanIdsResponse {
  return db
    .transaction((): ReservePlanIdsResponse => {
      const project = getProjectByUuid(db, projectUuid);
      if (!project) throw new RunnerApiError(404, projectNotFoundMessage(projectUuid));
      if (project.origin !== 'created') {
        getOrCreateProject(db, project.repository_id, { origin: 'created' });
      }
      const maxPlanId = getProjectMaxPlanId(db, project.id);
      return { ok: true, ...reserveNextPlanIdForProject(db, project.id, maxPlanId, count) };
    })
    .immediate();
}
