import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs';

import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { realpathWorkspacePath } from '../assignments/workspace_path.js';
import type { TimConfig } from '../configSchema.js';
import { getProjectById, updateProject, type Project } from '../db/project.js';
import { isLocalRepositoryId } from '../db/project_location.js';
import { SQL_NOW_ISO_UTC } from '../db/sql_utils.js';
import {
  getPrimaryWorkspacePath,
  getWorkspaceByPath,
  WORKSPACE_TYPE_VALUES,
} from '../db/workspace.js';
import { convertLocalProjectToRemote } from './create_project.js';

export interface RelocateProjectResult {
  project: Project;
  oldPath: string | null;
  newPath: string;
  /** True when a `local__` project got the remote-based identity of the new location. */
  converted: boolean;
}

interface RelocationTarget {
  path: string;
  /** Set when a `local__` project moves to a repository that has an origin remote. */
  convertTo: { repositoryId: string; remoteUrl: string } | null;
}

/**
 * Finds the location that `project` should use at `newPathInput`, or throws a clear error. For a
 * repository project this is the Git root that contains the path.
 */
async function resolveRelocationTarget(
  db: Database,
  project: Project,
  newPathInput: string
): Promise<RelocationTarget> {
  if (!fs.existsSync(newPathInput) || !fs.statSync(newPathInput).isDirectory()) {
    throw new Error(`Directory does not exist: ${newPathInput}`);
  }

  const identity = await getRepositoryIdentity({ cwd: realpathWorkspacePath(newPathInput), db });
  const isLocal = isLocalRepositoryId(project.repository_id);

  if (project.kind === 'directory') {
    if (identity.isGitRepository) {
      throw new Error(
        `${identity.gitRoot} is a Git repository. A directory project cannot be inside a repository, because tim finds the repository project there.`
      );
    }
    return { path: realpathWorkspacePath(newPathInput), convertTo: null };
  }

  if (!identity.isGitRepository) {
    throw new Error(`${newPathInput} is not inside a Git or jj repository.`);
  }

  if (!isLocal) {
    if (identity.source !== 'remote' || identity.repositoryId !== project.repository_id) {
      throw new Error(
        `The repository at ${identity.gitRoot} has the identity ${identity.repositoryId}, not ${project.repository_id}.`
      );
    }
  } else if (identity.source === 'remote') {
    // The repository got an origin remote: the project takes the remote-based identity.
    return {
      path: identity.gitRoot,
      convertTo: { repositoryId: identity.repositoryId, remoteUrl: identity.remoteUrl! },
    };
  }

  return { path: identity.gitRoot, convertTo: null };
}

/**
 * Moves the primary workspace of a project to a new location, for example after its folder was
 * moved. Other workspace rows are kept. This never creates a project. When a `local__` project
 * moves to a repository that now has an origin remote, the project gets the remote-based identity
 * (see `convertLocalProjectToRemote`).
 */
export async function relocateProject(
  db: Database,
  config: TimConfig,
  project: Project,
  newPathInput: string
): Promise<RelocateProjectResult> {
  const { path: newPath, convertTo } = await resolveRelocationTarget(db, project, newPathInput);

  const owner = getWorkspaceByPath(db, newPath);
  if (owner && owner.project_id !== project.id) {
    const ownerProject = getProjectById(db, owner.project_id);
    throw new Error(
      `${newPath} is already a workspace of project ${ownerProject?.name ?? ownerProject?.repository_id ?? owner.project_id}.`
    );
  }

  const oldPath = getPrimaryWorkspacePath(db, project.id);
  // The conversion checks for a conflicting project before it writes anything.
  if (convertTo) {
    await convertLocalProjectToRemote(db, config, project, convertTo);
  }
  db.transaction(() => {
    const primaryRows = db
      .prepare('SELECT id FROM workspace WHERE project_id = ? AND workspace_type = ? ORDER BY id')
      .all(project.id, WORKSPACE_TYPE_VALUES.primary) as Array<{ id: number }>;

    if (owner) {
      // The project already has a row at the new path: make it the only primary row.
      db.prepare(
        `UPDATE workspace SET workspace_type = ?, updated_at = ${SQL_NOW_ISO_UTC} WHERE id = ?`
      ).run(WORKSPACE_TYPE_VALUES.primary, owner.id);
      const deleteRow = db.prepare('DELETE FROM workspace WHERE id = ?');
      for (const row of primaryRows) {
        if (row.id !== owner.id) {
          deleteRow.run(row.id);
        }
      }
    } else if (primaryRows.length > 0) {
      const [first, ...rest] = primaryRows;
      db.prepare(
        `UPDATE workspace SET workspace_path = ?, updated_at = ${SQL_NOW_ISO_UTC} WHERE id = ?`
      ).run(newPath, first.id);
      const deleteRow = db.prepare('DELETE FROM workspace WHERE id = ?');
      for (const row of rest) {
        deleteRow.run(row.id);
      }
    } else {
      db.prepare(
        `
          INSERT INTO workspace (project_id, workspace_path, workspace_type, created_at, updated_at)
          VALUES (?, ?, ?, ${SQL_NOW_ISO_UTC}, ${SQL_NOW_ISO_UTC})
        `
      ).run(project.id, newPath, WORKSPACE_TYPE_VALUES.primary);
    }

    updateProject(db, project.id, { lastGitRoot: newPath });
  }).immediate();

  return {
    project: getProjectById(db, project.id)!,
    oldPath,
    newPath,
    converted: convertTo !== null,
  };
}

export interface MissingLocationProject {
  project: Project;
  primaryWorkspacePath: string;
}

/** Projects whose primary workspace directory no longer exists. */
export function listProjectsWithMissingPrimaryWorkspace(db: Database): MissingLocationProject[] {
  const rows = db
    .prepare(
      `
        SELECT project.*, workspace.workspace_path AS primary_workspace_path
        FROM project
        JOIN workspace ON workspace.project_id = project.id AND workspace.workspace_type = ?
        ORDER BY project.id, workspace.id
      `
    )
    .all(WORKSPACE_TYPE_VALUES.primary) as Array<Project & { primary_workspace_path: string }>;

  const result: MissingLocationProject[] = [];
  const seen = new Set<number>();
  for (const { primary_workspace_path: primaryWorkspacePath, ...project } of rows) {
    if (seen.has(project.id)) {
      continue;
    }
    seen.add(project.id);
    if (!fs.existsSync(primaryWorkspacePath)) {
      result.push({ project, primaryWorkspacePath });
    }
  }
  return result;
}
