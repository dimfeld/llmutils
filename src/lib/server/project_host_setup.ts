import type { Database } from 'bun:sqlite';
import * as path from 'node:path';

import type { ProjectHostSetupResult } from '#lib/types/project_hosts.js';
import { getHost, type HostRow } from '$tim/db/host.js';
import {
  deleteProjectHostLocation,
  setProjectHostLocation,
  type SetProjectHostLocationInput,
} from '$tim/db/project_host_location.js';
import { getProjectById, type Project } from '$tim/db/project.js';
import { isLocalRepositoryId } from '$tim/db/project_location.js';
import type { HostDirectoryInfo } from '$tim/projects/host_directory.js';

import { getManagedHostRefusal, LaunchHostError, resolveLaunchHostRow } from './launch_host.js';
import { toLocationView } from './project_hosts.js';
import type { RemoteLaunchClient } from './remote_launch.js';
import type { RunnerHub } from './runner_hub.js';
import { getRemoteLaunchClient, getRunnerHub, getSessionManager } from './session_context.js';

export const REPOSITORY_NOT_COMPARED_NOTE =
  'The repository could not be compared because the project has no remote.';

/** A refused setup or removal. The message is for the user. */
export class ProjectHostSetupError extends Error {
  readonly status = 400;

  constructor(message: string) {
    super(message);
    this.name = 'ProjectHostSetupError';
  }
}

export interface ProjectHostSetupDeps {
  /** Null before the runner hub starts. Then all runner hosts are offline. */
  hub: RunnerHub | null;
  client: RemoteLaunchClient | null;
  /** Called after each change of a location, so that open pages can refresh. */
  onLocationsChanged?: (hostId: string) => void;
}

/** The dependencies of the running web server, for remote functions. */
export function getProjectHostSetupDeps(): ProjectHostSetupDeps {
  return {
    hub: getRunnerHub(),
    client: getRemoteLaunchClient(),
    onLocationsChanged: (hostId) => getSessionManager().emitHostUpdated(hostId),
  };
}

export interface ProjectHostTarget {
  projectId: number;
  hostId: string;
}

export interface SetupContext {
  project: Project;
  host: HostRow;
  client: RemoteLaunchClient;
}

/** The setups that run now in this process, as `projectId:hostId`. */
const setupsInProgress = new Set<string>();

function setupKey({ projectId, hostId }: ProjectHostTarget): string {
  return `${projectId}:${hostId}`;
}

function requireProject(db: Database, projectId: number): Project {
  const project = getProjectById(db, projectId);
  if (!project) throw new ProjectHostSetupError(`Project ${projectId} does not exist.`);
  return project;
}

function requireNoSetupInProgress(target: ProjectHostTarget, host: HostRow): void {
  if (setupsInProgress.has(setupKey(target))) {
    throw new ProjectHostSetupError(
      `A setup of this project on host ${host.name} is in progress. Wait until it ends.`
    );
  }
}

/** Runs one setup of a project on a host at a time. */
export async function withSetupLock<T>(
  target: ProjectHostTarget,
  action: () => Promise<T>
): Promise<T> {
  const key = setupKey(target);
  setupsInProgress.add(key);
  try {
    return await action();
  } finally {
    setupsInProgress.delete(key);
  }
}

/** The checks of each setup. They run before any write and before any message to the host. */
export function validateSetup(
  db: Database,
  deps: ProjectHostSetupDeps,
  target: ProjectHostTarget
): SetupContext {
  const project = requireProject(db, target.projectId);
  let resolved;
  try {
    resolved = resolveLaunchHostRow(db, deps.hub, target.hostId);
  } catch (err) {
    if (err instanceof LaunchHostError) throw new ProjectHostSetupError(err.message);
    throw err;
  }
  if (resolved.kind === 'server') {
    throw new ProjectHostSetupError(
      `Host ${resolved.host?.name ?? 'server'} is the server. The server location is the primary workspace and cannot be changed here.`
    );
  }
  if (!deps.client) {
    throw new ProjectHostSetupError(`Host ${resolved.host.name} is offline.`);
  }
  requireNoSetupInProgress(target, resolved.host);
  return { project, host: resolved.host, client: deps.client };
}

/** The server sets up a managed machine itself, so the user cannot. */
function requireUserSetup(db: Database, hostId: string): void {
  const refusal = getManagedHostRefusal(db, hostId);
  if (refusal) throw new ProjectHostSetupError(refusal);
}

/** Only the host can expand `~`, so the server accepts it and does not change it. */
function validateHostPath(input: string): string {
  const trimmed = input.trim();
  if (!path.isAbsolute(trimmed) && trimmed !== '~' && !trimmed.startsWith('~/')) {
    throw new ProjectHostSetupError('Enter an absolute path, or a path that starts with ~/.');
  }
  return trimmed;
}

/** Store a location after a wait for the host. The project or the host can be gone by then. */
export function saveLocation(
  db: Database,
  deps: ProjectHostSetupDeps,
  context: SetupContext,
  location: Pick<SetProjectHostLocationInput, 'path' | 'state' | 'error'>
): ProjectHostSetupResult {
  if (!getProjectById(db, context.project.id)) {
    throw new ProjectHostSetupError('The project was deleted during the setup.');
  }
  const hostId = context.host.host_id;
  if (!getHost(db, hostId)) {
    throw new ProjectHostSetupError(`Host ${context.host.name} was removed during the setup.`);
  }
  const row = setProjectHostLocation(db, { projectId: context.project.id, hostId, ...location });
  deps.onLocationsChanged?.(hostId);
  return { location: toLocationView(row) };
}

/** Find the path to store for an inspected directory, or refuse the directory. */
export function checkDirectory(
  { project, host }: Pick<SetupContext, 'project' | 'host'>,
  info: HostDirectoryInfo
): { path: string; note?: string } {
  if (!info.exists) {
    throw new ProjectHostSetupError(`Directory ${info.path} does not exist on host ${host.name}.`);
  }
  // The Git root can be a parent of the directory, so a directory project does not use it.
  if (project.kind === 'directory') return { path: info.path };

  if (!info.isGitRepository || !info.gitRoot) {
    throw new ProjectHostSetupError(
      `Directory ${info.path} on host ${host.name} is not a Git repository.`
    );
  }
  if (isLocalRepositoryId(project.repository_id)) {
    return { path: info.gitRoot, note: REPOSITORY_NOT_COMPARED_NOTE };
  }
  if (!info.repositoryId) {
    throw new ProjectHostSetupError(
      `The repository at ${info.gitRoot} on host ${host.name} has no remote to compare with the project.`
    );
  }
  if (info.repositoryId !== project.repository_id) {
    throw new ProjectHostSetupError(
      `The repository at ${info.gitRoot} on host ${host.name} is a different repository: ${info.repositoryId}, not ${project.repository_id}.`
    );
  }
  return { path: info.gitRoot };
}

/**
 * Use a directory that is on the host as the location of the project. A refusal writes nothing.
 * `create` applies only to a directory project.
 */
export async function useExistingDirectory(
  db: Database,
  deps: ProjectHostSetupDeps,
  input: ProjectHostTarget & { path: string; create?: boolean }
): Promise<ProjectHostSetupResult> {
  requireUserSetup(db, input.hostId);
  const context = validateSetup(db, deps, input);
  const requestedPath = validateHostPath(input.path);
  const create = input.create === true && context.project.kind === 'directory';

  const key = setupKey(input);
  setupsInProgress.add(key);
  try {
    const result = await context.client.requestDirectoryInfo(input.hostId, {
      path: requestedPath,
      create,
    });
    if (!result.ok) {
      throw new ProjectHostSetupError(`Host ${context.host.name}: ${result.error}`);
    }
    const checked = checkDirectory(context, result.info);
    return {
      ...saveLocation(db, deps, context, { path: checked.path, state: 'ready' }),
      ...(checked.note ? { note: checked.note } : {}),
    };
  } finally {
    setupsInProgress.delete(key);
  }
}

/**
 * Clone the repository of the project on the host. A failed clone is a result with a `failed`
 * location, not an exception. A `setting_up` row from before a server restart does not block this.
 */
export async function cloneOnHost(
  db: Database,
  deps: ProjectHostSetupDeps,
  input: ProjectHostTarget & { targetPath?: string }
): Promise<ProjectHostSetupResult> {
  requireUserSetup(db, input.hostId);
  const context = validateSetup(db, deps, input);
  const { project } = context;
  if (project.kind === 'directory') {
    throw new ProjectHostSetupError('A directory project has no repository to clone.');
  }
  if (!project.remote_url) {
    throw new ProjectHostSetupError('The project has no remote URL to clone.');
  }
  const targetPath = input.targetPath?.trim() ? validateHostPath(input.targetPath) : undefined;
  // The host expands `~`, so the absolute path is not known until the clone ends.
  const knownPath = targetPath && path.isAbsolute(targetPath) ? targetPath : '';

  const key = setupKey(input);
  setupsInProgress.add(key);
  try {
    saveLocation(db, deps, context, { path: knownPath, state: 'setting_up' });
    const result = await context.client.requestClone(input.hostId, {
      url: project.remote_url,
      targetPath,
    });
    return saveLocation(
      db,
      deps,
      context,
      result.ok
        ? { path: result.path, state: 'ready' }
        : { path: knownPath, state: 'failed', error: result.error }
    );
  } finally {
    setupsInProgress.delete(key);
  }
}

/** Forget the location of the project on a runner host. Files on the host are not deleted. */
export function removeLocation(
  db: Database,
  deps: Pick<ProjectHostSetupDeps, 'onLocationsChanged'>,
  input: ProjectHostTarget
): void {
  requireProject(db, input.projectId);
  const host = getHost(db, input.hostId);
  if (!host) throw new ProjectHostSetupError(`Host ${input.hostId} does not exist.`);
  if (host.kind === 'server') {
    throw new ProjectHostSetupError(
      `Host ${host.name} is the server. The server location cannot be removed.`
    );
  }
  requireNoSetupInProgress(input, host);
  if (deleteProjectHostLocation(db, input.projectId, input.hostId)) {
    deps.onLocationsChanged?.(input.hostId);
  }
}
