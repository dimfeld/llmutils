import type { Database } from 'bun:sqlite';
import { $ } from 'bun';
import { createHash } from 'node:crypto';

import { getGitRoot } from '../../common/git.js';
import {
  deriveRepositoryName,
  fallbackRepositoryNameFromGitRoot,
  parseGitRemoteUrl,
} from '../../common/git_url_parser.js';
import { getDatabase } from '../db/database.js';
import { hasRepositoryMarker, realpathWorkspacePath } from './workspace_path.js';
import {
  findDirectoryProjectForPath,
  findLocalProjectByWorkspacePath,
} from '../db/project_location.js';

/**
 * How the repository ID of an identity was found.
 *
 * - `remote`: the ID comes from the origin remote. A project row may or may not exist; use
 *   `getProject()` to find it.
 * - `local`: the location belongs to an existing `local__<uuid>` project (a Git root without an
 *   origin remote, or a directory project). `projectId` is set.
 * - `unregistered`: no remote and no project. `repositoryId` is a provisional value that never
 *   matches a project row, so readers find no project. Writers must use
 *   `getOrCreateProjectForIdentity()`, which creates a `local__<uuid>` project here.
 */
export type RepositoryIdentitySource = 'remote' | 'local' | 'unregistered';

/** Prefix of the provisional repository ID of an unregistered location. */
export const UNREGISTERED_REPOSITORY_ID_PREFIX = 'unregistered__';

interface RepositoryIdentityBase {
  repositoryId: string;
  remoteUrl: string | null;
  /**
   * The Git root. Outside a Git/jj repository: the workspace path of the matched directory
   * project, or the current directory when there is none.
   */
  gitRoot: string;
  /** False when the location is a plain directory outside any Git or jj repository. */
  isGitRepository: boolean;
}

export type RepositoryIdentity =
  | (RepositoryIdentityBase & { source: 'remote' })
  | (RepositoryIdentityBase & { source: 'local'; projectId: number })
  | (RepositoryIdentityBase & { source: 'unregistered' });

export interface WorkspacePathOptions {
  cwd?: string;
}

export async function getCurrentWorkspacePath(options: WorkspacePathOptions = {}): Promise<string> {
  const gitRoot = await getGitRoot(options.cwd);
  return realpathWorkspacePath(gitRoot);
}

export interface RepositoryIdOptions {
  cwd?: string;
  /** Defaults to the shared database. */
  db?: Database;
}

/**
 * Finds the repository identity of a location. This only reads the database; it never creates a
 * project. See `RepositoryIdentitySource` for the possible results.
 */
export async function getRepositoryIdentity(
  options: RepositoryIdOptions = {}
): Promise<RepositoryIdentity> {
  const cwd = options.cwd ?? process.cwd();
  const workspacePath = await getCurrentWorkspacePath({ cwd });
  const isGitRepository = hasRepositoryMarker(workspacePath);
  const remoteUrl = isGitRepository ? await resolveOriginRemote(workspacePath) : null;
  const parsedRemote = remoteUrl ? parseGitRemoteUrl(remoteUrl) : null;

  // A remote that is a filesystem path is usually a workspace clone of another checkout. The
  // clone's workspace row belongs to the project of the source, so look for that first.
  const isPathRemote = parsedRemote?.protocol === 'file';
  if (parsedRemote && !isPathRemote) {
    return {
      source: 'remote',
      repositoryId: deriveRemoteRepositoryId(parsedRemote, workspacePath),
      remoteUrl,
      gitRoot: workspacePath,
      isGitRepository,
    };
  }

  const db = options.db ?? getDatabase();
  if (isGitRepository) {
    const project = findLocalProjectByWorkspacePath(db, workspacePath);
    if (project) {
      return {
        source: 'local',
        projectId: project.id,
        repositoryId: project.repository_id,
        remoteUrl,
        gitRoot: workspacePath,
        isGitRepository,
      };
    }
    if (parsedRemote) {
      return {
        source: 'remote',
        repositoryId: deriveRemoteRepositoryId(parsedRemote, workspacePath),
        remoteUrl,
        gitRoot: workspacePath,
        isGitRepository,
      };
    }
  } else {
    const match = findDirectoryProjectForPath(db, workspacePath);
    if (match) {
      return {
        source: 'local',
        projectId: match.project.id,
        repositoryId: match.project.repository_id,
        remoteUrl: null,
        gitRoot: match.workspacePath,
        isGitRepository,
      };
    }
  }

  return {
    source: 'unregistered',
    repositoryId: provisionalRepositoryId(workspacePath),
    remoteUrl,
    gitRoot: workspacePath,
    isGitRepository,
  };
}

function deriveRemoteRepositoryId(
  parsedRemote: NonNullable<ReturnType<typeof parseGitRemoteUrl>>,
  workspacePath: string
): string {
  return deriveRepositoryName(parsedRemote, {
    fallbackName: fallbackRepositoryNameFromGitRoot(workspacePath),
    uniqueSalt: workspacePath,
  });
}

/**
 * The repository ID of an unregistered location. No project row ever has this ID: new projects
 * get `local__<uuid>`. It depends on the full path, so it is also safe to use as a storage
 * directory name.
 */
export function provisionalRepositoryId(workspacePath: string): string {
  const hash = createHash('sha256').update(workspacePath).digest('hex').slice(0, 16);
  return `${UNREGISTERED_REPOSITORY_ID_PREFIX}${hash}`;
}

export function getUserIdentity(): string | null {
  const candidates = [
    process.env.TIM_USER,
    process.env.USER,
    process.env.USERNAME,
    process.env.LOGNAME,
  ];

  for (const candidate of candidates) {
    const value = candidate?.trim();
    if (value) {
      return value;
    }
  }

  return null;
}

async function resolveOriginRemote(gitRoot: string): Promise<string | null> {
  const result = await $`git remote get-url origin`.cwd(gitRoot).quiet().nothrow();
  if (result.exitCode !== 0) {
    return null;
  }

  const remote = result.stdout.toString().trim();
  return remote.length > 0 ? remote : null;
}
