import type { Database } from 'bun:sqlite';

import { getProjectById } from '$tim/db/project.js';
import { loadEffectiveConfig } from '$tim/configLoader.js';
import { toActionConfig, type ActionConfig } from '$tim/launch/action_config.js';

import { selectLaunchHost, type SelectedLaunchHost } from './launch_host.js';
import type { RemoteLaunchClient } from './remote_launch.js';
import type { RunnerHub } from './runner_hub.js';

export interface GetActionConfigOptions {
  projectId: number;
  /** Omit for the host that the project policy selects. */
  hostId?: string | null;
}

export interface HostActionConfig {
  host: SelectedLaunchHost;
  config: ActionConfig;
}

/**
 * The action config of a project on a host that `selectLaunchHost()` gave. The server host reads its
 * own directory from the database, so it does not check the repository identity of the directory.
 */
export async function loadHostActionConfig(
  db: Database,
  client: RemoteLaunchClient | null,
  projectId: number,
  host: SelectedLaunchHost
): Promise<ActionConfig> {
  if (host.kind === 'server') {
    return toActionConfig(await loadEffectiveConfig(undefined, { cwd: host.path, quiet: true }));
  }
  if (!client) throw new Error('The connection to runner hosts is not ready.');
  const result = await client.requestActionConfig(host.host!.host_id, {
    repositoryId: getProjectById(db, projectId)!.repository_id,
    target: { path: host.path, projectKind: host.projectKind },
  });
  if (!result.ok) throw new Error(result.error);
  return result.config;
}

/**
 * The action config of a project on the selected host. Throws `LaunchHostError` for a host that
 * cannot be used, and an `Error` when the host cannot give the config.
 */
export async function getActionConfig(
  db: Database,
  hub: RunnerHub | null,
  client: RemoteLaunchClient | null,
  { projectId, hostId }: GetActionConfigOptions
): Promise<HostActionConfig> {
  const host = selectLaunchHost(db, hub, { projectId, requestedHostId: hostId });
  return { host, config: await loadHostActionConfig(db, client, projectId, host) };
}
