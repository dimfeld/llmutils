import type { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import {
  archiveAgentConversation,
  getOrCreateGlobalAgent,
  getOrCreateMainConversation,
  getOrCreateProjectAgent,
  setAgentConversationChat,
  type AgentConversationRow,
  type AgentIdentityRow,
} from './agent_conversation.js';
import { resolveAgentScope } from './agent_scope.js';
import { openDatabase } from './database.js';
import { createRunnerHost, deleteHost } from './host.js';
import {
  claimEndNotice,
  claimTurnNotice,
  clearLaunchedChatEnded,
  deleteLaunchedChat,
  getLaunchedChat,
  insertLaunchedChat,
  LAUNCHED_CHAT_RETENTION_MS,
  listChildLaunchedChats,
  markLaunchedChatEnded,
  recordLaunchedChatResult,
  claimPromptNotice,
  listRunningLaunchedChats,
  restoreEndNotice,
  restorePromptNotice,
  restoreTurnNotice,
  type SessionAccess,
} from './launched_chat.js';
import { getOrCreateProject, type Project } from './project.js';
import { setProjectSetting } from './project_settings.js';

describe('launched_chat', () => {
  let db: Database;

  beforeEach(() => {
    db = openDatabase(':memory:');
  });

  afterEach(() => {
    db.close(false);
  });

  test('stores the parent, host, project, title, and access level', () => {
    const project = getOrCreateProject(db, 'github.com/acme/app', { origin: 'created' });
    insertLaunchedChat(
      db,
      {
        chatId: 'chat',
        parentChatId: 'parent',
        hostId: 'laptop',
        projectId: project.id,
        title: 'Notes',
        sessionAccess: 'children',
      },
      new Date('2026-01-01T00:00:00Z')
    );
    expect(getLaunchedChat(db, 'chat')).toEqual({
      chat_id: 'chat',
      parent_chat_id: 'parent',
      host_id: 'laptop',
      project_id: project.id,
      title: 'Notes',
      session_access: 'children',
      agent_id: null,
      created_at: '2026-01-01T00:00:00.000Z',
      ended_at: null,
      last_result: null,
      last_result_characters: null,
      last_result_seq: null,
      notified_seq: 0,
      notified_prompts: [],
      end_notified: 0,
      parent_conversation_id: null,
      prompt: null,
    });

    db.prepare('DELETE FROM project WHERE id = ?').run(project.id);
    expect(getLaunchedChat(db, 'chat')?.project_id).toBeNull();
    deleteLaunchedChat(db, 'chat');
    expect(getLaunchedChat(db, 'chat')).toBeNull();
  });

  describe('chats of agents', () => {
    let project: Project;

    beforeEach(() => {
      project = getOrCreateProject(db, 'github.com/acme/app', { origin: 'created' });
    });

    function mainConversation(agentId: string): AgentConversationRow {
      return getOrCreateMainConversation(db, agentId, {
        title: 'Agent',
        provider: 'codex',
        model: null,
        workingDirectory: '/tmp/agent',
      });
    }

    /** A record of an agent with a conversation that is bound to it. */
    function agentChat(agent: AgentIdentityRow, chatId: string): AgentConversationRow {
      const conversation = mainConversation(agent.id);
      insertLaunchedChat(db, { chatId, hostId: null, agentId: agent.id });
      setAgentConversationChat(db, agent.id, conversation.id, chatId);
      return conversation;
    }

    const scope = (chatId: string) => resolveAgentScope(db, getLaunchedChat(db, chatId)!);

    test('stores the agent without an access level, with the project of a project agent', () => {
      const global = getOrCreateGlobalAgent(db);
      insertLaunchedChat(db, { chatId: 'overseer', hostId: null, agentId: global.id });
      expect(getLaunchedChat(db, 'overseer')).toMatchObject({
        agent_id: global.id,
        session_access: null,
        project_id: null,
      });

      const agent = getOrCreateProjectAgent(db, project.uuid);
      insertLaunchedChat(db, { chatId: 'project', hostId: null, agentId: agent.id });
      expect(getLaunchedChat(db, 'project')?.project_id).toBe(project.id);
    });

    test('refuses a parent, an access level, an unknown agent, and a different project', () => {
      const agent = getOrCreateProjectAgent(db, project.uuid);
      const other = getOrCreateProject(db, 'github.com/acme/other', { origin: 'created' });
      const input = { chatId: 'chat', hostId: null, agentId: agent.id };
      expect(() => insertLaunchedChat(db, { ...input, sessionAccess: 'all' })).toThrow(
        'access level'
      );
      expect(() => insertLaunchedChat(db, { ...input, parentChatId: 'parent' })).toThrow('parent');
      expect(() => insertLaunchedChat(db, { ...input, projectId: other.id })).toThrow(
        'cannot have a chat of project'
      );
      expect(() => insertLaunchedChat(db, { ...input, agentId: 'missing' })).toThrow(
        'Unknown agent'
      );
      expect(getLaunchedChat(db, 'chat')).toBeNull();
    });

    test('gives a scope only while the conversation of the agent is bound to the chat', () => {
      const global = getOrCreateGlobalAgent(db);
      const overseer = agentChat(global, 'overseer');
      expect(scope('overseer')).toEqual({ kind: 'all' });
      setProjectSetting(db, project.id, 'projectAgent', { enabled: true });
      const agent = getOrCreateProjectAgent(db, project.uuid);
      const conversation = agentChat(agent, 'first');
      expect(scope('first')).toEqual({ kind: 'project', projectId: project.id });
      setProjectSetting(db, project.id, 'projectAgent', { enabled: false });
      expect(scope('first')).toBeNull();
      setProjectSetting(db, project.id, 'projectAgent', { enabled: true });

      // The conversation of a different agent does not count.
      setAgentConversationChat(db, global.id, overseer.id, null);
      setAgentConversationChat(db, agent.id, conversation.id, 'overseer');
      expect(scope('overseer')).toBeNull();
      // The conversation was bound to a different chat.
      expect(scope('first')).toBeNull();

      setAgentConversationChat(db, agent.id, conversation.id, 'first');
      setAgentConversationChat(db, agent.id, conversation.id, null);
      expect(scope('first')).toBeNull();

      setAgentConversationChat(db, agent.id, conversation.id, 'first');
      archiveAgentConversation(db, agent.id, conversation.id);
      expect(scope('first')).toBeNull();
    });

    test('a deleted agent leaves a record without a scope or an ordinary grant', () => {
      const agent = getOrCreateProjectAgent(db, project.uuid);
      agentChat(agent, 'chat');

      // Deletes the identity and its conversations.
      db.prepare('DELETE FROM project WHERE id = ?').run(project.id);

      expect(getLaunchedChat(db, 'chat')).toMatchObject({
        agent_id: agent.id,
        session_access: null,
      });
      expect(scope('chat')).toBeNull();
    });

    test('the migration keeps the records of a version 117 database', () => {
      db.close(false);
      const directory = mkdtempSync(path.join(os.tmpdir(), 'launched-chat-'));
      const file = path.join(directory, 'tim.db');
      db = openDatabase(file);
      insertLaunchedChat(db, { chatId: 'chat', hostId: null, sessionAccess: 'all' });
      db.run('DROP TABLE agent_request');
      db.run('DROP TABLE agent_launch');
      db.run('DROP TABLE agent_approval');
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
      db.run('UPDATE schema_version SET version = 117');
      db.close(false);

      db = openDatabase(file);

      expect(getLaunchedChat(db, 'chat')).toMatchObject({ session_access: 'all', agent_id: null });
      rmSync(directory, { recursive: true, force: true });
    });
  });

  test('refuses an unknown access level', () => {
    expect(() =>
      insertLaunchedChat(db, {
        chatId: 'chat',
        hostId: null,
        sessionAccess: 'everything' as SessionAccess,
      })
    ).toThrow('Invalid session access level: everything');
    expect(getLaunchedChat(db, 'chat')).toBeNull();
  });

  test('lists only the children of a parent, oldest first', () => {
    const now = new Date('2026-01-01T00:00:00Z');
    insertLaunchedChat(db, { chatId: 'z-first', parentChatId: 'parent', hostId: null }, now);
    insertLaunchedChat(db, { chatId: 'a-second', parentChatId: 'parent', hostId: null }, now);
    insertLaunchedChat(db, { chatId: 'other', parentChatId: 'other-parent', hostId: null }, now);
    insertLaunchedChat(db, { chatId: 'parent', hostId: null, sessionAccess: 'all' }, now);
    expect(listChildLaunchedChats(db, 'parent').map((row) => row.chat_id)).toEqual([
      'z-first',
      'a-second',
    ]);
  });

  test('an insert deletes only the rows that ended before the retention time', () => {
    const now = new Date('2026-03-01T00:00:00Z');
    const cutoff = now.getTime() - LAUNCHED_CHAT_RETENTION_MS;
    const created = new Date('2025-01-01T00:00:00Z');
    for (const chatId of ['old', 'at-limit', 'running']) {
      insertLaunchedChat(db, { chatId, hostId: null }, created);
    }
    markLaunchedChatEnded(db, 'old', new Date(cutoff - 1));
    markLaunchedChatEnded(db, 'at-limit', new Date(cutoff));

    insertLaunchedChat(db, { chatId: 'new', hostId: null }, now);
    expect(getLaunchedChat(db, 'old')).toBeNull();
    expect(getLaunchedChat(db, 'at-limit')).not.toBeNull();
    expect(getLaunchedChat(db, 'running')).not.toBeNull();
  });

  test('rows stay when their host is removed', () => {
    createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });
    insertLaunchedChat(db, { chatId: 'chat', hostId: 'laptop' });
    deleteHost(db, 'laptop');
    expect(getLaunchedChat(db, 'chat')?.host_id).toBe('laptop');
  });

  test('keeps the newest result', () => {
    insertLaunchedChat(db, { chatId: 'chat', hostId: null });
    recordLaunchedChatResult(db, 'chat', { text: 'second', seq: 20 });
    recordLaunchedChatResult(db, 'chat', { text: 'first', seq: 10 });
    expect(getLaunchedChat(db, 'chat')).toMatchObject({
      last_result: 'second',
      last_result_characters: 6,
      last_result_seq: 20,
    });

    recordLaunchedChatResult(db, 'chat', { text: `${'x'.repeat(60_000)}end`, seq: 30 });
    const row = getLaunchedChat(db, 'chat');
    expect(row?.last_result).toHaveLength(50_000);
    expect(row?.last_result?.endsWith('end')).toBe(true);
    expect(row?.last_result_characters).toBe(60_003);
  });

  test('a prompt notice is claimed one time for each request ID and can be restored', () => {
    insertLaunchedChat(db, { chatId: 'chat', hostId: null });
    expect(claimPromptNotice(db, 'chat', 'p1')).toBe(true);
    expect(claimPromptNotice(db, 'chat', 'p2')).toBe(true);
    expect(claimPromptNotice(db, 'chat', 'p1')).toBe(false);
    restorePromptNotice(db, 'chat', 'p1');
    expect(getLaunchedChat(db, 'chat')?.notified_prompts).toEqual(['p2']);
    expect(claimPromptNotice(db, 'chat', 'p1')).toBe(true);
    expect(claimPromptNotice(db, 'missing', 'p1')).toBe(false);
  });

  test('lists the chats that did not end', () => {
    insertLaunchedChat(db, { chatId: 'ended', hostId: null });
    insertLaunchedChat(db, { chatId: 'running', hostId: 'laptop' });
    markLaunchedChatEnded(db, 'ended');
    expect(listRunningLaunchedChats(db).map((row) => row.chat_id)).toEqual(['running']);
  });

  test('a turn notice is claimed one time and can be restored', () => {
    insertLaunchedChat(db, { chatId: 'chat', hostId: null });
    expect(claimTurnNotice(db, 'chat', 10)).toBe(true);
    expect(claimTurnNotice(db, 'chat', 10)).toBe(false);
    expect(claimTurnNotice(db, 'chat', 9)).toBe(false);
    expect(claimTurnNotice(db, 'missing', 10)).toBe(false);

    expect(restoreTurnNotice(db, 'chat', 10, 0)).toBe(true);
    expect(claimTurnNotice(db, 'chat', 10)).toBe(true);

    // A newer claim is not undone by the failure of an older send.
    expect(claimTurnNotice(db, 'chat', 20)).toBe(true);
    expect(restoreTurnNotice(db, 'chat', 10, 0)).toBe(false);
    expect(getLaunchedChat(db, 'chat')?.notified_seq).toBe(20);
  });

  test('an end notice needs a recorded end and is claimed one time', () => {
    insertLaunchedChat(db, { chatId: 'chat', hostId: null });
    expect(claimEndNotice(db, 'chat')).toBe(false);

    const endedAt = new Date('2026-01-02T00:00:00Z');
    expect(markLaunchedChatEnded(db, 'chat', endedAt)).toBe(true);
    expect(markLaunchedChatEnded(db, 'chat')).toBe(false);
    expect(getLaunchedChat(db, 'chat')?.ended_at).toBe(endedAt.toISOString());

    expect(claimEndNotice(db, 'chat')).toBe(true);
    expect(claimEndNotice(db, 'chat')).toBe(false);
    restoreEndNotice(db, 'chat');
    expect(claimEndNotice(db, 'chat')).toBe(true);
  });

  test('a chat that connects again can end again with a new notice', () => {
    insertLaunchedChat(db, { chatId: 'chat', hostId: null });
    expect(clearLaunchedChatEnded(db, 'chat')).toBe(false);
    markLaunchedChatEnded(db, 'chat');
    claimEndNotice(db, 'chat');

    expect(clearLaunchedChatEnded(db, 'chat')).toBe(true);
    expect(getLaunchedChat(db, 'chat')).toMatchObject({ ended_at: null, end_notified: 0 });
    markLaunchedChatEnded(db, 'chat');
    expect(claimEndNotice(db, 'chat')).toBe(true);
  });
});
