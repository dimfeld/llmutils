import type { Database } from 'bun:sqlite';

import type { HostState, HostView } from '#lib/types/host.js';
import { listHosts, type HostRow } from '$tim/db/host.js';
import { listManagedHostIds } from '$tim/db/managed_machine.js';
import { listProjects } from '$tim/db/project.js';
import { buildRunnerReport } from '$tim/runner/report.js';

export type { HostState, HostView };

/**
 * The state of a host. The server host is online while the web server runs. A revoked token
 * wins over the other states.
 */
export function hostState(
  host: Pick<HostRow, 'kind' | 'revoked_at' | 'last_connected_at'>,
  online: boolean
): HostState {
  if (host.kind === 'server') return 'online';
  if (host.revoked_at) return 'revoked';
  if (online) return 'online';
  if (!host.last_connected_at) return 'never_connected';
  return 'offline';
}

/**
 * Lists the hosts for the Hosts page. `isOnline` comes from the runner hub; without a hub, all
 * runner hosts are offline. Reported projects are matched to server projects by repository ID.
 * The report of the server host is built from the local DB now.
 */
export function listHostViews(db: Database, isOnline: (hostId: string) => boolean): HostView[] {
  const serverProjects = new Map(
    listProjects(db).map((project) => [
      project.repository_id,
      { id: project.id, repositoryId: project.repository_id },
    ])
  );

  const managedHostIds = listManagedHostIds(db);

  return listHosts(db).map((host) => {
    const report = host.kind === 'server' ? buildRunnerReport(db) : host.report;
    return {
      hostId: host.host_id,
      name: host.name,
      kind: host.kind,
      state: hostState(host, isOnline(host.host_id)),
      ephemeral: host.ephemeral,
      managed: managedHostIds.has(host.host_id),
      platform: host.platform,
      version: host.version,
      protocolVersion: host.protocol_version,
      lastSeenAt: host.last_seen_at,
      lastConnectedAt: host.last_connected_at,
      lastError: host.last_error,
      lastErrorAt: host.last_error_at,
      createdAt: host.created_at,
      reportAt: host.kind === 'server' ? null : host.report_at,
      report: report
        ? {
            projects: report.projects.map((project) => ({
              ...project,
              serverProject: serverProjects.get(project.repositoryId) ?? null,
            })),
            workspaces: report.workspaces,
          }
        : null,
    };
  });
}
