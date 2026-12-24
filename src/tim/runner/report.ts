import type { Database } from 'bun:sqlite';

import { getPlanByPlanId } from '../db/plan.js';
import { listProjects } from '../db/project.js';
import { listAllWorkspaces, type WorkspaceRow } from '../db/workspace.js';
import { cleanStaleLocks, getWorkspaceLock, type WorkspaceLockRow } from '../db/workspace_lock.js';
import type { RunnerReport, RunnerReportWorkspace } from './protocol.js';

/** The plan of a locked workspace, resolved in the project of the workspace. */
function findActivePlan(
  db: Database,
  workspace: WorkspaceRow,
  lock: WorkspaceLockRow
): RunnerReportWorkspace['activePlan'] | null {
  const planId = Number(workspace.plan_id);
  if (!workspace.plan_id || !Number.isInteger(planId)) return null;
  const plan = getPlanByPlanId(db, workspace.project_id, planId);
  return plan
    ? { planUuid: plan.uuid, planId, command: lock.command, since: lock.started_at }
    : null;
}

/**
 * Builds the report of this host from its local DB: the known projects and their workspaces,
 * with the lock state. Stale locks are removed first, the same as other lock reads do.
 */
export function buildRunnerReport(db: Database): RunnerReport {
  cleanStaleLocks(db);

  const projects = listProjects(db);
  const repositoryIds = new Map(projects.map((project) => [project.id, project.repository_id]));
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
      const lock = getWorkspaceLock(db, workspace.id);
      const activePlan = lock ? findActivePlan(db, workspace, lock) : null;
      return [
        {
          repositoryId,
          path: workspace.workspace_path,
          name: workspace.name,
          branch: workspace.branch,
          workspaceType: workspace.workspace_type,
          locked: lock !== null,
          disabled: workspace.disabled_at !== null,
          ...(activePlan ? { activePlan } : {}),
        },
      ];
    }),
  };
}
