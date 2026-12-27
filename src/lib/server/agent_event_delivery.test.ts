import { Database } from 'bun:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import {
  getAgentConversation,
  listAgentMessages,
  listProjectAgentIdentities,
  listAgentConversations,
  type AgentConversationRow,
} from '$tim/db/agent_conversation.js';
import { insertAgentLaunch } from '$tim/db/agent_launch.js';
import { insertLaunchedChat } from '$tim/db/launched_chat.js';
import { enqueueManagedLaunch, refuseManagedLaunch } from '$tim/db/managed_machine.js';
import { runMigrations } from '$tim/db/migrations.js';
import { getOrCreateProject, type Project } from '$tim/db/project.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import type { SpawnDetachedTimProcessOptions } from '$tim/launch/spawn_process.js';

import { waitUntil } from '../test-utils/runner_connection.js';
import { TestSession, type TestSessionOptions } from '../test-utils/test_session.js';
import { EVENT_TURN_REFUSAL } from './agent_action_policy.js';
import { AgentConversationService } from './agent_conversations.js';
import { AgentEventDelivery } from './agent_event_delivery.js';
import { ChildSessionNotices } from './child_session_notices.js';
import { SessionManager } from './session_manager.js';
import { SessionToolService } from './session_tools.js';

const OVERSEER = { role: 'overseer' } as const;
const DELAY_MS = 30;

/** Longer than each delay, to show that nothing more arrives. */
function settle(): Promise<void> {
  return Bun.sleep(DELAY_MS * 5);
}

interface Launch {
  chatId: string;
  prompt: string;
  agent: TestSession;
}

describe('AgentEventDelivery', () => {
  let tempDir: string;
  let db: Database;
  let manager: SessionManager;
  let service: AgentConversationService;
  let delivery: AgentEventDelivery;
  let notices: ChildSessionNotices;
  let tools: SessionToolService;
  let project: Project;
  let launches: Launch[];
  let connectionCount: number;
  let spawnError: string | null;
  /** Whether a new agent process is ready for input. */
  let agentsStart: boolean;
  let onlineHosts: Set<string>;
  const stoppers: Array<() => void> = [];
  const originalEnv = { ...process.env };

  const hub = {
    getServerHostId: () => 'server',
    isOnline: (hostId: string) => onlineHosts.has(hostId),
  };

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-events-test-'));
    process.env.XDG_CACHE_HOME = path.join(tempDir, 'cache');
    process.env.XDG_DATA_HOME = path.join(tempDir, 'data');
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'config');
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    runMigrations(db);
    project = getOrCreateProject(db, 'github.com/acme/app', { origin: 'created' });
    launches = [];
    connectionCount = 0;
    spawnError = null;
    agentsStart = true;
    onlineHosts = new Set();
    startServer();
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

  function session(connectionId: string, options: TestSessionOptions = {}): TestSession {
    return new TestSession(manager, connectionId, {
      ...options,
      onReceive: (message, self) => {
        if (message.type === 'end_session') self.disconnect();
      },
    });
  }

  async function spawnAgent(options: SpawnDetachedTimProcessOptions) {
    if (spawnError) return { success: false as const, error: spawnError };
    const chatId = options.args[options.args.indexOf('--project-chat-id') + 1];
    const prompt = options.args.at(-1)!;
    const agent = session(`agent-${++connectionCount}`, { chatId });
    if (agentsStart) {
      agent.structured({ type: 'user_terminal_input', content: prompt });
      agent.structured({
        type: 'agent_session_start',
        executor: 'codex',
        threadId: `thread-${connectionCount}`,
      });
    }
    launches.push({ chatId, prompt, agent });
    return { success: true as const };
  }

  function startServer(): void {
    manager = new SessionManager(db, { autoPruneIntervalMs: 0 });
    service = new AgentConversationService({
      db,
      config: {} as never,
      manager,
      hub,
      spawn: spawnAgent,
      pollMs: 5,
      recheckMs: 20,
      readyTimeoutMs: 1_000,
      stopTimeoutMs: 200,
      startLimitMs: 100,
      reconcileMs: 40,
    });
    delivery = new AgentEventDelivery({
      db,
      manager,
      hub,
      conversations: service,
      endDelayMs: DELAY_MS,
      retryMs: 40,
    });
    notices = new ChildSessionNotices({
      db,
      manager,
      hub: null,
      getTrackedSessionIds: () => [],
      turnDelayMs: DELAY_MS,
      endDelayMs: DELAY_MS,
      onAgentEvent: () => delivery.schedule(),
    });
    tools = new SessionToolService({
      db,
      manager,
      hub: hub as never,
      agentConversations: service,
    });
    const started = [manager, service, delivery, notices, tools] as const;
    stoppers.push(
      () => started[0].stop(),
      () => started[1].stop(),
      () => started[2].stop(),
      () => started[3].stop(),
      () => started[4].stop()
    );
    notices.start();
    service.start();
    delivery.start();
    tools.start();
    service.localDiscoveryComplete();
    delivery.localDiscoveryComplete();
  }

  function stopServer(sessions: TestSession[] = []): void {
    for (const each of [...sessions, ...launches.map((launch) => launch.agent)]) each.loseServer();
    for (const stop of stoppers.splice(0).reverse()) stop();
  }

  function enableProjectAgent(events: Record<string, boolean> = {}): void {
    setProjectSetting(db, project.id, 'projectAgent', { enabled: true, events });
  }

  /** A chat that the user started in the project. */
  function userSession(name = 'user-chat', options: TestSessionOptions = {}): TestSession {
    insertLaunchedChat(db, {
      chatId: name,
      hostId: options.host?.hostId ?? null,
      projectId: project.id,
      title: 'My work',
    });
    const created = session(`${name}-connection`, { chatId: name, ...options });
    created.startAgent();
    return created;
  }

  function child(parentChatId: string): TestSession {
    insertLaunchedChat(db, {
      chatId: 'child',
      hostId: null,
      parentChatId,
      projectId: project.id,
      title: 'Worker',
    });
    const created = session('child-connection', { chatId: 'child' });
    created.startAgent();
    return created;
  }

  const rows = () =>
    db
      .query<{ conversation_id: string; event_key: string; delivered_at: string | null }, []>(
        'SELECT conversation_id, event_key, delivered_at FROM agent_event_delivery ORDER BY rowid'
      )
      .all();
  const reports = (conversation: AgentConversationRow) =>
    listAgentMessages(db, conversation.agent_id, conversation.id).filter((message) =>
      message.content.startsWith('[Automatic notice')
    );
  const overseerMain = () => service.getOrCreateMain(OVERSEER);
  const projectMain = () => service.getOrCreateMain({ role: 'project', projectUuid: project.uuid });
  /** Each text that reached an agent process. */
  const agentTexts = (): string[] =>
    launches.flatMap(({ prompt, agent }) => [
      prompt,
      ...agent.inputs.map((input) => input.content),
    ]);
  const agentReports = () => agentTexts().filter((text) => text.startsWith('[Automatic notice'));

  /** Start the process of a conversation, and end its turn. */
  async function runTurn(conversation: AgentConversationRow, text: string): Promise<TestSession> {
    const count = launches.length;
    await service.sendMessage(conversation.id, text);
    const { agent } = launches[count];
    agent.endTurn('ok');
    return agent;
  }

  test('AS-1: a waiting user session goes one time to the sleeping overseer', async () => {
    const user = userSession();
    user.prompt('p1', 'Run the command?');
    await waitUntil(() => launches.length === 1);
    // A replay after a new connection is the same transition.
    user.disconnect();
    user.connect();
    await settle();

    expect(agentReports()).toHaveLength(1);
    expect(launches[0].prompt).toContain('about a session that the user started');
    expect(launches[0].prompt).toContain('The user answers it in the web interface.');
    expect(launches[0].prompt).toContain('Run the command?');
    expect(user.receivedTypes()).not.toContain('prompt_response');
    expect(rows()).toHaveLength(1);
    expect(rows()[0].delivered_at).not.toBeNull();
    const [report] = reports(overseerMain());
    expect(report.source).toBe('event');
    expect(JSON.parse(report.attribution!)).toEqual({
      kind: 'needs_input',
      sessionHref: '/projects/all/sessions/user-chat-connection',
      work: null,
    });
  });

  test('the end of a user session gives its result, one time', async () => {
    const user = userSession();
    user.endTurn('It did not work', false);
    user.disconnect();
    await waitUntil(() => launches.length === 1);
    user.connect();
    user.disconnect();
    await settle();

    expect(agentReports()).toHaveLength(1);
    expect(launches[0].prompt).toContain('Event: The session failed.');
    expect(launches[0].prompt).toContain('It did not work');
  });

  test('a user session goes to the enabled project agent', async () => {
    enableProjectAgent();
    userSession().prompt('p1', 'Continue?');
    await waitUntil(() => agentReports().length === 1);

    expect(reports(projectMain())).toHaveLength(1);
    expect(reports(overseerMain())).toEqual([]);
  });

  test('a project agent that does not get session events leaves them to nobody', async () => {
    enableProjectAgent({ sessions: false });
    const user = userSession();
    user.prompt('p1', 'Continue?');
    user.disconnect();
    await settle();

    expect(rows()).toEqual([]);
    expect(launches).toEqual([]);
  });

  test('a disconnect while the runner is offline is not an end', async () => {
    const user = userSession('remote-chat', { host: { hostId: 'laptop', hostName: 'Laptop' } });
    user.disconnect();
    await settle();
    expect(rows()).toEqual([]);

    user.connect();
    onlineHosts.add('laptop');
    user.disconnect();
    await waitUntil(() => agentReports().length === 1);
  });

  test('a failed send keeps the report until the conversation works again', async () => {
    const main = overseerMain();
    spawnError = 'No binary';
    userSession().prompt('p1', 'Continue?');
    await waitUntil(() => getAgentConversation(db, main.id)!.last_error !== null);
    // Several retries, which must not add failures.
    await settle();
    await settle();

    expect(rows()[0].delivered_at).toBeNull();
    const failures = listAgentMessages(db, main.agent_id, main.id).filter((message) =>
      message.content.startsWith('The agent did not start')
    );
    expect(failures).toHaveLength(1);

    spawnError = null;
    await service.sendMessage(main.id, 'try again');
    await waitUntil(() => rows()[0].delivered_at !== null);
    await settle();
    expect(agentReports()).toHaveLength(1);
  });

  test('a disabled owner keeps the report until the user enables it again', async () => {
    enableProjectAgent();
    const main = projectMain();
    const agent = await runTurn(main, 'start');
    const worker = child(launches[0].chatId);
    setProjectSetting(db, project.id, 'projectAgent', { enabled: false });
    worker.prompt('p1', 'Continue?');
    await waitUntil(() => manager.getStoredSession(agent.connectionId)?.status !== 'active');
    await settle();
    expect(rows()).toHaveLength(1);
    expect(rows()[0].delivered_at).toBeNull();

    enableProjectAgent();
    await waitUntil(() => agentReports().length === 1);
    await settle();
    expect(agentReports()).toHaveLength(1);
    expect(reports(main)).toHaveLength(1);
  });

  test('AS-3: a new server delivers a report that waited for the process', async () => {
    const main = overseerMain();
    agentsStart = false;
    await service.sendMessage(main.id, 'start');
    const { agent } = launches[0];
    userSession('user-chat').prompt('p1', 'Continue?');
    await settle();
    expect(rows()[0].delivered_at).toBeNull();

    stopServer();
    startServer();
    agent.connect(manager);
    await settle();
    expect(agentReports()).toEqual([]);
    agent.startAgent();
    await waitUntil(() => agent.inputs.length === 1);
    await settle();

    expect(agent.inputs[0].content).toContain('Continue?');
    expect(reports(main)).toHaveLength(1);
    expect(launches).toHaveLength(1);

    stopServer();
    startServer();
    await settle();
    expect(agentReports()).toHaveLength(1);
  });

  test('the sessions of agent conversations give no events', async () => {
    enableProjectAgent();
    for (const main of [overseerMain(), projectMain()]) await runTurn(main, 'start');
    await runTurn(service.createTask(OVERSEER), 'a task');
    for (const { agent } of launches) {
      agent.prompt('p1', 'Allow?');
      agent.disconnect();
    }
    await settle();

    expect(rows()).toEqual([]);
  });

  test('AS-2 and AS-4: a task child reports to its task, and only as a child', async () => {
    const task = service.createTask(OVERSEER);
    const agent = await runTurn(task, 'start a session');
    const worker = child(launches[0].chatId);
    await runTurn(overseerMain(), 'something else');

    worker.prompt('p1', 'Continue?');
    await waitUntil(() => reports(task).length === 1);
    worker.answerPrompt('p1');
    worker.endTurn('It failed', false);
    await waitUntil(() => reports(task).length === 2);
    worker.disconnect();
    await waitUntil(() => reports(task).length === 3);
    await settle();

    expect(rows().map((row) => row.event_key)).toEqual([
      'child:child:prompt:p1',
      expect.stringMatching(/^child:child:turn:\d+$/),
      expect.stringMatching(/^child:child:end:/),
    ]);
    expect(agent.inputs).toHaveLength(3);
    expect(agent.inputs[1].content).toContain('did not complete successfully');
    expect(reports(overseerMain())).toEqual([]);
  });

  test('tim refuses to start work in a turn that it started for an event', async () => {
    const agent = await runTurn(overseerMain(), 'hello');
    userSession().prompt('p1', 'Continue?');
    await waitUntil(() => agent.inputs.length === 1);

    for (const [tool, input] of [
      ['StartTimSession', { prompt: 'x' }],
      ['StartTimSessions', { sessions: [{ prompt: 'x' }] }],
      ['StartTimPlanAction', { plans: [crypto.randomUUID()], action: 'generate' }],
      ['StartTimPrAction', { prUrl: 'https://github.com/acme/app/pull/1', action: 'pr-fix' }],
      ['DelegateToTimAgent', { projectUuid: project.uuid, request: 'x' }],
    ] as const) {
      expect(await agent.request(tool, input)).toEqual({ ok: false, text: EVENT_TURN_REFUSAL });
    }
    expect((await agent.request('ListTimSessions')).ok).toBe(true);

    agent.endTurn('I told the user.');
    await service.sendMessage(overseerMain().id, 'Do it');
    const permitted = await agent.request('DelegateToTimAgent', {
      projectUuid: project.uuid,
      request: 'x',
    });
    expect(permitted.text).not.toBe(EVENT_TURN_REFUSAL);
  });

  describe('tracked actions', () => {
    function launch(hostId: string | null = null, requestId: string = crypto.randomUUID()) {
      const origin = service.createTask(OVERSEER);
      insertAgentLaunch(db, {
        request_id: requestId,
        conversation_id: origin.id,
        chat_id: 'origin-chat',
        project_id: project.id,
        plan_uuid: crypto.randomUUID(),
        pr_number: null,
        pr_url: null,
        action: 'generate',
        caller_request_id: null,
        host_id: hostId,
        state: 'running',
      });
      return { origin, requestId };
    }

    test('reports a prompt and a failure to the conversation that started it', async () => {
      const { origin, requestId } = launch();
      const run = session('run-connection', { command: 'generate', launchRequestId: requestId });
      run.startAgent();
      run.prompt('p1', 'Continue?');
      await waitUntil(() => reports(origin).length === 1);
      run.answerPrompt('p1');
      run.endTurn('The generation broke', false);
      run.disconnect();
      await waitUntil(() => reports(origin).length === 2);
      await settle();

      expect(rows().map((row) => row.event_key)).toEqual([
        `launch:${requestId}:prompt:p1`,
        `launch:${requestId}:failed`,
      ]);
      expect(reports(origin)[1].content).toContain('Event: The action failed.');
      expect(reports(origin)[1].content).toContain('The generation broke');
    });

    test('reports a queued managed launch that failed', async () => {
      const { origin, requestId } = launch();
      enqueueManagedLaunch(db, {
        requestId,
        provider: 'sprites',
        projectId: project.id,
        target: { kind: 'project_chat' },
        request: {},
      });
      refuseManagedLaunch(db, requestId, 'No capacity');
      manager.emitManagedUpdated();
      await waitUntil(() => reports(origin).length === 1);
      delivery.launchNotStarted(requestId);
      await settle();

      expect(reports(origin)).toHaveLength(1);
      expect(reports(origin)[0].content).toContain('Error: No capacity');
      expect(rows()).toHaveLength(1);
    });

    test('reports nothing while the host is offline', async () => {
      const { requestId } = launch('laptop');
      db.run('UPDATE agent_launch SET session_id = ? WHERE request_id = ?', [
        'laptop:run',
        requestId,
      ]);
      await settle();
      expect(rows()).toEqual([]);

      onlineHosts.add('laptop');
      await waitUntil(() => rows().length === 1);
      expect(rows()[0].event_key).toBe(`launch:${requestId}:finished`);
    });
  });

  test('a queued launch of the user that failed goes to the project agent', async () => {
    enableProjectAgent();
    const requestId = crypto.randomUUID();
    enqueueManagedLaunch(db, {
      requestId,
      provider: 'sprites',
      projectId: project.id,
      target: { kind: 'project_chat' },
      request: {},
    });
    refuseManagedLaunch(db, requestId, 'No capacity');
    delivery.launchNotStarted(requestId);
    await waitUntil(() => agentReports().length === 1);

    expect(reports(projectMain())[0].content).toContain('No capacity');
    expect(listProjectAgentIdentities(db).flatMap((a) => listAgentConversations(db, a.id))).toEqual(
      [expect.objectContaining({ kind: 'main' })]
    );
  });
});
