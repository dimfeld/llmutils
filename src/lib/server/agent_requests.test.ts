import { Database } from 'bun:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import {
  getAgentConversation,
  listAgentConversations,
  listAgentMessages,
  listProjectAgentIdentities,
  type AgentConversationRow,
} from '$tim/db/agent_conversation.js';
import { listUndeliveredAgentRequests } from '$tim/db/agent_request.js';
import { insertLaunchedChat, listChildLaunchedChats } from '$tim/db/launched_chat.js';
import { runMigrations } from '$tim/db/migrations.js';
import { getOrCreateProject, type Project } from '$tim/db/project.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import type { SpawnDetachedTimProcessOptions } from '$tim/launch/spawn_process.js';

import { waitUntil } from '../test-utils/runner_connection.js';
import { TestSession } from '../test-utils/test_session.js';
import {
  AgentConversationService,
  type AgentConversationServiceDeps,
} from './agent_conversations.js';
import { AgentEventDelivery } from './agent_event_delivery.js';
import { ChildSessionNotices } from './child_session_notices.js';
import { SessionManager } from './session_manager.js';

const OVERSEER = { role: 'overseer' } as const;
const SETTLE_MS = 30;

interface Launch {
  chatId: string;
  role: string;
  args: string[];
  prompt: string;
  agent: TestSession;
}

describe('delegation to project agents', () => {
  let tempDir: string;
  let db: Database;
  let manager: SessionManager;
  let service: AgentConversationService;
  let project: Project;
  let origin: AgentConversationRow;
  let launches: Launch[];
  let connectionCount: number;
  /** The reason that the start of a project agent process fails with. */
  let spawnError: string | null;
  const stoppers: Array<() => void> = [];
  const originalEnv = { ...process.env };

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-requests-test-'));
    process.env.XDG_CACHE_HOME = path.join(tempDir, 'cache');
    process.env.XDG_DATA_HOME = path.join(tempDir, 'data');
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'config');
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    runMigrations(db);
    project = getOrCreateProject(db, 'github.com/acme/app', { origin: 'created' });
    enable(true);
    launches = [];
    connectionCount = 0;
    spawnError = null;
    startServer();
    origin = service.createTask(OVERSEER);
  });

  afterEach(() => {
    for (const stop of stoppers.splice(0).reverse()) stop();
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
    for (const name of ['XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME']) {
      if (originalEnv[name] === undefined) delete process.env[name];
      else process.env[name] = originalEnv[name];
    }
  });

  function enable(enabled: boolean): void {
    setProjectSetting(db, project.id, 'projectAgent', { enabled });
  }

  function agentSession(chatId: string): TestSession {
    return new TestSession(manager, `connection-${++connectionCount}`, {
      chatId,
      onReceive: (message, session) => {
        if (message.type === 'end_session') session.disconnect();
      },
    });
  }

  async function spawnAgent(options: SpawnDetachedTimProcessOptions) {
    const argument = (name: string): string =>
      options.args[options.args.indexOf(name) + 1] as string;
    const role = argument('--agent-conversation');
    if (spawnError && role === 'project') return { success: false as const, error: spawnError };
    const chatId = argument('--project-chat-id');
    const prompt = options.args.at(-1)!;
    const agent = agentSession(chatId);
    agent.structured({ type: 'user_terminal_input', content: prompt });
    agent.structured({
      type: 'agent_session_start',
      executor: 'codex',
      threadId: `thread-${launches.length + 1}`,
    });
    launches.push({ chatId, role, args: options.args, prompt, agent });
    return { success: true as const };
  }

  function startServer(deps: Partial<AgentConversationServiceDeps> = {}): void {
    manager = new SessionManager(db, { autoPruneIntervalMs: 0 });
    service = new AgentConversationService({
      db,
      config: {} as never,
      manager,
      hub: null,
      spawn: spawnAgent,
      pollMs: 5,
      recheckMs: 20,
      readyTimeoutMs: 500,
      stopTimeoutMs: 200,
      startLimitMs: 100,
      reconcileMs: 40,
      requestSettleMs: SETTLE_MS,
      ...deps,
    });
    const started = [manager, service] as const;
    stoppers.push(
      () => started[0].stop(),
      () => started[1].stop()
    );
    service.start();
    service.localDiscoveryComplete();
  }

  function restartServer(deps: Partial<AgentConversationServiceDeps> = {}): void {
    service.stop();
    for (const launch of launches) launch.agent.loseServer();
    startServer(deps);
  }

  const delegate = (content = 'Check the build\nand report') =>
    service.delegate(origin.id, project.uuid, content);

  const projectConversations = (): AgentConversationRow[] =>
    listProjectAgentIdentities(db).flatMap((agent) => listAgentConversations(db, agent.id));
  const task = () => projectConversations().find((each) => each.kind === 'task')!;
  const messages = (conversation: AgentConversationRow) =>
    listAgentMessages(db, conversation.agent_id, conversation.id).map(
      (message) => [message.source, message.content] as const
    );
  const replies = (conversation: AgentConversationRow = origin) =>
    messages(conversation).filter(([, content]) => content.startsWith('[Automatic reply'));
  const reply = () => replies()[0][1];
  const projectLaunch = () => launches.find((launch) => launch.role === 'project')!;
  const overseerLaunch = () => launches.find((launch) => launch.role === 'overseer')!;

  async function sentRequest(content?: string): Promise<Launch> {
    delegate(content);
    await waitUntil(() => projectLaunch() !== undefined);
    return projectLaunch();
  }

  test('wakes the agent in a new task, and returns one reply to the requesting task', async () => {
    const main = service.getOrCreateMain(OVERSEER);
    const other = service.createTask(OVERSEER);

    const { id } = delegate();
    const agent = await sentRequest();

    expect(projectConversations().filter((each) => each.kind === 'task')).toHaveLength(1);
    expect(task().title).toBe('Check the build');
    expect(agent.args[agent.args.indexOf('--session-tools') + 1]).toBe('agent');
    expect(agent.args).not.toContain('--project-agents-directory');
    expect(messages(task())).toEqual([
      [
        'delegated',
        expect.stringMatching(
          new RegExp(
            `^\\[Request from the tim overseer, request ID ${id}\\. The user did not write it\\.\\][^]*\\n\\nCheck the build\\nand report$`
          )
        ),
      ],
    ]);
    expect(replies()).toEqual([]);

    agent.agent.endTurn('The build passes.');
    await waitUntil(() => replies().length === 1);

    expect(replies()[0][0]).toBe('event');
    expect(reply()).toContain(`project github.com/acme/app to your request ${id}`);
    expect(reply()).toContain('completed the request');
    expect(reply()).toContain('The build passes.');
    // The overseer started with the reply.
    expect(overseerLaunch().prompt).toBe(reply());
    expect(overseerLaunch().args[overseerLaunch().args.indexOf('--session-tools') + 1]).toBe(
      'overseer'
    );
    await Bun.sleep(100);
    expect(replies()).toHaveLength(1);
    expect(messages(main)).toEqual([]);
    expect(messages(other)).toEqual([]);
    expect(launches).toHaveLength(2);
    expect(service.listPendingRequests(origin.id)).toEqual([]);
  });

  test('returns the existing request for an identical open one', async () => {
    const first = delegate();
    const second = delegate();

    expect(second.id).toBe(first.id);
    expect(service.listPendingRequests(origin.id)).toEqual([
      { id: first.id, projectName: 'github.com/acme/app', state: 'open' },
    ]);
    await waitUntil(() => launches.length === 1);
    await Bun.sleep(50);
    expect(launches).toHaveLength(1);
    expect(projectConversations().filter((each) => each.kind === 'task')).toHaveLength(1);
  });

  test('sends the reply to a live session one time, as input of a session', async () => {
    await service.sendMessage(origin.id, 'ask the project agent');
    const overseer = overseerLaunch().agent;
    overseer.endTurn('I asked.');

    (await sentRequest()).agent.endTurn('done');
    await waitUntil(() => overseer.inputs.length === 1);

    expect(overseer.inputs[0]).toEqual({
      content: expect.stringContaining('done'),
      sourceName: 'github.com/acme/app agent',
    });
    // The session echoes the input, and it is not stored again.
    expect(replies()).toHaveLength(1);
    expect(replies()[0][0]).toBe('event');
    expect(launches).toHaveLength(2);
  });

  test('wakes the same conversation again after its process ended', async () => {
    await service.sendMessage(origin.id, 'ask the project agent');
    const first = overseerLaunch();
    first.agent.endTurn('I asked.');
    const agent = await sentRequest();
    first.agent.disconnect();

    agent.agent.endTurn('late answer');
    await waitUntil(() => launches.length === 3);

    expect(launches[2].role).toBe('overseer');
    expect(launches[2].chatId).not.toBe(first.chatId);
    expect(launches[2].args).toContain('--resume-thread');
    expect(launches[2].prompt).toContain('late answer');
    expect(replies()).toHaveLength(1);
  });

  test('delivers the reply one time after a server restart', async () => {
    const agent = await sentRequest();

    restartServer();
    agent.agent.connect(manager);
    agent.agent.endTurn('answer after restart');
    await waitUntil(() => replies().length === 1);
    restartServer();
    await Bun.sleep(100);

    expect(replies()).toHaveLength(1);
    expect(reply()).toContain('answer after restart');
    expect(launches.filter((launch) => launch.role === 'project')).toHaveLength(1);
  });

  test('delivers the reply to the conversation that replaced an archived one', async () => {
    await service.sendMessage(origin.id, 'ask the project agent');
    const agent = await sentRequest();
    overseerLaunch().agent.endTurn(undefined, false);
    const replacement = await service.startNewConversation(origin.id);
    expect(service.listPendingRequests(replacement.id)).toHaveLength(1);

    agent.agent.endTurn('answer');
    await waitUntil(() => replies(replacement).length === 1);

    expect(replies()).toEqual([]);
  });

  test('waits for a working child and its notice, and names the session', async () => {
    const notices = new ChildSessionNotices({
      db,
      manager,
      hub: null,
      getTrackedSessionIds: () => [],
      turnDelayMs: 100,
      onAgentEvent: () => delivery.schedule(),
    });
    const delivery = new AgentEventDelivery({ db, manager, hub: null, conversations: service });
    stoppers.push(
      () => notices.stop(),
      () => delivery.stop()
    );
    delivery.start();
    delivery.localDiscoveryComplete();
    notices.start();
    const agent = await sentRequest();
    insertLaunchedChat(db, {
      chatId: 'child-chat',
      parentChatId: agent.chatId,
      hostId: null,
      title: 'Build session',
    });
    const child = agentSession('child-chat');
    child.startAgent();

    agent.agent.endTurn('I started a session.');
    await Bun.sleep(100);
    expect(replies()).toEqual([]);

    child.endTurn('child result');
    // The notice is not sent yet.
    await Bun.sleep(50);
    expect(replies()).toEqual([]);
    await waitUntil(() => agent.agent.inputs.length === 1);
    expect(replies()).toEqual([]);

    agent.agent.endTurn('The build passes.');
    await waitUntil(() => replies().length === 1);

    expect(reply()).toContain('The build passes.');
    expect(reply()).toContain('- Build session (Session ID: child-chat): idle');
  });

  test('refuses an unknown project and a disabled agent, and creates nothing', () => {
    expect(() => service.delegate(origin.id, crypto.randomUUID(), 'x')).toThrow('Unknown project');
    enable(false);
    expect(() => delegate()).toThrow('start a session in the project directly');

    expect(projectConversations()).toEqual([]);
    expect(listUndeliveredAgentRequests(db)).toEqual([]);
  });

  test('fails a request when the agent is disabled while the message waits', async () => {
    // The process never connects, so the second request waits in the queue.
    restartServer({
      readyTimeoutMs: 60_000,
      startLimitMs: 60_000,
      spawn: async (options) =>
        options.args.includes('overseer') ? spawnAgent(options) : { success: true },
    });
    delegate('first');
    await Bun.sleep(30);

    enable(false);
    service.reconcile();
    await waitUntil(() => replies().length === 1);

    expect(reply()).toContain('the request failed. The agent of this project is disabled.');
    enable(true);
    await Bun.sleep(100);
    expect(replies()).toHaveLength(1);
  });

  test('fails a request when the agent is disabled during the turn', async () => {
    const agent = await sentRequest();

    enable(false);
    service.reconcile();
    await waitUntil(() => replies().length === 1);
    enable(true);
    agent.agent.endTurn('too late');
    await Bun.sleep(100);

    expect(replies()).toHaveLength(1);
    expect(reply()).toContain('is disabled');
    expect(reply()).not.toContain('too late');
  });

  test('fails a request when the process does not start', async () => {
    spawnError = 'no program';

    delegate();
    await waitUntil(() => replies().length === 1);

    expect(reply()).toContain('failed. The agent did not start: no program');
  });

  test('fails a request when the turn fails', async () => {
    (await sentRequest()).agent.endTurn('partial work', false);
    await waitUntil(() => replies().length === 1);

    expect(reply()).toContain('failed. The turn ended without success.');
    expect(reply()).toContain('partial work');
  });

  test('fails a request when the project is deleted', async () => {
    await sentRequest();

    db.prepare('DELETE FROM project WHERE id = ?').run(project.id);
    await waitUntil(() => replies().length === 1);

    expect(reply()).toContain('was deleted');
  });

  test('sends a request at the next start only when it was not sent', async () => {
    // The server stops before the discovery, so nothing is sent.
    service.stop();
    service = new AgentConversationService({ db, config: {} as never, manager, hub: null });
    delegate();
    service.stop();
    expect(messages(task())).toEqual([]);

    startServer();
    await waitUntil(() => projectLaunch() !== undefined);
    restartServer();
    // The process still runs, and connects to the new server.
    projectLaunch().agent.connect(manager);
    await Bun.sleep(100);

    expect(launches).toHaveLength(1);
    expect(messages(task()).filter(([source]) => source === 'delegated')).toHaveLength(1);
    expect(getAgentConversation(db, task().id)!.chat_id).toBe(projectLaunch().chatId);
    expect(listChildLaunchedChats(db, projectLaunch().chatId)).toEqual([]);
  });
});
