import type { Database } from 'bun:sqlite';

import { SQL_NOW_ISO_UTC } from './sql_utils.js';

/**
 * The requests that the overseer sent from one of its conversations to a project agent, and their
 * replies.
 */

export interface AgentRequestRow {
  id: string;
  /** The conversation that gets the reply. */
  origin_conversation_id: string;
  project_uuid: string;
  /** The task conversation of the project agent. Null when it was deleted. */
  target_conversation_id: string | null;
  /** The text of the request, without the header that the project agent gets. */
  content: string;
  /** The overseer sent it in a turn that tim started for an event. */
  from_event: 0 | 1;
  /** `open` until the outcome is known. It changes only one time. */
  state: 'open' | 'answered' | 'failed';
  /** The complete message for the origin. Null while the request is open. */
  reply: string | null;
  /** When the reply was stored in the origin conversation. */
  delivered_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface InsertAgentRequestInput {
  originConversationId: string;
  projectUuid: string;
  targetConversationId: string;
  content: string;
  fromEvent?: boolean;
}

export function insertAgentRequest(db: Database, input: InsertAgentRequestInput): AgentRequestRow {
  return db
    .prepare<AgentRequestRow, [string, string, string, string, string, number]>(
      `INSERT INTO agent_request
         (id, origin_conversation_id, project_uuid, target_conversation_id, content, from_event)
       VALUES (?, ?, ?, ?, ?, ?)
       RETURNING *`
    )
    .get(
      crypto.randomUUID(),
      input.originConversationId,
      input.projectUuid,
      input.targetConversationId,
      input.content,
      input.fromEvent ? 1 : 0
    )!;
}

export function getAgentRequest(db: Database, requestId: string): AgentRequestRow | null {
  return db
    .prepare<AgentRequestRow, [string]>('SELECT * FROM agent_request WHERE id = ?')
    .get(requestId);
}

/** The open request with this origin, project, and text, or null. */
export function findOpenAgentRequest(
  db: Database,
  originConversationId: string,
  projectUuid: string,
  content: string
): AgentRequestRow | null {
  return db
    .prepare<AgentRequestRow, [string, string, string]>(
      `SELECT * FROM agent_request
       WHERE origin_conversation_id = ? AND project_uuid = ? AND content = ? AND state = 'open'`
    )
    .get(originConversationId, projectUuid, content);
}

export function getOpenAgentRequestByTarget(
  db: Database,
  targetConversationId: string
): AgentRequestRow | null {
  return db
    .prepare<AgentRequestRow, [string]>(
      `SELECT * FROM agent_request WHERE target_conversation_id = ? AND state = 'open'`
    )
    .get(targetConversationId);
}

/** The requests that are open, or whose reply is not delivered yet, oldest first. */
export function listUndeliveredAgentRequests(db: Database): AgentRequestRow[] {
  return db
    .prepare<AgentRequestRow, []>(
      'SELECT * FROM agent_request WHERE delivered_at IS NULL ORDER BY created_at, rowid'
    )
    .all();
}

/** Store the outcome of an open request. Returns false when the request has an outcome already. */
export function completeAgentRequest(
  db: Database,
  requestId: string,
  state: 'answered' | 'failed',
  reply: string
): boolean {
  return (
    db
      .prepare(
        `UPDATE agent_request SET state = ?, reply = ?, updated_at = ${SQL_NOW_ISO_UTC}
         WHERE id = ? AND state = 'open'`
      )
      .run(state, reply, requestId).changes > 0
  );
}

export function markAgentRequestDelivered(db: Database, requestId: string): void {
  db.prepare(
    `UPDATE agent_request
     SET delivered_at = ${SQL_NOW_ISO_UTC}, updated_at = ${SQL_NOW_ISO_UTC}
     WHERE id = ? AND delivered_at IS NULL`
  ).run(requestId);
}
