import type { Database } from 'bun:sqlite';

import type { TimConfig } from '$tim/configSchema.js';
import { getProjectById, type Project } from '$tim/db/project.js';
import {
  createProject as createProjectOnServer,
  detectProjectSource,
  ProjectCreateRefusedError,
  type ProjectCreateAction,
  type ProjectDetection,
  type ProjectSourceInput,
} from '$tim/projects/create_project.js';
import type { HostPolicy } from '$tim/projects/host_policy.js';
import {
  adoptProject,
  deleteProject,
  setProjectArchived,
  updateProjectMetadata,
  type ProjectMetadataInput,
} from '$tim/projects/project_management.js';
import { getProjectDeleteSummary, type ProjectDeleteSummary } from '$tim/sync/project_delete.js';

import { AdminError } from './admin_error.js';
import { LaunchHostError, resolveLaunchHostRow } from './launch_host.js';
import { createProjectOnHost, detectProjectOnHost } from './project_host_create.js';
import type { ProjectHostSetupDeps } from './project_host_setup.js';

/**
 * Project administration of the server. The web interface and the admin tools of the overseer use
 * these functions. A refusal is an `AdminError`.
 */

export interface CreateProjectRequest {
  source: ProjectSourceInput;
  /** Absent means the server. */
  hostId?: string;
  name?: string;
  description?: string;
  /** False disables the agent of a new or adopted project. */
  projectAgent?: boolean;
  /** Only for a runner host. The default is `required` with that host. */
  hostPolicy?: HostPolicy;
}

async function withCreateRefusals<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ProjectCreateRefusedError || err instanceof LaunchHostError) {
      throw new AdminError(400, err.message);
    }
    throw err;
  }
}

/** Turns the refusals of the management services, which are plain `Error`s, into `AdminError`s. */
async function withServiceRefusals<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof Error) throw new AdminError(400, err.message);
    throw err;
  }
}

/** Finds what a create would do. This writes nothing on the server or on the host. */
export async function detectProject(
  db: Database,
  deps: ProjectHostSetupDeps,
  { source, hostId }: Pick<CreateProjectRequest, 'source' | 'hostId'>
): Promise<ProjectDetection> {
  return withCreateRefusals(async () =>
    resolveLaunchHostRow(db, deps.hub, hostId).kind === 'server'
      ? detectProjectSource(db, source)
      : detectProjectOnHost(db, deps, { hostId: hostId!, source })
  );
}

/** Creates (or adopts or converts) a project on the server or on a runner host. */
export async function createProjectFromRequest(
  db: Database,
  config: TimConfig,
  deps: ProjectHostSetupDeps,
  { source, hostId, name, description, projectAgent, hostPolicy }: CreateProjectRequest
): Promise<{ project: Project; action: Exclude<ProjectCreateAction, 'refuse'> }> {
  return withCreateRefusals(async () => {
    if (resolveLaunchHostRow(db, deps.hub, hostId).kind === 'server') {
      if (hostPolicy) {
        throw new ProjectCreateRefusedError(
          'A host policy can be set here only for a project on a runner host.'
        );
      }
      return createProjectOnServer(db, config, { ...source, name, description, projectAgent });
    }
    return createProjectOnHost(db, config, deps, {
      hostId: hostId!,
      source,
      name,
      description,
      projectAgent,
      hostPolicy: hostPolicy ?? { mode: 'required', hostId: hostId! },
    });
  });
}

export function requireProject(db: Database, projectId: number): Project {
  const project = getProjectById(db, projectId);
  if (!project) throw new AdminError(404, `Project ${projectId} does not exist`);
  return project;
}

/** Changes the name and/or the description. An empty description clears it. */
export async function changeProjectMetadata(
  db: Database,
  config: TimConfig,
  projectId: number,
  input: ProjectMetadataInput
): Promise<Project> {
  if (input.name !== undefined && !input.name.trim()) {
    throw new AdminError(400, 'The project name must not be empty.');
  }
  const project = requireProject(db, projectId);
  return withServiceRefusals(() => updateProjectMetadata(db, config, project, input));
}

export async function changeProjectArchived(
  db: Database,
  config: TimConfig,
  projectId: number,
  archived: boolean
): Promise<Project> {
  return setProjectArchived(db, config, requireProject(db, projectId), archived);
}

/** Makes a discovered project user-created. A project that is already user-created is refused. */
export async function adoptDiscoveredProject(
  db: Database,
  config: TimConfig,
  projectId: number,
  name?: string
): Promise<Project> {
  const project = requireProject(db, projectId);
  if (project.origin === 'created') {
    throw new AdminError(409, 'The project is already user-created.');
  }
  return withServiceRefusals(() => adoptProject(db, config, project, { name }));
}

/** The records that a delete of the project removes. Files on disk are always kept. */
export function summarizeProjectDeletion(db: Database, projectId: number): ProjectDeleteSummary {
  return getProjectDeleteSummary(db, requireProject(db, projectId));
}

/** Deletes the project and all of its database records. Files on disk are kept. */
export async function removeProject(
  db: Database,
  config: TimConfig,
  projectId: number
): Promise<void> {
  await deleteProject(db, config, requireProject(db, projectId));
}
