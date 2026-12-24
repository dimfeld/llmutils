// The host of the next step (review, fix, or proof) of a draft preparation.

import type { Database } from 'bun:sqlite';

import { getHost } from '$tim/db/host.js';
import { getProjectHostPolicy } from '$tim/projects/host_policy.js';
import { DRAFT_REVIEW_CAPABILITY } from '$tim/runner/protocol.js';

import { LaunchHostError, selectLaunchHost, type SelectedLaunchHost } from './launch_host.js';
import type { RunnerHub } from './runner_hub.js';

export type DraftStepHost =
  | { ready: true; host: SelectedLaunchHost; hostName: string }
  | { ready: false; hostName: string; reason: string };

/** The name of a host for a text. */
export function describeStepHost(db: Database, hostId: string | null): string {
  const host = hostId ? getHost(db, hostId) : null;
  return !host || host.kind === 'server' ? 'server' : host.name;
}

/**
 * The host of the agent run, while the project policy permits it and it has the project. An offline
 * host is waited for. A host that cannot come back by itself, or that the policy forbids, gives the
 * policy host.
 */
export function selectDraftStepHost(
  db: Database,
  hub: RunnerHub | null,
  projectId: number,
  originHostId: string | null
): DraftStepHost {
  const policy = getProjectHostPolicy(db, projectId);
  const policyHostId = 'hostId' in policy ? policy.hostId : null;
  // Under a required policy, only the policy host is permitted. `selectLaunchHost` refuses the rest.
  const useOrigin =
    originHostId !== null && (policy.mode !== 'required' || policyHostId === originHostId);

  const select = (hostId: string | null): DraftStepHost => {
    const hostName = describeStepHost(db, hostId);
    const host = selectLaunchHost(db, hub, { projectId, requestedHostId: hostId });
    if (
      host.kind === 'runner' &&
      hub?.lacksCapability(host.host!.host_id, DRAFT_REVIEW_CAPABILITY)
    ) {
      return { ready: false, hostName, reason: `Update tim on host ${hostName}.` };
    }
    return { ready: true, host, hostName: host.kind === 'runner' ? host.host!.name : 'server' };
  };

  if (useOrigin) {
    try {
      return select(originHostId);
    } catch (err) {
      if (!(err instanceof LaunchHostError)) throw err;
      if (err.code === 'host_offline') {
        return { ready: false, hostName: describeStepHost(db, originHostId), reason: err.message };
      }
    }
  }
  try {
    return select(policyHostId);
  } catch (err) {
    if (!(err instanceof LaunchHostError)) throw err;
    return { ready: false, hostName: describeStepHost(db, policyHostId), reason: err.message };
  }
}
