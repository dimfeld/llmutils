import type { Database } from 'bun:sqlite';
import * as os from 'node:os';

import type { TimConfig } from '$tim/configSchema.js';
import {
  createRunnerHost,
  deleteHost,
  getHost,
  HostIdError,
  ManagedHostError,
  revokeHost,
  rotateHostToken,
  type CreateRunnerHostInput,
  type CreateRunnerHostResult,
  type HostRow,
} from '$tim/db/host.js';
import { getManagedMachineByHostId } from '$tim/db/managed_machine.js';
import { buildRunnerConfigureCommand, guessRunnerServerUrl } from '$tim/runner/config.js';

import { AdminError } from './admin_error.js';
import type { RunnerHub } from './runner_hub.js';

/**
 * Host administration of the server. The web interface and the admin tools of the overseer use
 * these functions. A refusal is an `AdminError`. `listHostViews()` lists the hosts.
 */

/** What a runner needs to connect. The token is a secret: never put it in agent output or logs. */
export interface HostEnrollment {
  hostId: string;
  name: string;
  /** Shown once. It is not stored and cannot be read again. */
  token: string;
  serverUrl: string;
  configureCommand: string;
}

export function addRunnerHost(db: Database, input: CreateRunnerHostInput): CreateRunnerHostResult {
  try {
    return createRunnerHost(db, input);
  } catch (err) {
    if (err instanceof HostIdError) throw new AdminError(400, err.message);
    throw err;
  }
}

export function describeEnrollment(
  config: TimConfig,
  host: HostRow,
  token: string
): HostEnrollment {
  const serverUrl = guessRunnerServerUrl(config, os.hostname());
  return {
    hostId: host.host_id,
    name: host.name,
    token,
    serverUrl,
    configureCommand: buildRunnerConfigureCommand({
      serverUrl,
      hostId: host.host_id,
      token,
      name: host.name,
    }),
  };
}

export function requireRunnerHost(db: Database, hostId: string): HostRow {
  const host = getHost(db, hostId);
  if (!host) throw new AdminError(404, `Host not found: ${hostId}`);
  if (host.kind !== 'runner') {
    throw new AdminError(400, 'The server host cannot be revoked or removed');
  }
  return host;
}

/**
 * Gives a host that never connected a new token. A host that connected keeps its token, so that
 * this cannot cut off a runner that works.
 */
export function renewHostToken(db: Database, config: TimConfig, hostId: string): HostEnrollment {
  const host = requireRunnerHost(db, hostId);
  if (host.revoked_at || host.last_connected_at || getManagedMachineByHostId(db, hostId)) {
    throw new AdminError(409, 'Only a host that never connected can get a new token.');
  }
  return describeEnrollment(config, host, rotateHostToken(db, hostId));
}

export function revokeRunnerHost(db: Database, hub: RunnerHub | null, hostId: string): void {
  requireRunnerHost(db, hostId);
  revokeHost(db, hostId);
  hub?.disconnectHost(hostId, 'revoked');
}

export function removeRunnerHost(db: Database, hub: RunnerHub | null, hostId: string): void {
  requireRunnerHost(db, hostId);
  try {
    deleteHost(db, hostId);
  } catch (err) {
    if (err instanceof ManagedHostError) throw new AdminError(409, err.message);
    throw err;
  }
  hub?.disconnectHost(hostId, 'removed');
}
