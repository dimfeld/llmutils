import type { Database } from 'bun:sqlite';

import { SESSION_TOOL_LIMITS } from '../executors/shared/session_management_tools.js';
import { getAgentConversationByChatId, getAgentIdentity } from './agent_conversation.js';
import { getProjectByUuid } from './project.js';

/**
 * Chats of a project, chats that the agent of another session started, and chats that can use the
 * session tools. The server creates each chat ID, so a row here gives the project and the
 * authorization of the chat. A session process cannot change it.
 */

/**
 * The sessions that a chat with the session tools can control: only the sessions that it started,
 * or each chat session.
 */
export const SESSION_ACCESS_LEVELS = ['children', 'all'] as const;
export type SessionAccess = (typeof SESSION_ACCESS_LEVELS)[number];

/** Rows that ended earlier than this are deleted when a new row is inserted. */
export const LAUNCHED_CHAT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const MAX_NOTIFIED_PROMPTS = 50;
/** The stored start of the prompt of a child chat. */
export const STORED_PROMPT_CHARACTERS = 2_000;

export interface LaunchedChatRow {
  chat_id: string;
  parent_chat_id: string | null;
  /** The host where the chat runs. Null only when the server host was not registered. */
  host_id: string | null;
  project_id: number | null;
  title: string | null;
  /** Null when the chat cannot use the session tools, except to send messages to its parent. */
  session_access: SessionAccess | null;
  /**
   * The agent identity of the chat of an agent conversation, or null. The permission of such a chat
   * comes only from the identity and the conversation that is bound to it (`resolveAgentScope()`).
   */
  agent_id: string | null;
  created_at: string;
  ended_at: string | null;
  /** The last assistant text of the last completed turn. Only the end of a very long text. */
  last_result: string | null;
  /** The length of that text before it was cut. */
  last_result_characters: number | null;
  /** The output sequence number of the end of that turn. */
  last_result_seq: number | null;
  /** The output sequence number of the last turn end that the parent was told about. */
  notified_seq: number;
  /** The request IDs of the last prompts that the parent was told about, oldest first. */
  notified_prompts: string[];
  end_notified: 0 | 1;
  /** The agent conversation that started the chat, or null. It does not change with the parent. */
  parent_conversation_id: string | null;
  /** The start of the prompt of a child chat, or null. */
  prompt: string | null;
}

export interface InsertLaunchedChatInput {
  chatId: string;
  hostId: string | null;
  parentChatId?: string;
  /** Stored only for a child chat. */
  prompt?: string;
  projectId?: number;
  title?: string;
  sessionAccess?: SessionAccess;
  /** Only without `sessionAccess` and `parentChatId`. A project agent sets the project. */
  agentId?: string;
}

export function insertLaunchedChat(
  db: Database,
  input: InsertLaunchedChatInput,
  now: Date = new Date()
): void {
  if (input.sessionAccess !== undefined && !SESSION_ACCESS_LEVELS.includes(input.sessionAccess)) {
    throw new Error(`Invalid session access level: ${String(input.sessionAccess)}`);
  }

  if (
    input.agentId !== undefined &&
    (input.sessionAccess !== undefined || input.parentChatId !== undefined)
  ) {
    throw new Error('The chat of an agent cannot have an access level or a parent');
  }

  db.transaction(() => {
    const projectId =
      input.agentId === undefined ? input.projectId : getAgentProjectId(db, input.agentId, input);
    db.prepare('DELETE FROM launched_chat WHERE ended_at < ?').run(
      new Date(now.getTime() - LAUNCHED_CHAT_RETENTION_MS).toISOString()
    );
    const parentConversationId = input.parentChatId
      ? getAgentConversationByChatId(db, input.parentChatId)?.id
      : undefined;
    db.prepare(
      `INSERT INTO launched_chat
         (chat_id, parent_chat_id, host_id, project_id, title, session_access, agent_id,
          created_at, parent_conversation_id, prompt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      input.chatId,
      input.parentChatId ?? null,
      input.hostId,
      projectId ?? null,
      input.title ?? null,
      input.sessionAccess ?? null,
      input.agentId ?? null,
      now.toISOString(),
      parentConversationId ?? null,
      input.parentChatId ? (input.prompt?.slice(0, STORED_PROMPT_CHARACTERS) ?? null) : null
    );
  }).immediate();
}

/** The project of the chat of an agent: the one of its identity for a project agent. */
function getAgentProjectId(
  db: Database,
  agentId: string,
  input: InsertLaunchedChatInput
): number | undefined {
  const identity = getAgentIdentity(db, agentId);
  if (!identity) throw new Error(`Unknown agent: ${agentId}`);
  if (identity.scope === 'global') return input.projectId;
  const project = getProjectByUuid(db, identity.project_uuid!);
  if (!project) throw new Error(`The project of agent ${agentId} does not exist`);
  if (input.projectId !== undefined && input.projectId !== project.id) {
    throw new Error(`Agent ${agentId} cannot have a chat of project ${input.projectId}`);
  }
  return project.id;
}

type RawLaunchedChatRow = Omit<LaunchedChatRow, 'notified_prompts'> & { notified_prompts: string };

function toRow(raw: RawLaunchedChatRow): LaunchedChatRow {
  return { ...raw, notified_prompts: JSON.parse(raw.notified_prompts) as string[] };
}

export function getLaunchedChat(db: Database, chatId: string): LaunchedChatRow | null {
  const raw = db
    .prepare<RawLaunchedChatRow, [string]>('SELECT * FROM launched_chat WHERE chat_id = ?')
    .get(chatId);
  return raw ? toRow(raw) : null;
}

/** The chats that a session started, oldest first. */
export function listChildLaunchedChats(db: Database, parentChatId: string): LaunchedChatRow[] {
  return db
    .prepare<RawLaunchedChatRow, [string]>(
      'SELECT * FROM launched_chat WHERE parent_chat_id = ? ORDER BY created_at, rowid'
    )
    .all(parentChatId)
    .map(toRow);
}

/** The chats that an agent conversation started, newest first. */
export function listConversationLaunchedChats(
  db: Database,
  conversationId: string
): LaunchedChatRow[] {
  return db
    .prepare<RawLaunchedChatRow, [string]>(
      `SELECT * FROM launched_chat WHERE parent_conversation_id = ?
       ORDER BY created_at DESC, rowid DESC`
    )
    .all(conversationId)
    .map(toRow);
}

/** The chats that did not end, on all hosts. */
export function listRunningLaunchedChats(db: Database): LaunchedChatRow[] {
  return db
    .prepare<RawLaunchedChatRow, []>(
      'SELECT * FROM launched_chat WHERE ended_at IS NULL ORDER BY created_at, rowid'
    )
    .all()
    .map(toRow);
}

/** Give the child chats of one chat to a different chat, which then controls them. */
export function moveChildLaunchedChats(db: Database, fromChatId: string, toChatId: string): void {
  db.prepare('UPDATE launched_chat SET parent_chat_id = ? WHERE parent_chat_id = ?').run(
    toChatId,
    fromChatId
  );
}

export function deleteLaunchedChat(db: Database, chatId: string): void {
  db.prepare('DELETE FROM launched_chat WHERE chat_id = ?').run(chatId);
}

/** Store the end of the result of a completed turn, and its total length. A result that is older than the stored one is ignored. */
export function recordLaunchedChatResult(
  db: Database,
  chatId: string,
  result: { text: string; seq: number }
): void {
  db.prepare(
    `UPDATE launched_chat
     SET last_result = ?1, last_result_seq = ?2, last_result_characters = ?4
     WHERE chat_id = ?3 AND (last_result_seq IS NULL OR last_result_seq <= ?2)`
  ).run(
    result.text.slice(-SESSION_TOOL_LIMITS.storedResultCharacters),
    result.seq,
    chatId,
    result.text.length
  );
}

/**
 * Claim the notice for the turn that ended at `seq`. Returns true when the caller must send it, and
 * false when the parent already got a notice for this turn or a later one.
 */
export function claimTurnNotice(db: Database, chatId: string, seq: number): boolean {
  return (
    db
      .prepare(
        'UPDATE launched_chat SET notified_seq = ?1 WHERE chat_id = ?2 AND notified_seq < ?1'
      )
      .run(seq, chatId).changes > 0
  );
}

/** Undo `claimTurnNotice()` after a failed send. A later claim is not changed. */
export function restoreTurnNotice(
  db: Database,
  chatId: string,
  claimedSeq: number,
  previousSeq: number
): boolean {
  return (
    db
      .prepare('UPDATE launched_chat SET notified_seq = ? WHERE chat_id = ? AND notified_seq = ?')
      .run(previousSeq, chatId, claimedSeq).changes > 0
  );
}

function updateNotifiedPrompts(
  db: Database,
  chatId: string,
  update: (requestIds: string[]) => string[] | null
): boolean {
  return db
    .transaction((): boolean => {
      const row = getLaunchedChat(db, chatId);
      const requestIds = row ? update(row.notified_prompts) : null;
      if (!requestIds) return false;
      db.prepare('UPDATE launched_chat SET notified_prompts = ? WHERE chat_id = ?').run(
        JSON.stringify(requestIds),
        chatId
      );
      return true;
    })
    .immediate();
}

/**
 * Claim the notice for a prompt. Returns true when the caller must send it. Only the last request
 * IDs are kept, because an old prompt does not come back.
 */
export function claimPromptNotice(db: Database, chatId: string, requestId: string): boolean {
  return updateNotifiedPrompts(db, chatId, (requestIds) =>
    requestIds.includes(requestId) ? null : [...requestIds, requestId].slice(-MAX_NOTIFIED_PROMPTS)
  );
}

/** Undo `claimPromptNotice()` after a failed send. */
export function restorePromptNotice(db: Database, chatId: string, requestId: string): void {
  updateNotifiedPrompts(db, chatId, (requestIds) => requestIds.filter((id) => id !== requestId));
}

/** Claim the notice for the end of a chat. Returns true when the caller must send it. */
export function claimEndNotice(db: Database, chatId: string): boolean {
  return (
    db
      .prepare(
        `UPDATE launched_chat SET end_notified = 1
         WHERE chat_id = ? AND ended_at IS NOT NULL AND end_notified = 0`
      )
      .run(chatId).changes > 0
  );
}

/** Undo `claimEndNotice()` after a failed send. */
export function restoreEndNotice(db: Database, chatId: string): void {
  db.prepare('UPDATE launched_chat SET end_notified = 0 WHERE chat_id = ?').run(chatId);
}

/** Record the end of a chat. Returns false when it was already recorded. */
export function markLaunchedChatEnded(
  db: Database,
  chatId: string,
  now: Date = new Date()
): boolean {
  return (
    db
      .prepare('UPDATE launched_chat SET ended_at = ? WHERE chat_id = ? AND ended_at IS NULL')
      .run(now.toISOString(), chatId).changes > 0
  );
}

/**
 * The session of a chat that was recorded as ended is connected again. Its real end later needs a
 * new notice. Returns true when the chat was recorded as ended.
 */
export function clearLaunchedChatEnded(db: Database, chatId: string): boolean {
  return (
    db
      .prepare(
        `UPDATE launched_chat SET ended_at = NULL, end_notified = 0
         WHERE chat_id = ? AND ended_at IS NOT NULL`
      )
      .run(chatId).changes > 0
  );
}
