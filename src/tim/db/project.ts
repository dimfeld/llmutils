import type { Database } from 'bun:sqlite';
import * as os from 'node:os';
import * as path from 'node:path';
import { deriveProjectNameFromRepositoryId } from '../../common/project_display.js';
import type { RepositoryIdentity } from '../assignments/workspace_identifier.js';
import { PROJECT_AGENT_SETTING_KEY } from '../project_agent/settings.js';
import {
  findDirectoryProjectForPath,
  findLocalProjectByWorkspacePath,
  localRepositoryIdForUuid,
} from './project_location.js';
import { getProjectSetting, setProjectSetting } from './project_settings.js';
import { SQL_NOW_ISO_UTC } from './sql_utils.js';
import { getWorkspaceByPath, recordWorkspace } from './workspace.js';

export type ProjectKind = 'repository' | 'directory';
export type ProjectOrigin = 'created' | 'discovered';

export function isProjectKind(value: unknown): value is ProjectKind {
  return value === 'repository' || value === 'directory';
}

export function isProjectOrigin(value: unknown): value is ProjectOrigin {
  return value === 'created' || value === 'discovered';
}

export interface Project {
  id: number;
  uuid: string;
  repository_id: string;
  remote_url: string | null;
  last_git_root: string | null;
  external_config_path: string | null;
  external_tasks_dir: string | null;
  remote_label: string | null;
  highest_plan_id: number;
  /** Unique (case-insensitive) among projects that have a name. */
  name: string | null;
  description: string | null;
  kind: ProjectKind | null;
  origin: ProjectOrigin | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateProjectOptions {
  /**
   * `created` for projects that the user wants (plan writes, `tim init`, workspace register).
   * `discovered` for rows that a command only needs as a record. A `created` origin promotes a
   * `discovered` row; a `discovered` origin never demotes a `created` row.
   */
  origin: ProjectOrigin;
  /** Applied only on insert. Default `repository`. */
  kind?: ProjectKind;
  /** Applied only on insert. The caller makes sure that no other project uses it. */
  name?: string | null;
  uuid?: string;
  remoteUrl?: string | null;
  lastGitRoot?: string | null;
  externalConfigPath?: string | null;
  externalTasksDir?: string | null;
  remoteLabel?: string | null;
  highestPlanId?: number;
  /**
   * The `projectAgent` setting to store when the row becomes user-created (a new `created` row, or
   * a promotion). Default `true`. `null` stores nothing, for an import of existing projects.
   */
  projectAgent?: boolean | null;
}

export interface UpdateProjectOptions {
  remoteUrl?: string | null;
  lastGitRoot?: string | null;
  externalConfigPath?: string | null;
  externalTasksDir?: string | null;
  remoteLabel?: string | null;
}

function mapRowToProject(row: unknown): Project | null {
  return (row as Project | null) ?? null;
}

export function getProject(db: Database, repositoryId: string): Project | null {
  const row = db
    .prepare('SELECT * FROM project WHERE repository_id = ?')
    .get(repositoryId) as Record<string, unknown> | null;

  return mapRowToProject(row);
}

/** Finds a project by its name (case-insensitive). */
export function getProjectByName(db: Database, name: string): Project | null {
  return mapRowToProject(
    db.prepare('SELECT * FROM project WHERE name = ? COLLATE NOCASE').get(name)
  );
}

/** For repository names from GitHub or Boardflow, which can differ in case from the stored ID. */
export function getProjectByRepositoryIdIgnoreCase(
  db: Database,
  repositoryId: string
): Project | null {
  const row = db
    .prepare('SELECT * FROM project WHERE repository_id = ? COLLATE NOCASE')
    .get(repositoryId);

  return mapRowToProject(row);
}

export function getProjectById(db: Database, projectId: number): Project | null {
  const row = db.prepare('SELECT * FROM project WHERE id = ?').get(projectId) as Record<
    string,
    unknown
  > | null;

  return mapRowToProject(row);
}

export function getProjectByUuid(db: Database, uuid: string): Project | null {
  const row = db.prepare('SELECT * FROM project WHERE uuid = ?').get(uuid) as Record<
    string,
    unknown
  > | null;

  return mapRowToProject(row);
}

/** The user name that project names drop from `owner/repo`. The web interface uses the same. */
export function getProjectNameUsername(): string {
  return process.env.USER ?? os.userInfo().username;
}

/**
 * Returns `baseName`, or `baseName 2`, `baseName 3`, ... : the first name that no other project
 * uses (case-insensitive).
 */
export function pickUniqueProjectName(
  db: Database,
  baseName: string,
  excludeProjectId?: number
): string {
  const isTaken = db.prepare(
    'SELECT 1 FROM project WHERE name = ? COLLATE NOCASE AND id IS NOT ? LIMIT 1'
  );
  let candidate = baseName;
  for (let suffix = 2; isTaken.get(candidate, excludeProjectId ?? null); suffix++) {
    candidate = `${baseName} ${suffix}`;
  }
  return candidate;
}

/** Gives a project with no name its derived display name, with a suffix when that is taken. */
export function assignUniqueProjectName(db: Database, projectId: number): void {
  const row = db.prepare('SELECT repository_id, name FROM project WHERE id = ?').get(projectId) as {
    repository_id: string;
    name: string | null;
  } | null;
  if (!row || row.name !== null) {
    return;
  }

  const baseName = deriveProjectNameFromRepositoryId(row.repository_id, getProjectNameUsername());
  db.prepare('UPDATE project SET name = ? WHERE id = ?').run(
    pickUniqueProjectName(db, baseName, projectId),
    projectId
  );
}

/**
 * Stores the `projectAgent` setting of a project that becomes user-created. A stored value stays.
 * This writes no sync operation: readers of the setting use only the `project_setting` table.
 */
export function storeNewProjectAgentSetting(
  db: Database,
  projectId: number,
  enabled: boolean
): void {
  if (getProjectSetting(db, projectId, PROJECT_AGENT_SETTING_KEY) === null) {
    setProjectSetting(db, projectId, PROJECT_AGENT_SETTING_KEY, { enabled });
  }
}

export function getOrCreateProject(
  db: Database,
  repositoryId: string,
  options: CreateProjectOptions
): Project {
  if (!isProjectOrigin(options.origin)) {
    throw new Error(`Invalid project origin: ${String(options.origin)}`);
  }
  if (options.kind !== undefined && !isProjectKind(options.kind)) {
    throw new Error(`Invalid project kind: ${String(options.kind)}`);
  }

  // The other options apply only to the insert. For an existing row, only the origin can change,
  // and a promotion stores the project agent setting.
  const createOrGet = db.transaction(
    (repoId: string, createOptions: CreateProjectOptions): Project => {
      const inserted =
        db
          .prepare(
            `
        INSERT OR IGNORE INTO project (
          uuid,
          repository_id,
          remote_url,
          last_git_root,
          external_config_path,
          external_tasks_dir,
          remote_label,
          highest_plan_id,
          kind,
          origin,
          name,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${SQL_NOW_ISO_UTC}, ${SQL_NOW_ISO_UTC})
      `
          )
          .run(
            createOptions.uuid ?? crypto.randomUUID(),
            repoId,
            createOptions.remoteUrl ?? null,
            createOptions.lastGitRoot ?? null,
            createOptions.externalConfigPath ?? null,
            createOptions.externalTasksDir ?? null,
            createOptions.remoteLabel ?? null,
            createOptions.highestPlanId ?? 0,
            createOptions.kind ?? 'repository',
            createOptions.origin,
            createOptions.name ?? null
          ).changes > 0;

      let project = getProject(db, repoId);
      if (!project) {
        throw new Error(`Failed to create or fetch project for repository ${repoId}`);
      }

      if (
        createOptions.origin === 'created' &&
        createOptions.projectAgent !== null &&
        (inserted || project.origin === 'discovered')
      ) {
        storeNewProjectAgentSetting(db, project.id, createOptions.projectAgent ?? true);
      }

      // A new created row gets a name. A promoted row gets a name if it has none.
      if (createOptions.origin === 'created' && (inserted || project.origin !== 'created')) {
        if (!inserted) {
          db.prepare(
            `UPDATE project SET origin = 'created', updated_at = ${SQL_NOW_ISO_UTC} WHERE id = ?`
          ).run(project.id);
        }
        assignUniqueProjectName(db, project.id);
        project = getProjectById(db, project.id)!;
      }

      return project;
    }
  );

  return createOrGet.immediate(repositoryId, options);
}

export function updateProject(
  db: Database,
  projectId: number,
  updates: UpdateProjectOptions
): Project | null {
  const updateAndFetch = db.transaction(
    (id: number, nextUpdates: UpdateProjectOptions): Project | null => {
      const fields: string[] = [];
      const values: Array<string | null> = [];

      if ('remoteUrl' in nextUpdates) {
        fields.push('remote_url = ?');
        values.push(nextUpdates.remoteUrl ?? null);
      }
      if ('lastGitRoot' in nextUpdates) {
        fields.push('last_git_root = ?');
        values.push(nextUpdates.lastGitRoot ?? null);
      }
      if ('externalConfigPath' in nextUpdates) {
        fields.push('external_config_path = ?');
        values.push(nextUpdates.externalConfigPath ?? null);
      }
      if ('externalTasksDir' in nextUpdates) {
        fields.push('external_tasks_dir = ?');
        values.push(nextUpdates.externalTasksDir ?? null);
      }
      if ('remoteLabel' in nextUpdates) {
        fields.push('remote_label = ?');
        values.push(nextUpdates.remoteLabel ?? null);
      }

      if (fields.length > 0) {
        fields.push(`updated_at = ${SQL_NOW_ISO_UTC}`);
        db.prepare(`UPDATE project SET ${fields.join(', ')} WHERE id = ?`).run(...values, id);
      }

      const row = db.prepare('SELECT * FROM project WHERE id = ?').get(id) as Record<
        string,
        unknown
      > | null;
      return mapRowToProject(row);
    }
  );

  return updateAndFetch.immediate(projectId, updates);
}

/**
 * Finds the project at the location of an identity that has no remote-based ID. The identity can be
 * old: another process, or a refresh of a plan data copy, can connect the location to a project.
 */
export function findProjectAtIdentityLocation(
  db: Database,
  { gitRoot, isGitRepository }: Pick<RepositoryIdentity, 'gitRoot' | 'isGitRepository'>
): Project | null {
  return isGitRepository
    ? findLocalProjectByWorkspacePath(db, gitRoot)
    : (findDirectoryProjectForPath(db, gitRoot)?.project ?? null);
}

/** Options for `getOrCreateProjectForIdentity`. Location fields come from the identity. */
export type ProjectForIdentityOptions = Omit<
  CreateProjectOptions,
  'kind' | 'uuid' | 'remoteUrl' | 'lastGitRoot' | 'name'
>;

/**
 * Returns the project of a repository identity, and creates it when it does not exist.
 *
 * - `remote` identity: `getOrCreateProject()` with the remote-based ID.
 * - `local` identity: the matched `local__` project (with origin promotion).
 * - `unregistered` identity: in one transaction, a new project with the ID `local__<uuid>`, kind
 *   `repository` for a Git root or `directory` for a plain directory, and a primary workspace row
 *   at the Git root (or directory), so that the next lookup finds it. When another process
 *   created the project in the meantime, that project is returned.
 */
export function getOrCreateProjectForIdentity(
  db: Database,
  identity: RepositoryIdentity,
  options: ProjectForIdentityOptions
): Project {
  if (identity.source !== 'unregistered') {
    return getOrCreateProject(db, identity.repositoryId, {
      ...options,
      remoteUrl: identity.remoteUrl,
      lastGitRoot: identity.gitRoot,
    });
  }

  const createLocal = db.transaction((): Project => {
    const location = identity.gitRoot;
    // The identity can be stale: look again inside the write transaction.
    const existing = findProjectAtIdentityLocation(db, identity);
    if (existing) {
      return getOrCreateProject(db, existing.repository_id, options);
    }

    const workspace = getWorkspaceByPath(db, location);
    if (workspace) {
      const owner = getProjectById(db, workspace.project_id);
      throw new Error(
        `Cannot create a project for ${location}: the path is already a workspace of project ${owner?.repository_id ?? workspace.project_id}`
      );
    }

    const uuid = crypto.randomUUID();
    // The name derived from a `local__` ID means nothing, so name the project after its folder.
    const project = getOrCreateProject(db, localRepositoryIdForUuid(uuid), {
      ...options,
      uuid,
      name: pickUniqueProjectName(db, path.basename(location) || 'project'),
      kind: identity.isGitRepository ? 'repository' : 'directory',
      remoteUrl: null,
      lastGitRoot: location,
    });
    recordWorkspace(db, {
      projectId: project.id,
      workspacePath: location,
      workspaceType: 'primary',
    });
    return project;
  });

  return createLocal.immediate();
}

/**
 * Reserves plan IDs for the project of a repository identity. Creates the project when it does
 * not exist (or promotes a discovered one), because the project now gets plans.
 */
export function reserveNextPlanId(
  db: Database,
  identity: RepositoryIdentity,
  localMaxId: number,
  count = 1
): { startId: number; endId: number } {
  validateReservationCount(count);
  const reserveInTransaction = db.transaction(() => {
    const project = getOrCreateProjectForIdentity(db, identity, { origin: 'created' });
    return reservePlanIdsInProject(db, project.id, localMaxId, count);
  });
  return reserveInTransaction.immediate();
}

/** Reserves plan IDs for an existing project. */
export function reserveNextPlanIdForProject(
  db: Database,
  projectId: number,
  localMaxId: number,
  count = 1
): { startId: number; endId: number } {
  validateReservationCount(count);
  const reserveInTransaction = db.transaction(() =>
    reservePlanIdsInProject(db, projectId, localMaxId, count)
  );
  return reserveInTransaction.immediate();
}

/** The highest plan ID in the database, or 0 for a project without plans. */
export function getProjectMaxPlanId(db: Database, projectId: number): number {
  const row = db
    .query<{ maxPlanId: number | null }, [number]>(
      'SELECT MAX(plan_id) AS maxPlanId FROM plan WHERE project_id = ?'
    )
    .get(projectId);
  return row?.maxPlanId ?? 0;
}

function validateReservationCount(count: number): void {
  if (!Number.isInteger(count) || count <= 0) {
    throw new Error(`count must be a positive integer, received: ${count}`);
  }
}

function reservePlanIdsInProject(
  db: Database,
  projectId: number,
  localMaxId: number,
  count: number
): { startId: number; endId: number } {
  db.prepare(
    `
      UPDATE project
      SET
        highest_plan_id = max(highest_plan_id, ?) + ?,
        updated_at = ${SQL_NOW_ISO_UTC}
      WHERE id = ?
    `
  ).run(localMaxId, count, projectId);

  const row = db.prepare('SELECT highest_plan_id FROM project WHERE id = ?').get(projectId) as {
    highest_plan_id?: number;
  } | null;

  if (!row || typeof row.highest_plan_id !== 'number') {
    throw new Error(`Failed to reserve plan IDs for project ${projectId}`);
  }

  const endId = row.highest_plan_id;
  return { startId: endId - count + 1, endId };
}

export function listProjects(db: Database): Project[] {
  return db.prepare('SELECT * FROM project ORDER BY repository_id').all() as Project[];
}

export function clearExternalStoragePaths(db: Database, projectId: number): Project | null {
  return updateProject(db, projectId, {
    externalConfigPath: null,
    externalTasksDir: null,
  });
}
