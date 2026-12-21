import type { Database } from 'bun:sqlite';

import type { ChatLaunchHost } from '$lib/types/chat_launch.js';
import { getProjectById } from '$tim/db/project.js';
import { getPrimaryWorkspacePath } from '$tim/db/workspace.js';

import { listHostViews, type HostState, type HostView } from './hosts.js';

export type { ChatLaunchHost };

export const PROJECT_NOT_ON_HOST = 'Project is not on this host';

const UNAVAILABLE_REASONS: Record<Exclude<HostState, 'online'>, string> = {
  offline: 'Offline',
  never_connected: 'Never connected',
  revoked: 'Revoked',
};

/** True when the last report of a runner host has a primary workspace of the repository. */
function reportHasProject(host: HostView, repositoryId: string): boolean {
  return (
    host.report?.workspaces.some(
      (workspace) => workspace.repositoryId === repositoryId && workspace.workspaceType === 1
    ) ?? false
  );
}

/**
 * Lists the hosts for the host selector of the new chat dialog: the server first, then the runner
 * hosts (the order of `listHosts`). A host that is not online cannot be chosen. With a project, a host can start a project
 * chat only when it has a primary workspace of the project: the server checks its own DB, and a
 * runner host its last report (matched by repository ID).
 */
export function listChatLaunchHosts(
  db: Database,
  isOnline: (hostId: string) => boolean,
  projectId?: number
): ChatLaunchHost[] {
  const project = projectId === undefined ? null : getProjectById(db, projectId);
  const serverHasProject = project ? getPrimaryWorkspacePath(db, project.id) !== null : false;

  const views = listHostViews(db, isOnline);
  const hosts = views.map((view): ChatLaunchHost => {
    const available = view.state === 'online';
    const hasProject = project
      ? view.kind === 'server'
        ? serverHasProject
        : reportHasProject(view, project.repository_id)
      : false;
    return {
      hostId: view.hostId,
      name: view.name,
      kind: view.kind,
      available,
      ...(available
        ? {}
        : { unavailableReason: UNAVAILABLE_REASONS[view.state as Exclude<HostState, 'online'>] }),
      projectAvailable: available && hasProject,
      ...(available && !hasProject
        ? { projectUnavailableReason: project ? PROJECT_NOT_ON_HOST : 'No project' }
        : {}),
    };
  });

  // The runner hub registers the server host. Without a hub, the server is still a valid host.
  if (!hosts.some((host) => host.kind === 'server')) {
    hosts.unshift({
      hostId: null,
      name: 'Server',
      kind: 'server',
      available: true,
      projectAvailable: serverHasProject,
      ...(serverHasProject
        ? {}
        : { projectUnavailableReason: project ? PROJECT_NOT_ON_HOST : 'No project' }),
    });
  }

  return hosts;
}
