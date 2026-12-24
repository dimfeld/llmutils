import * as os from 'node:os';

import { command, query } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import { listHostViews, type HostView } from '#lib/server/hosts.js';
import { getServerContext } from '#lib/server/init.js';
import { getRunnerHub } from '#lib/server/session_context.js';
import {
  createRunnerHost,
  deleteHost,
  getHost,
  HostIdError,
  ManagedHostError,
  revokeHost as revokeHostInDb,
} from '$tim/db/host.js';
import { buildRunnerConfigureCommand, guessRunnerServerUrl } from '$tim/runner/config.js';

export type { HostView };

export interface AddHostResult {
  hostId: string;
  name: string;
  /** Shown once. It is not stored and cannot be read again. */
  token: string;
  serverUrl: string;
  configureCommand: string;
}

const hostTargetSchema = z.object({ hostId: z.string().min(1) });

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
    let created: ReturnType<typeof createRunnerHost>;
    try {
      created = createRunnerHost(db, { name, hostId: hostId || undefined, ephemeral });
    } catch (err) {
      if (err instanceof HostIdError) {
        error(400, err.message);
      }
      throw err;
    }

    const serverUrl = guessRunnerServerUrl(config, os.hostname());
    await listHostsWithStatus().refresh();
    return {
      hostId: created.host.host_id,
      name: created.host.name,
      token: created.token,
      serverUrl,
      configureCommand: buildRunnerConfigureCommand({
        serverUrl,
        hostId: created.host.host_id,
        token: created.token,
        name: created.host.name,
      }),
    };
  }
);

async function requireRunnerHost(hostId: string): Promise<void> {
  const { db } = await getServerContext();
  const host = getHost(db, hostId);
  if (!host) {
    error(404, `Host not found: ${hostId}`);
  }
  if (host.kind !== 'runner') {
    error(400, 'The server host cannot be revoked or removed');
  }
}

export const revokeHost = command(hostTargetSchema, async ({ hostId }): Promise<void> => {
  await requireRunnerHost(hostId);
  const { db } = await getServerContext();
  revokeHostInDb(db, hostId);
  getRunnerHub()?.disconnectHost(hostId, 'revoked');
  await listHostsWithStatus().refresh();
});

export const removeHost = command(hostTargetSchema, async ({ hostId }): Promise<void> => {
  await requireRunnerHost(hostId);
  const { db } = await getServerContext();
  try {
    deleteHost(db, hostId);
  } catch (err) {
    if (err instanceof ManagedHostError) {
      error(409, err.message);
    }
    throw err;
  }
  getRunnerHub()?.disconnectHost(hostId, 'removed');
  await listHostsWithStatus().refresh();
});
