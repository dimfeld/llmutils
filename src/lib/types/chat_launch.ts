/** Types of the new chat dialog. The server builds them in `src/lib/server/chat_launch_hosts.ts`. */

import type { ManagedMachineProvider } from '$tim/configSchema.js';
import type { ProjectHostLocationState } from '$tim/db/project_host_location.js';
import type { HostPolicyState } from '$tim/projects/host_policy.js';
import type { ProjectSetupInfo } from './project_hosts.js';

/** A host in the host selector of the new chat dialog. */
export interface ChatLaunchHost {
  /** Null only for the server host when it is not registered in the host table. */
  hostId: string | null;
  name: string;
  kind: 'server' | 'runner';
  /** True when a chat can start on this host. */
  available: boolean;
  /** Why the host cannot be chosen, for example "Offline". */
  unavailableReason?: string;
  /** True when a chat of the current project can start on this host. */
  projectAvailable: boolean;
  projectUnavailableReason?: string;
  /** The state of the project on a runner host. Not set when the project is not on the host. */
  locationState?: ProjectHostLocationState;
  /** The error of a `failed` location. */
  setupError?: string;
  /** True when the user can set up the project on this host now. */
  setupAvailable: boolean;
}

/** A managed machine provider that the user can choose instead of a host. */
export interface ChatLaunchProvider {
  provider: ManagedMachineProvider;
  label: string;
  /** True when a launch of the current project can go to this provider. */
  projectAvailable: boolean;
  unavailableReason?: string;
  /** The effective limits, to state the cost of a launch. */
  limits: {
    idleMinutes: number;
    sleepRetentionHours: number;
    maxActiveMachines: number;
  };
}

/** The target that the dialog selects before the user makes a choice. */
export type PreselectedLaunchTarget =
  /** `hostId` is null only for a server host that is not registered. */
  { kind: 'host'; hostId: string | null } | { kind: 'provider'; provider: ManagedMachineProvider };

export interface ChatLaunchHostOptions {
  /** The hosts of managed machines are not in this list: they are reserved. */
  hosts: ChatLaunchHost[];
  providers: ChatLaunchProvider[];
  /** The policy of the project. Null without a project. */
  policy: HostPolicyState | null;
  /** Null without a project. */
  preselected: PreselectedLaunchTarget | null;
  /** The project of the dialog, for the setup on a host. Null without a project. */
  project: ProjectSetupInfo | null;
}
