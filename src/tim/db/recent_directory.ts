import type { Database } from 'bun:sqlite';

/**
 * The directories of the last directory chats that the web interface started on each host. The
 * new-chat dialog offers them when the directory field is empty.
 */

/** Rows kept per host. Recording a new directory deletes the oldest rows above this limit. */
export const MAX_RECENT_DIRECTORIES_PER_HOST = 20;

export interface RecentDirectoryRow {
  host_id: string;
  path: string;
  last_used_at: string;
}

/** Record that a directory chat started in `path` on the host. A known path moves to the top. */
export function recordRecentDirectory(
  db: Database,
  hostId: string,
  path: string,
  now: Date = new Date()
): void {
  db.transaction(() => {
    // Delete and insert, so that the row gets a new rowid. The rowid orders rows with the same time.
    db.prepare('DELETE FROM recent_directory WHERE host_id = ? AND path = ?').run(hostId, path);
    db.prepare('INSERT INTO recent_directory (host_id, path, last_used_at) VALUES (?, ?, ?)').run(
      hostId,
      path,
      now.toISOString()
    );
    db.prepare(
      `DELETE FROM recent_directory
       WHERE host_id = ?1 AND rowid NOT IN (
         SELECT rowid FROM recent_directory
         WHERE host_id = ?1
         ORDER BY last_used_at DESC, rowid DESC
         LIMIT ?2
       )`
    ).run(hostId, MAX_RECENT_DIRECTORIES_PER_HOST);
  }).immediate();
}

/** The recent directories of a host, newest first. */
export function listRecentDirectories(
  db: Database,
  hostId: string,
  limit = 10
): RecentDirectoryRow[] {
  return db
    .prepare<RecentDirectoryRow, [string, number]>(
      `SELECT host_id, path, last_used_at FROM recent_directory
       WHERE host_id = ?
       ORDER BY last_used_at DESC, rowid DESC
       LIMIT ?`
    )
    .all(hostId, limit);
}

/** Delete all recent directories of a host. */
export function deleteRecentDirectoriesForHost(db: Database, hostId: string): void {
  db.prepare('DELETE FROM recent_directory WHERE host_id = ?').run(hostId);
}
