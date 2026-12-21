// Checks and changes of directories on this machine for a project setup. `tim runner` uses this for
// the requests of the server, and the CLI uses it directly. It must use relative imports only.

import type { Database } from 'bun:sqlite';
import { existsSync, type Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { parseGitRemoteUrl } from '../../common/git_url_parser.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { realpathWorkspacePath } from '../assignments/workspace_path.js';
import { expandLeadingTilde } from '../launch/paths.js';
import {
  cloneRepository,
  defaultCloneTarget,
  isNonEmptyDirectoryOrFile,
} from './clone_repository.js';

/** What a host found at a path. */
export interface HostDirectoryInfo {
  /** The resolved path of the directory. */
  path: string;
  exists: boolean;
  /** For a missing directory, the Git fields are about the nearest directory above it that exists. */
  isGitRepository: boolean;
  /** Set only for a Git repository. It can be a parent of `path`. */
  gitRoot?: string;
  /** Set only when the ID comes from the origin remote. */
  repositoryId?: string;
  remoteUrl?: string;
  /** True when the host created the directory for this request. */
  created: boolean;
}

export interface InspectDirectoryRequest {
  path: string;
  create?: boolean;
}

export interface CloneRequest {
  url: string;
  /** Without it, the host uses its default clone target. */
  targetPath?: string;
}

/** Expands a leading `~` and refuses a path that is not absolute. */
function resolveHostPath(input: string): string {
  const expanded = expandLeadingTilde(input.trim());
  if (!path.isAbsolute(expanded)) {
    throw new Error('Enter an absolute path.');
  }
  return path.resolve(expanded);
}

async function statOrNull(target: string): Promise<Stats | null> {
  try {
    return await fs.stat(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** The nearest directory above a missing path that exists. */
function nearestExistingAncestor(missing: string): string {
  let current = path.dirname(missing);
  while (!existsSync(current)) current = path.dirname(current);
  return current;
}

/**
 * Finds what is at a path of this machine. `db` is only read, to find the repository identity; this
 * never writes a project. `create` makes a missing directory.
 */
export async function inspectHostDirectory(
  db: Database,
  request: InspectDirectoryRequest
): Promise<HostDirectoryInfo> {
  const target = resolveHostPath(request.path);
  const stats = await statOrNull(target);
  if (stats && !stats.isDirectory()) {
    throw new Error(`Path is not a directory: ${target}`);
  }
  const created = !stats && request.create === true;
  if (created) {
    await fs.mkdir(target, { recursive: true });
  }
  const exists = stats !== null || created;

  // For a missing directory, the answer tells whether the directory would be in a repository.
  const existing = exists ? target : nearestExistingAncestor(target);
  const identity = await getRepositoryIdentity({ cwd: existing, db });
  return {
    path: path.join(realpathWorkspacePath(existing), path.relative(existing, target)),
    exists,
    isGitRepository: identity.isGitRepository,
    ...(identity.isGitRepository ? { gitRoot: identity.gitRoot } : {}),
    ...(identity.remoteUrl ? { remoteUrl: identity.remoteUrl } : {}),
    // Other IDs are only valid on this machine, so the server cannot compare them.
    ...(identity.source === 'remote' ? { repositoryId: identity.repositoryId } : {}),
    created,
  };
}

/** Clones a repository on this machine. Returns the resolved path of the clone. */
export async function cloneOnThisMachine(
  request: CloneRequest,
  options: { env?: Record<string, string> } = {}
): Promise<string> {
  const url = request.url.trim();
  const repository = parseGitRemoteUrl(url)?.repository;
  if (!repository) {
    throw new Error(`Cannot parse the Git URL: ${url}`);
  }
  const target = request.targetPath
    ? resolveHostPath(request.targetPath)
    : defaultCloneTarget(repository);
  if (isNonEmptyDirectoryOrFile(target)) {
    throw new Error(`The clone target exists and is not an empty directory: ${target}`);
  }
  await cloneRepository(url, target, options);
  return realpathWorkspacePath(target);
}
