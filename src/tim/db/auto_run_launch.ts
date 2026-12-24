import type { Database } from 'bun:sqlite';

/**
 * One agent run that the auto-run scheduler started and that did not end yet. It keeps the slot
 * of the run across a restart of the web server.
 */
export interface AutoRunLaunchRow {
  /** The launch request ID. The job of the run has the same value. */
  request_id: string;
  plan_uuid: string;
  project_id: number;
  /** The runner host of the run. Null is the server. */
  host_id: string | null;
  started_at: string;
  /** The last time at which the server saw a sign of the run. */
  last_evidence_at: string;
  job_uuid: string | null;
}

export function insertAutoRunLaunch(
  db: Database,
  row: Pick<AutoRunLaunchRow, 'request_id' | 'plan_uuid' | 'project_id' | 'host_id' | 'started_at'>
): void {
  db.prepare(
    `INSERT OR REPLACE INTO auto_run_launch
       (request_id, plan_uuid, project_id, host_id, started_at, last_evidence_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(row.request_id, row.plan_uuid, row.project_id, row.host_id, row.started_at, row.started_at);
}

export function listAutoRunLaunches(db: Database): AutoRunLaunchRow[] {
  return db
    .prepare('SELECT * FROM auto_run_launch ORDER BY started_at, request_id')
    .all() as AutoRunLaunchRow[];
}

export function getAutoRunLaunch(db: Database, requestId: string): AutoRunLaunchRow | null {
  return db
    .prepare('SELECT * FROM auto_run_launch WHERE request_id = ?')
    .get(requestId) as AutoRunLaunchRow | null;
}

export function recordAutoRunEvidence(
  db: Database,
  requestId: string,
  seenAt: string,
  jobUuid: string | null = null
): void {
  db.prepare(
    `UPDATE auto_run_launch SET last_evidence_at = ?, job_uuid = COALESCE(?, job_uuid)
     WHERE request_id = ?`
  ).run(seenAt, jobUuid, requestId);
}

export function deleteAutoRunLaunch(db: Database, requestId: string): void {
  db.prepare('DELETE FROM auto_run_launch WHERE request_id = ?').run(requestId);
}
