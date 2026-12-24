import type { Database } from 'bun:sqlite';

import type { ChatLaunchHost, ChatLaunchHostOptions } from '#lib/types/chat_launch.js';
import { getHost } from '$tim/db/host.js';
import { listManagedHostIds } from '$tim/db/managed_machine.js';
import { getProjectHostLocation } from '$tim/db/project_host_location.js';
import { getProjectById } from '$tim/db/project.js';
import { getPrimaryWorkspacePath } from '$tim/db/workspace.js';
import { getProjectHostPolicy } from '$tim/projects/host_policy.js';

import { listHostViews, type HostState } from './hosts.js';
import { getProjectSetupInfo } from './project_hosts.js';

export const PROJECT_NOT_ON_HOST = 'Project is not on this host';
export const PROJECT_SETTING_UP = 'Setting up';
export const PROJECT_SETUP_FAILED = 'Project setup failed';

export const MANAGED_HOST_UNAVAILABLE = 'Reserved for managed launches';

const UNAVAILABLE_REASONS: Record<Exclude<HostState, 'online'>, string> = {
  offline: 'Offline',
  never_connected: 'Never connected',
  revoked: 'Revoked',
};

/** List hosts and the policy-selected host for a chat or an action of a project. */
export function listLaunchHosts(
  db: Database,
  isOnline: (hostId: string) => boolean,
  projectId?: number
): ChatLaunchHostOptions {
  const project = projectId === undefined ? null : getProjectById(db, projectId);
  const policy = project ? getProjectHostPolicy(db, project.id) : null;
  const serverHasProject = project ? getPrimaryWorkspacePath(db, project.id) !== null : false;
  const views = listHostViews(db, isOnline);
  const serverView = views.find((view) => view.kind === 'server');
  const serverHostId = serverView?.hostId ?? null;

  const managedHostIds = listManagedHostIds(db);
  const hosts = views.map((view): ChatLaunchHost => {
    const managed = managedHostIds.has(view.hostId);
    const available = view.state === 'online' && !managed;
    const unavailableReason = managed
      ? MANAGED_HOST_UNAVAILABLE
      : UNAVAILABLE_REASONS[view.state as Exclude<HostState, 'online'>];
    const location =
      project && view.kind === 'runner'
        ? getProjectHostLocation(db, project.id, view.hostId)
        : null;
    const hasProject = project
      ? view.kind === 'server'
        ? serverHasProject
        : location?.state === 'ready'
      : false;
    const requiredElsewhere = policy?.mode === 'required' && view.hostId !== policy.hostId;

    let projectUnavailableReason: string | undefined;
    if (!project) {
      projectUnavailableReason = 'No project';
    } else if (requiredElsewhere) {
      const requiredHost = getHost(db, policy.hostId);
      projectUnavailableReason = `Project requires host ${requiredHost?.name ?? policy.hostId}`;
    } else if (!available) {
      projectUnavailableReason = unavailableReason;
    } else if (location?.state === 'setting_up') {
      projectUnavailableReason = PROJECT_SETTING_UP;
    } else if (location?.state === 'failed') {
      projectUnavailableReason = PROJECT_SETUP_FAILED;
    } else if (!hasProject) {
      projectUnavailableReason = PROJECT_NOT_ON_HOST;
    }

    return {
      hostId: view.hostId,
      name: view.name,
      kind: view.kind,
      available,
      ...(!available ? { unavailableReason } : {}),
      projectAvailable: available && hasProject && !requiredElsewhere,
      ...(projectUnavailableReason ? { projectUnavailableReason } : {}),
      ...(location ? { locationState: location.state } : {}),
      ...(location?.error ? { setupError: location.error } : {}),
      setupAvailable: Boolean(
        project &&
        view.kind === 'runner' &&
        available &&
        !requiredElsewhere &&
        (!location || location.state === 'failed')
      ),
    };
  });

  // The server is a valid host when no server host row has been registered yet.
  if (!serverView) {
    const requiredElsewhere = policy?.mode === 'required' && policy.hostId !== null;
    hosts.unshift({
      hostId: null,
      name: 'Server',
      kind: 'server',
      available: true,
      projectAvailable: Boolean(project && serverHasProject && !requiredElsewhere),
      ...(!project
        ? { projectUnavailableReason: 'No project' }
        : requiredElsewhere
          ? {
              projectUnavailableReason: `Project requires host ${getHost(db, policy.hostId)?.name ?? policy.hostId}`,
            }
          : !serverHasProject
            ? { projectUnavailableReason: PROJECT_NOT_ON_HOST }
            : {}),
      setupAvailable: false,
    });
  }

  return {
    hosts,
    policy,
    preselectedHostId: project
      ? policy?.mode === 'default' || policy?.mode === 'required'
        ? policy.hostId
        : serverHostId
      : null,
    project: project ? getProjectSetupInfo(project) : null,
  };
}
