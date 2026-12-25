import { command, query } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import { AdminError } from '#lib/server/admin_error.js';
import {
  addRunnerHost,
  describeEnrollment,
  removeRunnerHost,
  renewHostToken,
  revokeRunnerHost,
  type HostEnrollment,
} from '#lib/server/host_admin.js';
import { listHostViews, type HostView } from '#lib/server/hosts.js';
import { getServerContext } from '#lib/server/init.js';
import { getRunnerHub } from '#lib/server/session_context.js';

export type { HostView };

export type AddHostResult = HostEnrollment;

const hostTargetSchema = z.object({ hostId: z.string().min(1) });

/** Turns a refusal into its HTTP error. */
function withAdminErrors<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof AdminError) error(err.status, err.message);
    throw err;
  }
}

export const listHostsWithStatus = query(async (): Promise<HostView[]> => {
  const { db } = await getServerContext();
  const hub = getRunnerHub();
  return listHostViews(db, (hostId) => hub?.isOnline(hostId) ?? false);
});

export const addHost = command(
  z.object({
    name: z.string().trim().min(1, 'Enter a name'),
    hostId: z.string().trim().optional(),
    ephemeral: z.boolean().default(false),
  }),
  async ({ name, hostId, ephemeral }): Promise<AddHostResult> => {
    const { config, db } = await getServerContext();
    const { host, token } = withAdminErrors(() =>
      addRunnerHost(db, { name, hostId: hostId || undefined, ephemeral })
    );
    const enrollment = describeEnrollment(config, host, token);
    await listHostsWithStatus().refresh();
    return enrollment;
  }
);

/** A new token for a host that never connected, for example a host that the overseer added. */
export const createHostToken = command(
  hostTargetSchema,
  async ({ hostId }): Promise<AddHostResult> => {
    const { config, db } = await getServerContext();
    return withAdminErrors(() => renewHostToken(db, config, hostId));
  }
);

export const revokeHost = command(hostTargetSchema, async ({ hostId }): Promise<void> => {
  const { db } = await getServerContext();
  withAdminErrors(() => revokeRunnerHost(db, getRunnerHub(), hostId));
  await listHostsWithStatus().refresh();
});

export const removeHost = command(hostTargetSchema, async ({ hostId }): Promise<void> => {
  const { db } = await getServerContext();
  withAdminErrors(() => removeRunnerHost(db, getRunnerHub(), hostId));
  await listHostsWithStatus().refresh();
});
