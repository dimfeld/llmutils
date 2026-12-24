// The list of the result records that the tim server does not have in their newest state. Only a
// remote host has entries. An entry names a record and does not contain it, because a send always
// reads the newest local row. Thus the order of the sends is not important.

import type { Database } from 'bun:sqlite';

import { getPlanServer } from '../plan_server/mode.js';
import { sqlPlaceholders } from '../db/sql_utils.js';

/** A result record has one writer: the process that made it. */
export type ResultKind = 'job' | 'review' | 'proof-run' | 'draft-review';

export interface PendingResult {
  kind: ResultKind;
  record_uuid: string;
  /** Increases with each change of the record while the entry exists. */
  version: number;
  created_at: string;
  /** Why the last send of this version failed, except when the server was not available. */
  last_error: string | null;
}

/**
 * Records that the server does not have the newest state of a record. Call it in the transaction
 * that writes the record. It does nothing on a machine that is not a remote host.
 */
export function queueResult(db: Database, kind: ResultKind, uuid: string): void {
  if (!getPlanServer(db)) return;
  db.prepare(
    `
      INSERT INTO pending_result (kind, record_uuid) VALUES (?, ?)
      ON CONFLICT (kind, record_uuid) DO UPDATE SET version = version + 1, last_error = NULL
    `
  ).run(kind, uuid);
}

/** The entries of the given kinds, or of all kinds, with the oldest entry first. */
export function listPendingResults(db: Database, kinds?: readonly ResultKind[]): PendingResult[] {
  const where = kinds ? `WHERE kind IN (${sqlPlaceholders(kinds)})` : '';
  return db
    .prepare(`SELECT * FROM pending_result ${where} ORDER BY created_at, rowid`)
    .all(...(kinds ?? [])) as PendingResult[];
}

export function getPendingResult(
  db: Database,
  kind: ResultKind,
  uuid: string
): PendingResult | null {
  return db
    .prepare('SELECT * FROM pending_result WHERE kind = ? AND record_uuid = ?')
    .get(kind, uuid) as PendingResult | null;
}

/*
 * A new entry starts at version 1 again. Another process can delete an entry and the record can then
 * change, so the version alone does not show if an entry is still the same. `created_at` does.
 */
const SAME_ENTRY = 'kind = ? AND record_uuid = ? AND version = ? AND created_at = ?';

function entryKey(entry: PendingResult): [string, string, number, string] {
  return [entry.kind, entry.record_uuid, entry.version, entry.created_at];
}

/** Deletes an entry, unless the record changed after `entry` was read. Returns true if it did. */
export function deletePendingResult(db: Database, entry: PendingResult): boolean {
  const { changes } = db
    .prepare(`DELETE FROM pending_result WHERE ${SAME_ENTRY}`)
    .run(...entryKey(entry));
  return changes > 0;
}

/** Stores the error of a send, unless the record changed after `entry` was read. */
export function setPendingResultError(db: Database, entry: PendingResult, error: string): void {
  db.prepare(`UPDATE pending_result SET last_error = ? WHERE ${SAME_ENTRY}`).run(
    error,
    ...entryKey(entry)
  );
}
