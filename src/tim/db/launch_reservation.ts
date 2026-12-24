import type { Database } from 'bun:sqlite';

/**
 * A launch on a runner host that is not finished. The web server keeps its reservations in memory,
 * and stores these rows so that a restart does not free them.
 */
export interface StoredLaunchReservation {
  requestId: string;
  hostId: string;
  hostName: string | null;
  command: string;
  planUuids: string[];
  prUrls: string[];
  holdUntilSessionEnds: boolean;
  createdAt: string;
}

interface RawLaunchReservation {
  request_id: string;
  host_id: string;
  host_name: string | null;
  command: string;
  plan_uuids: string;
  pr_urls: string;
  hold_until_session_ends: number;
  created_at: string;
}

export function insertLaunchReservation(db: Database, row: StoredLaunchReservation): void {
  db.prepare(
    `INSERT INTO launch_reservation (
       request_id, host_id, host_name, command, plan_uuids, pr_urls, hold_until_session_ends,
       created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    row.requestId,
    row.hostId,
    row.hostName,
    row.command,
    JSON.stringify(row.planUuids),
    JSON.stringify(row.prUrls),
    row.holdUntilSessionEnds ? 1 : 0,
    row.createdAt
  );
}

export function deleteLaunchReservation(db: Database, requestId: string): void {
  db.prepare('DELETE FROM launch_reservation WHERE request_id = ?').run(requestId);
}

export function listLaunchReservations(db: Database): StoredLaunchReservation[] {
  return db
    .prepare<RawLaunchReservation, []>('SELECT * FROM launch_reservation ORDER BY created_at')
    .all()
    .map((row) => ({
      requestId: row.request_id,
      hostId: row.host_id,
      hostName: row.host_name,
      command: row.command,
      planUuids: JSON.parse(row.plan_uuids) as string[],
      prUrls: JSON.parse(row.pr_urls) as string[],
      holdUntilSessionEnds: row.hold_until_session_ends !== 0,
      createdAt: row.created_at,
    }));
}
