import type { Database } from 'bun:sqlite';

import { SQL_NOW_ISO_UTC } from './sql_utils.js';

/**
 * The links from an agent conversation to the plan action launches that it requested. A plan action
 * session has no parent chat, so this record is the only link.
 */

/** `unconfirmed`: the launch is possibly running, and no session or job shows it yet. */
export type AgentPlanLaunchState =
  | 'queued'
  | 'unconfirmed'
  | 'running'
  | 'finished'
  | 'failed'
  | 'cancelled';

export interface AgentPlanLaunchRow {
  /** The request ID of the launch reservation, or of the managed launch. */
  request_id: string;
  conversation_id: string;
  /** The chat that requested the launch. */
  chat_id: string;
  project_id: number;
  plan_uuid: string;
  action: string;
  /** The ID that the agent gave for its request. */
  caller_request_id: string | null;
  host_id: string | null;
  state: AgentPlanLaunchState;
  /** The connection ID of the session. */
  session_id: string | null;
  job_uuid: string | null;
  result: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export type InsertAgentPlanLaunchInput = Pick<
  AgentPlanLaunchRow,
  | 'request_id'
  | 'conversation_id'
  | 'chat_id'
  | 'project_id'
  | 'plan_uuid'
  | 'action'
  | 'caller_request_id'
  | 'host_id'
  | 'state'
>;

export type AgentPlanLaunchChanges = Partial<
  Pick<AgentPlanLaunchRow, 'host_id' | 'state' | 'session_id' | 'job_uuid' | 'result' | 'error'>
>;

export function insertAgentPlanLaunch(
  db: Database,
  input: InsertAgentPlanLaunchInput
): AgentPlanLaunchRow {
  return db
    .prepare(
      `INSERT INTO agent_plan_launch
         (request_id, conversation_id, chat_id, project_id, plan_uuid, action, caller_request_id,
          host_id, state)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`
    )
    .get(
      input.request_id,
      input.conversation_id,
      input.chat_id,
      input.project_id,
      input.plan_uuid,
      input.action,
      input.caller_request_id,
      input.host_id,
      input.state
    ) as AgentPlanLaunchRow;
}

export function getAgentPlanLaunch(db: Database, requestId: string): AgentPlanLaunchRow | null {
  return db
    .prepare<AgentPlanLaunchRow, [string]>('SELECT * FROM agent_plan_launch WHERE request_id = ?')
    .get(requestId);
}

/** The launches of a conversation, newest first. */
export function listAgentPlanLaunches(db: Database, conversationId: string): AgentPlanLaunchRow[] {
  return db
    .prepare<AgentPlanLaunchRow, [string]>(
      `SELECT * FROM agent_plan_launch WHERE conversation_id = ?
       ORDER BY created_at DESC, rowid DESC`
    )
    .all(conversationId);
}

/** Store the changes. A call without a difference writes nothing. */
export function updateAgentPlanLaunch(
  db: Database,
  row: AgentPlanLaunchRow,
  changes: AgentPlanLaunchChanges
): AgentPlanLaunchRow {
  const entries = Object.entries(changes).filter(
    ([name, value]) => value !== undefined && value !== row[name as keyof AgentPlanLaunchRow]
  );
  if (entries.length === 0) return row;
  db.prepare(
    `UPDATE agent_plan_launch
     SET ${entries.map(([name]) => `${name} = ?`).join(', ')}, updated_at = ${SQL_NOW_ISO_UTC}
     WHERE request_id = ?`
  ).run(...entries.map(([, value]) => value as string | null), row.request_id);
  return getAgentPlanLaunch(db, row.request_id)!;
}

export function deleteAgentPlanLaunch(db: Database, requestId: string): void {
  db.prepare('DELETE FROM agent_plan_launch WHERE request_id = ?').run(requestId);
}
