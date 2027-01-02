// Finds the project of a plan write, and reserves plan IDs. With a plan server, the project must be on
// the server, and the server reserves the IDs. Without one, these functions use the local database.
//
// `plans.ts` and `plan_materialize.ts` import this module, so do not import them here.

import type { Database } from 'bun:sqlite';

import {
  getRepositoryIdentity,
  type RepositoryIdentity,
} from '../assignments/workspace_identifier.js';
import type { TimConfig } from '../configSchema.js';
import { getPlanCopyProject } from '../db/plan_copy.js';
import {
  findProjectAtIdentityLocation,
  getOrCreateProjectForIdentity,
  getProject,
  reserveNextPlanId,
  type Project,
} from '../db/project.js';
import { writeProjectUpsert } from '../sync/write_router.js';
import { getPlanServer } from './mode.js';
import { refreshPlanData, type ProjectRefreshState } from './refresh.js';

function findLocalProject(db: Database, identity: RepositoryIdentity): Project | null {
  return identity.source === 'remote'
    ? getProject(db, identity.repositoryId)
    : findProjectAtIdentityLocation(db, identity);
}

/**
 * Finds a project of the server with all its plans. A project row alone is not sufficient: it can be
 * a machine-local record, or a project whose first refresh is not complete.
 */
function findCopiedProject(db: Database, identity: RepositoryIdentity): Project | null {
  const project = findLocalProject(db, identity);
  return project && getPlanCopyProject(db, project.uuid).last_refreshed_at !== null
    ? project
    : null;
}

/** Refreshes only the project of an identity. */
async function refreshProjectOfIdentity(
  db: Database,
  identity: RepositoryIdentity
): Promise<ProjectRefreshState> {
  if (identity.source === 'remote') {
    const { repositoryId } = identity;
    const [result] = await refreshPlanData(db, { projects: [{ repositoryId }] });
    return result.state;
  }
  // The repository ID is valid only on this machine, so the server cannot use it. Each refresh
  // connects the locations of this host to their projects. Then the location gives the project.
  await refreshPlanData(db, { projects: [] });
  const project = findLocalProject(db, identity);
  if (!project) return 'missing';
  const [result] = await refreshPlanData(db, { projects: [{ projectUuid: project.uuid }] });
  return result.state;
}

/**
 * Returns the project for a write that creates plans.
 *
 * Without a plan server, this creates the project when it does not exist, and promotes a discovered
 * project. With a plan server, the project must be on the server. If the copy does not have it, this
 * refreshes the copy one time. It never creates or promotes a project in the copy.
 *
 * The refresh can add plans and move the location to a different project. Read plans and project
 * IDs after this call.
 */
export async function resolveProjectForPlanWrite(
  db: Database,
  identity: RepositoryIdentity
): Promise<Project> {
  const server = getPlanServer(db);
  if (!server) return getOrCreateProjectForIdentity(db, identity, { origin: 'created' });

  const copied = findCopiedProject(db, identity);
  if (copied) return copied;
  const state = await refreshProjectOfIdentity(db, identity);
  const refreshed = findCopiedProject(db, identity);
  if (refreshed) return refreshed;

  const label =
    identity.source === 'remote'
      ? `the repository ${identity.repositoryId}`
      : `the directory ${identity.gitRoot}`;
  if (state !== 'missing') {
    throw new Error(
      `The local copy of the project for ${label} is not complete, because other processes changed it. Try again.`
    );
  }
  throw new Error(
    `The tim server at ${server.serverUrl} has no project for ${label}. To create the project on the server, use \`tim project create --server\`. If the project is already on the server, use \`tim project location add\` to connect this directory to it.`
  );
}

/**
 * Call this before a command reads the plans of a project to which it then adds plans. With a plan
 * server, it makes sure that the copy has the project, so that a later refresh does not change the
 * plans that the command read. Without a plan server, it does nothing: the first write creates the
 * project.
 */
export async function ensureProjectCopied(db: Database, cwd: string): Promise<void> {
  if (!getPlanServer(db)) return;
  await resolveProjectForPlanWrite(db, await getRepositoryIdentity({ cwd, db }));
}

/**
 * Reserves IDs for new plans of the project of an identity. `localMaxId` has an effect only without
 * a plan server, because the server has all plans.
 */
export async function reservePlanIds(
  db: Database,
  identity: RepositoryIdentity,
  localMaxId: number,
  count = 1
): Promise<{ startId: number; endId: number }> {
  const server = getPlanServer(db);
  if (!server) return reserveNextPlanId(db, identity, localMaxId, count);
  const { uuid: projectUuid } = await resolveProjectForPlanWrite(db, identity);
  const { startId, endId } = await server.reservePlanIds({ projectUuid, count });
  return { startId, endId };
}

/**
 * Returns the project for the registration of a workspace. With a plan server, this changes nothing
 * on the server. A project that the copy does not have becomes a local record, and the next refresh
 * connects it to the project of the server, if there is one.
 */
export async function ensureProjectForWorkspace(
  db: Database,
  config: TimConfig,
  identity: RepositoryIdentity,
  { projectAgent }: { projectAgent?: boolean } = {}
): Promise<Project> {
  if (getPlanServer(db)) {
    return getOrCreateProjectForIdentity(db, identity, { origin: 'discovered' });
  }
  const project = getOrCreateProjectForIdentity(db, identity, {
    origin: 'created',
    projectAgent,
  });
  await writeProjectUpsert(db, config, {
    projectUuid: project.uuid,
    repositoryId: project.repository_id,
    remoteUrl: project.remote_url,
    remoteLabel: project.remote_label,
    highestPlanId: project.highest_plan_id,
  });
  return project;
}
