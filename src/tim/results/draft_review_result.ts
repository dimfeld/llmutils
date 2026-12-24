// The result of a draft review of a remote host, saved until the tim server has it.

import type { Database } from 'bun:sqlite';

import type { DraftReviewResult } from '../plan_server/api_schema.js';
import { queueResult } from './pending.js';

export function saveDraftReviewResult(db: Database, result: DraftReviewResult): void {
  db.transaction(() => {
    db.prepare(
      'INSERT OR REPLACE INTO draft_review_result (launch_request_id, payload) VALUES (?, ?)'
    ).run(result.launchRequestId, JSON.stringify(result));
    queueResult(db, 'draft-review', result.launchRequestId);
  }).immediate();
}

export function readDraftReviewResult(
  db: Database,
  launchRequestId: string
): DraftReviewResult | null {
  const row = db
    .prepare('SELECT payload FROM draft_review_result WHERE launch_request_id = ?')
    .get(launchRequestId) as { payload: string } | null;
  return row ? (JSON.parse(row.payload) as DraftReviewResult) : null;
}
