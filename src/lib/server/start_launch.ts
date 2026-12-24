// Starts the process of a reserved plan or PR launch, on the server or on a runner host. The web
// actions and the background schedulers use it, so this module has no SvelteKit dependency.

import type { Database } from 'bun:sqlite';

import type { ActionLaunchSpec } from '$tim/launch/action_spec.js';
import { executeLaunch } from '$tim/launch/launch_request.js';
import type { SpawnDetachedTimProcess } from '$tim/launch/spawn_process.js';

import type { SelectedLaunchHost } from './launch_host.js';
import {
  releaseLaunch,
  runReservedLaunch,
  settleLaunch,
  type LaunchOutcome,
} from './launch_lock.js';
import type { LateLaunchResultListener, RemoteLaunchResult } from './remote_launch.js';
import { getRemoteLaunchClient } from './session_context.js';

export interface StartLaunchOptions {
  beforeSpawn?: () => void | Promise<void>;
  /** Only for the server host. */
  decideItemIds?: readonly number[];
  /** Gets the result of a runner host that arrives after the timeout. */
  onLateResult?: LateLaunchResultListener;
  /** Replaces the process start of the server host, for tests. */
  spawn?: SpawnDetachedTimProcess;
}

function toOutcome(result: RemoteLaunchResult): LaunchOutcome {
  return result.ok
    ? { ok: true, earlyExit: result.earlyExit }
    : { ok: false, timedOut: result.timedOut, hostRemoved: result.hostRemoved };
}

/**
 * Start the process of the reservation with the ID of the spec, and apply the result to the
 * reservation. An exception releases the reservation. A result with `timedOut` or `hostRemoved`
 * means that the process may run.
 */
export async function startReservedLaunch(
  db: Database,
  host: SelectedLaunchHost,
  spec: ActionLaunchSpec,
  { beforeSpawn, decideItemIds, onLateResult, spawn }: StartLaunchOptions = {}
): Promise<RemoteLaunchResult> {
  if (host.kind === 'server') {
    let failure: string | undefined;
    const result = await runReservedLaunch(spec.requestId, async () => {
      await beforeSpawn?.();
      const executed = await executeLaunch(spec, db, {
        trustedTarget: true,
        logPrefix: '[web-ui]',
        decideItemIds,
        spawn,
      });
      if (!executed.success) failure = executed.error;
      return executed;
    });
    return result.success
      ? { ok: true, ...(result.earlyExit ? { earlyExit: true } : {}) }
      : { ok: false, error: failure! };
  }

  const hostId = host.host!.host_id;
  let result: RemoteLaunchResult;
  try {
    const client = getRemoteLaunchClient();
    if (!client) throw new Error('The connection to runner hosts is not ready.');
    await beforeSpawn?.();
    result = await client.requestLaunch(hostId, spec, {
      onLateResult: (lateHostId, lateRequestId, late) => {
        settleLaunch(lateRequestId, toOutcome(late), lateHostId);
        onLateResult?.(lateHostId, lateRequestId, late);
      },
    });
  } catch (err) {
    releaseLaunch(spec.requestId);
    throw err;
  }
  settleLaunch(spec.requestId, toOutcome(result), hostId);
  return result;
}
