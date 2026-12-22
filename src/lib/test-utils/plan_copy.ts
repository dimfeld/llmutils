import type { Database } from 'bun:sqlite';

import { loadProjectState, loadVersionedPlanSnapshots } from '$lib/server/runner_plan_api.js';
import { getProjectByUuid } from '$tim/db/project.js';
import { createPlanServerClient } from '$tim/plan_server/client.js';
import { attachPlanServer } from '$tim/plan_server/mode.js';

/**
 * The complete server data of a project, as the plan API gives it. It has no local row IDs and no
 * machine-local fields, so the data of a server and a copy can be compared. Null without a project.
 * An artifact tombstone has only its UUID, because a merge records the local time of the deletion.
 */
export function loadProjectData(db: Database, projectUuid: string): unknown {
  const project = getProjectByUuid(db, projectUuid);
  if (!project) return null;
  const { planVersions, ...state } = loadProjectState(db, project);
  const { plans } = loadVersionedPlanSnapshots(db, project.id, [...planVersions.keys()]);
  const comparablePlans = plans.map(({ version, snapshot: { plan } }) => ({
    version,
    plan: { ...plan, artifactTombstones: plan.artifactTombstones?.map((row) => row.artifactUuid) },
  }));
  return JSON.parse(JSON.stringify({ state, plans: comparablePlans }));
}

/**
 * Makes `db` the copy of a remote host whose server is not available. Use it for code that must
 * not send a request.
 */
export function attachStoppedPlanServer(db: Database): void {
  attachPlanServer(
    db,
    createPlanServerClient({ serverUrl: 'ws://127.0.0.1:1', hostId: 'laptop', token: 'token' })
  );
}
