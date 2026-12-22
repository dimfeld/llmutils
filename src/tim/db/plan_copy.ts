// The state of the copy of the server plan data on a remote host: what the copy contains, and when
// it was refreshed. See "Plan Data Copy" in `docs/database.md`.
//
// These functions do not open a transaction. The caller writes the plan data and this state in one
// transaction, and it must increase the generation in each transaction that merges plan data.

import type { Database } from 'bun:sqlite';

import { SQL_NOW_ISO_UTC } from './sql_utils.js';

export interface PlanCopyProject {
  project_uuid: string;
  /** The project version of the last complete refresh. Null when there was none. */
  version: string | null;
  /** Increases with each merge of plan data, so that a refresh can find a merge of another process. */
  generation: number;
  /** Null until the first refresh is complete. */
  last_refreshed_at: string | null;
}

/** A project without a row was never copied. It has generation 0. */
export function getPlanCopyProject(db: Database, projectUuid: string): PlanCopyProject {
  const row = db
    .prepare('SELECT * FROM plan_copy_project WHERE project_uuid = ?')
    .get(projectUuid) as PlanCopyProject | null;
  return (
    row ?? { project_uuid: projectUuid, version: null, generation: 0, last_refreshed_at: null }
  );
}

/** The rows of all projects, by project UUID. */
export function listPlanCopyProjects(db: Database): Map<string, PlanCopyProject> {
  const rows = db.prepare('SELECT * FROM plan_copy_project').all() as PlanCopyProject[];
  return new Map(rows.map((row) => [row.project_uuid, row]));
}

/** The version token of each stored plan of a project, by plan UUID. */
export function getPlanCopyTokens(db: Database, projectUuid: string): Map<string, string> {
  const rows = db
    .prepare('SELECT plan_uuid, version_token FROM plan_copy_plan WHERE project_uuid = ?')
    .all(projectUuid) as Array<{ plan_uuid: string; version_token: string }>;
  return new Map(rows.map((row) => [row.plan_uuid, row.version_token]));
}

export function hasPlanCopyToken(db: Database, planUuid: string): boolean {
  return db.prepare('SELECT 1 FROM plan_copy_plan WHERE plan_uuid = ?').get(planUuid) !== null;
}

/** The plan must be in the database. */
export function setPlanCopyToken(
  db: Database,
  input: { planUuid: string; projectUuid: string; versionToken: string }
): void {
  db.prepare(
    `
      INSERT INTO plan_copy_plan (plan_uuid, project_uuid, version_token)
      VALUES (?, ?, ?)
      ON CONFLICT(plan_uuid) DO UPDATE SET
        project_uuid = excluded.project_uuid,
        version_token = excluded.version_token
    `
  ).run(input.planUuid, input.projectUuid, input.versionToken);
}

/** Makes the row of a project whose first copy starts. It has no refresh time yet. */
export function addPlanCopyProject(db: Database, projectUuid: string): void {
  db.prepare('INSERT INTO plan_copy_project (project_uuid) VALUES (?) ON CONFLICT DO NOTHING').run(
    projectUuid
  );
}

/** Makes the row when it does not exist. Returns the new generation. */
export function increasePlanCopyGeneration(db: Database, projectUuid: string): number {
  const row = db
    .prepare(
      `
        INSERT INTO plan_copy_project (project_uuid, generation) VALUES (?, 1)
        ON CONFLICT(project_uuid) DO UPDATE SET generation = generation + 1
        RETURNING generation
      `
    )
    .get(projectUuid) as { generation: number };
  return row.generation;
}

/**
 * Stores the refresh time, and the project version if it is given. Does nothing for a project
 * without a row.
 */
export function setPlanCopyRefreshed(
  db: Database,
  projectUuid: string,
  version?: string | null
): void {
  db.prepare(
    `
      UPDATE plan_copy_project
      SET last_refreshed_at = ${SQL_NOW_ISO_UTC}${version === undefined ? '' : ', version = ?'}
      WHERE project_uuid = ?
    `
  ).run(...(version === undefined ? [] : [version]), projectUuid);
}

/**
 * Removes the stored project version, so that the next refresh gets the plan list. Each merge that
 * is not a complete refresh must do this. The version is a hash of the server data, so the server
 * can have the old version again after a change that is then reverted. The refresh would find no
 * difference, and the reverted change would stay in the copy.
 */
export function clearPlanCopyVersion(db: Database, projectUuid: string): void {
  db.prepare('UPDATE plan_copy_project SET version = NULL WHERE project_uuid = ?').run(projectUuid);
}

/** Deletes the row of the project and the tokens of its plans. */
export function deletePlanCopyProject(db: Database, projectUuid: string): void {
  db.prepare('DELETE FROM plan_copy_plan WHERE project_uuid = ?').run(projectUuid);
  db.prepare('DELETE FROM plan_copy_project WHERE project_uuid = ?').run(projectUuid);
}
