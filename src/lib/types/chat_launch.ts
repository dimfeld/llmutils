/** Types of the new chat dialog. The server builds them in `src/lib/server/chat_launch_hosts.ts`. */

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
  /** True when an online runner can be prepared for this project. */
  setupAvailable: boolean;
}

export interface ChatLaunchHostOptions {
  hosts: ChatLaunchHost[];
  policy: { mode: 'any' } | { mode: 'default' | 'required'; hostId: string } | null;
  preselectedHostId: string | null;
}
