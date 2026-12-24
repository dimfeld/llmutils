import { command, query } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import { listHostsWithStatus } from '#lib/remote/hosts.remote.js';
import { recordChildNotStarted } from '#lib/server/ephemeral/managed_launch_service.js';
import { getServerContext } from '#lib/server/init.js';
import {
  getManagedLaunchView,
  getManagedOverview,
  type ManagedStatusDeps,
} from '#lib/server/managed_status.js';
import {
  getChildSessionNotices,
  getManagedLaunchService,
  getRunnerHub,
  getSessionManager,
} from '#lib/server/session_context.js';
import type { ManagedLaunchView, ManagedOverview } from '#lib/types/managed.js';
import { cancelManagedLaunch as cancelInDb, getManagedLaunch } from '$tim/db/managed_machine.js';

const launchSchema = z.object({ requestId: z.uuid() });

async function statusDeps(): Promise<ManagedStatusDeps> {
  const { db, config } = await getServerContext();
  const hub = getRunnerHub();
  return {
    db,
    config,
    service: getManagedLaunchService(),
    isOnline: (hostId) => hub?.isOnline(hostId) ?? false,
  };
}

/** The status of a chat or plan action on a managed machine. Null for an unknown request ID. */
export const getManagedLaunchStatus = query(
  launchSchema,
  async ({ requestId }): Promise<ManagedLaunchView | null> =>
    getManagedLaunchView(await statusDeps(), requestId)
);

export const getManagedMachines = query(
  async (): Promise<ManagedOverview> => getManagedOverview(await statusDeps())
);

async function refreshViews(requestId?: string): Promise<void> {
  await Promise.all([
    requestId ? getManagedLaunchStatus({ requestId }).refresh() : undefined,
    getManagedMachines().refresh(),
  ]);
}

/** Cancels a launch that waits in the queue. It also works when the service does not run. */
export const cancelManagedLaunch = command(launchSchema, async ({ requestId }) => {
  const { db } = await getServerContext();
  if (!getManagedLaunch(db, requestId)) error(404, 'The launch does not exist.');
  const service = getManagedLaunchService();
  try {
    if (service) {
      service.cancelLaunch(requestId);
    } else {
      cancelInDb(db, requestId);
      const parentChatId = recordChildNotStarted(db, requestId);
      if (parentChatId) getChildSessionNotices()?.childEnded(parentChatId);
      getSessionManager().emitManagedUpdated();
    }
  } catch (err) {
    if (getManagedLaunch(db, requestId)!.state !== 'queued') {
      await refreshViews(requestId);
      error(409, 'The launch does not wait in the queue now, so it cannot be cancelled.');
    }
    console.warn(`[web-ui] Could not cancel managed launch ${requestId}`, err);
    error(500, 'Could not cancel the launch. See the server log.');
  }
  await refreshViews(requestId);
});

/**
 * Asks the host of a completed managed launch to check its delivery now. It wakes a sleeping
 * machine for this. It starts no job or agent.
 */
export const retryManagedDelivery = command(launchSchema, async ({ requestId }) => {
  const deps = await statusDeps();
  const service = getManagedLaunchService();
  if (!service) error(400, 'Managed machines are not available on this server.');
  if (!getManagedLaunchView(deps, requestId)?.canRetryDelivery) {
    await refreshViews(requestId);
    error(409, 'tim cannot check the delivery of this launch now.');
  }
  try {
    service.retryDelivery(requestId);
  } catch (err) {
    // These messages are for the user.
    error(409, err instanceof Error ? err.message : String(err));
  }
  await refreshViews(requestId);
});

/** Tries the deletion of a machine again. It cannot delete a machine with undelivered work. */
export const retryManagedCleanup = command(
  z.object({ machineId: z.string().min(1) }),
  async ({ machineId }) => {
    const service = getManagedLaunchService();
    if (!service) error(400, 'Managed machines are not available on this server.');
    try {
      await service.retryCleanup(machineId);
    } catch (err) {
      console.warn(`[web-ui] Could not retry the cleanup of machine ${machineId}`, err);
      error(409, 'tim cannot delete this machine now.');
    }
    await Promise.all([refreshViews(), listHostsWithStatus().refresh()]);
  }
);
