import type { Database } from 'bun:sqlite';

import { listHosts } from '$tim/db/host.js';

import type { RunnerHub } from './runner_hub.js';

/** A locked plan workspace of a runner host, as its latest report gives it. */
export interface RemotePlanWorkspace {
  hostId: string;
  hostName: string;
  repositoryId: string;
  workspacePath: string;
  planUuid: string;
  planId: number;
  command: string;
  since: string;
  hostOffline: boolean;
  reportedAt: string | null;
}

/**
 * The workspaces of runner hosts that are locked for one of the plans. A removed or revoked host
 * gives none. The paths belong to their host; do not compare them with paths of another machine.
 */
export function listRemotePlanWorkspaces(
  db: Database,
  hub: RunnerHub | null,
  planUuids: ReadonlySet<string>
): RemotePlanWorkspace[] {
  return listHosts(db).flatMap((host) => {
    if (host.kind !== 'runner' || host.revoked_at || !host.report) return [];
    return host.report.workspaces.flatMap((workspace) => {
      const activePlan = workspace.locked ? workspace.activePlan : undefined;
      if (!activePlan || !planUuids.has(activePlan.planUuid)) return [];
      return [
        {
          hostId: host.host_id,
          hostName: host.name,
          repositoryId: workspace.repositoryId,
          workspacePath: workspace.path,
          planUuid: activePlan.planUuid,
          planId: activePlan.planId,
          command: activePlan.command,
          since: activePlan.since,
          hostOffline: !hub?.isOnline(host.host_id),
          reportedAt: host.report_at,
        },
      ];
    });
  });
}

/**
 * Get a new report from each online host that reported a lock for one of the plans, because a
 * stored report can be old. A host that does not answer keeps its earlier report.
 */
export async function refreshHostLocks(
  db: Database,
  hub: RunnerHub | null,
  planUuids: ReadonlySet<string>
): Promise<void> {
  if (!hub) return;
  const hostIds = new Set(
    listRemotePlanWorkspaces(db, hub, planUuids)
      .filter((workspace) => !workspace.hostOffline)
      .map((workspace) => workspace.hostId)
  );
  await Promise.all([...hostIds].map((hostId) => hub.requestReport(hostId)));
}
