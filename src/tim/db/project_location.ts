import type { Database } from 'bun:sqlite';
import * as path from 'node:path';

import type { Project } from './project.js';

/** Prefix of the repository ID of every project that has no origin remote. */
export const LOCAL_REPOSITORY_ID_PREFIX = 'local__';

export function localRepositoryIdForUuid(uuid: string): string {
  return `${LOCAL_REPOSITORY_ID_PREFIX}${uuid}`;
}

export function isLocalRepositoryId(repositoryId: string): boolean {
  return repositoryId.startsWith(LOCAL_REPOSITORY_ID_PREFIX);
}

export interface ProjectAtLocation {
  project: Project;
  /** The workspace path that matched. */
  workspacePath: string;
}

/**
 * Finds the `local__` project that has a workspace row at exactly `workspacePath`. This is how a
 * Git root without an origin remote finds its project. The path must be normalized the same way
 * as stored workspace paths (realpath).
 */
export function findLocalProjectByWorkspacePath(
  db: Database,
  workspacePath: string
): Project | null {
  const row = db
    .prepare(
      `
        SELECT project.*
        FROM workspace
        JOIN project ON project.id = workspace.project_id
        WHERE workspace.workspace_path = ?
          AND substr(project.repository_id, 1, ${LOCAL_REPOSITORY_ID_PREFIX.length}) = ?
      `
    )
    .get(workspacePath, LOCAL_REPOSITORY_ID_PREFIX) as Project | null;
  return row ?? null;
}

/** `dir` and each of its ancestors, deepest first. */
export function pathAndAncestors(dir: string): string[] {
  const result: string[] = [];
  let current = path.resolve(dir);
  for (;;) {
    result.push(current);
    const parent = path.dirname(current);
    if (parent === current) {
      return result;
    }
    current = parent;
  }
}

/**
 * Finds the `directory` project whose workspace path is `dir` or the deepest ancestor of `dir`.
 * The path must be normalized the same way as stored workspace paths (realpath).
 */
export function findDirectoryProjectForPath(db: Database, dir: string): ProjectAtLocation | null {
  const candidates = pathAndAncestors(dir);
  const placeholders = candidates.map(() => '?').join(', ');
  const row = db
    .prepare(
      `
        SELECT project.*, workspace.workspace_path AS matched_workspace_path
        FROM workspace
        JOIN project ON project.id = workspace.project_id
        WHERE workspace.workspace_path IN (${placeholders})
          AND project.kind = 'directory'
        ORDER BY length(workspace.workspace_path) DESC
        LIMIT 1
      `
    )
    .get(...candidates) as (Project & { matched_workspace_path: string }) | null;
  if (!row) {
    return null;
  }

  const { matched_workspace_path: workspacePath, ...project } = row;
  return { project, workspacePath };
}
