import type { Database } from 'bun:sqlite';

import { SQL_NOW_ISO_UTC } from './sql_utils.js';

/**
 * The links from an agent conversation to the plan and PR action launches that it requested. An
 * action session has no parent chat, so this record is the only link.
 */

/** `unconfirmed`: the launch is possibly running, and no session or job shows it yet. */
export type AgentLaunchState =
  | 'queued'
  | 'unconfirmed'
  | 'running'
  | 'finished'
  | 'failed'
  | 'cancelled';

export interface AgentLaunchRow {
  /** The request ID of the launch reservation, or of the managed launch. */
  request_id: string;
  conversation_id: string;
  /** The chat that requested the launch. */
  chat_id: string;
  project_id: number;
  /** Set for a plan action. Else null. */
  plan_uuid: string | null;
  /** Set together with `pr_url` for a PR action. Else null. */
  pr_number: number | null;
  pr_url: string | null;
  action: string;
  /** The ID that the agent gave for its request. */
  caller_request_id: string | null;
  host_id: string | null;
  state: AgentLaunchState;
  /** The connection ID of the session. */
  session_id: string | null;
  job_uuid: string | null;
  result: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export type InsertAgentLaunchInput = Pick<
  AgentLaunchRow,
  | 'request_id'
  | 'conversation_id'
  | 'chat_id'
  | 'project_id'
  | 'plan_uuid'
  | 'pr_number'
  | 'pr_url'
  | 'action'
  | 'caller_request_id'
  | 'host_id'
  | 'state'
>;

export type AgentLaunchChanges = Partial<
  Pick<AgentLaunchRow, 'host_id' | 'state' | 'session_id' | 'job_uuid' | 'result' | 'error'>
>;

export function insertAgentLaunch(db: Database, input: InsertAgentLaunchInput): AgentLaunchRow {
  return db
    .prepare(
      `INSERT INTO agent_launch
         (request_id, conversation_id, chat_id, project_id, plan_uuid, pr_number, pr_url, action,
          caller_request_id, host_id, state)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`
    )
    .get(
      input.request_id,
      input.conversation_id,
      input.chat_id,
      input.project_id,
      input.plan_uuid,
      input.pr_number,
      input.pr_url,
      input.action,
      input.caller_request_id,
      input.host_id,
      input.state
    ) as AgentLaunchRow;
}

export function getAgentLaunch(db: Database, requestId: string): AgentLaunchRow | null {
  return db
    .prepare<AgentLaunchRow, [string]>('SELECT * FROM agent_launch WHERE request_id = ?')
    .get(requestId);
}

/** The launches of all conversations for these PRs. */
export function listAgentLaunchesOfPrs(db: Database, prUrls: readonly string[]): AgentLaunchRow[] {
  const placeholders = prUrls.map(() => '?').join(', ');
  return db
    .prepare<AgentLaunchRow, string[]>(
      `SELECT * FROM agent_launch WHERE pr_url IN (${placeholders})`
    )
    .all(...prUrls);
}

/** The launches of a conversation, newest first. */
export function listAgentLaunches(db: Database, conversationId: string): AgentLaunchRow[] {
  return db
    .prepare<AgentLaunchRow, [string]>(
      `SELECT * FROM agent_launch WHERE conversation_id = ?
       ORDER BY created_at DESC, rowid DESC`
    )
    .all(conversationId);
}

/** Store the changes. A call without a difference writes nothing. */
export function updateAgentLaunch(
  db: Database,
  row: AgentLaunchRow,
  changes: AgentLaunchChanges
): AgentLaunchRow {
  const entries = Object.entries(changes).filter(
    ([name, value]) => value !== undefined && value !== row[name as keyof AgentLaunchRow]
  );
  if (entries.length === 0) return row;
  db.prepare(
    `UPDATE agent_launch
     SET ${entries.map(([name]) => `${name} = ?`).join(', ')}, updated_at = ${SQL_NOW_ISO_UTC}
     WHERE request_id = ?`
  ).run(...entries.map(([, value]) => value as string | null), row.request_id);
  return getAgentLaunch(db, row.request_id)!;
}

export function deleteAgentLaunch(db: Database, requestId: string): void {
  db.prepare('DELETE FROM agent_launch WHERE request_id = ?').run(requestId);
}
