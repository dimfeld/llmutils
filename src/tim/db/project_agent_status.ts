import type { Database } from 'bun:sqlite';

import { SQL_NOW_ISO_UTC } from './sql_utils.js';

/** The status that the agent of a project shows to the user. */
export function getProjectAgentStatus(db: Database, projectId: number): string | null {
  const row = db
    .prepare<{ status: string }, [number]>(
      'SELECT status FROM project_agent_status WHERE project_id = ?'
    )
    .get(projectId);
  return row?.status ?? null;
}

/** An empty status removes it. */
export function setProjectAgentStatus(db: Database, projectId: number, status: string): void {
  if (!status) {
    db.prepare('DELETE FROM project_agent_status WHERE project_id = ?').run(projectId);
    return;
  }
  db.prepare(
    `INSERT INTO project_agent_status (project_id, status) VALUES (?, ?)
     ON CONFLICT(project_id)
     DO UPDATE SET status = excluded.status, updated_at = ${SQL_NOW_ISO_UTC}`
  ).run(projectId, status);
}
