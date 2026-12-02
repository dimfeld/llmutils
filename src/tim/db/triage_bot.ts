import type { Database } from 'bun:sqlite';

import { SQL_NOW_ISO_UTC } from './sql_utils.js';

/**
 * Durable state for the issue triage bot. All of it is local-only (no sync), like the
 * shepherd bot tables.
 *
 * - `triage_bot_run`: one row for each bot run.
 * - `triage_candidate`: the ranked list from the last completed run of each project.
 * - `triage_ignored_item`: items that the user told the bot to ignore. This does not change
 *   the issue or plan itself.
 * - `triage_deferred_item`: items that the user wants to come back to later. The bot leaves
 *   them out like ignored items, but the UI keeps showing them until the user starts work on
 *   them, ignores them, or undefers them. Bot runs do not remove them. An item is never both
 *   ignored and deferred.
 *
 * An item is identified by `(source, item_key)`. The key is the plan UUID for tim plans, the
 * issue number for GitHub issues, and the issue identifier (such as `ENG-123`) for Linear and Boardflow.
 */

export type TriageBotRunStatus = 'running' | 'completed' | 'failed' | 'interrupted';
export type TriageItemSource = 'tim' | 'github' | 'linear' | 'boardflow';

export interface TriageBotRunRow {
  id: number;
  project_id: number;
  status: TriageBotRunStatus;
  /** Why the run started, such as `manual` or `interval`. */
  reason: string | null;
  pid: number | null;
  started_at: string;
  heartbeat_at: string;
  finished_at: string | null;
  summary: string | null;
  error: string | null;
}

export interface TriageCandidateRow {
  id: number;
  project_id: number;
  run_id: number | null;
  source: TriageItemSource;
  item_key: string;
  url: string | null;
  title: string;
  rank: number;
  reason: string | null;
  /** JSON object with display details (labels, assignees, dates, plan ID). */
  details: string | null;
  created_at: string;
}

export interface TriageIgnoredItemRow {
  project_id: number;
  source: TriageItemSource;
  item_key: string;
  url: string | null;
  title: string | null;
  note: string | null;
  created_at: string;
}

// ---------------------------------------------------------------------------
// Runs

/** Create a run. Returns null when the project already has a running run. */
export function startTriageBotRun(db: Database, projectId: number, reason: string): number | null {
  return db
    .transaction((): number | null => {
      if (getActiveTriageBotRun(db, projectId)) {
        return null;
      }
      const result = db
        .prepare(`INSERT INTO triage_bot_run (project_id, status, reason) VALUES (?, 'running', ?)`)
        .run(projectId, reason);
      return Number(result.lastInsertRowid);
    })
    .immediate();
}

export function getTriageBotRun(db: Database, runId: number): TriageBotRunRow | null {
  return (
    (db.prepare('SELECT * FROM triage_bot_run WHERE id = ?').get(runId) as
      | TriageBotRunRow
      | undefined) ?? null
  );
}

export function getActiveTriageBotRun(db: Database, projectId: number): TriageBotRunRow | null {
  return (
    (db
      .prepare(`SELECT * FROM triage_bot_run WHERE project_id = ? AND status = 'running' LIMIT 1`)
      .get(projectId) as TriageBotRunRow | undefined) ?? null
  );
}

export function getLatestTriageBotRun(db: Database, projectId: number): TriageBotRunRow | null {
  return (
    (db
      .prepare(
        'SELECT * FROM triage_bot_run WHERE project_id = ? ORDER BY started_at DESC, id DESC LIMIT 1'
      )
      .get(projectId) as TriageBotRunRow | undefined) ?? null
  );
}

export function heartbeatTriageBotRun(db: Database, runId: number, pid?: number): void {
  db.prepare(
    `
      UPDATE triage_bot_run
      SET heartbeat_at = ${SQL_NOW_ISO_UTC},
          pid = COALESCE(?, pid)
      WHERE id = ? AND status = 'running'
    `
  ).run(pid ?? null, runId);
}

/** Record the end of a run. Returns false when the run had already finished. */
export function finishTriageBotRun(
  db: Database,
  runId: number,
  status: Exclude<TriageBotRunStatus, 'running'>,
  options: { summary?: string | null; error?: string | null } = {}
): boolean {
  const result = db
    .prepare(
      `
        UPDATE triage_bot_run
        SET status = ?,
            finished_at = ${SQL_NOW_ISO_UTC},
            summary = ?,
            error = ?
        WHERE id = ? AND status = 'running'
      `
    )
    .run(status, options.summary ?? null, options.error ?? null, runId);
  return result.changes > 0;
}

export function listRunningTriageBotRuns(db: Database): TriageBotRunRow[] {
  return db
    .prepare(`SELECT * FROM triage_bot_run WHERE status = 'running' ORDER BY id`)
    .all() as TriageBotRunRow[];
}

/** The start time of the newest run of the project, or null when it has no runs. */
export function getLastTriageBotRunStartedAt(db: Database, projectId: number): string | null {
  const row = db
    .prepare('SELECT MAX(started_at) AS started_at FROM triage_bot_run WHERE project_id = ?')
    .get(projectId) as { started_at: string | null } | null;
  return row?.started_at ?? null;
}

// ---------------------------------------------------------------------------
// Candidates

export interface TriageCandidateInput {
  source: TriageItemSource;
  itemKey: string;
  url: string | null;
  title: string;
  reason: string | null;
  details?: Record<string, unknown> | null;
}

/**
 * Replace the candidate list of the project with the result of a run. The rank is the
 * position in `candidates`, starting at 1.
 */
export function replaceTriageCandidates(
  db: Database,
  projectId: number,
  runId: number,
  candidates: readonly TriageCandidateInput[]
): void {
  db.transaction(() => {
    db.prepare('DELETE FROM triage_candidate WHERE project_id = ?').run(projectId);
    const insert = db.prepare(
      `
        INSERT INTO triage_candidate
          (project_id, run_id, source, item_key, url, title, rank, reason, details)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, source, item_key) DO NOTHING
      `
    );
    candidates.forEach((candidate, index) => {
      insert.run(
        projectId,
        runId,
        candidate.source,
        candidate.itemKey,
        candidate.url,
        candidate.title,
        index + 1,
        candidate.reason,
        candidate.details ? JSON.stringify(candidate.details) : null
      );
    });
  }).immediate();
}

/** The candidates of the project, best first, without the items that are ignored or deferred. */
export function listTriageCandidates(db: Database, projectId: number): TriageCandidateRow[] {
  return db
    .prepare(
      `
        SELECT c.* FROM triage_candidate c
        WHERE c.project_id = ?
          AND NOT EXISTS (
            SELECT 1 FROM triage_ignored_item i
            WHERE i.project_id = c.project_id AND i.source = c.source AND i.item_key = c.item_key
          )
          AND NOT EXISTS (
            SELECT 1 FROM triage_deferred_item d
            WHERE d.project_id = c.project_id AND d.source = c.source AND d.item_key = c.item_key
          )
        ORDER BY c.rank, c.id
      `
    )
    .all(projectId) as TriageCandidateRow[];
}

export function getTriageCandidate(
  db: Database,
  projectId: number,
  source: TriageItemSource,
  itemKey: string
): TriageCandidateRow | null {
  return (
    (db
      .prepare(
        'SELECT * FROM triage_candidate WHERE project_id = ? AND source = ? AND item_key = ?'
      )
      .get(projectId, source, itemKey) as TriageCandidateRow | undefined) ?? null
  );
}

/** Remove one item from the list, for example after the user started work on it. */
export function removeTriageCandidate(
  db: Database,
  projectId: number,
  source: TriageItemSource,
  itemKey: string
): void {
  db.prepare(
    'DELETE FROM triage_candidate WHERE project_id = ? AND source = ? AND item_key = ?'
  ).run(projectId, source, itemKey);
}

// ---------------------------------------------------------------------------
// Ignored items

export interface IgnoreTriageItemInput {
  projectId: number;
  source: TriageItemSource;
  itemKey: string;
  url?: string | null;
  title?: string | null;
  note?: string | null;
}

/** Ignore an item. When the item is deferred, it stops being deferred. */
export function ignoreTriageItem(db: Database, input: IgnoreTriageItemInput): void {
  db.transaction(() => {
    db.prepare(
      `
        INSERT INTO triage_ignored_item (project_id, source, item_key, url, title, note)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, source, item_key) DO UPDATE SET
          url = COALESCE(excluded.url, url),
          title = COALESCE(excluded.title, title),
          note = excluded.note
      `
    ).run(
      input.projectId,
      input.source,
      input.itemKey,
      input.url ?? null,
      input.title ?? null,
      input.note ?? null
    );
    undeferTriageItem(db, input.projectId, input.source, input.itemKey);
  }).immediate();
}

export function unignoreTriageItem(
  db: Database,
  projectId: number,
  source: TriageItemSource,
  itemKey: string
): boolean {
  const result = db
    .prepare('DELETE FROM triage_ignored_item WHERE project_id = ? AND source = ? AND item_key = ?')
    .run(projectId, source, itemKey);
  return result.changes > 0;
}

export function listTriageIgnoredItems(db: Database, projectId: number): TriageIgnoredItemRow[] {
  return db
    .prepare(
      'SELECT * FROM triage_ignored_item WHERE project_id = ? ORDER BY created_at DESC, item_key'
    )
    .all(projectId) as TriageIgnoredItemRow[];
}

/** Keys of the ignored items of the project, as `source:item_key`. */
export function getTriageIgnoredKeys(db: Database, projectId: number): Set<string> {
  const rows = db
    .prepare('SELECT source, item_key FROM triage_ignored_item WHERE project_id = ?')
    .all(projectId) as Array<{ source: string; item_key: string }>;
  return new Set(rows.map((row) => triageItemId(row.source as TriageItemSource, row.item_key)));
}

export function triageItemId(source: TriageItemSource, itemKey: string): string {
  return `${source}:${itemKey}`;
}

// ---------------------------------------------------------------------------
// Deferred items

export interface TriageDeferredItemRow {
  project_id: number;
  source: TriageItemSource;
  item_key: string;
  url: string | null;
  title: string;
  /** The bot's reason from when the item was a candidate. */
  reason: string | null;
  /** JSON object with display details, copied from the candidate. */
  details: string | null;
  note: string | null;
  created_at: string;
}

export interface DeferTriageItemInput {
  projectId: number;
  source: TriageItemSource;
  itemKey: string;
  url: string | null;
  title: string;
  reason?: string | null;
  details?: Record<string, unknown> | null;
  note?: string | null;
}

/** Defer an item. When the item is ignored, it stops being ignored. */
export function deferTriageItem(db: Database, input: DeferTriageItemInput): void {
  db.transaction(() => {
    db.prepare(
      `
        INSERT INTO triage_deferred_item
          (project_id, source, item_key, url, title, reason, details, note)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, source, item_key) DO UPDATE SET
          url = COALESCE(excluded.url, url),
          title = excluded.title,
          reason = COALESCE(excluded.reason, reason),
          details = COALESCE(excluded.details, details),
          note = excluded.note
      `
    ).run(
      input.projectId,
      input.source,
      input.itemKey,
      input.url,
      input.title,
      input.reason ?? null,
      input.details ? JSON.stringify(input.details) : null,
      input.note ?? null
    );
    unignoreTriageItem(db, input.projectId, input.source, input.itemKey);
  }).immediate();
}

export function undeferTriageItem(
  db: Database,
  projectId: number,
  source: TriageItemSource,
  itemKey: string
): boolean {
  const result = db
    .prepare(
      'DELETE FROM triage_deferred_item WHERE project_id = ? AND source = ? AND item_key = ?'
    )
    .run(projectId, source, itemKey);
  return result.changes > 0;
}

export function getTriageDeferredItem(
  db: Database,
  projectId: number,
  source: TriageItemSource,
  itemKey: string
): TriageDeferredItemRow | null {
  return (
    (db
      .prepare(
        'SELECT * FROM triage_deferred_item WHERE project_id = ? AND source = ? AND item_key = ?'
      )
      .get(projectId, source, itemKey) as TriageDeferredItemRow | undefined) ?? null
  );
}

/** The deferred items of the project, oldest first. */
export function listTriageDeferredItems(db: Database, projectId: number): TriageDeferredItemRow[] {
  return db
    .prepare(
      'SELECT * FROM triage_deferred_item WHERE project_id = ? ORDER BY created_at, item_key'
    )
    .all(projectId) as TriageDeferredItemRow[];
}

/** Keys of the deferred items of the project, as `source:item_key`. */
export function getTriageDeferredKeys(db: Database, projectId: number): Set<string> {
  const rows = db
    .prepare('SELECT source, item_key FROM triage_deferred_item WHERE project_id = ?')
    .all(projectId) as Array<{ source: string; item_key: string }>;
  return new Set(rows.map((row) => triageItemId(row.source as TriageItemSource, row.item_key)));
}
