import type { Database } from 'bun:sqlite';

import { listProjects } from '../db/project.js';
import { listAllWorkspaces } from '../db/workspace.js';
import { cleanStaleLocks } from '../db/workspace_lock.js';
import type { RunnerReport } from './protocol.js';

/**
 * Builds the report of this host from its local DB: the known projects and their workspaces,
 * with the lock state. Stale locks are removed first, the same as other lock reads do.
 */
export function buildRunnerReport(db: Database): RunnerReport {
  cleanStaleLocks(db);

  const projects = listProjects(db);
  const repositoryIds = new Map(projects.map((project) => [project.id, project.repository_id]));
  const lockedWorkspaceIds = new Set(
    db
      .prepare<{ workspace_id: number }, []>('SELECT workspace_id FROM workspace_lock')
      .all()
      .map((row) => row.workspace_id)
  );

  return {
    projects: projects.map((project) => ({
      repositoryId: project.repository_id,
      remoteUrl: project.remote_url,
      gitRoot: project.last_git_root,
    })),
    workspaces: listAllWorkspaces(db).flatMap((workspace) => {
      const repositoryId = repositoryIds.get(workspace.project_id);
      if (!repositoryId) {
        return [];
      }
      return [
        {
          repositoryId,
          path: workspace.workspace_path,
          name: workspace.name,
          branch: workspace.branch,
          workspaceType: workspace.workspace_type,
          locked: lockedWorkspaceIds.has(workspace.id),
          disabled: workspace.disabled_at !== null,
        },
      ];
    }),
  };
}
