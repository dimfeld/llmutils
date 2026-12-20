import type { Database } from 'bun:sqlite';
import { SQL_NOW_ISO_UTC } from './sql_utils.js';

// Code that changes a setting must route writes through sync/write_router.ts.

export interface ProjectSetting {
  project_id: number;
  setting: string;
  value: string;
  revision: number;
  updated_at: string | null;
  updated_by_node: string | null;
}

export interface ProjectSettingWithMetadata {
  value: unknown;
  revision: number;
  updatedAt: string | null;
  updatedByNode: string | null;
}

function canonicalJsonStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).toSorted(([a], [b]) =>
      a.localeCompare(b)
    );
    return `{${entries
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJsonStringify(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Writes a setting, if the value or the metadata is different. Without a revision in the options,
 * the revision increases by one. Returns true if the row changed.
 */
export function setProjectSetting(
  db: Database,
  projectId: number,
  setting: string,
  value: unknown,
  options: { revision?: number; updatedAt?: string | null; updatedByNode?: string | null } = {}
): boolean {
  if (value === undefined) {
    throw new Error('Cannot set a project setting to undefined. Use deleteProjectSetting instead.');
  }
  const updatedByNode = options.updatedByNode ?? null;
  const existing = getProjectSettingWithMetadata(db, projectId, setting);
  if (
    existing &&
    canonicalJsonStringify(existing.value) === canonicalJsonStringify(value) &&
    existing.updatedByNode === updatedByNode &&
    (options.updatedAt === undefined || existing.updatedAt === options.updatedAt) &&
    (options.revision === undefined || existing.revision === options.revision)
  ) {
    return false;
  }

  db.prepare(
    `
      INSERT INTO project_setting (
        project_id,
        setting,
        value,
        revision,
        updated_at,
        updated_by_node
      ) VALUES (?, ?, ?, ?, ${options.updatedAt === undefined ? SQL_NOW_ISO_UTC : '?'}, ?)
      ON CONFLICT(project_id, setting) DO UPDATE SET
        value = excluded.value,
        revision = excluded.revision,
        updated_at = excluded.updated_at,
        updated_by_node = excluded.updated_by_node
    `
  ).run(
    projectId,
    setting,
    JSON.stringify(value),
    options.revision ?? (existing?.revision ?? 0) + 1,
    ...(options.updatedAt === undefined ? [] : [options.updatedAt]),
    updatedByNode
  );
  return true;
}

export function deleteProjectSetting(db: Database, projectId: number, setting: string): boolean {
  return (
    db
      .prepare('DELETE FROM project_setting WHERE project_id = ? AND setting = ?')
      .run(projectId, setting).changes > 0
  );
}

export function getProjectSetting(db: Database, projectId: number, setting: string): unknown {
  const row = db
    .prepare('SELECT value FROM project_setting WHERE project_id = ? AND setting = ?')
    .get(projectId, setting) as Pick<ProjectSetting, 'value'> | null;

  if (!row) {
    return null;
  }

  return JSON.parse(row.value) as unknown;
}

export function getProjectSettingWithMetadata(
  db: Database,
  projectId: number,
  setting: string
): ProjectSettingWithMetadata | null {
  const row = db
    .prepare(
      `
        SELECT value, revision, updated_at, updated_by_node
        FROM project_setting
        WHERE project_id = ? AND setting = ?
      `
    )
    .get(projectId, setting) as Pick<
    ProjectSetting,
    'value' | 'revision' | 'updated_at' | 'updated_by_node'
  > | null;

  if (!row) {
    return null;
  }

  return {
    value: JSON.parse(row.value) as unknown,
    revision: row.revision,
    updatedAt: row.updated_at,
    updatedByNode: row.updated_by_node,
  };
}

export function getProjectSettings(db: Database, projectId: number): Record<string, unknown> {
  const rows = db
    .prepare('SELECT setting, value FROM project_setting WHERE project_id = ? ORDER BY setting')
    .all(projectId) as Array<Pick<ProjectSetting, 'setting' | 'value'>>;

  const settings: Record<string, unknown> = {};
  for (const row of rows) {
    settings[row.setting] = JSON.parse(row.value) as unknown;
  }

  return settings;
}

export function getProjectSettingsWithMetadata(
  db: Database,
  projectId: number
): Record<string, ProjectSettingWithMetadata> {
  const rows = db
    .prepare(
      `
        SELECT setting, value, revision, updated_at, updated_by_node
        FROM project_setting
        WHERE project_id = ?
        ORDER BY setting
      `
    )
    .all(projectId) as Array<
    Pick<ProjectSetting, 'setting' | 'value' | 'revision' | 'updated_at' | 'updated_by_node'>
  >;

  const settings: Record<string, ProjectSettingWithMetadata> = {};
  for (const row of rows) {
    settings[row.setting] = {
      value: JSON.parse(row.value) as unknown,
      revision: row.revision,
      updatedAt: row.updated_at,
      updatedByNode: row.updated_by_node,
    };
  }

  return settings;
}
