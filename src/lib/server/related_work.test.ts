import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import {
  createTaskConversation,
  getOrCreateGlobalAgent,
  getOrCreateMainConversation,
  setAgentConversationChat,
  type AgentConversationRow,
} from '$tim/db/agent_conversation.js';
import { insertAgentLaunch } from '$tim/db/agent_launch.js';
import { openDatabase } from '$tim/db/database.js';
import { createRunnerHost } from '$tim/db/host.js';
import {
  insertLaunchedChat,
  moveChildLaunchedChats,
  recordLaunchedChatResult,
} from '$tim/db/launched_chat.js';
import { cancelManagedLaunch, enqueueManagedLaunch } from '$tim/db/managed_machine.js';
import { upsertPlanInTransaction } from '$tim/db/plan.js';
import { getOrCreateProject, type Project } from '$tim/db/project.js';

import { TestSession } from '../test-utils/test_session.js';
import type { RunnerHub } from './runner_hub.js';
import { listRelatedWork, RELATED_WORK_LIMITS } from './related_work.js';
import { SessionManager } from './session_manager.js';

const PARENT = randomUUID();
const OLD = new Date(Date.now() - 60 * 60 * 1000);

describe('related work of a conversation', () => {
  let db: Database;
  let manager: SessionManager;
  let project: Project;
  let conversation: AgentConversationRow;
  let other: AgentConversationRow;
  let hostId: string;
  let hostOnline: boolean;

  beforeEach(() => {
    db = openDatabase(':memory:');
    manager = new SessionManager(db, { autoPruneIntervalMs: 0 });
    project = getOrCreateProject(db, 'github.com__acme__app', {
      origin: 'created',
      remoteUrl: 'https://github.com/acme/app.git',
    });
    const agent = getOrCreateGlobalAgent(db);
    const defaults = { provider: 'codex' as const, model: null, workingDirectory: '/tmp' };
    const main = getOrCreateMainConversation(db, agent.id, { ...defaults, title: 'Overseer' });
    setAgentConversationChat(db, agent.id, main.id, PARENT);
    conversation = { ...main, chat_id: PARENT };
    other = createTaskConversation(db, agent.id, { ...defaults, title: 'Other' });
    hostId = createRunnerHost(db, { name: 'builder' }).host.host_id;
    hostOnline = true;
  });

  afterEach(() => {
    manager.stop();
    db.close(false);
  });

  function list(of: AgentConversationRow = conversation) {
    const hub = {
      getServerHostId: () => null,
      isOnline: () => hostOnline,
    } as unknown as RunnerHub;
    return listRelatedWork({ db, manager, hub }, of);
  }

  function addChat(
    chatId: string,
    options: { host?: string; createdAt?: Date; prompt?: string } = {}
  ): void {
    insertLaunchedChat(
      db,
      {
        chatId,
        hostId: options.host ?? null,
        parentChatId: PARENT,
        projectId: project.id,
        title: `Chat ${chatId}`,
        prompt: options.prompt ?? 'Do the work',
      },
      options.createdAt
    );
  }

  function addAction(
    options: { host?: string; state?: 'queued' | 'unconfirmed' | 'running'; id?: string } = {}
  ): string {
    const planUuid = randomUUID();
    upsertPlanInTransaction(db, project.id, {
      uuid: planUuid,
      planId: Math.floor(Math.random() * 100_000),
      title: 'A plan',
    });
    const requestId = options.id ?? randomUUID();
    insertAgentLaunch(db, {
      request_id: requestId,
      conversation_id: conversation.id,
      chat_id: PARENT,
      project_id: project.id,
      plan_uuid: planUuid,
      pr_number: null,
      pr_url: null,
      action: 'agent',
      caller_request_id: null,
      host_id: options.host ?? null,
      state: options.state ?? 'unconfirmed',
    });
    return requestId;
  }

  function enqueue(requestId: string): void {
    enqueueManagedLaunch(db, {
      requestId,
      provider: 'sprites',
      projectId: project.id,
      target: { kind: 'project_chat' },
      request: { parentChatId: PARENT, title: 'Queued chat', initialPrompt: 'Later' },
    });
  }

  test('a queued chat stays one entry when it starts', () => {
    const chatId = randomUUID();
    enqueue(chatId);
    expect(list().entries).toMatchObject([
      { id: chatId, state: 'queued', host: 'a managed machine', prompt: 'Later', link: null },
    ]);

    addChat(chatId, { host: hostId });
    const session = new TestSession(manager, 'connection-1', {
      chatId,
      host: { hostId, hostName: 'builder' },
    });
    session.startAgent();

    expect(list().entries).toMatchObject([
      {
        id: chatId,
        state: 'running',
        host: 'builder',
        project: 'acme/app',
        link: { href: '/projects/all/sessions/connection-1', label: 'Open session' },
      },
    ]);
  });

  test('shows pending input, idle, and a failed last turn', () => {
    addChat('child');
    const session = new TestSession(manager, 'connection-1', { chatId: 'child' });
    session.startAgent();
    session.prompt('p1', 'Continue?');
    expect(list().entries[0].state).toBe('needs_input');

    session.answerPrompt('p1');
    session.endTurn('No', false);
    expect(list().entries[0].state).toBe('idle');

    session.disconnect();
    expect(list().entries[0].state).toBe('failed');
  });

  test('shows a finished chat with a bounded result', () => {
    addChat('child', { createdAt: OLD, prompt: 'p'.repeat(1_000) });
    recordLaunchedChatResult(db, 'child', { text: `${'x'.repeat(5_000)}the end`, seq: 3 });

    const [entry] = list().entries;
    // The session of the chat vanished.
    expect(entry).toMatchObject({ state: 'finished', link: null });
    expect(entry.result).toContain('the end');
    expect(entry.result).toContain('of 5007 characters');
    expect(entry.result!.length).toBeLessThan(RELATED_WORK_LIMITS.resultCharacters + 200);
    expect(entry.prompt).toHaveLength(RELATED_WORK_LIMITS.promptCharacters + 1);
  });

  test('shows cancelled launches', () => {
    const chatId = randomUUID();
    enqueue(chatId);
    addChat(chatId);
    cancelManagedLaunch(db, chatId);
    const actionId = addAction({ state: 'queued' });
    enqueue(actionId);
    cancelManagedLaunch(db, actionId);

    expect(
      list()
        .entries.map((entry) => [entry.id, entry.state])
        .sort()
    ).toEqual(
      [
        [chatId, 'cancelled'],
        [actionId, 'cancelled'],
      ].sort()
    );
  });

  test('an action without a session fails after the handoff time', () => {
    const requestId = addAction();
    expect(list().entries).toMatchObject([
      { id: requestId, state: 'unconfirmed', link: { label: 'Open plan' } },
    ]);

    db.prepare('UPDATE agent_launch SET created_at = ?').run(OLD.toISOString());
    expect(list().entries).toMatchObject([
      { id: requestId, state: 'failed', error: 'No session and no job appeared for this launch.' },
    ]);
  });

  test('an offline host shows the interruption, and then the current state', () => {
    addChat('child', { host: hostId, createdAt: OLD });
    const actionId = addAction({ host: hostId, state: 'running' });
    const host = { hostId, hostName: 'builder' };
    const chat = new TestSession(manager, 'chat-connection', { chatId: 'child', host });
    chat.startAgent();
    new TestSession(manager, 'action-connection', {
      command: 'agent',
      launchRequestId: actionId,
      host,
    });
    const states = () => list().entries.map((entry) => entry.state);
    expect(states()).toEqual(['running', 'running']);

    hostOnline = false;
    manager.markHostOffline('chat-connection');
    manager.markHostOffline('action-connection');
    expect(states()).toEqual(['offline', 'offline']);

    // A server that started again does not have the sessions.
    manager.replaceSession('chat-connection');
    manager.replaceSession('action-connection');
    expect(states()).toEqual(['offline', 'offline']);

    hostOnline = true;
    chat.connect();
    new TestSession(manager, 'action-connection', {
      command: 'agent',
      launchRequestId: actionId,
      host,
    });
    expect(states()).toEqual(['running', 'running']);
  });

  test('lists only the work of the conversation, also after a new parent chat', () => {
    addChat('child');
    addAction();
    moveChildLaunchedChats(db, PARENT, 'next-chat');

    expect(list({ ...conversation, chat_id: null }).entries).toHaveLength(2);
    expect(list(other)).toEqual({ conversationId: other.id, entries: [], total: 0 });
  });
});
