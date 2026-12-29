import type { Database } from 'bun:sqlite';

import { getHost } from '$tim/db/host.js';
import { listManagedHostIds } from '$tim/db/managed_machine.js';
import { getProjectHostPolicy } from '$tim/projects/host_policy.js';
import { listLaunchHosts } from './chat_launch_hosts.js';

export interface PlanHostChoice {
  hostId: string;
  name: string;
  kind: 'server' | 'runner';
  selectable: boolean;
  reason?: string;
}

/** Hosts that can be linked to a plan, plus its saved host if that host is no longer usable. */
export function listPlanHostChoices(
  db: Database,
  projectId: number,
  isOnline: (hostId: string) => boolean,
  currentHostId?: string | null
): PlanHostChoice[] {
  const policy = getProjectHostPolicy(db, projectId);
  const choices = listLaunchHosts(db, isOnline, projectId)
    .hosts.filter((host): host is typeof host & { hostId: string } => host.hostId !== null)
    .map(
      (host): PlanHostChoice => ({
        hostId: host.hostId,
        name: host.name,
        kind: host.kind,
        selectable:
          policy.mode !== 'invalid' &&
          (policy.mode !== 'required' ||
            (!('provider' in policy) && policy.hostId === host.hostId)),
        ...(!host.projectAvailable
          ? {
              reason:
                host.projectUnavailableReason ??
                host.unavailableReason ??
                host.setupError ??
                'Not available',
            }
          : {}),
      })
    );

  if (currentHostId && !choices.some((host) => host.hostId === currentHostId)) {
    const existingHost = getHost(db, currentHostId);
    const isManaged = listManagedHostIds(db).has(currentHostId);
    choices.push({
      hostId: currentHostId,
      name: existingHost?.name ?? currentHostId,
      kind: existingHost?.kind === 'server' ? 'server' : 'runner',
      selectable: false,
      reason: !existingHost
        ? 'Host does not exist'
        : isManaged
          ? 'Reserved for managed launches'
          : 'Not available for this project',
    });
  }

  return choices.toSorted((left, right) => left.name.localeCompare(right.name));
}
