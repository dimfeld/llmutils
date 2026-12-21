/** Types of the new chat dialog. The server builds them in `src/lib/server/chat_launch_hosts.ts`. */

import type { ProjectHostLocationState } from '$tim/db/project_host_location.js';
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

export interface ChatLaunchHostOptions {
  hosts: ChatLaunchHost[];
  policy: { mode: 'any' } | { mode: 'default' | 'required'; hostId: string } | null;
  preselectedHostId: string | null;
  /** The project of the dialog, for the setup on a host. Null without a project. */
  project: ProjectSetupInfo | null;
}
