import type { Database } from 'bun:sqlite';

import type { AgentEventAttribution } from './agent_conversation.js';
import type { AgentLaunchRow } from './agent_launch.js';
import { SQL_NOW_ISO_UTC } from './sql_utils.js';

/**
 * The reports that tim owes to agent conversations. A row stays undelivered until its message is in
 * the conversation. The event key is the identity of one transition, so a transition is reported
 * one time, also after a restart of the server.
 */
export interface AgentEventRow {
  id: string;
  conversation_id: string;
  event_key: string;
  content: string;
  sender_name: string;
  /** `AgentEventAttribution` as JSON. */
  attribution: string | null;
  created_at: string;
  delivered_at: string | null;
}

export interface AgentEventInput {
  conversationId: string;
  eventKey: string;
  content: string;
  senderName: string;
  attribution: AgentEventAttribution;
}

/** Store a report. Returns its ID, or null when the transition has a report already. */
export function addAgentEvent(db: Database, event: AgentEventInput): string | null {
  const id = crypto.randomUUID();
  const { changes } = db
    .prepare(
      `INSERT INTO agent_event_delivery
         (id, conversation_id, event_key, content, sender_name, attribution)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(event_key) DO NOTHING`
    )
    .run(
      id,
      event.conversationId,
      event.eventKey,
      event.content,
      event.senderName,
      JSON.stringify(event.attribution)
    );
  return changes > 0 ? id : null;
}

export function getAgentEventByKey(db: Database, eventKey: string): AgentEventRow | null {
  return db
    .prepare<AgentEventRow, [string]>('SELECT * FROM agent_event_delivery WHERE event_key = ?')
    .get(eventKey);
}

export function getAgentEvent(db: Database, id: string): AgentEventRow | null {
  return db
    .prepare<AgentEventRow, [string]>('SELECT * FROM agent_event_delivery WHERE id = ?')
    .get(id);
}

export function hasAgentEvent(db: Database, eventKey: string): boolean {
  return !!db.prepare('SELECT 1 FROM agent_event_delivery WHERE event_key = ?').get(eventKey);
}

/** Whether a conversation of this agent got a report about the prompt with this request ID. */
export function wasPromptReportedToAgent(
  db: Database,
  agentId: string,
  promptRequestId: string
): boolean {
  const suffix = `:prompt:${promptRequestId}`;
  return !!db
    .prepare(
      `SELECT 1 FROM agent_event_delivery AS event
       JOIN agent_conversation AS conversation ON conversation.id = event.conversation_id
       WHERE conversation.agent_id = ? AND substr(event.event_key, -length(?)) = ?`
    )
    .get(agentId, suffix, suffix);
}

/** The oldest report of a conversation that is not delivered. */
export function getNextUndeliveredAgentEvent(
  db: Database,
  conversationId: string
): AgentEventRow | null {
  return db
    .prepare<AgentEventRow, [string]>(
      `SELECT * FROM agent_event_delivery
       WHERE conversation_id = ? AND delivered_at IS NULL ORDER BY rowid LIMIT 1`
    )
    .get(conversationId);
}

export function listConversationsWithUndeliveredAgentEvents(db: Database): string[] {
  return db
    .prepare<{ conversation_id: string }, []>(
      'SELECT DISTINCT conversation_id FROM agent_event_delivery WHERE delivered_at IS NULL'
    )
    .all()
    .map((row) => row.conversation_id);
}

export function setAgentEventDelivered(db: Database, id: string, delivered: boolean): void {
  db.prepare(
    `UPDATE agent_event_delivery
     SET delivered_at = ${delivered ? SQL_NOW_ISO_UTC : 'NULL'} WHERE id = ?`
  ).run(id);
}

/** The tracked launches that have no report of their final state. */
export function listUnreportedAgentLaunches(db: Database): AgentLaunchRow[] {
  return db
    .prepare<AgentLaunchRow, []>(
      `SELECT * FROM agent_launch AS launch
       WHERE NOT EXISTS (
         SELECT 1 FROM agent_event_delivery
         WHERE event_key = 'launch:' || launch.request_id || ':' || launch.state
       )
       ORDER BY launch.created_at, launch.rowid`
    )
    .all();
}
