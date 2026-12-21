import type { Database } from 'bun:sqlite';
import path from 'node:path';

import type { RunnerReport } from '../runner/protocol.js';
import { getHost } from './host.js';
import { getProject } from './project.js';
import { SQL_NOW_ISO_UTC } from './sql_utils.js';

export const PROJECT_HOST_LOCATION_STATES = ['ready', 'setting_up', 'failed'] as const;
export type ProjectHostLocationState = (typeof PROJECT_HOST_LOCATION_STATES)[number];

export interface ProjectHostLocationRow {
  project_id: number;
  host_id: string;
  /** Empty when the path is not known yet (`setting_up` or `failed`). */
  path: string;
  state: ProjectHostLocationState;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface SetProjectHostLocationInput {
  projectId: number;
  hostId: string;
  path: string;
  state: ProjectHostLocationState;
  error?: string | null;
}

function isProjectHostLocationState(value: unknown): value is ProjectHostLocationState {
  return (PROJECT_HOST_LOCATION_STATES as readonly unknown[]).includes(value);
}

export function getProjectHostLocation(
  db: Database,
  projectId: number,
  hostId: string
): ProjectHostLocationRow | null {
  return (
    (db
      .prepare('SELECT * FROM project_host_location WHERE project_id = ? AND host_id = ?')
      .get(projectId, hostId) as ProjectHostLocationRow | null) ?? null
  );
}

export function listProjectHostLocations(
  db: Database,
  projectId: number
): ProjectHostLocationRow[] {
  return db
    .prepare('SELECT * FROM project_host_location WHERE project_id = ? ORDER BY host_id')
    .all(projectId) as ProjectHostLocationRow[];
}

export function listLocationsForHost(db: Database, hostId: string): ProjectHostLocationRow[] {
  return db
    .prepare('SELECT * FROM project_host_location WHERE host_id = ? ORDER BY project_id')
    .all(hostId) as ProjectHostLocationRow[];
}

export function setProjectHostLocation(
  db: Database,
  input: SetProjectHostLocationInput
): ProjectHostLocationRow {
  if (!isProjectHostLocationState(input.state)) {
    throw new Error(`Invalid project host location state: ${String(input.state)}`);
  }
  // Only a location that is not ready can have no path yet: the host chooses the clone target.
  const pathIsUnknown = input.path === '' && input.state !== 'ready';
  if (!pathIsUnknown && !path.isAbsolute(input.path)) {
    throw new Error(`Project host location path must be absolute: ${input.path}`);
  }

  return db
    .transaction((): ProjectHostLocationRow => {
      const host = getHost(db, input.hostId);
      if (!host) {
        throw new Error(`Host ${input.hostId} does not exist.`);
      }
      if (host.kind === 'server') {
        throw new Error('The server location is the primary workspace and cannot be stored here.');
      }
      db.prepare(
        `INSERT INTO project_host_location (project_id, host_id, path, state, error)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id, host_id) DO UPDATE SET
           path = excluded.path,
           state = excluded.state,
           error = excluded.error,
           updated_at = ${SQL_NOW_ISO_UTC}`
      ).run(input.projectId, input.hostId, input.path, input.state, input.error ?? null);
      return getProjectHostLocation(db, input.projectId, input.hostId)!;
    })
    .immediate();
}

export function deleteProjectHostLocation(
  db: Database,
  projectId: number,
  hostId: string
): boolean {
  return (
    db
      .prepare('DELETE FROM project_host_location WHERE project_id = ? AND host_id = ?')
      .run(projectId, hostId).changes > 0
  );
}

/** Add a ready runner location for each matching remote-based primary workspace in a report. */
export function addLocationsFromReport(
  db: Database,
  hostId: string,
  report: Pick<RunnerReport, 'workspaces'>
): void {
  const host = getHost(db, hostId);
  if (!host || host.kind !== 'runner') return;

  db.transaction((): void => {
    for (const workspace of report.workspaces) {
      if (workspace.workspaceType !== 1 || workspace.repositoryId.startsWith('local__')) continue;
      const project = getProject(db, workspace.repositoryId);
      if (!project || getProjectHostLocation(db, project.id, hostId)) continue;

      db.prepare(
        `INSERT INTO project_host_location (project_id, host_id, path, state)
         VALUES (?, ?, ?, 'ready')
         ON CONFLICT(project_id, host_id) DO NOTHING`
      ).run(project.id, hostId, workspace.path);
    }
  }).immediate();
}
