import * as path from 'node:path';
import { getGitRoot } from '../common/git.js';
import { hasRepositoryMarker, realpathWorkspacePath } from './assignments/workspace_path.js';
import type { TimConfig } from './configSchema.js';
import { getDatabase } from './db/database.js';
import { findDirectoryProjectForPath } from './db/project_location.js';
import { getExternalStorageBaseDir } from './external_storage_utils.js';

export interface PlanPathContext {
  gitRoot: string;
  repositoryConfigDir?: string;
  configBaseDir: string;
}

export async function resolvePlanPathContext(config: TimConfig): Promise<PlanPathContext> {
  const gitRoot = (await getGitRoot()) || process.cwd();

  const configBaseDir =
    config.isUsingExternalStorage && config.externalRepositoryConfigDir
      ? config.externalRepositoryConfigDir
      : gitRoot;

  return {
    gitRoot,
    repositoryConfigDir: config.externalRepositoryConfigDir,
    configBaseDir,
  };
}

/**
 * Returns the canonical on-disk directory for plan files: `<repoRoot>/.tim/plans`. For a
 * location inside a `directory` project, plan files go to the project's external storage
 * (`<external storage>/local__<uuid>/.tim/plans`) and never into the user's directory.
 */
export function getPlanStorageDir(repoRoot: string): string {
  return path.join(getPlanFilesRoot(repoRoot), '.tim', 'plans');
}

/**
 * The directory that holds `.tim/plans` for a location. This checks the database on each call,
 * so a project that a command created a moment ago is found.
 */
export function getPlanFilesRoot(repoRoot: string): string {
  return getDirectoryProjectStorageRoot(repoRoot) ?? repoRoot;
}

function getDirectoryProjectStorageRoot(repoRoot: string): string | null {
  // Directory projects are never inside a Git or jj repository.
  if (hasRepositoryMarker(repoRoot)) {
    return null;
  }

  let resolved: string;
  try {
    resolved = realpathWorkspacePath(repoRoot);
  } catch {
    return null;
  }

  const match = findDirectoryProjectForPath(getDatabase(), resolved);
  return match ? path.join(getExternalStorageBaseDir(), match.project.repository_id) : null;
}

export function getLegacyAwareSearchDir(gitRoot: string, _configBaseDir?: string): string {
  return getPlanStorageDir(gitRoot);
}

export function resolveConfiguredPath(
  context: PlanPathContext,
  configuredPath?: string | null
): string | undefined {
  if (!configuredPath) {
    return undefined;
  }

  if (path.isAbsolute(configuredPath)) {
    return configuredPath;
  }

  return path.join(context.configBaseDir, configuredPath);
}
