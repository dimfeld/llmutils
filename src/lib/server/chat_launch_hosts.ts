import type { Database } from 'bun:sqlite';

import type {
  ChatLaunchHost,
  ChatLaunchHostOptions,
  ChatLaunchProvider,
} from '#lib/types/chat_launch.js';
import {
  DEFAULT_MANAGED_MACHINE_IDLE_MINUTES,
  DEFAULT_MANAGED_MACHINE_MAX_ACTIVE,
  DEFAULT_MANAGED_MACHINE_SLEEP_RETENTION_HOURS,
  MANAGED_MACHINE_PROVIDERS,
  type ManagedMachineProvider,
  type TimConfig,
} from '$tim/configSchema.js';
import { getHost } from '$tim/db/host.js';
import { listManagedHostIds } from '$tim/db/managed_machine.js';
import { getProjectHostLocation } from '$tim/db/project_host_location.js';
import { getProjectById, type Project } from '$tim/db/project.js';
import { getPrimaryWorkspacePath } from '$tim/db/workspace.js';
import {
  getProjectHostPolicy,
  invalidHostPolicyMessage,
  type HostPolicyState,
} from '$tim/projects/host_policy.js';
import { MANAGED_PROVIDER_LABELS } from '$tim/projects/provider_labels.js';

import { getManagedLaunchRefusal } from './ephemeral/launch_eligibility.js';
import { listHostViews, type HostState } from './hosts.js';
import { getProjectSetupInfo } from './project_hosts.js';

export const PROJECT_NOT_ON_HOST = 'Project is not on this host';
export const PROJECT_SETTING_UP = 'Setting up';
export const PROJECT_SETUP_FAILED = 'Project setup failed';

const UNAVAILABLE_REASONS: Record<Exclude<HostState, 'online'>, string> = {
  offline: 'Offline',
  never_connected: 'Never connected',
  revoked: 'Revoked',
};

/** What this server needs to say whether a managed launch is possible. */
export interface ManagedLaunchAvailability {
  config: TimConfig;
  /** True when the managed launch service of this server runs. */
  serviceAvailable: boolean;
}

/** Why the policy does not permit a host, or null. */
function getPolicyHostRefusal(
  db: Database,
  project: Project,
  policy: HostPolicyState,
  hostId: string | null
): string | null {
  if (policy.mode === 'invalid') {
    return invalidHostPolicyMessage(project.name || project.repository_id);
  }
  if (policy.mode !== 'required') return null;
  if ('provider' in policy) {
    return `Project requires ${MANAGED_PROVIDER_LABELS[policy.provider]}`;
  }
  if (hostId === policy.hostId) return null;
  return `Project requires host ${getHost(db, policy.hostId)?.name ?? policy.hostId}`;
}

/** The providers that are enabled, and the provider that the policy names. */
function listProviderChoices(
  db: Database,
  project: Project | null,
  policy: HostPolicyState | null,
  managed: ManagedLaunchAvailability | null
): ChatLaunchProvider[] {
  const enabled = managed?.config.managedMachines?.provider;
  const policyProvider = policy && 'provider' in policy ? policy.provider : null;
  return MANAGED_MACHINE_PROVIDERS.filter(
    (provider) => provider === enabled || provider === policyProvider
  ).map((provider): ChatLaunchProvider => {
    const reason = getProviderUnavailableReason(db, project, provider, managed);
    const settings = managed?.config.managedMachines?.providers?.[provider];
    return {
      provider,
      label: MANAGED_PROVIDER_LABELS[provider],
      projectAvailable: reason === null,
      ...(reason === null ? {} : { unavailableReason: reason }),
      limits: {
        idleMinutes: settings?.idleMinutes ?? DEFAULT_MANAGED_MACHINE_IDLE_MINUTES,
        sleepRetentionHours:
          settings?.sleepRetentionHours ?? DEFAULT_MANAGED_MACHINE_SLEEP_RETENTION_HOURS,
        maxActiveMachines: settings?.maxActiveMachines ?? DEFAULT_MANAGED_MACHINE_MAX_ACTIVE,
      },
    };
  });
}

function getProviderUnavailableReason(
  db: Database,
  project: Project | null,
  provider: ManagedMachineProvider,
  managed: ManagedLaunchAvailability | null
): string | null {
  if (!project) return 'No project';
  const refusal = getManagedLaunchRefusal(db, managed?.config ?? {}, {
    provider,
    project_id: project.id,
    target: { kind: 'project_chat' },
  });
  if (refusal !== null) return refusal;
  return managed?.serviceAvailable ? null : 'Managed launches are not available on this server';
}

/**
 * List the hosts, the providers, and the policy target for a chat or an action of a project.
 * Without `managed`, this server cannot do managed launches.
 */
export function listLaunchHosts(
  db: Database,
  isOnline: (hostId: string) => boolean,
  projectId?: number,
  managed: ManagedLaunchAvailability | null = null
): ChatLaunchHostOptions {
  const project = projectId === undefined ? null : getProjectById(db, projectId);
  const policy = project ? getProjectHostPolicy(db, project.id) : null;
  const serverHasProject = project ? getPrimaryWorkspacePath(db, project.id) !== null : false;
  const managedHostIds = listManagedHostIds(db);
  const views = listHostViews(db, isOnline).filter((view) => !managedHostIds.has(view.hostId));
  const serverView = views.find((view) => view.kind === 'server');
  const serverHostId = serverView?.hostId ?? null;

  const hosts = views.map((view): ChatLaunchHost => {
    const available = view.state === 'online';
    const unavailableReason = UNAVAILABLE_REASONS[view.state as Exclude<HostState, 'online'>];
    const location =
      project && view.kind === 'runner'
        ? getProjectHostLocation(db, project.id, view.hostId)
        : null;
    const hasProject = project
      ? view.kind === 'server'
        ? serverHasProject
        : location?.state === 'ready'
      : false;
    const policyRefusal =
      project && policy ? getPolicyHostRefusal(db, project, policy, view.hostId) : null;

    let projectUnavailableReason: string | undefined;
    if (!project) {
      projectUnavailableReason = 'No project';
    } else if (policyRefusal !== null) {
      projectUnavailableReason = policyRefusal;
    } else if (!available) {
      projectUnavailableReason = unavailableReason;
    } else if (location?.state === 'setting_up') {
      projectUnavailableReason = PROJECT_SETTING_UP;
    } else if (location?.state === 'failed') {
      projectUnavailableReason = PROJECT_SETUP_FAILED;
    } else if (!hasProject) {
      projectUnavailableReason = PROJECT_NOT_ON_HOST;
    }

    return {
      hostId: view.hostId,
      name: view.name,
      kind: view.kind,
      available,
      ...(!available ? { unavailableReason } : {}),
      projectAvailable: available && hasProject && policyRefusal === null,
      ...(projectUnavailableReason ? { projectUnavailableReason } : {}),
      ...(location ? { locationState: location.state } : {}),
      ...(location?.error ? { setupError: location.error } : {}),
      setupAvailable: Boolean(
        project &&
        view.kind === 'runner' &&
        available &&
        policyRefusal === null &&
        (!location || location.state === 'failed')
      ),
    };
  });

  // The server is a valid host when no server host row has been registered yet.
  if (!serverView) {
    const policyRefusal =
      project && policy ? getPolicyHostRefusal(db, project, policy, null) : null;
    hosts.unshift({
      hostId: null,
      name: 'Server',
      kind: 'server',
      available: true,
      projectAvailable: Boolean(project && serverHasProject && policyRefusal === null),
      ...(!project
        ? { projectUnavailableReason: 'No project' }
        : policyRefusal !== null
          ? { projectUnavailableReason: policyRefusal }
          : !serverHasProject
            ? { projectUnavailableReason: PROJECT_NOT_ON_HOST }
            : {}),
      setupAvailable: false,
    });
  }

  let preselected: ChatLaunchHostOptions['preselected'] = null;
  if (policy) {
    if ('provider' in policy) {
      preselected = { kind: 'provider', provider: policy.provider };
    } else {
      preselected = { kind: 'host', hostId: 'hostId' in policy ? policy.hostId : serverHostId };
    }
  }

  return {
    hosts,
    providers: listProviderChoices(db, project, policy, managed),
    policy,
    preselected,
    project: project ? getProjectSetupInfo(project) : null,
  };
}
