import type { Database } from 'bun:sqlite';

import type { TimExecutorType } from '../../common/process.js';
import { resolveAgentEvents, type AgentEventSettings } from '../agent_events.js';
import { SQL_NOW_ISO_UTC } from './sql_utils.js';

/**
 * Long-lived agent conversations of the server. These rows are the permanent record of what the user
 * saw. A provider thread or a tim session can be lost or replaced, and the history stays.
 */

export const AGENT_CONVERSATION_PROVIDERS = [
  'codex',
  'claude',
] as const satisfies readonly TimExecutorType[];
export type AgentConversationProvider = (typeof AGENT_CONVERSATION_PROVIDERS)[number];

export const AGENT_MESSAGE_SOURCES = ['user', 'agent', 'delegated', 'event', 'approval'] as const;
export type AgentMessageSource = (typeof AGENT_MESSAGE_SOURCES)[number];

export interface AgentIdentityRow {
  id: string;
  scope: 'global' | 'project';
  /** Null only for the global agent. */
  project_uuid: string | null;
  /** The provider of new conversations. Null means `codex`. Read it with `getAgentDefaults()`. */
  default_provider: AgentConversationProvider | null;
  /** The model of new conversations. Null means the default model of the provider. */
  default_model: string | null;
  created_at: string;
  /** The event selection of the overseer as JSON. Read it with `getOverseerEventSettings()`. */
  event_settings: string | null;
}

/** The provider and model that a conversation runs with. */
export interface AgentModelChoice {
  provider: AgentConversationProvider;
  /** Null means the default model of the provider. */
  model: string | null;
}

/**
 * Who started the current turn. 0: not an event. 1: an event, and the turn can start one action.
 * 2: an event, and the turn can start no work.
 */
export type AgentEventTurn = 0 | 1 | 2;

export interface AgentConversationRow {
  id: string;
  agent_id: string;
  /** An agent has one `main` conversation that is not archived, and any number of `task` ones. */
  kind: 'main' | 'task';
  title: string;
  provider: AgentConversationProvider;
  model: string | null;
  working_directory: string;
  /** The thread or session ID of the provider. Null until the provider starts. */
  native_id: string | null;
  /** The `projectChatId` of the current tim session. */
  chat_id: string | null;
  bound_at: string | null;
  /** 1 from the delivery of a message until the turn ends. */
  turn_in_progress: 0 | 1;
  /** 1 when tim started the last turn for an event, and no other message arrived after it. */
  event_turn: AgentEventTurn;
  /** The newest message that the user read. */
  last_read_seq: number;
  /** The message that started the current or last turn, when tim started it for an event. */
  report_from_seq: number | null;
  /** 1 when that turn escalated an event, so its responses are not reports. */
  turn_escalated: 0 | 1;
  /** The reason of the last failure. Null after the next message that is not a failure. */
  last_error: string | null;
  /** An archived conversation is read-only history. */
  archived_at: string | null;
  /** The archived conversation that this one replaced. */
  replaces_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface AgentMessageRow {
  conversation_id: string;
  /** The order of the messages in the conversation, from 1. */
  seq: number;
  source: AgentMessageSource;
  /** The ID of the session, agent, or event that sent the message. */
  source_ref: string | null;
  content: string;
  /** `AgentEventAttribution` as JSON, for a report of tim about a session. */
  attribution: string | null;
  /** 1 for a response that tells the user about an event. It makes the conversation unread. */
  is_report: 0 | 1;
  created_at: string;
}

/** What a report of tim is about, with the links that the conversation view shows. */
export interface AgentEventAttribution {
  kind: 'needs_input' | 'turn_ended' | 'finished' | 'failed' | 'cancelled' | 'ended' | 'update';
  sessionHref: string | null;
  /** The plan or the pull request of the session. */
  work: { href: string; label: string } | null;
}

export interface ConversationDefaults {
  title: string;
  provider: AgentConversationProvider;
  model: string | null;
  workingDirectory: string;
  /** The archived conversation of the same agent that the new one replaces. */
  replacesId?: string;
}

export interface AppendAgentMessageInput {
  source: AgentMessageSource;
  sourceRef?: string;
  content: string;
  /** The message reports a failure of the conversation. */
  failure?: boolean;
  attribution?: AgentEventAttribution;
}

export function getOrCreateGlobalAgent(db: Database): AgentIdentityRow {
  return db
    .transaction((): AgentIdentityRow => {
      const select = db.prepare<AgentIdentityRow, []>(
        "SELECT * FROM agent_identity WHERE scope = 'global'"
      );
      const existing = select.get();
      if (existing) return existing;
      db.prepare("INSERT INTO agent_identity (id, scope) VALUES (?, 'global')").run(
        crypto.randomUUID()
      );
      return select.get()!;
    })
    .immediate();
}

/** The events that the overseer reports. Without a stored selection, all of them. */
export function getOverseerEventSettings(db: Database): AgentEventSettings {
  const row = db
    .prepare<{ event_settings: string | null }, []>(
      "SELECT event_settings FROM agent_identity WHERE scope = 'global'"
    )
    .get();
  return resolveAgentEvents(row?.event_settings ? JSON.parse(row.event_settings) : null);
}

export function setOverseerEventSettings(db: Database, events: AgentEventSettings): void {
  const agent = getOrCreateGlobalAgent(db);
  db.prepare('UPDATE agent_identity SET event_settings = ? WHERE id = ?').run(
    JSON.stringify(events),
    agent.id
  );
}

export function getOrCreateProjectAgent(db: Database, projectUuid: string): AgentIdentityRow {
  return db
    .transaction((): AgentIdentityRow => {
      const select = db.prepare<AgentIdentityRow, [string]>(
        'SELECT * FROM agent_identity WHERE project_uuid = ?'
      );
      const existing = select.get(projectUuid);
      if (existing) return existing;
      if (!db.prepare('SELECT 1 FROM project WHERE uuid = ?').get(projectUuid)) {
        throw new Error(`Unknown project: ${projectUuid}`);
      }
      db.prepare(
        "INSERT INTO agent_identity (id, scope, project_uuid) VALUES (?, 'project', ?)"
      ).run(crypto.randomUUID(), projectUuid);
      return select.get(projectUuid)!;
    })
    .immediate();
}

/** The identities of all project agents that were used, also of the disabled ones. */
export function listProjectAgentIdentities(db: Database): AgentIdentityRow[] {
  return db
    .prepare<AgentIdentityRow, []>(
      "SELECT * FROM agent_identity WHERE scope = 'project' ORDER BY created_at, id"
    )
    .all();
}

export function getAgentIdentity(db: Database, agentId: string): AgentIdentityRow | null {
  return db
    .prepare<AgentIdentityRow, [string]>('SELECT * FROM agent_identity WHERE id = ?')
    .get(agentId);
}

export function getAgentDefaults(db: Database, agentId: string): AgentModelChoice {
  const agent = db
    .prepare<AgentIdentityRow, [string]>('SELECT * FROM agent_identity WHERE id = ?')
    .get(agentId);
  if (!agent) throw new Error(`Unknown agent: ${agentId}`);
  return { provider: agent.default_provider ?? 'codex', model: agent.default_model };
}

/**
 * Set the provider and model of new conversations. A conversation that started keeps its own. A main
 * conversation that has no messages, process, or provider thread takes the new ones.
 */
export function setAgentDefaults(db: Database, agentId: string, choice: AgentModelChoice): void {
  if (!AGENT_CONVERSATION_PROVIDERS.includes(choice.provider)) {
    throw new Error(`Invalid agent conversation provider: ${String(choice.provider)}`);
  }
  db.transaction(() => {
    const updated = db
      .prepare('UPDATE agent_identity SET default_provider = ?, default_model = ? WHERE id = ?')
      .run(choice.provider, choice.model, agentId);
    if (updated.changes === 0) throw new Error(`Unknown agent: ${agentId}`);
    db.prepare(
      `UPDATE agent_conversation
       SET provider = ?, model = ?, updated_at = ${SQL_NOW_ISO_UTC}
       WHERE agent_id = ? AND kind = 'main' AND archived_at IS NULL
         AND chat_id IS NULL AND native_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM agent_message WHERE conversation_id = agent_conversation.id)`
    ).run(choice.provider, choice.model, agentId);
  }).immediate();
}

/**
 * The main conversation of an agent that is not archived. The defaults apply only when the
 * conversation is created, so an existing conversation keeps its provider, model, directory, and title.
 */
export function getOrCreateMainConversation(
  db: Database,
  agentId: string,
  defaults: ConversationDefaults
): AgentConversationRow {
  return db
    .transaction((): AgentConversationRow => {
      const select = db.prepare<AgentConversationRow, [string]>(
        `SELECT * FROM agent_conversation
         WHERE agent_id = ? AND kind = 'main' AND archived_at IS NULL`
      );
      const existing = select.get(agentId);
      if (existing) return existing;
      insertConversation(db, agentId, 'main', defaults);
      return select.get(agentId)!;
    })
    .immediate();
}

/** A new task conversation beside the main conversation of the agent. */
export function createTaskConversation(
  db: Database,
  agentId: string,
  defaults: ConversationDefaults
): AgentConversationRow {
  return db
    .transaction((): AgentConversationRow => {
      if (!db.prepare('SELECT 1 FROM agent_identity WHERE id = ?').get(agentId)) {
        throw new Error(`Unknown agent: ${agentId}`);
      }
      const id = insertConversation(db, agentId, 'task', defaults);
      return getAgentConversation(db, id)!;
    })
    .immediate();
}

/** Returns the ID of the new row. */
function insertConversation(
  db: Database,
  agentId: string,
  kind: AgentConversationRow['kind'],
  defaults: ConversationDefaults
): string {
  if (!AGENT_CONVERSATION_PROVIDERS.includes(defaults.provider)) {
    throw new Error(`Invalid agent conversation provider: ${String(defaults.provider)}`);
  }
  if (defaults.replacesId !== undefined) {
    requireOwnConversation(db, agentId, defaults.replacesId);
  }
  const id = crypto.randomUUID();
  db.prepare(
    `INSERT INTO agent_conversation
       (id, agent_id, kind, title, provider, model, working_directory, replaces_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    agentId,
    kind,
    defaults.title,
    defaults.provider,
    defaults.model,
    defaults.workingDirectory,
    defaults.replacesId ?? null
  );
  return id;
}

/** The conversation that replaced this archived one, or null. */
export function getReplacementAgentConversation(
  db: Database,
  conversationId: string
): AgentConversationRow | null {
  return db
    .prepare<AgentConversationRow, [string]>(
      'SELECT * FROM agent_conversation WHERE replaces_id = ?'
    )
    .get(conversationId);
}

export function setAgentConversationTitle(
  db: Database,
  agentId: string,
  conversationId: string,
  title: string
): void {
  requireOwnConversation(db, agentId, conversationId);
  db.prepare(
    `UPDATE agent_conversation SET title = ?, updated_at = ${SQL_NOW_ISO_UTC} WHERE id = ?`
  ).run(title, conversationId);
}

export function getAgentConversation(
  db: Database,
  conversationId: string
): AgentConversationRow | null {
  return db
    .prepare<AgentConversationRow, [string]>('SELECT * FROM agent_conversation WHERE id = ?')
    .get(conversationId);
}

export function getAgentConversationByChatId(
  db: Database,
  chatId: string
): AgentConversationRow | null {
  return db
    .prepare<AgentConversationRow, [string]>('SELECT * FROM agent_conversation WHERE chat_id = ?')
    .get(chatId);
}

/** All conversations of an agent, also the archived ones, newest first. */
export function listAgentConversations(db: Database, agentId: string): AgentConversationRow[] {
  return db
    .prepare<AgentConversationRow, [string]>(
      `SELECT * FROM agent_conversation WHERE agent_id = ?
       ORDER BY created_at DESC, rowid DESC`
    )
    .all(agentId);
}

/** Keep the conversation as history. An archived main conversation permits a new one. */
export function archiveAgentConversation(
  db: Database,
  agentId: string,
  conversationId: string
): void {
  requireOwnConversation(db, agentId, conversationId);
  db.prepare(
    `UPDATE agent_conversation
     SET archived_at = ${SQL_NOW_ISO_UTC}, updated_at = ${SQL_NOW_ISO_UTC}
     WHERE id = ? AND archived_at IS NULL`
  ).run(conversationId);
}

/** The conversation, only when it belongs to the agent. */
function requireOwnConversation(
  db: Database,
  agentId: string,
  conversationId: string
): AgentConversationRow {
  const conversation = getAgentConversation(db, conversationId);
  if (!conversation || conversation.agent_id !== agentId) {
    throw new Error(`Agent ${agentId} has no conversation ${conversationId}`);
  }
  return conversation;
}

/**
 * Store the thread or session ID of the provider. The ID cannot change, so that a lost provider
 * thread does not replace the record of the conversation. With the ID, `model` replaces the selected
 * model, so that a resume uses the same one. Null keeps the stored model.
 */
export function recordAgentConversationNativeId(
  db: Database,
  agentId: string,
  conversationId: string,
  nativeId: string,
  model: string | null = null
): void {
  db.transaction(() => {
    const conversation = requireOwnConversation(db, agentId, conversationId);
    if (conversation.native_id === nativeId) return;
    if (conversation.native_id !== null) {
      throw new Error(
        `Conversation ${conversationId} already has the native ID ${conversation.native_id}, ` +
          `so it cannot use ${nativeId}`
      );
    }
    db.prepare(
      `UPDATE agent_conversation
       SET native_id = ?, model = COALESCE(?, model), updated_at = ${SQL_NOW_ISO_UTC}
       WHERE id = ?`
    ).run(nativeId, model, conversationId);
  }).immediate();
}

/** Bind the conversation to a tim session, or clear the binding with null. */
export function setAgentConversationChat(
  db: Database,
  agentId: string,
  conversationId: string,
  chatId: string | null
): void {
  db.transaction(() => {
    requireOwnConversation(db, agentId, conversationId);
    const bound = chatId === null ? null : getAgentConversationByChatId(db, chatId);
    if (bound && bound.id !== conversationId) {
      throw new Error(`Chat ${chatId} is already bound to conversation ${bound.id}`);
    }
    db.prepare(
      `UPDATE agent_conversation
       SET chat_id = ?1,
           bound_at = CASE WHEN ?1 IS NULL THEN NULL ELSE ${SQL_NOW_ISO_UTC} END,
           updated_at = ${SQL_NOW_ISO_UTC}
       WHERE id = ?2`
    ).run(chatId, conversationId);
  }).immediate();
}

export function setAgentConversationTurnInProgress(
  db: Database,
  agentId: string,
  conversationId: string,
  inProgress: boolean
): void {
  requireOwnConversation(db, agentId, conversationId);
  db.prepare('UPDATE agent_conversation SET turn_in_progress = ? WHERE id = ?').run(
    inProgress ? 1 : 0,
    conversationId
  );
}
export function setAgentConversationEventTurn(
  db: Database,
  agentId: string,
  conversationId: string,
  eventTurn: AgentEventTurn
): void {
  requireOwnConversation(db, agentId, conversationId);
  db.prepare('UPDATE agent_conversation SET event_turn = ? WHERE id = ?').run(
    eventTurn,
    conversationId
  );
}

/**
 * A new turn started with the message `seq`. With `fromEvent`, the responses of the agent in this
 * turn are reports.
 */
export function startAgentConversationReportTurn(
  db: Database,
  conversationId: string,
  seq: number,
  fromEvent: boolean
): void {
  db.prepare(
    'UPDATE agent_conversation SET report_from_seq = ?, turn_escalated = 0 WHERE id = ?'
  ).run(fromEvent ? seq : null, conversationId);
}

/**
 * The turn gave an event to the overseer, who now tells the user. No response of this turn is a
 * report, also not an earlier one.
 */
export function escalateAgentConversationReportTurn(db: Database, conversationId: string): void {
  db.transaction(() => {
    db.prepare(
      `UPDATE agent_message SET is_report = 0
       WHERE conversation_id = ?1
         AND seq > (SELECT report_from_seq FROM agent_conversation WHERE id = ?1)`
    ).run(conversationId);
    db.prepare('UPDATE agent_conversation SET turn_escalated = 1 WHERE id = ?').run(conversationId);
  }).immediate();
}

/** Read progress only moves forward. Returns true when it changed. */
export function markAgentConversationRead(
  db: Database,
  conversationId: string,
  seq: number
): boolean {
  return (
    db
      .prepare(
        'UPDATE agent_conversation SET last_read_seq = ?1 WHERE id = ?2 AND last_read_seq < ?1'
      )
      .run(seq, conversationId).changes > 0
  );
}

export interface UnreadAgentReportRow {
  conversation_id: string;
  kind: AgentConversationRow['kind'];
  /** Null for the overseer. */
  project_uuid: string | null;
  /** The newest report that the user did not read. */
  seq: number;
  content: string;
  /** The attribution of the message that the report answers. */
  trigger_attribution: string | null;
}

/**
 * The conversations with an unread report, main conversations first. The reports of a turn count
 * only after its end, because the turn can still escalate the event.
 */
export function listUnreadAgentReports(db: Database): UnreadAgentReportRow[] {
  return db
    .prepare<UnreadAgentReportRow, []>(
      `SELECT c.id AS conversation_id, c.kind, a.project_uuid, m.seq, m.content,
         (SELECT t.attribution FROM agent_message t
          WHERE t.conversation_id = c.id AND t.seq < m.seq AND t.source != 'agent'
          ORDER BY t.seq DESC LIMIT 1) AS trigger_attribution
       FROM agent_conversation c
       JOIN agent_identity a ON a.id = c.agent_id
       JOIN agent_message m ON m.conversation_id = c.id AND m.seq = (
         SELECT MAX(r.seq) FROM agent_message r
         WHERE r.conversation_id = c.id AND r.is_report = 1 AND r.seq > c.last_read_seq
           AND NOT (c.turn_in_progress = 1 AND r.seq > COALESCE(c.report_from_seq, r.seq))
       )
       WHERE c.archived_at IS NULL
       ORDER BY c.kind, c.created_at, c.rowid`
    )
    .all();
}

/** The chats whose current or last turn started from an event. */
export function listAgentReportingChatIds(db: Database): string[] {
  return db
    .prepare<{ chat_id: string }, []>(
      `SELECT chat_id FROM agent_conversation
       WHERE chat_id IS NOT NULL AND report_from_seq IS NOT NULL`
    )
    .all()
    .map((row) => row.chat_id);
}

/** The conversations that are bound to a tim session. */
export function listBoundAgentConversations(db: Database): AgentConversationRow[] {
  return db
    .prepare<AgentConversationRow, []>(
      'SELECT * FROM agent_conversation WHERE chat_id IS NOT NULL ORDER BY created_at, id'
    )
    .all();
}

export function appendAgentMessage(
  db: Database,
  agentId: string,
  conversationId: string,
  message: AppendAgentMessageInput
): AgentMessageRow {
  if (!AGENT_MESSAGE_SOURCES.includes(message.source)) {
    throw new Error(`Invalid agent message source: ${String(message.source)}`);
  }

  return db
    .transaction((): AgentMessageRow => {
      requireOwnConversation(db, agentId, conversationId);
      const row = db
        .prepare<AgentMessageRow, [string, string, string | null, string, string | null]>(
          `INSERT INTO agent_message
             (conversation_id, seq, source, source_ref, content, attribution, is_report)
           SELECT ?1, COALESCE(MAX(seq), 0) + 1, ?2, ?3, ?4, ?5,
             ?2 = 'agent' AND EXISTS (
               SELECT 1 FROM agent_conversation
               WHERE id = ?1 AND report_from_seq IS NOT NULL AND turn_escalated = 0
             )
           FROM agent_message
           WHERE conversation_id = ?1
           RETURNING *`
        )
        .get(
          conversationId,
          message.source,
          message.sourceRef ?? null,
          message.content,
          message.attribution ? JSON.stringify(message.attribution) : null
        )!;
      db.prepare(
        `UPDATE agent_conversation
         SET updated_at = ${SQL_NOW_ISO_UTC}, last_error = ?
         WHERE id = ?`
      ).run(message.failure ? message.content : null, conversationId);
      return row;
    })
    .immediate();
}

/** All messages of a conversation of the agent, in order. */
export function listAgentMessages(
  db: Database,
  agentId: string,
  conversationId: string
): AgentMessageRow[] {
  requireOwnConversation(db, agentId, conversationId);
  return db
    .prepare<AgentMessageRow, [string]>(
      'SELECT * FROM agent_message WHERE conversation_id = ? ORDER BY seq'
    )
    .all(conversationId);
}

/** The newest messages of a conversation of the agent, in order. */
export function listNewestAgentMessages(
  db: Database,
  agentId: string,
  conversationId: string,
  limit: number
): { messages: AgentMessageRow[]; hasEarlier: boolean } {
  requireOwnConversation(db, agentId, conversationId);
  const rows = db
    .prepare<AgentMessageRow, [string, number]>(
      'SELECT * FROM agent_message WHERE conversation_id = ? ORDER BY seq DESC LIMIT ?'
    )
    .all(conversationId, limit + 1);
  return { messages: rows.slice(0, limit).reverse(), hasEarlier: rows.length > limit };
}

/** Whether a response of the agent from the session of a chat is stored. */
export function hasRecordedAgentOutput(
  db: Database,
  conversationId: string,
  chatId: string
): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM agent_message
       WHERE conversation_id = ? AND source = 'agent' AND source_ref LIKE ? || ':%' LIMIT 1`
    )
    .get(conversationId, chatId);
}

/**
 * A message from the output of a session has the source reference `<chatId>:<seq>`, where `seq` is
 * the output sequence number. Returns the highest stored `seq` of the chat, or 0.
 */
export function getLastRecordedSessionSeq(
  db: Database,
  conversationId: string,
  chatId: string
): number {
  const prefix = `${chatId}:`;
  return db
    .prepare<{ seq: number }, [string, string]>(
      `SELECT COALESCE(MAX(CAST(substr(source_ref, length(?2) + 1) AS INTEGER)), 0) AS seq
       FROM agent_message
       WHERE conversation_id = ?1 AND substr(source_ref, 1, length(?2)) = ?2`
    )
    .get(conversationId, prefix)!.seq;
}

/** The messages with this source reference, oldest first. */
export function listAgentMessagesBySourceRef(
  db: Database,
  conversationId: string,
  sourceRef: string
): AgentMessageRow[] {
  return db
    .prepare<AgentMessageRow, [string, string]>(
      'SELECT * FROM agent_message WHERE conversation_id = ? AND source_ref = ? ORDER BY seq'
    )
    .all(conversationId, sourceRef);
}

export function setAgentMessageSourceRef(
  db: Database,
  agentId: string,
  conversationId: string,
  seq: number,
  sourceRef: string | null
): void {
  requireOwnConversation(db, agentId, conversationId);
  db.prepare('UPDATE agent_message SET source_ref = ? WHERE conversation_id = ? AND seq = ?').run(
    sourceRef,
    conversationId,
    seq
  );
}
