import type { Database } from 'bun:sqlite';

import { SQL_NOW_ISO_UTC } from './sql_utils.js';

/**
 * Files that the user marked as viewed on the PR diff tab, as a map from path to the hash of the
 * patch that the user saw. A mark applies only while the file still has the same patch.
 */
export function getPrViewedFiles(db: Database, prStatusId: number): Map<string, string> {
  const rows = db
    .prepare('SELECT path, patch_hash FROM pr_viewed_file WHERE pr_status_id = ?')
    .all(prStatusId) as Array<{ path: string; patch_hash: string }>;
  return new Map(rows.map((row) => [row.path, row.patch_hash]));
}

/** Mark a file of a PR as viewed (or not viewed) with its current patch. */
export function setPrFileViewed(
  db: Database,
  input: { prStatusId: number; path: string; patchHash: string; viewed: boolean }
): void {
  if (input.viewed) {
    db.prepare(
      `
        INSERT INTO pr_viewed_file (pr_status_id, path, patch_hash, viewed_at)
        VALUES (?, ?, ?, ${SQL_NOW_ISO_UTC})
        ON CONFLICT(pr_status_id, path) DO UPDATE SET
          patch_hash = excluded.patch_hash,
          viewed_at = excluded.viewed_at
      `
    ).run(input.prStatusId, input.path, input.patchHash);
  } else {
    db.prepare('DELETE FROM pr_viewed_file WHERE pr_status_id = ? AND path = ?').run(
      input.prStatusId,
      input.path
    );
  }
}
