import type { Database } from 'bun:sqlite';

import type {
  ProjectHostLocationView,
  ProjectHosts,
  ProjectSetupInfo,
} from '$lib/types/project_hosts.js';
import { listHosts } from '$tim/db/host.js';
import {
  listProjectHostLocations,
  type ProjectHostLocationRow,
} from '$tim/db/project_host_location.js';
import type { Project } from '$tim/db/project.js';
import { getPrimaryWorkspacePath } from '$tim/db/workspace.js';

import { hostState } from './hosts.js';

export function toLocationView(row: ProjectHostLocationRow): ProjectHostLocationView {
  return { hostId: row.host_id, path: row.path, state: row.state, error: row.error };
}

export function getProjectSetupInfo(project: Project): ProjectSetupInfo {
  const projectKind = project.kind ?? 'repository';
  return {
    projectId: project.id,
    projectKind,
    hasRemote: projectKind === 'repository' && Boolean(project.remote_url),
  };
}

/** List each registered host with the location of the project on it. */
export function listProjectHosts(
  db: Database,
  isOnline: (hostId: string) => boolean,
  project: Project
): ProjectHosts {
  const locations = new Map(
    listProjectHostLocations(db, project.id).map((row) => [row.host_id, toLocationView(row)])
  );
  return {
    ...getProjectSetupInfo(project),
    primaryWorkspacePath: getPrimaryWorkspacePath(db, project.id),
    hosts: listHosts(db).map((host) => ({
      hostId: host.host_id,
      name: host.name,
      kind: host.kind,
      state: hostState(host, isOnline(host.host_id)),
      location: locations.get(host.host_id) ?? null,
    })),
  };
}
