/** Types of the project locations on hosts. `src/lib/server/project_hosts.ts` builds them. */

import type { ProjectHostLocationState } from '$tim/db/project_host_location.js';
import type { ProjectKind } from '$tim/db/project.js';
import type { ChatLaunchProvider } from './chat_launch.js';
import type { HostState } from './host.js';

/** The location of a project on a runner host. */
export interface ProjectHostLocationView {
  hostId: string;
  /** Empty when the path is not known yet (`setting_up` or `failed`). */
  path: string;
  state: ProjectHostLocationState;
  error: string | null;
}

/** A registered host in the Hosts section of the project settings page. */
export interface ProjectHostView {
  hostId: string;
  name: string;
  kind: 'server' | 'runner';
  state: HostState;
  /** Null when the project is not on this host, and always null for the server host. */
  location: ProjectHostLocationView | null;
}

/** What the setup dialog must know about a project. */
export interface ProjectSetupInfo {
  projectId: number;
  projectKind: ProjectKind;
  /** True when the project has a remote URL to clone. */
  hasRemote: boolean;
}

export interface ProjectHosts extends ProjectSetupInfo {
  /** The server location, or null when the project is not on the server. */
  primaryWorkspacePath: string | null;
  hosts: ProjectHostView[];
  /** The managed machine providers that are enabled or that the policy names. */
  providers: ChatLaunchProvider[];
}

export interface ProjectHostSetupResult {
  /** `ready`, or `failed` with the error of the host. */
  location: ProjectHostLocationView;
  /** Extra information for the user, for example that a repository could not be compared. */
  note?: string;
}
