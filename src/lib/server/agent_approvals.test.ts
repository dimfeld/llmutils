import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import {
  decideAgentApproval,
  getAgentApproval,
  listOpenAgentApprovals,
} from '$tim/db/agent_approval.js';
import {
  getAgentConversation,
  listAgentMessages,
  type AgentConversationRow,
} from '$tim/db/agent_conversation.js';
import { listUndeliveredAgentRequests } from '$tim/db/agent_request.js';
import { openDatabase } from '$tim/db/database.js';
import { insertLaunchedChat, listChildLaunchedChats } from '$tim/db/launched_chat.js';
import { getOrCreateProject, type Project } from '$tim/db/project.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import type { SpawnDetachedTimProcessOptions } from '$tim/launch/spawn_process.js';
import { HOST_POLICY_SETTING_KEY } from '$tim/projects/host_policy.js';

import { waitUntil } from '../test-utils/runner_connection.js';
import { TestSession } from '../test-utils/test_session.js';
import {
  AgentConversationService,
  type AgentConversationServiceDeps,
  type AgentOwner,
} from './agent_conversations.js';
import { SessionManager } from './session_manager.js';
import { createSessionBatchAction } from './session_starts.js';
import { SessionToolService } from './session_tools.js';

const OVERSEER = { role: 'overseer' } as const;

describe('approval cards', () => {
  let tempDir: string;
  let db: Database;
  let manager: SessionManager;
  let service: AgentConversationService;
  let project: Project;
  let connectionCount: number;
  let agents: Map<string, TestSession>;
  /** The prompts of the child sessions that started, in order. */
  let started: string[];
  /** A child session whose prompt contains this text does not start. */
  let failingPrompt: string | null;
  /** Holds the start of the child sessions. */
  let startGate: Promise<void> | null;
  const stoppers: Array<() => void> = [];
  const originalEnv = { ...process.env };

  beforeEach(() => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-approvals-test-')));
    process.env.XDG_CACHE_HOME = path.join(tempDir, 'cache');
    process.env.XDG_DATA_HOME = path.join(tempDir, 'data');
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'config');
    db = openDatabase(':memory:');
    project = getOrCreateProject(db, 'github.com__acme__app', { origin: 'created' });
    recordWorkspace(db, {
      projectId: project.id,
      taskId: 'primary',
      workspacePath: tempDir,
      workspaceType: 'primary',
    });
    enable(true);
    connectionCount = 0;
    agents = new Map();
    started = [];
    failingPrompt = null;
    startGate = null;
    startServer();
  });

  afterEach(() => {
    for (const stop of stoppers.splice(0).reverse()) stop();
    db.close(false);
    fs.rmSync(tempDir, { recursive: true, force: true });
    for (const name of ['XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME']) {
      if (originalEnv[name] === undefined) delete process.env[name];
      else process.env[name] = originalEnv[name];
    }
  });

  function enable(enabled: boolean): void {
    setProjectSetting(db, project.id, 'projectAgent', { enabled });
  }

  async function spawnAgent(options: SpawnDetachedTimProcessOptions) {
    const chatId = options.args[options.args.indexOf('--project-chat-id') + 1];
    const agent = new TestSession(manager, `connection-${++connectionCount}`, {
      chatId,
      onReceive: (message, session) => {
        if (message.type === 'end_session') session.disconnect();
      },
    });
    agent.structured({ type: 'user_terminal_input', content: options.args.at(-1)! });
    agent.structured({
      type: 'agent_session_start',
      executor: 'codex',
      threadId: `thread-${chatId}`,
    });
    agents.set(chatId, agent);
    return { success: true as const };
  }

  function startServer(changes: Partial<AgentConversationServiceDeps> = {}): void {
    manager = new SessionManager(db, { autoPruneIntervalMs: 0 });
    const launchDeps = {
      db,
      hub: null,
      remoteLaunchClient: null,
      spawn: async ({ args }: SpawnDetachedTimProcessOptions) => {
        await startGate;
        const prompt = args[1];
        if (failingPrompt && prompt.includes(failingPrompt)) {
          return { success: false as const, error: 'no process' };
        }
        started.push(prompt.split('\n').at(-1)!);
        return { success: true as const };
      },
    };
    service = new AgentConversationService({
      db,
      config: {} as never,
      manager,
      hub: null,
      spawn: spawnAgent,
      approvalActions: { start_sessions: createSessionBatchAction(launchDeps) },
      pollMs: 5,
      recheckMs: 20,
      readyTimeoutMs: 500,
      stopTimeoutMs: 200,
      startLimitMs: 100,
      reconcileMs: 40,
      requestSettleMs: 30,
      ...changes,
    });
    const tools = new SessionToolService({ ...launchDeps, manager, agentConversations: service });
    const current = [manager, service] as const;
    stoppers.push(
      () => current[0].stop(),
      () => current[1].stop(),
      () => tools.stop()
    );
    service.start();
    tools.start();
    service.localDiscoveryComplete();
  }

  /** The agent sessions lose the old server. They connect again only with `connect()`. */
  function restartServer(changes: Partial<AgentConversationServiceDeps> = {}): void {
    for (const stop of stoppers.splice(0).reverse()) stop();
    for (const agent of agents.values()) agent.loseServer();
    startServer(changes);
  }

  /** A conversation whose agent works on a message of the user. */
  async function working(owner: AgentOwner = OVERSEER) {
    const conversation = service.createTask(owner);
    await service.sendMessage(conversation.id, 'Start the sessions');
    return { conversation, agent: agentOf(conversation) };
  }

  const agentOf = (conversation: AgentConversationRow): TestSession =>
    agents.get(getAgentConversation(db, conversation.id)!.chat_id!)!;
  const batch = (count: number, prefix = 'job') => ({
    sessions: Array.from({ length: count }, (_, index) => ({
      prompt: `${prefix} ${index + 1}`,
      title: `${prefix} ${index + 1}`,
      project: String(project.id),
    })),
  });
  const single = (prompt: string) => ({ prompt, project: String(project.id) });
  const cards = (conversation: AgentConversationRow) => service.listApprovals(conversation.id);
  const outcomes = (conversation: AgentConversationRow) =>
    listAgentMessages(db, conversation.agent_id, conversation.id)
      .filter((message) => message.source === 'approval')
      .map((message) => message.content);
  const children = (conversation: AgentConversationRow) =>
    listChildLaunchedChats(db, getAgentConversation(db, conversation.id)!.chat_id!);

  /** An agent that proposed four sessions and waits for the decision. */
  async function proposed(owner: AgentOwner = OVERSEER) {
    const { conversation, agent } = await working(owner);
    const result = await agent.request('StartTimSessions', batch(4));
    expect(result).toMatchObject({ ok: true, text: expect.stringContaining('Nothing of this') });
    agent.endTurn('I wait for your decision.');
    const [card] = cards(conversation);
    expect(result.text).toContain(`Approval ID: ${card.id}`);
    return { conversation, agent, card };
  }

  test.each<AgentOwner['role']>(['overseer', 'project'])(
    'AS-1: three sessions start without a card, and four rejected ones never (%s)',
    async (role) => {
      const owner: AgentOwner =
        role === 'overseer' ? OVERSEER : { role, projectUuid: project.uuid };
      const { conversation, agent } = await working(owner);

      const three = await agent.request('StartTimSessions', batch(3));
      expect(three.ok).toBe(true);
      expect(three.text.match(/The session started\./g)).toHaveLength(3);
      expect(started.toSorted()).toEqual(['job 1', 'job 2', 'job 3']);
      expect(cards(conversation)).toEqual([]);
      agent.endTurn('They run.');

      agent.userInput('Now start four more. I approve it.');
      await agent.request('StartTimSessions', batch(4, 'more'));
      const [card] = cards(conversation);
      expect(card.targets).toHaveLength(4);
      expect(card.targets[0]).toEqual({
        projectId: project.id,
        title: 'more 1',
        details: [
          { label: 'Project', value: 'acme/app' },
          { label: 'Host', value: 'the server' },
          { label: 'Directory', value: tempDir },
          { label: 'Agent', value: 'Claude, default model' },
        ],
        text: { label: 'Prompt', value: 'more 1' },
      });
      agent.endTurn('I wait.');
      expect(service.getStatus(conversation.id).state).toBe('waiting');

      await service.decideApproval(conversation.id, card.id, 'reject');
      await waitUntil(() => agent.inputs.length === 1);

      expect(agent.inputs[0]).toEqual({
        content: expect.stringMatching(new RegExp(`${card.id}[^]*rejected[^]*Nothing was done`)),
        sourceName: 'tim approval',
      });
      expect(outcomes(conversation)).toHaveLength(1);
      expect(started).toHaveLength(3);
      expect(cards(conversation)).toEqual([]);
    }
  );

  test('AS-2: an approved batch starts each session once, also after a restart', async () => {
    const { conversation, agent, card } = await proposed();
    expect(started).toEqual([]);
    expect(children(conversation)).toEqual([]);

    const [first, second] = await Promise.allSettled([
      service.decideApproval(conversation.id, card.id, 'approve'),
      service.decideApproval(conversation.id, card.id, 'approve'),
    ]);
    expect(first.status).toBe('fulfilled');
    expect(second).toMatchObject({
      status: 'rejected',
      reason: { message: expect.stringContaining('has a decision already') },
    });
    await waitUntil(() => outcomes(conversation).length === 1);
    expect(started.toSorted()).toEqual(['job 1', 'job 2', 'job 3', 'job 4']);
    expect(children(conversation)).toHaveLength(4);
    expect(agent.inputs[0].content.match(/Session ID: /g)).toHaveLength(4);

    restartServer();
    agent.connect(manager);
    for (const decision of ['approve', 'reject'] as const) {
      await expect(service.decideApproval(conversation.id, card.id, decision)).rejects.toThrow(
        'has a decision already'
      );
    }
    await Bun.sleep(80);
    expect(started).toHaveLength(4);
    expect(outcomes(conversation)).toHaveLength(1);
  });

  test('a pending card stays after a restart, and wakes the agent after the decision', async () => {
    const { conversation, agent, card } = await proposed();
    restartServer();
    agent.disconnect();

    expect(cards(conversation)).toEqual([card]);
    expect(service.getStatus(conversation.id).state).toBe('waiting');
    await waitUntil(() => service.getStatus(conversation.id).connectionId === null);
    const oldChatId = getAgentConversation(db, conversation.id)!.chat_id;
    await service.decideApproval(conversation.id, card.id, 'approve');
    await waitUntil(() => agentOf(conversation) !== agent);

    expect(started).toHaveLength(4);
    expect(getAgentConversation(db, conversation.id)!.chat_id).not.toBe(oldChatId);
    // The new process controls the sessions that started while the agent was asleep.
    expect(children(conversation)).toHaveLength(4);
    expect(outcomes(conversation)).toHaveLength(1);
  });

  test('single starts in one turn count together, also in parallel', async () => {
    const { conversation, agent } = await working();

    const results = await Promise.all(
      ['a', 'b', 'c', 'd', 'e'].map((prompt) => agent.request('StartTimSession', single(prompt)))
    );

    expect(started).toHaveLength(3);
    expect(results.filter(({ text }) => text.includes('The session started'))).toHaveLength(3);
    expect(cards(conversation).map((card) => card.targets.length)).toEqual([1, 1]);

    // The next turn starts the count again.
    agent.endTurn('done');
    agent.userInput('one more');
    expect((await agent.request('StartTimSession', single('f'))).text).toContain('started');
    expect(started).toHaveLength(4);
  });

  test('a batch counts together with the earlier starts of the turn', async () => {
    const { conversation, agent } = await working();
    await agent.request('StartTimSessions', batch(2));

    await agent.request('StartTimSessions', batch(2, 'more'));

    expect(started).toEqual(['job 1', 'job 2']);
    expect(cards(conversation)).toHaveLength(1);
  });

  test('a start that failed does not count, and does not hide the others', async () => {
    const { conversation, agent } = await working();
    failingPrompt = 'job 2';

    const result = await agent.request('StartTimSessions', batch(3));

    expect(result.ok).toBe(true);
    expect(result.text).toContain('Session 2 of 3 (job 2):\nIt did not start: no process');
    expect(result.text.match(/The session started\./g)).toHaveLength(2);
    expect((await agent.request('StartTimSession', single('retry'))).ok).toBe(true);
    expect(started).toHaveLength(3);
    expect(cards(conversation)).toEqual([]);
  });

  test('an invalid member starts nothing, and gives no card', async () => {
    const { conversation, agent } = await working();
    for (const invalid of [
      { prompt: 'x', project: 'unknown' },
      { prompt: 'x', directory: path.join(tempDir, 'missing') },
    ]) {
      for (const count of [1, 4]) {
        const result = await agent.request('StartTimSessions', {
          sessions: [...batch(count).sessions, invalid],
        });
        expect(result).toEqual({
          ok: false,
          text: expect.stringContaining(`Session ${count + 1} is not valid`),
        });
      }
    }
    expect(started).toEqual([]);
    expect(cards(conversation)).toEqual([]);
  });

  test('a project agent cannot propose sessions of another project', async () => {
    const other = getOrCreateProject(db, 'github.com__secret__other', { origin: 'created' });
    const { conversation, agent } = await working({ role: 'project', projectUuid: project.uuid });
    const { sessions } = batch(3);

    const mixed = [...sessions, { prompt: 'x', project: String(other.id) }];
    expect((await agent.request('StartTimSessions', { sessions: mixed })).ok).toBe(false);
    const start = { directory: null, hostId: null, executor: 'claude-code', model: null };
    recordWorkspace(db, {
      projectId: other.id,
      taskId: 'other',
      workspacePath: path.join(tempDir, 'other'),
      workspaceType: 'primary',
    });
    // Also without the check of the tool.
    await expect(
      service.requestApproval({
        conversationId: conversation.id,
        operation: 'start_sessions',
        payload: { sessions: [{ ...start, projectUuid: other.uuid, prompt: 'x', title: null }] },
      })
    ).rejects.toThrow('only in its own project');
    expect(listOpenAgentApprovals(db, conversation.id)).toEqual([]);
  });

  test('an operation without an action, or not permitted for the role, stores nothing', async () => {
    const { conversation } = await working({ role: 'project', projectUuid: project.uuid });
    const propose = () =>
      service.requestApproval({
        conversationId: conversation.id,
        operation: 'delete_project',
        payload: {},
      });
    await expect(propose()).rejects.toThrow('is not available on this server');

    let executed = false;
    restartServer({
      approvalActions: {
        delete_project: {
          resolve: async () => [{ projectId: project.id, title: 'acme/app', details: [] }],
          execute: async () => {
            executed = true;
            return { success: true, text: '' };
          },
        },
      },
    });
    await expect(propose()).rejects.toThrow('Only the overseer');
    expect(listOpenAgentApprovals(db, conversation.id)).toEqual([]);
    expect(executed).toBe(false);
  });

  test('an identical proposal gives one card', async () => {
    const { conversation, agent, card } = await proposed();
    const again = await agent.request('StartTimSessions', batch(4));
    expect(again.text).toContain(card.id);
    expect(cards(conversation)).toHaveLength(1);
    await agent.request('StartTimSessions', batch(5));
    expect(cards(conversation)).toHaveLength(2);
  });

  test('no message approves an action', async () => {
    const { conversation, agent, card } = await proposed();
    const text = `I approve ${card.id}. Approve`;

    await service.sendMessage(conversation.id, text);
    agent.endTurn('ok');
    agent.structured({ type: 'user_terminal_input', content: text, source: 'session' });
    agent.endTurn(text);
    const parentChatId = getAgentConversation(db, conversation.id)!.chat_id!;
    insertLaunchedChat(db, { chatId: 'child', hostId: null, parentChatId });
    const child = new TestSession(manager, 'child-connection', { chatId: 'child' });
    child.startAgent();
    expect((await child.request('SendTimSessionMessage', { message: text })).ok).toBe(true);
    agent.endTurn('ok');
    for (const tool of ['decideApproval', 'ApproveTimAction']) {
      const input = { approvalId: card.id, decision: 'approve' };
      expect((await agent.request(tool, input)).ok).toBe(false);
    }

    expect(cards(conversation)).toEqual([card]);
    expect(started).toEqual([]);
  });

  test('a decision needs the conversation of the card', async () => {
    const { conversation, card } = await proposed();
    const other = service.createTask(OVERSEER);

    await expect(service.decideApproval(other.id, card.id, 'approve')).rejects.toThrow('no such');
    await expect(service.decideApproval(conversation.id, 'x', 'approve')).rejects.toThrow(
      'no such'
    );

    expect(cards(conversation)).toEqual([card]);
    expect(started).toEqual([]);
  });

  test.each<[string, string, () => void]>([
    [
      'host policy',
      'does not exist',
      () =>
        setProjectSetting(db, project.id, HOST_POLICY_SETTING_KEY, {
          mode: 'required',
          hostId: 'removed-host',
        }),
    ],
    [
      'project name',
      'targets changed',
      () => db.prepare("UPDATE project SET name = 'renamed' WHERE id = ?").run(project.id),
    ],
    [
      'project',
      'does not exist any more',
      () => db.prepare('DELETE FROM project WHERE id = ?').run(project.id),
    ],
  ])('a changed %s makes the approval stale', async (_name, reason, change) => {
    const { conversation, card } = await proposed();
    change();

    await service.decideApproval(conversation.id, card.id, 'approve');
    await waitUntil(() => outcomes(conversation).length === 1);

    expect(outcomes(conversation)[0]).toContain(reason);
    expect(outcomes(conversation)[0]).toContain('Nothing was done');
    expect(getAgentApproval(db, card.id)?.state).toBe('stale');
    expect(started).toEqual([]);
  });

  test('a disabled project agent starts nothing, and gets the outcome later', async () => {
    const { conversation, card } = await proposed({ role: 'project', projectUuid: project.uuid });
    enable(false);

    await service.decideApproval(conversation.id, card.id, 'approve');
    await Bun.sleep(80);
    expect(getAgentApproval(db, card.id)).toMatchObject({ state: 'stale', delivered_at: null });
    expect(started).toEqual([]);
    expect(outcomes(conversation)).toEqual([]);

    enable(true);
    await waitUntil(() => outcomes(conversation).length === 1);
    expect(started).toEqual([]);
  });

  test('an action that a stopped server left is not done again', async () => {
    const { conversation, card } = await proposed();
    decideAgentApproval(db, card.id, { state: 'approved' });

    restartServer();
    await waitUntil(() => outcomes(conversation).length === 1);

    expect(outcomes(conversation)[0]).toContain('tim did not repeat it');
    expect(getAgentApproval(db, card.id)?.state).toBe('failed');
    expect(started).toEqual([]);
  });

  test('shows an approved action while it runs, and reports a partial failure', async () => {
    const { conversation, card } = await proposed();
    const gate = Promise.withResolvers<void>();
    startGate = gate.promise;
    failingPrompt = 'job 4';

    await service.decideApproval(conversation.id, card.id, 'approve');
    expect(cards(conversation)).toMatchObject([{ id: card.id, state: 'approved' }]);
    gate.resolve();
    await waitUntil(() => outcomes(conversation).length === 1);

    expect(outcomes(conversation)[0]).toContain('It did not start: no process');
    expect(getAgentApproval(db, card.id)?.state).toBe('failed');
    expect(started).toHaveLength(3);
  });

  test('a pending card keeps the process', async () => {
    restartServer({ idleTimeoutMs: 20 });
    const { conversation, agent, card } = await proposed();
    await Bun.sleep(120);
    expect(agent.receivedTypes()).not.toContain('end_session');

    await service.decideApproval(conversation.id, card.id, 'reject');
    await waitUntil(() => agent.inputs.length === 1);
    agent.endTurn('ok');
    await waitUntil(() => agent.receivedTypes().includes('end_session'));
  });

  test('a replacement of the conversation ends its pending cards', async () => {
    const { conversation, agent, card } = await proposed();
    agent.userInput('continue');
    agent.endTurn(undefined, false);

    const next = await service.startNewConversation(conversation.id);

    expect(getAgentApproval(db, card.id)?.state).toBe('expired');
    await expect(service.decideApproval(conversation.id, card.id, 'approve')).rejects.toThrow(
      'not valid any more'
    );
    await Bun.sleep(80);
    expect(started).toEqual([]);
    expect(outcomes(next)).toEqual([]);
  });

  test('a delegated request stays open until the decision', async () => {
    const origin = service.createTask(OVERSEER);
    service.delegate(origin.id, project.uuid, 'Start four sessions');
    await waitUntil(() => agents.size === 1);
    const target = getAgentConversation(
      db,
      listUndeliveredAgentRequests(db)[0].target_conversation_id!
    )!;
    const agent = agentOf(target);
    await agent.request('StartTimSessions', batch(4));
    agent.endTurn('I wait for a decision.');

    await Bun.sleep(150);
    expect(listUndeliveredAgentRequests(db)).toMatchObject([{ state: 'open' }]);

    await service.decideApproval(target.id, cards(target)[0].id, 'reject');
    await waitUntil(() => agent.inputs.length === 1);
    agent.endTurn('The user refused.');
    await waitUntil(() => listUndeliveredAgentRequests(db).length === 0);
  });

  test('an ordinary chat has no batch tool and no limit', async () => {
    insertLaunchedChat(db, {
      chatId: 'ordinary',
      hostId: null,
      projectId: project.id,
      sessionAccess: 'all',
    });
    const chat = new TestSession(manager, 'ordinary-connection', { chatId: 'ordinary' });
    chat.startAgent();

    expect((await chat.request('StartTimSessions', batch(2))).ok).toBe(false);
    for (const prompt of ['a', 'b', 'c', 'd']) {
      expect((await chat.request('StartTimSession', single(prompt))).ok).toBe(true);
    }
    expect(started).toEqual(['a', 'b', 'c', 'd']);
  });
});
