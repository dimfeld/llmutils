import type { HostState } from '#lib/types/host.js';

export const HOST_STATE_LABELS: Record<HostState, string> = {
  online: 'Online',
  offline: 'Offline',
  revoked: 'Revoked',
  never_connected: 'Never connected',
};

export const HOST_STATE_CLASSES: Record<HostState, string> = {
  online: 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300',
  offline: 'bg-muted text-muted-foreground',
  revoked: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300',
  never_connected: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300',
};

/** The label of a `workspace.workspace_type` value. */
export function workspaceTypeLabel(workspaceType: number): string {
  switch (workspaceType) {
    case 1:
      return 'primary';
    case 2:
      return 'auto';
    default:
      return 'standard';
  }
}
