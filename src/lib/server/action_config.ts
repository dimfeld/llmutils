import type { Database } from 'bun:sqlite';

import type { ManagedMachineProvider } from '$tim/configSchema.js';
import { getProjectById } from '$tim/db/project.js';
import { getPrimaryWorkspacePath } from '$tim/db/workspace.js';
import { getPlanByUuid } from '$tim/db/plan.js';
import { getProjectHostPolicy } from '$tim/projects/host_policy.js';
import { getPlanPreferredHostId } from '$tim/projects/tag_host_rules.js';
import { loadEffectiveConfig } from '$tim/configLoader.js';
import { toActionConfig, type ActionConfig } from '$tim/launch/action_config.js';

import { selectLaunchHost, type SelectedLaunchHost } from './launch_host.js';
import type { RemoteLaunchClient } from './remote_launch.js';
import type { RunnerHub } from './runner_hub.js';

export interface GetActionConfigOptions {
  projectId: number;
  planUuid?: string;
  /** Omit for the host that the project policy selects. */
  hostId?: string | null;
  /** A managed machine provider as the target, instead of a host. */
  provider?: ManagedMachineProvider;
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
 *
 * With a provider as the target, the target has no config of its own. The server
 * checkout then gives it, and the config is null without a checkout. The machine decides later.
 */
export async function getActionConfig(
  db: Database,
  hub: RunnerHub | null,
  client: RemoteLaunchClient | null,
  { projectId, planUuid, hostId, provider }: GetActionConfigOptions
): Promise<HostActionConfig | { host: null; config: ActionConfig | null }> {
  const plan = planUuid ? getPlanByUuid(db, planUuid) : null;
  if (planUuid && (!plan || plan.project_id !== projectId)) {
    throw new Error(`Plan ${planUuid} does not belong to project ${projectId}.`);
  }
  const effectiveHostId =
    hostId ?? (!provider && plan ? getPlanPreferredHostId(db, plan) : undefined);
  if (provider || (!effectiveHostId && 'provider' in getProjectHostPolicy(db, projectId))) {
    const path = getPrimaryWorkspacePath(db, projectId);
    return {
      host: null,
      config: path
        ? toActionConfig(await loadEffectiveConfig(undefined, { cwd: path, quiet: true }))
        : null,
    };
  }
  const host = selectLaunchHost(db, hub, {
    projectId,
    requestedHostId: effectiveHostId,
    acceptsHost: true,
  });
  return { host, config: await loadHostActionConfig(db, client, projectId, host) };
}
