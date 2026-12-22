// The plan actions of the runner HTTP API. A remote host uses them to find and get the plan data
// that changed since its last request. They only read. See `docs/runner.md`.
//
// Use only the `db` of the context here, and never `getDatabase()`.

import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';

import { listLocationsForHost } from '$tim/db/project_host_location.js';
import { getProject, getProjectByUuid, listProjects, type Project } from '$tim/db/project.js';
import { getProjectSettingsWithMetadata } from '$tim/db/project_settings.js';
import {
  PLAN_API_VERSION,
  type PlanManifestRequest,
  type PlanManifestResponse,
  type PlanSnapshotsRequest,
  type PlanSnapshotsResponse,
  type ProjectSettingSetSnapshot,
  type TrackedProject,
  type TrackedProjectResult,
  type VersionedPlanSnapshot,
} from '$tim/plan_server/api_schema.js';
import { planKey, projectKey } from '$tim/sync/entity_keys.js';
import { loadSnapshot, type ProjectSnapshot } from '$tim/sync/snapshots.js';

import type { RunnerApiContext } from './runner_api.js';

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
