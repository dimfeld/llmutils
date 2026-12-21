import type { Database } from 'bun:sqlite';

import { getProjectDisplayName } from '../../common/project_display.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { getDatabase } from '../db/database.js';
import { getProjectById, type Project } from '../db/project.js';

/** The error for a Git feature that a `directory` project does not have. */
export class DirectoryProjectGitError extends Error {
  constructor(project: Pick<Project, 'name' | 'repository_id'>, action: string) {
    super(
      `Project ${getProjectDisplayName(project)} is a directory project and has no Git repository; ${action} is not available.`
    );
    this.name = 'DirectoryProjectGitError';
  }
}

/**
 * Throw `DirectoryProjectGitError` when the project is a `directory` project. A missing project
 * and a project with no kind (rows from before the kind column) count as repository projects.
 */
export function assertProjectSupportsGit(
  project: Pick<Project, 'kind' | 'name' | 'repository_id'> | null,
  action: string
): void {
  if (project?.kind === 'directory') {
    throw new DirectoryProjectGitError(project, action);
  }
}

/**
 * Throw `DirectoryProjectGitError` when `cwd` belongs to a `directory` project. This only reads
 * the database; it never creates a project.
 */
export async function assertLocationSupportsGit(
  cwd: string,
  action: string,
  db: Database = getDatabase()
): Promise<void> {
  const identity = await getRepositoryIdentity({ cwd, db });
  // Only a `local` identity can belong to a directory project.
  if (identity.source !== 'local') {
    return;
  }
  assertProjectSupportsGit(getProjectById(db, identity.projectId), action);
}
