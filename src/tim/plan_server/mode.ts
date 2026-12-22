import type { Database } from 'bun:sqlite';

import type { PlanServerClient } from './client.js';

/*
 * The plan server of each database handle. A database with a plan server holds a copy of the plan
 * data of that server. The mode belongs to the handle and not to the process, because a test has
 * the server and the remote host in one process. The web server never attaches a client: its
 * database is the authority.
 */
const planServers = new WeakMap<Database, PlanServerClient>();

export function attachPlanServer(db: Database, client: PlanServerClient): void {
  planServers.set(db, client);
}

export function getPlanServer(db: Database): PlanServerClient | null {
  return planServers.get(db) ?? null;
}
