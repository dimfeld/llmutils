import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { AgentConversationService } from '#lib/server/agent_conversations.js';
import { setAgentConversationService, setSessionManager } from '#lib/server/session_context.js';
import { SessionManager } from '#lib/server/session_manager.js';
import { invokeCommand, invokeQuery } from '#lib/test-utils/invoke_command.js';
import { TestSession } from '#lib/test-utils/test_session.js';
import {
  getOrCreateMainConversation,
  getOrCreateProjectAgent,
} from '$tim/db/agent_conversation.js';
import { insertLaunchedChat } from '$tim/db/launched_chat.js';
import { openDatabase } from '$tim/db/database.js';
import { getOrCreateProject, type Project } from '$tim/db/project.js';
import { setProjectSetting } from '$tim/db/project_settings.js';

let currentDb: Database;

vi.mock('#lib/server/init.js', () => ({
  getServerContext: async () => ({ config: {}, db: currentDb }),
}));

import {
  createAgentTaskConversation,
  decideAgentApproval,
  getAgentConversationView,
  getAgentInstructions,
  getAgentRelatedWork,
  saveAgentInstructions,
  sendAgentConversationMessage,
  setAgentConversationDefaults,
  setOverseerEvents,
  startNewAgentConversation,
} from './agent_conversations.remote.js';

describe('agent conversation remote functions', () => {
  let tempDir: string;
  let manager: SessionManager;
  let service: AgentConversationService;
  let agent: TestSession;
  let startError: string | null;
  let deleted: string[];

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-conversations-remote-'));
    vi.stubEnv('XDG_CACHE_HOME', path.join(tempDir, 'cache'));
    vi.stubEnv('XDG_DATA_HOME', path.join(tempDir, 'data'));
    vi.stubEnv('XDG_CONFIG_HOME', path.join(tempDir, 'config'));
    currentDb = openDatabase(path.join(tempDir, 'tim.db'));
    startError = null;
    deleted = [];
    manager = new SessionManager(currentDb, { autoPruneIntervalMs: 0 });
    service = new AgentConversationService({
      db: currentDb,
      config: {} as never,
      manager,
      hub: null,
      approvalActions: {
        delete_plan: {
          resolve: async ({ title }: { title: string }) => [
            { projectId: null, title, details: [{ label: 'Plan', value: '12' }] },
          ],
          execute: async ({ title }: { title: string }) => {
            deleted.push(title);
            return { success: true, text: `Deleted ${title}` };
          },
        },
      },
      spawn: async (options) => {
        if (startError) return { success: false, error: startError };
        const chatId = options.args[options.args.indexOf('--project-chat-id') + 1];
        agent = new TestSession(manager, `connection-${chatId}`, { chatId });
        agent.structured({ type: 'user_terminal_input', content: options.args.at(-1)! });
        agent.structured({ type: 'agent_session_start', executor: 'codex', threadId: 'thread-1' });
        return { success: true };
      },
    });
    service.start();
    service.localDiscoveryComplete();
    setAgentConversationService(service);
    setSessionManager(manager);
  });

  afterEach(() => {
    setAgentConversationService(null);
    setSessionManager(null);
    service.stop();
    manager.stop();
    currentDb.close(false);
    fs.rmSync(tempDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  const view = (conversationId?: string, messageLimit = 100) =>
    invokeQuery(getAgentConversationView, { conversationId, messageLimit });
  const send = (conversationId: string, content: string) =>
    invokeCommand(sendAgentConversationMessage, { conversationId, content });

  test('sends a question and shows the reply, without a project', async () => {
    const empty = await view();
    expect(empty).toMatchObject({
      title: 'Overseer',
      archived: false,
      state: 'asleep',
      lastError: null,
      connectionId: null,
      messages: [],
      hasEarlier: false,
      earlierConversations: [],
    });

    await send(empty.id, 'What runs now?');
    agent.endTurn('Nothing runs.');

    const answered = await view();
    expect(answered.state).toBe('idle');
    expect(answered.connectionId).toBe(agent.connectionId);
    expect(answered.messages.map(({ source, content }) => [source, content])).toEqual([
      ['user', 'What runs now?'],
      ['agent', 'Nothing runs.'],
    ]);
    expect(await view(empty.id, 1)).toMatchObject({
      messages: [{ content: 'Nothing runs.' }],
      hasEarlier: true,
    });
    expect(Object.keys(answered)).not.toContain('nativeId');
    expect(currentDb.query('SELECT COUNT(*) AS count FROM project').get()).toEqual({ count: 0 });
  });

  test('saves the event selection of the overseer', async () => {
    const view = () => invokeQuery(getAgentConversationView, { messageLimit: 10 });
    const { eventSettings } = await view();
    expect(new Set(Object.values(eventSettings!))).toEqual(new Set([true]));

    await invokeCommand(setOverseerEvents, { ...eventSettings!, prCiStatus: false });

    expect((await view()).eventSettings).toEqual({ ...eventSettings, prCiStatus: false });
  });

  test('creates, lists, and reopens task conversations', async () => {
    const main = await view();
    const first = await invokeCommand(createAgentTaskConversation, {});
    const second = await invokeCommand(createAgentTaskConversation, {});
    await send(first.conversationId, 'Check the release');
    agent.endTurn('It is ready.');

    const task = await view(first.conversationId);
    expect(task).toMatchObject({
      kind: 'task',
      title: 'Check the release',
      agentName: 'Overseer',
      messages: [{ content: 'Check the release' }, { content: 'It is ready.' }],
    });
    expect(task.tasks.map(({ id, title }) => [id, title])).toEqual([
      [second.conversationId, 'New task'],
      [first.conversationId, 'Check the release'],
    ]);
    expect(await view()).toMatchObject({
      id: main.id,
      kind: 'main',
      messages: [],
      earlierConversations: [],
    });
  });

  test('reports a failed start, and keeps the history after a new conversation', async () => {
    startError = 'no rollout';
    const { id } = await view();

    await expect(send(id, 'hello')).rejects.toMatchObject({
      status: 409,
      body: { message: 'The agent did not start: no rollout' },
    });
    expect(await view()).toMatchObject({
      state: 'failed',
      lastError: 'The agent did not start: no rollout',
    });

    const next = await invokeCommand(startNewAgentConversation, { conversationId: id });

    expect(next.conversationId).not.toBe(id);
    expect(await view()).toMatchObject({
      id: next.conversationId,
      messages: [],
      earlierConversations: [{ id }],
    });
    const archived = await view(id);
    expect(archived.archived).toBe(true);
    expect(archived.messages).toHaveLength(2);
    await expect(send(id, 'old')).rejects.toMatchObject({
      status: 409,
      body: { message: expect.stringContaining('archived') },
    });
  });

  test('refuses a new conversation without a failure', async () => {
    const { id } = await view();

    await expect(
      invokeCommand(startNewAgentConversation, { conversationId: id })
    ).rejects.toMatchObject({ status: 409 });
  });

  test('shows a pending approval, and takes one decision of the user', async () => {
    const main = await view();
    const task = await invokeCommand(createAgentTaskConversation, {});
    const propose = (title: string) =>
      service.requestApproval({
        conversationId: task.conversationId,
        operation: 'delete_plan',
        payload: { title },
      });
    const { id } = await propose('Old plan');
    const rejected = await propose('Other plan');

    expect(await view()).toMatchObject({
      id: main.id,
      state: 'asleep',
      approvals: [],
      mainNeedsApproval: false,
      tasks: [{ id: task.conversationId, needsApproval: true }],
    });
    expect(await view(task.conversationId)).toMatchObject({
      state: 'waiting',
      approvals: [
        { id, operation: 'delete_plan', state: 'pending', targets: [{ title: 'Old plan' }] },
        { id: rejected.id },
      ],
    });

    const decide = (
      conversationId: string,
      approvalId: string,
      decision: 'approve' | 'reject' = 'approve'
    ) => invokeCommand(decideAgentApproval, { conversationId, approvalId, decision });
    await expect(decide(main.id, id)).rejects.toMatchObject({ status: 409 });
    await expect(decide('unknown', id)).rejects.toMatchObject({ status: 404 });
    expect(deleted).toEqual([]);

    await decide(task.conversationId, id);
    await decide(task.conversationId, rejected.id, 'reject');
    await expect(decide(task.conversationId, id)).rejects.toMatchObject({
      status: 409,
      body: { message: expect.stringContaining('has a decision already') },
    });

    expect(deleted).toEqual(['Old plan']);
    expect((await view(task.conversationId)).approvals).toEqual([]);
  });

  test('gives no access to unknown or other conversations', async () => {
    const project = getOrCreateProject(currentDb, 'github.com/acme/app', { origin: 'created' });
    const other = getOrCreateMainConversation(
      currentDb,
      getOrCreateProjectAgent(currentDb, project.uuid).id,
      { title: 'Project', provider: 'codex', model: null, workingDirectory: tempDir }
    );

    for (const id of ['unknown', other.id]) {
      await expect(view(id)).rejects.toMatchObject({ status: 404 });
      await expect(send(id, 'hello')).rejects.toMatchObject({ status: 404 });
      await expect(invokeQuery(getAgentRelatedWork, { conversationId: id })).rejects.toMatchObject({
        status: 404,
      });
      await expect(
        invokeCommand(startNewAgentConversation, { conversationId: id })
      ).rejects.toMatchObject({ status: 404 });
    }
  });

  test('lists only the related work of the requested conversation', async () => {
    const { id } = await view();
    await send(id, 'start a chat');
    const chatId = agent.connectionId.replace('connection-', '');
    insertLaunchedChat(currentDb, { chatId: 'child', hostId: null, parentChatId: chatId });
    const task = await invokeCommand(createAgentTaskConversation, {});
    const work = (conversationId: string) => invokeQuery(getAgentRelatedWork, { conversationId });

    await expect(work(id)).resolves.toMatchObject({
      conversationId: id,
      entries: [{ id: 'child', kind: 'chat' }],
      total: 1,
    });
    await expect(work(task.conversationId)).resolves.toMatchObject({ entries: [], total: 0 });
  });

  test('loads and saves the instructions of the overseer', async () => {
    expect(await invokeQuery(getAgentInstructions, {})).toBe('');

    await invokeCommand(saveAgentInstructions, { content: 'Answer briefly.\n' });

    expect(await invokeQuery(getAgentInstructions, {})).toBe('Answer briefly.\n');
  });

  test('reports why the instructions were not saved or loaded', async () => {
    const directory = path.join(tempDir, 'config', 'tim', 'agents', 'overseer');
    fs.mkdirSync(path.join(directory, 'INSTRUCTIONS.md'), { recursive: true });

    const failure = { status: 409, body: { message: expect.stringContaining('EISDIR') } };
    await expect(invokeCommand(saveAgentInstructions, { content: 'text' })).rejects.toMatchObject(
      failure
    );
    await expect(invokeQuery(getAgentInstructions, {})).rejects.toMatchObject(failure);
  });

  test('accepts no path from the caller', async () => {
    const outside = path.join(tempDir, 'outside.md');

    await expect(
      invokeCommand(saveAgentInstructions, { content: 'text', path: outside } as never)
    ).rejects.toThrow();

    expect(fs.existsSync(outside)).toBe(false);
    expect(await invokeQuery(getAgentInstructions, {})).toBe('');
  });

  test('says so when the service is not available', async () => {
    setAgentConversationService(null);

    await expect(view()).rejects.toMatchObject({ status: 503 });
  });

  test('selects the agent and model of new conversations, and tells the clients', async () => {
    const codex = { provider: 'codex', model: null } as const;
    const claude = { provider: 'claude', model: 'haiku' } as const;
    const main = await view();
    expect(main).toMatchObject({ choice: codex, defaults: codex });
    expect(main.modelOptions).toEqual(
      expect.arrayContaining([codex, { provider: 'claude', model: null }])
    );

    const updates: string[] = [];
    manager.subscribe('agent-conversation:updated', ({ conversationId }) => {
      updates.push(conversationId);
    });
    await invokeCommand(setAgentConversationDefaults, claude);
    expect(updates).toEqual([main.id]);
    // The main conversation did not start, so it takes the new default.
    expect(await view()).toMatchObject({ choice: claude, defaults: claude });

    const task = await invokeCommand(createAgentTaskConversation, {});
    const other = await invokeCommand(createAgentTaskConversation, { choice: codex });
    expect(await view(task.conversationId)).toMatchObject({ choice: claude });
    expect(await view(other.conversationId)).toMatchObject({ choice: codex, defaults: claude });

    const wrong = { provider: 'codex', model: 'opus' } as const;
    for (const attempt of [
      invokeCommand(setAgentConversationDefaults, wrong),
      invokeCommand(createAgentTaskConversation, { choice: wrong }),
      invokeCommand(startNewAgentConversation, { conversationId: main.id, choice: wrong }),
    ]) {
      await expect(attempt).rejects.toMatchObject({
        status: 409,
        body: { message: 'Not a Codex model: opus' },
      });
    }
  });

  describe('project agents', () => {
    let project: Project;

    beforeEach(() => {
      project = getOrCreateProject(currentDb, 'github.com/acme/app', { origin: 'created' });
      setEnabled(true);
    });

    function setEnabled(enabled: boolean): void {
      setProjectSetting(currentDb, project.id, 'projectAgent', { enabled });
    }

    const projectView = (conversationId?: string) =>
      invokeQuery(getAgentConversationView, {
        projectId: project.id,
        conversationId,
        messageLimit: 100,
      });

    test('works on the agent of the project, and not on other agents', async () => {
      const overseer = await view();
      const main = await projectView();
      expect(main).toMatchObject({ title: 'github.com/acme/app agent', settingRevision: 1 });
      expect(overseer.settingRevision).toBeNull();

      await invokeCommand(sendAgentConversationMessage, {
        projectId: project.id,
        conversationId: main.id,
        content: 'hello',
      });
      agent.endTurn('hi');
      expect((await projectView()).messages).toHaveLength(2);
      expect((await view()).messages).toEqual([]);

      await expect(view(main.id)).rejects.toMatchObject({ status: 404 });
      await expect(projectView(overseer.id)).rejects.toMatchObject({ status: 404 });
      await expect(
        invokeCommand(sendAgentConversationMessage, {
          projectId: project.id,
          conversationId: overseer.id,
          content: 'x',
        })
      ).rejects.toMatchObject({ status: 404 });
    });

    test('keeps separate instructions', async () => {
      await invokeCommand(saveAgentInstructions, { projectId: project.id, content: 'Tables.' });

      expect(await invokeQuery(getAgentInstructions, { projectId: project.id })).toBe('Tables.');
      expect(await invokeQuery(getAgentInstructions, {})).toBe('');
    });

    test('saves defaults to the project setting, and reports a conflict', async () => {
      const choice = { provider: 'claude', model: 'haiku' } as const;
      const save = (model: string) =>
        invokeCommand(setAgentConversationDefaults, {
          provider: 'claude',
          model,
          projectId: project.id,
          baseRevision: 1,
        });

      await save('haiku');

      expect(await projectView()).toMatchObject({ defaults: choice, settingRevision: 2 });
      await expect(save('opus')).rejects.toMatchObject({ status: 409 });
    });

    test('refuses a disabled agent and an unknown project', async () => {
      const { id } = await projectView();
      setEnabled(false);
      const disabled = {
        status: 409,
        body: { message: 'The agent of this project is disabled.' },
      };
      const projectId = project.id;

      await expect(projectView()).rejects.toMatchObject(disabled);
      for (const attempt of [
        invokeCommand(createAgentTaskConversation, { projectId }),
        invokeCommand(sendAgentConversationMessage, {
          projectId,
          conversationId: id,
          content: 'x',
        }),
        invokeCommand(startNewAgentConversation, { projectId, conversationId: id }),
        invokeCommand(decideAgentApproval, {
          projectId,
          conversationId: id,
          approvalId: 'x',
          decision: 'approve',
        }),
        invokeCommand(saveAgentInstructions, { projectId, content: 'x' }),
        invokeQuery(getAgentInstructions, { projectId }),
      ]) {
        await expect(attempt).rejects.toMatchObject(disabled);
      }
      await expect(
        invokeQuery(getAgentConversationView, { projectId: 999, messageLimit: 1 })
      ).rejects.toMatchObject({ status: 404 });
    });
  });
});
