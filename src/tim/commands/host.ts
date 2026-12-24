import * as os from 'node:os';
import { table } from 'table';

import { log, warn } from '../../logging.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { getDatabase } from '../db/database.js';
import {
  createRunnerHost,
  deleteHost,
  getHost,
  listHosts,
  revokeHost,
  type HostRow,
} from '../db/host.js';
import { getManagedMachineByHostId } from '../db/managed_machine.js';
import { buildRunnerConfigureCommand, guessRunnerServerUrl } from '../runner/config.js';

/**
 * `tim host`: register and manage runner hosts. These commands write the database of this
 * machine directly, so run them on the server machine.
 */

export interface HostAddOptions {
  hostId?: string;
  ephemeral?: boolean;
  serverUrl?: string;
}

interface GlobalOptions {
  config?: string;
}

export async function handleHostAddCommand(
  name: string,
  options: HostAddOptions,
  globalOptions: GlobalOptions = {}
): Promise<void> {
  let serverUrl = options.serverUrl?.trim();
  let guessed = false;
  if (!serverUrl) {
    const config = await loadEffectiveConfig(globalOptions.config, { quiet: true });
    serverUrl = guessRunnerServerUrl(config, os.hostname());
    guessed = true;
  }

  const { host, token } = createRunnerHost(getDatabase(), {
    name,
    hostId: options.hostId,
    ephemeral: options.ephemeral,
  });

  log(`Registered host "${host.name}"${host.ephemeral ? ' (ephemeral)' : ''}.`);
  log(`Host ID: ${host.host_id}`);
  log(`Token:   ${token}`);
  log('');
  log('The token is shown only once. On the runner machine, run:');
  log('');
  log(
    `  ${buildRunnerConfigureCommand({ serverUrl, hostId: host.host_id, token, name: host.name })}`
  );
  if (guessed) {
    log('');
    warn(
      `The server URL ${serverUrl} is a guess. If the runner reaches this server at another address, change --server (or use --server-url here).`
    );
  }
}

/** The state that the database can show. Online state is known only to the web server. */
export function describeHostState(host: HostRow): string {
  if (host.kind === 'server') return 'server';
  if (host.revoked_at) return 'revoked';
  if (!host.last_connected_at) return 'never connected';
  return 'registered';
}

export async function handleHostListCommand(): Promise<void> {
  const hosts = listHosts(getDatabase());
  const rows = hosts.map((host) => [
    host.host_id,
    host.name,
    describeHostState(host),
    host.ephemeral ? 'yes' : '',
    host.platform ?? '',
    host.version ?? '',
    host.last_seen_at ?? '',
    host.last_error ?? '',
  ]);
  if (rows.length === 0) {
    log('No hosts are registered.');
    return;
  }
  log(
    table(
      [
        ['Host ID', 'Name', 'State', 'Ephemeral', 'Platform', 'Version', 'Last seen', 'Last error'],
        ...rows,
      ],
      { columns: { 7: { width: 40, wrapWord: true } } }
    ).trimEnd()
  );
  log('The online state of runner hosts is shown on the Hosts page of the web interface.');
}

function requireRunnerHost(hostId: string): HostRow {
  const host = getHost(getDatabase(), hostId);
  if (!host) {
    throw new Error(`Host not found: ${hostId}`);
  }
  return host;
}

export async function handleHostRevokeCommand(hostId: string): Promise<void> {
  requireRunnerHost(hostId);
  const host = revokeHost(getDatabase(), hostId);
  log(`Revoked the token of host "${host.name}" (${host.host_id}).`);
  const nextStep = getManagedMachineByHostId(getDatabase(), hostId)
    ? 'The host belongs to a managed machine, so you cannot remove it until the machine is destroyed.'
    : 'To use the machine again, remove the host and register it again.';
  log(`A connected runner is disconnected at its next heartbeat. ${nextStep}`);
}

export async function handleHostRemoveCommand(hostId: string): Promise<void> {
  const host = requireRunnerHost(hostId);
  deleteHost(getDatabase(), hostId);
  log(`Removed host "${host.name}" (${host.host_id}).`);
}
