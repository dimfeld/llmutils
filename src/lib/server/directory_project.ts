import type { Database } from 'bun:sqlite';
import { redirect } from '@sveltejs/kit';
import { getProjectById } from '$tim/db/project.js';
import { assertProjectSupportsGit } from '$tim/projects/git_support.js';

/**
 * True when the project is a `directory` project, which has no Git repository. A missing project
 * and a project with no kind (rows from before the kind column) are not directory projects.
 */
export function isDirectoryProject(db: Database, projectId: number): boolean {
  return getProjectById(db, projectId)?.kind === 'directory';
}

/**
 * Route guard for the pages that need Git (see `GIT_ONLY_ROUTE_SLUGS`): redirect to the Sessions
 * tab when the route project is a `directory` project. Does nothing for `all`.
 */
export function redirectIfDirectoryProject(db: Database, routeProjectId: string): void {
  if (routeProjectId === 'all') {
    return;
  }
  const projectId = Number(routeProjectId);
  if (Number.isInteger(projectId) && isDirectoryProject(db, projectId)) {
    redirect(302, `/projects/${projectId}/sessions`);
  }
}

/** Throw a clear error when a Git-dependent action is started for a `directory` project. */
export function assertProjectHasGitRepository(
  db: Database,
  projectId: number,
  action: string
): void {
  assertProjectSupportsGit(getProjectById(db, projectId), action);
}
