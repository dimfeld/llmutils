import type { Database } from 'bun:sqlite';

import { SQL_NOW_ISO_UTC } from './sql_utils.js';

/**
 * Agent runs for the Boardflow KB integration queue. One run handles all items of the queue.
 *
 * There is at most one `pending` row (the next run) and one `running` row. A webhook event that
 * comes during a run makes or updates the pending row, so the next run waits for the current one.
 * Local-only (no sync).
 */

export type BoardflowKbRunStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped';

export interface BoardflowKbRunRow {
  id: number;
  project_id: number;
  status: BoardflowKbRunStatus;
  /** The stored prompt to pass to the agent. */
  prompt: string;
  /** The latest webhook event that requested the run. Null for a manual or follow-up run. */
  event_id: string | null;
  /**
   * Only for a follow-up run: the JSON list of the item IDs that the previous run started with.
   * When the queue still has exactly these items, the previous run made no progress.
   */
  previous_item_ids: string | null;
  /** The JSON list of the item IDs that were pending when the run started. */
  item_ids: string | null;
  pid: number | null;
  started_at: string | null;
  heartbeat_at: string | null;
  finished_at: string | null;
  /** Why the run failed or was skipped. */
  note: string | null;
  created_at: string;
}

export function getBoardflowKbRun(db: Database, id: number): BoardflowKbRunRow | null {
  return (
    db
      .prepare<BoardflowKbRunRow, [number]>('SELECT * FROM boardflow_kb_run WHERE id = ?')
      .get(id) ?? null
  );
}

/** The one pending or the one running row, or null. */
export function getActiveBoardflowKbRun(
  db: Database,
  status: 'pending' | 'running'
): BoardflowKbRunRow | null {
  return (
    db
      .prepare<BoardflowKbRunRow, [string]>('SELECT * FROM boardflow_kb_run WHERE status = ?')
      .get(status) ?? null
  );
}

/** Request a run. When a run is already pending, the new request replaces its prompt. */
export function requestBoardflowKbRun(
  db: Database,
  request: { projectId: number; prompt: string; eventId: string }
): void {
  db.transaction(() => {
    const updated = db
      .prepare(
        `UPDATE boardflow_kb_run
         SET project_id = ?, prompt = ?, event_id = ?, previous_item_ids = NULL
         WHERE status = 'pending'`
      )
      .run(request.projectId, request.prompt, request.eventId);
    if (updated.changes === 0) {
      db.prepare(
        `INSERT INTO boardflow_kb_run (project_id, status, prompt, event_id)
         VALUES (?, 'pending', ?, ?)`
      ).run(request.projectId, request.prompt, request.eventId);
    }
  }).immediate();
}

/** Start a manual run while preserving any pending webhook request. */
export function startManualBoardflowKbRun(
  db: Database,
  request: { projectId: number; prompt: string; itemIds: readonly string[]; pid: number }
): BoardflowKbRunRow | null {
  return (
    db
      .prepare<BoardflowKbRunRow, [number, string, string, number]>(
        `INSERT INTO boardflow_kb_run
         (project_id, status, prompt, item_ids, pid, started_at, heartbeat_at)
       SELECT ?, 'running', ?, ?, ?, ${SQL_NOW_ISO_UTC}, ${SQL_NOW_ISO_UTC}
       WHERE NOT EXISTS (SELECT 1 FROM boardflow_kb_run WHERE status = 'running')
       RETURNING *`
      )
      .get(request.projectId, request.prompt, JSON.stringify(request.itemIds), request.pid) ?? null
  );
}

/**
 * Change the pending run to running. Returns null when it is not pending any more, or when
 * another run is running.
 */
export function claimBoardflowKbRun(
  db: Database,
  id: number,
  itemIds: readonly string[]
): BoardflowKbRunRow | null {
  return db
    .transaction((): BoardflowKbRunRow | null => {
      const claimed = db
        .prepare(
          `UPDATE boardflow_kb_run
           SET status = 'running', item_ids = ?, started_at = ${SQL_NOW_ISO_UTC},
             heartbeat_at = ${SQL_NOW_ISO_UTC}
           WHERE id = ? AND status = 'pending'
             AND NOT EXISTS (SELECT 1 FROM boardflow_kb_run WHERE status = 'running')`
        )
        .run(JSON.stringify(itemIds), id);
      return claimed.changes > 0 ? getBoardflowKbRun(db, id) : null;
    })
    .immediate();
}

/**
 * End the pending run without an agent. `eventId` is the event of the row that the caller read.
 * When a newer event changed the row, its item can be missing from the queue that the caller
 * read, so the row stays pending and the result is false.
 */
export function skipBoardflowKbRun(
  db: Database,
  id: number,
  eventId: string | null,
  note: string
): boolean {
  return (
    db
      .prepare(
        `UPDATE boardflow_kb_run
         SET status = 'skipped', note = ?, finished_at = ${SQL_NOW_ISO_UTC}
         WHERE id = ? AND status = 'pending' AND event_id IS ?`
      )
      .run(note, id, eventId).changes > 0
  );
}

export function heartbeatBoardflowKbRun(db: Database, id: number, pid?: number): void {
  db.prepare(
    `UPDATE boardflow_kb_run
     SET heartbeat_at = ${SQL_NOW_ISO_UTC}, pid = COALESCE(?, pid)
     WHERE id = ? AND status = 'running'`
  ).run(pid ?? null, id);
}

/**
 * Finish a run whose agent completed, and request a follow-up run with the same prompt, so that
 * the queue is checked again. A run that a webhook event already requested does that check too.
 * Returns false when the run was not running.
 */
export function completeBoardflowKbRun(db: Database, id: number): boolean {
  return db
    .transaction((): boolean => {
      const run = getBoardflowKbRun(db, id);
      if (run?.status !== 'running') {
        return false;
      }
      db.prepare(
        `UPDATE boardflow_kb_run SET status = 'done', finished_at = ${SQL_NOW_ISO_UTC} WHERE id = ?`
      ).run(id);
      if (!getActiveBoardflowKbRun(db, 'pending')) {
        db.prepare(
          `INSERT INTO boardflow_kb_run (project_id, status, prompt, previous_item_ids)
           VALUES (?, 'pending', ?, ?)`
        ).run(run.project_id, run.prompt, run.item_ids);
      }
      return true;
    })
    .immediate();
}

/** Mark a running run as failed. The next webhook event requests a new run. */
export function failBoardflowKbRun(db: Database, id: number, note: string): boolean {
  return (
    db
      .prepare(
        `UPDATE boardflow_kb_run
         SET status = 'failed', note = ?, finished_at = ${SQL_NOW_ISO_UTC}
         WHERE id = ? AND status = 'running'`
      )
      .run(note, id).changes > 0
  );
}
