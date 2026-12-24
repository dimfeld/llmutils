/** Types of the Hosts page. The server builds them in `src/lib/server/hosts.ts`. */

export type HostState = 'online' | 'offline' | 'revoked' | 'never_connected';

export interface HostReportProjectView {
  repositoryId: string;
  remoteUrl: string | null;
  gitRoot: string | null;
  /** The server project with the same repository ID, or null when the server does not have it. */
  serverProject: { id: number; repositoryId: string } | null;
}

export interface HostReportWorkspaceView {
  repositoryId: string;
  path: string;
  name: string | null;
  branch: string | null;
  workspaceType: number;
  locked: boolean;
  disabled: boolean;
}

/** A host for the Hosts page. It has no token hash. */
export interface HostView {
  hostId: string;
  name: string;
  kind: 'server' | 'runner';
  state: HostState;
  ephemeral: boolean;
  /** A managed machine uses the host, so the user cannot remove it. */
  managed: boolean;
  platform: string | null;
  version: string | null;
  protocolVersion: number | null;
  lastSeenAt: string | null;
  lastConnectedAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  createdAt: string;
  reportAt: string | null;
  report: { projects: HostReportProjectView[]; workspaces: HostReportWorkspaceView[] } | null;
}
