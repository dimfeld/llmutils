import type { Database } from 'bun:sqlite';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import {
  deleteProjectStateInTransaction,
  getProjectDeleteSummary,
} from '../sync/project_delete.js';
import {
  appendAgentMessage,
  archiveAgentConversation,
  createTaskConversation,
  getAgentDefaults,
  setAgentDefaults,
  getReplacementAgentConversation,
  getAgentConversation,
  getAgentConversationByChatId,
  getOrCreateGlobalAgent,
  getOrCreateMainConversation,
  getOrCreateProjectAgent,
  listAgentConversations,
  listAgentMessages,
  listNewestAgentMessages,
  recordAgentConversationNativeId,
  setAgentConversationChat,
  type AgentConversationProvider,
  type AgentConversationRow,
  type AgentIdentityRow,
  type AgentMessageSource,
  type ConversationDefaults,
} from './agent_conversation.js';
import { openDatabase } from './database.js';
import { getOrCreateProject, type Project } from './project.js';

const DEFAULTS: ConversationDefaults = {
  title: 'Main',
  provider: 'codex',
  model: null,
  workingDirectory: '/srv/agent',
};

describe('agent_conversation', () => {
  let tempDir: string;
  let dbPath: string;
  let db: Database;
  let project: Project;
  let otherProject: Project;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-agent-conversation-'));
    dbPath = path.join(tempDir, 'tim.db');
    db = openDatabase(dbPath);
    project = getOrCreateProject(db, 'github.com/acme/app', { origin: 'created' });
    otherProject = getOrCreateProject(db, 'github.com/acme/other', { origin: 'created' });
  });

  afterEach(async () => {
    db.close(false);
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function reopen(): void {
    db.close(false);
    db = openDatabase(dbPath);
  }

  function conversationFor(agent: AgentIdentityRow): AgentConversationRow {
    return getOrCreateMainConversation(db, agent.id, DEFAULTS);
  }

  function append(
    conversation: AgentConversationRow,
    content: string,
    source: AgentMessageSource = 'user',
    sourceRef?: string
  ): void {
    appendAgentMessage(db, conversation.agent_id, conversation.id, { source, sourceRef, content });
  }

  function history(conversation: AgentConversationRow) {
    return listAgentMessages(db, conversation.agent_id, conversation.id);
  }

  test('repeated lookups return the same rows, also after a project rename', () => {
    const global = getOrCreateGlobalAgent(db);
    const agent = getOrCreateProjectAgent(db, project.uuid);
    const conversation = conversationFor(agent);
    expect(global).toMatchObject({ scope: 'global', project_uuid: null });
    expect(agent).toMatchObject({ scope: 'project', project_uuid: project.uuid });
    expect(conversation).toMatchObject({
      kind: 'main',
      title: 'Main',
      provider: 'codex',
      model: null,
      working_directory: '/srv/agent',
      native_id: null,
      chat_id: null,
      bound_at: null,
    });

    db.prepare('UPDATE project SET name = ?, repository_id = ? WHERE id = ?').run(
      'Renamed',
      'github.com/acme/renamed',
      project.id
    );
    reopen();

    expect(getOrCreateGlobalAgent(db)).toEqual(global);
    expect(getOrCreateProjectAgent(db, project.uuid)).toEqual(agent);
    expect(
      getOrCreateMainConversation(db, agent.id, {
        title: 'New title',
        provider: 'claude',
        model: 'new-model',
        workingDirectory: '/elsewhere',
      })
    ).toEqual(conversation);
  });

  test('the identity and history follow a change of the project UUID', () => {
    const agent = getOrCreateProjectAgent(db, project.uuid);
    const conversation = conversationFor(agent);
    append(conversation, 'kept');
    const uuid = crypto.randomUUID();

    db.prepare('UPDATE project SET uuid = ? WHERE id = ?').run(uuid, project.id);

    expect(getOrCreateProjectAgent(db, uuid).id).toBe(agent.id);
    expect(history(conversation)).toHaveLength(1);
  });

  test('refuses an unknown project, provider, and message source', () => {
    expect(() => getOrCreateProjectAgent(db, 'missing')).toThrow('Unknown project: missing');
    const agent = getOrCreateGlobalAgent(db);
    expect(() =>
      getOrCreateMainConversation(db, agent.id, {
        ...DEFAULTS,
        provider: 'other' as AgentConversationProvider,
      })
    ).toThrow('Invalid agent conversation provider');
    const conversation = conversationFor(agent);
    expect(() => append(conversation, 'no', 'system' as AgentMessageSource)).toThrow(
      'Invalid agent message source'
    );
    expect(history(conversation)).toEqual([]);
  });

  test('AS-1: a reopen and a new session binding keep both histories', () => {
    const global = conversationFor(getOrCreateGlobalAgent(db));
    const local = conversationFor(getOrCreateProjectAgent(db, project.uuid));
    recordAgentConversationNativeId(db, global.agent_id, global.id, 'thread-global');
    recordAgentConversationNativeId(db, local.agent_id, local.id, 'thread-local');
    setAgentConversationChat(db, global.agent_id, global.id, 'chat-global');
    setAgentConversationChat(db, local.agent_id, local.id, 'chat-local');
    const longText = 'x'.repeat(200_000);
    append(global, 'first', 'user');
    append(local, 'delegated work', 'delegated', 'agent-1');
    append(global, longText, 'agent');
    append(global, 'an event', 'event', 'event-1');
    append(local, 'allowed', 'approval');

    const before = [global, local].map((c) => ({
      conversation: getAgentConversation(db, c.id)!,
      messages: history(c),
    }));
    expect(before[0].messages.map((m) => [m.seq, m.source, m.source_ref, m.content])).toEqual([
      [1, 'user', null, 'first'],
      [2, 'agent', null, longText],
      [3, 'event', 'event-1', 'an event'],
    ]);
    expect(before[1].messages.map((m) => [m.seq, m.source, m.source_ref, m.content])).toEqual([
      [1, 'delegated', 'agent-1', 'delegated work'],
      [2, 'approval', null, 'allowed'],
    ]);

    reopen();
    setAgentConversationChat(db, global.agent_id, global.id, 'chat-new');

    expect(history(global)).toEqual(before[0].messages);
    expect(history(local)).toEqual(before[1].messages);
    expect(getAgentConversation(db, local.id)).toEqual(before[1].conversation);
    expect(getAgentConversationByChatId(db, 'chat-new')).toEqual({
      ...before[0].conversation,
      chat_id: 'chat-new',
      bound_at: expect.any(String),
      updated_at: expect.any(String),
    });
    expect(getAgentConversationByChatId(db, 'chat-global')).toBeNull();

    setAgentConversationChat(db, global.agent_id, global.id, null);
    expect(getAgentConversation(db, global.id)).toMatchObject({
      chat_id: null,
      bound_at: null,
      native_id: 'thread-global',
    });
  });

  test('AS-2: an agent cannot write to or read the conversation of another agent', () => {
    const conversationA = conversationFor(getOrCreateProjectAgent(db, project.uuid));
    const conversationB = conversationFor(getOrCreateProjectAgent(db, otherProject.uuid));
    append(conversationA, 'from A');
    append(conversationB, 'from B');
    const beforeA = history(conversationA);
    const beforeB = history(conversationB);
    const rowA = getAgentConversation(db, conversationA.id);
    const wrong = conversationB.agent_id;
    const refusal = `Agent ${wrong} has no conversation ${conversationA.id}`;

    expect(() =>
      appendAgentMessage(db, wrong, conversationA.id, { source: 'agent', content: 'intrusion' })
    ).toThrow(refusal);
    expect(() => setAgentConversationChat(db, wrong, conversationA.id, 'chat')).toThrow(refusal);
    expect(() => recordAgentConversationNativeId(db, wrong, conversationA.id, 'thread')).toThrow(
      refusal
    );
    expect(() => listAgentMessages(db, wrong, conversationA.id)).toThrow(refusal);

    expect(history(conversationA)).toEqual(beforeA);
    expect(history(conversationB)).toEqual(beforeB);
    expect(getAgentConversation(db, conversationA.id)).toEqual(rowA);
  });

  test('the same title in two scopes stays separate', () => {
    const global = conversationFor(getOrCreateGlobalAgent(db));
    const local = conversationFor(getOrCreateProjectAgent(db, project.uuid));
    expect(local.title).toBe(global.title);
    expect(local.id).not.toBe(global.id);

    append(global, 'global only');

    expect(history(local)).toEqual([]);
  });

  test('refuses a chat ID that is bound to another conversation', () => {
    const global = conversationFor(getOrCreateGlobalAgent(db));
    const local = conversationFor(getOrCreateProjectAgent(db, project.uuid));
    setAgentConversationChat(db, global.agent_id, global.id, 'chat');

    expect(() => setAgentConversationChat(db, local.agent_id, local.id, 'chat')).toThrow(
      `Chat chat is already bound to conversation ${global.id}`
    );

    expect(getAgentConversationByChatId(db, 'chat')?.id).toBe(global.id);
    expect(getAgentConversation(db, local.id)?.chat_id).toBeNull();
    setAgentConversationChat(db, global.agent_id, global.id, 'chat');
  });

  test('keeps the first native ID', () => {
    const conversation = conversationFor(getOrCreateGlobalAgent(db));
    const record = (nativeId: string): void =>
      recordAgentConversationNativeId(db, conversation.agent_id, conversation.id, nativeId);
    record('thread-1');
    record('thread-1');

    expect(() => record('thread-2')).toThrow('already has the native ID thread-1');

    expect(getAgentConversation(db, conversation.id)?.native_id).toBe('thread-1');
  });

  test('a project delete removes its conversations and keeps the global agent', () => {
    const global = conversationFor(getOrCreateGlobalAgent(db));
    const local = conversationFor(getOrCreateProjectAgent(db, project.uuid));
    append(global, 'stays');
    append(local, 'goes');
    expect(getProjectDeleteSummary(db, project).otherRecords).toBe(1);
    expect(getProjectDeleteSummary(db, otherProject).otherRecords).toBe(0);

    deleteProjectStateInTransaction(db, project);

    expect(getAgentConversation(db, local.id)).toBeNull();
    expect(db.query('SELECT content FROM agent_message').all()).toEqual([{ content: 'stays' }]);
    expect(history(global)).toHaveLength(1);
  });

  test('an archive keeps the history and permits one new main conversation', () => {
    const agent = getOrCreateGlobalAgent(db);
    const first = conversationFor(agent);
    append(first, 'kept');

    archiveAgentConversation(db, agent.id, first.id);
    const second = conversationFor(agent);

    expect(second.id).not.toBe(first.id);
    expect(conversationFor(agent).id).toBe(second.id);
    expect(listAgentConversations(db, agent.id).map((row) => row.id)).toEqual([
      second.id,
      first.id,
    ]);
    expect(getAgentConversation(db, first.id)?.archived_at).not.toBeNull();
    expect(history(first)).toHaveLength(1);
    // A second main conversation that is not archived is refused.
    expect(() =>
      db.run('UPDATE agent_conversation SET archived_at = NULL WHERE id = ?', [first.id])
    ).toThrow('UNIQUE');
  });

  test('a failure message sets the failure marker, and the next message clears it', () => {
    const agent = getOrCreateGlobalAgent(db);
    const conversation = conversationFor(agent);
    const lastError = () => getAgentConversation(db, conversation.id)!.last_error;

    appendAgentMessage(db, agent.id, conversation.id, {
      source: 'event',
      content: 'It broke',
      failure: true,
    });
    expect(lastError()).toBe('It broke');
    reopen();
    expect(lastError()).toBe('It broke');

    append(conversation, 'again');
    expect(lastError()).toBeNull();
  });

  test('lists the newest messages in order, and whether older ones exist', () => {
    const agent = getOrCreateGlobalAgent(db);
    const conversation = conversationFor(agent);
    for (const content of ['one', 'two', 'three']) append(conversation, content);
    const newest = (limit: number) => {
      const { messages, hasEarlier } = listNewestAgentMessages(
        db,
        agent.id,
        conversation.id,
        limit
      );
      return { contents: messages.map((message) => message.content), hasEarlier };
    };

    expect(newest(2)).toEqual({ contents: ['two', 'three'], hasEarlier: true });
    expect(newest(3)).toEqual({ contents: ['one', 'two', 'three'], hasEarlier: false });
  });

  test('keeps one main ID beside several tasks', () => {
    const agent = getOrCreateGlobalAgent(db);
    const main = conversationFor(agent);
    const first = createTaskConversation(db, agent.id, DEFAULTS);
    const second = createTaskConversation(db, agent.id, DEFAULTS);
    append(first, 'first task');

    expect([first.kind, second.kind]).toEqual(['task', 'task']);
    expect(second.id).not.toBe(first.id);
    expect(conversationFor(agent).id).toBe(main.id);
    archiveAgentConversation(db, agent.id, first.id);
    expect(conversationFor(agent).id).toBe(main.id);
    expect(history(main)).toEqual([]);
  });

  test('links a replacement to the archived conversation of the same agent', () => {
    const agent = getOrCreateGlobalAgent(db);
    const main = conversationFor(agent);
    archiveAgentConversation(db, agent.id, main.id);
    const next = getOrCreateMainConversation(db, agent.id, { ...DEFAULTS, replacesId: main.id });

    expect(next.replaces_id).toBe(main.id);
    expect(getReplacementAgentConversation(db, main.id)?.id).toBe(next.id);
    expect(getReplacementAgentConversation(db, next.id)).toBeNull();
  });

  test('refuses a task of an unknown agent or with a conversation of another agent', () => {
    const main = conversationFor(getOrCreateGlobalAgent(db));
    const other = getOrCreateProjectAgent(db, project.uuid);

    expect(() => createTaskConversation(db, 'unknown', DEFAULTS)).toThrow('Unknown agent: unknown');
    expect(() =>
      createTaskConversation(db, other.id, { ...DEFAULTS, replacesId: main.id })
    ).toThrow('has no conversation');
    expect(listAgentConversations(db, other.id)).toEqual([]);
  });

  test('stores the defaults of each agent over a restart', () => {
    const global = getOrCreateGlobalAgent(db);
    const agent = getOrCreateProjectAgent(db, project.uuid);
    expect(getAgentDefaults(db, global.id)).toEqual({ provider: 'codex', model: null });

    setAgentDefaults(db, global.id, { provider: 'claude', model: 'opus' });
    reopen();

    expect(getAgentDefaults(db, global.id)).toEqual({ provider: 'claude', model: 'opus' });
    expect(getAgentDefaults(db, agent.id)).toEqual({ provider: 'codex', model: null });
    expect(() => setAgentDefaults(db, 'unknown', { provider: 'codex', model: null })).toThrow(
      'Unknown agent'
    );
  });

  test('gives new defaults only to a main conversation without messages, chat, or thread', () => {
    const agent = getOrCreateGlobalAgent(db);
    const main = conversationFor(agent);
    const task = createTaskConversation(db, agent.id, DEFAULTS);
    const claude = { provider: 'claude', model: 'haiku' } as const;
    const current = () => getAgentConversation(db, main.id)!;

    setAgentDefaults(db, agent.id, claude);
    expect(current()).toMatchObject(claude);
    expect(getAgentConversation(db, task.id)!.provider).toBe('codex');

    append(main, 'hello');
    setAgentDefaults(db, agent.id, { provider: 'codex', model: null });
    expect(current()).toMatchObject(claude);

    db.run('DELETE FROM agent_message');
    setAgentConversationChat(db, agent.id, main.id, 'chat');
    setAgentDefaults(db, agent.id, { provider: 'codex', model: null });
    expect(current()).toMatchObject(claude);

    setAgentConversationChat(db, agent.id, main.id, null);
    recordAgentConversationNativeId(db, agent.id, main.id, 'thread');
    setAgentDefaults(db, agent.id, { provider: 'codex', model: null });
    expect(current()).toMatchObject(claude);
  });

  test('stores the reported model only together with the native ID', () => {
    const agent = getOrCreateGlobalAgent(db);
    const main = conversationFor(agent);
    const current = () => getAgentConversation(db, main.id)!;

    recordAgentConversationNativeId(db, agent.id, main.id, 'thread', 'gpt-6');
    recordAgentConversationNativeId(db, agent.id, main.id, 'thread', 'gpt-7');

    expect(current()).toMatchObject({ native_id: 'thread', model: 'gpt-6' });
  });

  test('migrates a version 116 database and keeps its conversations', () => {
    const agent = getOrCreateGlobalAgent(db);
    const main = conversationFor(agent);
    recordAgentConversationNativeId(db, agent.id, main.id, 'thread');
    db.run('DROP TABLE agent_launch');
    db.run('DROP TABLE agent_approval');
    db.run('ALTER TABLE agent_identity DROP COLUMN default_provider');
    db.run('ALTER TABLE agent_identity DROP COLUMN default_model');
    db.run('DROP TABLE agent_request');
    db.run('ALTER TABLE launched_chat DROP COLUMN agent_id');
    db.run('DROP INDEX launched_chat_parent_conversation');
    db.run('ALTER TABLE launched_chat DROP COLUMN parent_conversation_id');
    db.run('ALTER TABLE launched_chat DROP COLUMN prompt');
    db.run('DROP TABLE project_event');
    db.run('DROP TABLE agent_event_delivery');
    db.run('ALTER TABLE agent_conversation DROP COLUMN event_turn');
    db.run('ALTER TABLE agent_message DROP COLUMN attribution');
    db.run('ALTER TABLE agent_conversation DROP COLUMN last_read_seq');
    db.run('ALTER TABLE agent_conversation DROP COLUMN report_from_seq');
    db.run('ALTER TABLE agent_conversation DROP COLUMN turn_escalated');
    db.run('ALTER TABLE agent_message DROP COLUMN is_report');
    db.run('ALTER TABLE agent_identity DROP COLUMN event_settings');
    db.run('UPDATE schema_version SET version = 116');

    reopen();

    expect(getAgentDefaults(db, agent.id)).toEqual({ provider: 'codex', model: null });
    expect(getAgentConversation(db, main.id)).toMatchObject({ native_id: 'thread', model: null });
  });

  test('migrates a version 112 database and keeps its projects', () => {
    // Migration 113 only adds tables, so this is the version 112 shape.
    db.run('DROP TABLE agent_launch');
    db.run('DROP TABLE agent_approval');
    db.run('DROP TABLE agent_message');
    db.run('DROP TABLE agent_conversation');
    db.run('DROP TABLE agent_identity');
    db.run('DROP TABLE agent_request');
    db.run('ALTER TABLE launched_chat DROP COLUMN agent_id');
    db.run('DROP INDEX launched_chat_parent_conversation');
    db.run('ALTER TABLE launched_chat DROP COLUMN parent_conversation_id');
    db.run('ALTER TABLE launched_chat DROP COLUMN prompt');
    db.run('DROP TABLE project_event');
    db.run('DROP TABLE agent_event_delivery');
    db.run('UPDATE schema_version SET version = 112');
    const before = db.query('SELECT * FROM project ORDER BY id').all();

    reopen();

    expect(db.query('SELECT version FROM schema_version').get()).toEqual({ version: 129 });
    expect(db.query('SELECT * FROM project ORDER BY id').all()).toEqual(before);
    const conversation = conversationFor(getOrCreateProjectAgent(db, project.uuid));
    append(conversation, 'after upgrade');
    expect(history(conversation)).toHaveLength(1);
  });
});
