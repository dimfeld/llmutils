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
import { resolveAgentEvents } from '$tim/agent_events.js';
import { markAgentConversationRead, setOverseerEventSettings } from '$tim/db/agent_conversation.js';
import { insertAgentLaunch } from '$tim/db/agent_launch.js';
import { syncBoardflowInboxItems } from '$tim/db/boardflow_inbox.js';
import { completeCorrectRun, startCorrectRun } from '$tim/db/correct.js';
import { listRecentInboxItems } from '$tim/db/inbox_item.js';
import { markJobFinished, recordJobStart } from '$tim/db/job.js';
import { recordProjectEvent } from '$tim/db/project_event.js';
import { enrollPrShepherd } from '$tim/db/pr_shepherd.js';
import { upsertPrStatus, type UpsertPrStatusInput } from '$tim/db/pr_status.js';
import {
  completeScheduledTaskRun,
  createScheduledTask,
  failScheduledTaskRun,
  startScheduledTaskRun,
} from '$tim/db/scheduled_task.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import { constructGitHubRepositoryId } from '$common/github/pull_requests.js';
import type { InboxSignal } from '$common/github/webhook_event_handlers.js';
import { insertLaunchedChat } from '$tim/db/launched_chat.js';
import { enqueueManagedLaunch, refuseManagedLaunch } from '$tim/db/managed_machine.js';
import { runMigrations } from '$tim/db/migrations.js';
import { nonSyncedUpsertPlan } from '$tim/db/plan.js';
import { getOrCreateProject, type Project } from '$tim/db/project.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import type { SpawnDetachedTimProcessOptions } from '$tim/launch/spawn_process.js';

import { waitUntil } from '../test-utils/runner_connection.js';
import { TestSession, type TestSessionOptions } from '../test-utils/test_session.js';
import { EVENT_TURN_REFUSAL } from './agent_action_policy.js';
import { AgentConversationService } from './agent_conversations.js';
import { AgentEventDelivery } from './agent_event_delivery.js';
import { getAgentUnreadState } from './agent_unread.js';
import { ChildSessionNotices } from './child_session_notices.js';
import { processInboxSignals } from './inbox_producer.js';
import { updatePrShepherdNotifications } from './pr_shepherd.js';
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
  // Recent, because the inbox producer removes old items.
  const AT = new Date(Date.now() - 60 * 60 * 1000).toISOString();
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
    project = getOrCreateProject(db, constructGitHubRepositoryId('acme', 'app'), {
      origin: 'created',
    });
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

  /** The process of the project agent, with one Boardflow question in its conversation. */
  async function projectAgentWithQuestion() {
    enableProjectAgent();
    const agent = await runTurn(projectMain(), 'start');
    syncBoardflowInboxItems(
      db,
      project.id,
      [
        {
          id: 'q1',
          reason: 'mention',
          excerpt: 'Which option?',
          url: 'https://board.example/t/1',
          created_at: AT,
          read_at: null,
          project: null,
          thread: { id: 't1', title: 'A thread', url: 'https://board.example/t/1' },
          event: {
            type: 'message.created',
            message_id: 'm1',
            payload: {},
            actor: { label: 'Sam', display_name: 'Sam' },
          },
        } as never,
      ],
      { complete: true }
    );
    await waitUntil(() => agent.inputs.length === 1);
    expect(agent.inputs[0].content).toContain('Event ID: boardflow:q1');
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

  test('a turn for an event can use only the PR action and delegation', async () => {
    const agent = await runTurn(overseerMain(), 'hello');
    userSession().prompt('p1', 'Continue?');
    await waitUntil(() => agent.inputs.length === 1);

    for (const [tool, input] of [
      ['StartTimSession', { prompt: 'x' }],
      ['StartTimSessions', { sessions: [{ prompt: 'x' }] }],
      ['StartTimPlanAction', { plans: [crypto.randomUUID()], action: 'generate' }],
    ] as const) {
      expect(await agent.request(tool, input)).toEqual({ ok: false, text: EVENT_TURN_REFUSAL });
    }
    expect((await agent.request('ListTimSessions')).ok).toBe(true);
    // A start that fails does not use the one action of the turn.
    const delegate = () =>
      agent.request('DelegateToTimAgent', { projectUuid: project.uuid, request: 'x' });
    for (const result of [await delegate(), await delegate()]) {
      expect(result.text).toContain('The agent of this project is disabled.');
    }

    agent.endTurn('I told the user.');
    await service.sendMessage(overseerMain().id, 'Do it');
    const permitted = await agent.request('DelegateToTimAgent', {
      projectUuid: project.uuid,
      request: 'x',
    });
    expect(permitted.text).not.toBe(EVENT_TURN_REFUSAL);
  });

  describe('help requests', () => {
    const answers = (target: TestSession) =>
      target.received.flatMap((message) => (message.type === 'prompt_response' ? [message] : []));

    /** A `tim agent` run that the user started. It has no record, as each such run. */
    function planRun(): TestSession {
      const run = session('run-connection', { command: 'agent' });
      run.startAgent();
      return run;
    }

    test('the project agent answers a stuck session, also without the category', async () => {
      enableProjectAgent({ sessions: false });
      const user = userSession();
      user.prompt('p1', 'Run the command?');
      user.requestHelp('h1', 'Array or map?');
      await waitUntil(() => launches.length === 1);
      const { agent, prompt } = launches[0];
      expect(prompt).toContain('Help request ID: h1');
      expect(prompt).toContain('Array or map?');
      // The selection still applies to the other prompt.
      expect(rows()).toHaveLength(1);
      expect(rows()[0].conversation_id).toBe(projectMain().id);

      const args = { requestId: 'h1', answer: 'Use an array.' };
      expect((await agent.request('AnswerTimHelpRequest', args)).ok).toBe(true);
      const [answer] = answers(user);
      expect(answer.requestId).toBe('h1');
      expect(answer.value).toMatch(
        /^\[Answer from the tim agent of project .*\n\nUse an array\.$/s
      );

      expect((await agent.request('AnswerTimHelpRequest', args)).ok).toBe(false);
      expect(answers(user)).toHaveLength(1);
    });

    test('an agent cannot answer another prompt or a request of a different agent', async () => {
      const run = planRun();
      enableProjectAgent();
      const agent = await runTurn(projectMain(), 'start');
      const user = userSession();
      user.prompt('p1', 'Run the command?');
      // The run has no project, so the request goes to the overseer.
      run.requestHelp('h1', 'Which one?');
      await waitUntil(() => rows().length === 2 && launches.length === 2);

      for (const requestId of ['p1', 'h1', 'unknown']) {
        const result = await agent.request('AnswerTimHelpRequest', { requestId, answer: 'yes' });
        expect(result.ok).toBe(false);
      }
      expect([...answers(user), ...answers(run)]).toEqual([]);

      const overseer = launches[1].agent;
      const permission = { requestId: 'p1', answer: 'yes' };
      expect((await overseer.request('AnswerTimHelpRequest', permission)).ok).toBe(false);
      const help = { requestId: 'h1', answer: 'The first.' };
      expect((await overseer.request('AnswerTimHelpRequest', help)).ok).toBe(true);
      expect(answers(run)).toHaveLength(1);
    });

    test('a request that the user answered accepts no answer of the agent', async () => {
      enableProjectAgent();
      const user = userSession();
      user.requestHelp('h1', 'Array or map?');
      await waitUntil(() => launches.length === 1);
      user.answerPrompt('h1');

      const args = { requestId: 'h1', answer: 'Use an array.' };
      expect((await launches[0].agent.request('AnswerTimHelpRequest', args)).ok).toBe(false);
      expect(answers(user)).toEqual([]);
    });

    test('a child chat asks the conversation that started it', async () => {
      const parent = await runTurn(overseerMain(), 'start');
      const worker = child(launches[0].chatId);
      worker.requestHelp('h1', 'Array or map?');
      await waitUntil(() => parent.inputs.length === 1);
      expect(parent.inputs[0].content).toContain('Help request ID: h1');

      const args = { requestId: 'h1', answer: 'Use an array.' };
      expect((await parent.request('AnswerTimHelpRequest', args)).ok).toBe(true);
      expect(answers(worker)).toHaveLength(1);
    });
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

  describe('plan actions', () => {
    function plan(planId: number, title: string): string {
      const uuid = crypto.randomUUID();
      nonSyncedUpsertPlan(db, project.id, { uuid, planId, title });
      return uuid;
    }

    function planSession(
      name: string,
      planUuid: string,
      options: TestSessionOptions = {}
    ): TestSession {
      const run = session(`${name}-connection`, {
        command: 'agent',
        planUuid,
        repositoryId: project.repository_id,
        ...options,
      });
      run.startAgent();
      return run;
    }

    const planKeys = (): string[] => rows().map((row) => row.event_key);
    const texts = (): string[] => reports(projectMain()).map((message) => message.content);

    test('reports the start and the end of two concurrent actions one time', async () => {
      enableProjectAgent({ sessions: false });
      const first = planSession('first', plan(1, 'First'));
      const second = planSession('second', plan(2, 'Second'), { command: 'generate' });
      await waitUntil(() => texts().length === 2);
      second.endTurn('broke', false);
      second.disconnect();
      first.disconnect();
      await waitUntil(() => texts().length === 4);
      first.connect();
      first.disconnect();
      await settle();

      expect(planKeys().sort()).toEqual([
        'plan-action:server:first-connection:end',
        'plan-action:server:first-connection:start',
        'plan-action:server:second-connection:end',
        'plan-action:server:second-connection:start',
      ]);
      const find = (id: string, event: string) =>
        texts().find((text) => text.includes(`Session ID: ${id}`) && text.includes(event));
      expect(find('first-connection', 'started')).toContain('Action: agent\nPlan: #1 First');
      expect(find('first-connection', 'finished')).toContain('Plan: #1 First');
      expect(find('second-connection', 'started')).toContain('Action: generate\nPlan: #2 Second');
      expect(find('second-connection', 'failed')).toContain('Plan: #2 Second');
      // A notice cannot start more work.
      expect(getAgentConversation(db, projectMain().id)!.event_turn).toBe(2);
    });

    test('a new server does not repeat the start notice', async () => {
      enableProjectAgent();
      const run = planSession('run', plan(1, 'First'));
      await waitUntil(() => texts().length === 1);
      stopServer([run]);
      startServer();
      run.connect(manager);
      await settle();

      expect(planKeys()).toEqual(['plan-action:server:run-connection:start']);
    });

    test('the end report of a session of the user is also the end notice', async () => {
      enableProjectAgent();
      // The turns of `agent` give no result, so use a command that does.
      const run = planSession('run', plan(1, 'First'), { command: 'generate' });
      run.endTurn('All done');
      run.disconnect();
      await waitUntil(() => texts().length === 2);
      await settle();

      expect(planKeys()).toEqual([
        'plan-action:server:run-connection:start',
        'session:server:run-connection:end',
      ]);
      expect(texts()[1]).toContain('Action: generate\nPlan: #1 First');
      expect(texts()[1]).toContain('All done');
    });

    test('a failed job makes the action failed', async () => {
      enableProjectAgent({ sessions: false });
      const uuid = plan(1, 'First');
      const run = planSession('run', uuid);
      await waitUntil(() => texts().length === 1);
      const jobId = recordJobStart(db, { projectId: project.id, jobType: 'agent', planUuid: uuid });
      markJobFinished(db, jobId, 'failed');
      run.disconnect();
      await waitUntil(() => texts().length === 2);

      expect(texts()[1]).toContain('Event: The plan action failed.');
    });

    test.each([
      ['the project agent', true],
      ['another conversation', false],
    ])('the final report of a launch of %s', async (_name, isMain) => {
      enableProjectAgent();
      const planUuid = plan(1, 'First');
      const origin = isMain ? projectMain() : service.createTask(OVERSEER);
      const requestId = crypto.randomUUID();
      insertAgentLaunch(db, {
        request_id: requestId,
        conversation_id: origin.id,
        chat_id: 'origin-chat',
        project_id: project.id,
        plan_uuid: planUuid,
        pr_number: null,
        pr_url: null,
        action: 'agent',
        caller_request_id: null,
        host_id: null,
        state: 'running',
      });
      const run = planSession('run', planUuid, { launchRequestId: requestId });
      await waitUntil(() => rows().length === 1);
      run.disconnect();
      await waitUntil(() => rows().length === (isMain ? 2 : 3));
      await settle();

      expect(planKeys()).toEqual([
        'plan-action:server:run-connection:start',
        `launch:${requestId}:finished`,
        ...(isMain ? [] : ['plan-action:server:run-connection:end']),
      ]);
    });

    function setStatus(uuid: string, status: 'pending' | 'in_progress' | 'done'): void {
      nonSyncedUpsertPlan(db, project.id, { uuid, planId: 1, title: 'First', status });
      delivery.schedule();
    }

    test('reports each change of a plan to in_progress, also without a session', async () => {
      const uuid = plan(1, 'First');
      // Without an enabled agent, the change is not reported later.
      setStatus(uuid, 'in_progress');
      await settle();
      enableProjectAgent();
      setStatus(uuid, 'in_progress');
      await settle();
      expect(rows()).toEqual([]);

      setStatus(uuid, 'pending');
      setStatus(uuid, 'in_progress');
      await waitUntil(() => texts().length === 1);
      setStatus(uuid, 'done');
      setStatus(uuid, 'in_progress');
      await waitUntil(() => texts().length === 2);

      expect(texts()[0]).toContain('Event: The plan changed to in_progress.\nPlan: #1 First');
      expect(texts()[0]).not.toContain('Session ID');
      expect(getAgentConversation(db, projectMain().id)!.event_turn).toBe(2);
    });

    test('a plan change after the start notice of its session is not reported again', async () => {
      enableProjectAgent();
      const uuid = plan(1, 'First');
      planSession('run', uuid);
      await waitUntil(() => texts().length === 1);
      setStatus(uuid, 'in_progress');
      await settle();

      expect(planKeys()).toEqual(['plan-action:server:run-connection:start']);
    });

    test('a plan change names a session that runs it', async () => {
      const uuid = plan(1, 'First');
      planSession('run', uuid);
      enableProjectAgent();
      setStatus(uuid, 'in_progress');
      await waitUntil(() => texts().length === 1);

      expect(texts()[0]).toContain('Action: agent\nSession ID: run-connection');
    });

    test('chats and disabled agents get no notices', async () => {
      const planUuid = plan(1, 'First');
      const disabled = planSession('disabled', planUuid);
      await settle();
      expect(rows()).toEqual([]);
      disabled.disconnect();
      await waitUntil(() => rows().length === 1);
      // The usual report of the session of the user to the overseer.
      expect(planKeys()).toEqual(['session:server:disabled-connection:end']);
      expect(reports(overseerMain())[0]?.content ?? '').not.toContain('Plan: #1');

      enableProjectAgent();
      planSession('chat', planUuid, { command: 'chat' });
      await settle();
      expect(planKeys()).toHaveLength(1);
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

  describe('project events', () => {
    const PR_URL = 'https://github.com/acme/app/pull/7';
    function savePr(overrides: Partial<UpsertPrStatusInput> = {}): number {
      return upsertPrStatus(db, {
        prUrl: PR_URL,
        owner: 'acme',
        repo: 'app',
        prNumber: 7,
        author: 'me',
        title: 'Add it',
        state: 'open',
        draft: false,
        mergeable: 'MERGEABLE',
        headSha: 'sha-1',
        reviewDecision: 'APPROVED',
        checkRollupState: 'pending',
        lastFetchedAt: AT,
        checks: [],
        reviews: [{ author: 'reviewer', state: 'APPROVED', submittedAt: AT }],
        ...overrides,
      }).status.id;
    }

    function shepherd(overrides: Partial<UpsertPrStatusInput> = {}): void {
      enrollPrShepherd(db, savePr(overrides), 'auto');
    }

    const poll = () => {
      updatePrShepherdNotifications(db);
    };

    function webhook(...signals: Array<Partial<InboxSignal>>) {
      recordWorkspace(db, {
        projectId: project.id,
        workspacePath: tempDir,
        workspaceType: 'primary',
      });
      return processInboxSignals(
        db,
        signals.map(
          (signal) =>
            ({
              kind: 'pr_comment',
              repo: 'acme/app',
              prNumber: 7,
              prUrl: PR_URL,
              prTitle: 'Add it',
              prAuthor: 'me',
              actor: 'reviewer',
              eventAt: AT,
              ...signal,
            }) as InboxSignal
        ),
        { loadConfig: async () => ({}) as never, resolveUsername: async () => 'me' }
      );
    }

    test('one batch for a webhook and a poll of the same changes', async () => {
      shepherd({
        checkRollupState: 'failure',
        reviews: [{ author: 'reviewer', state: 'CHANGES_REQUESTED', submittedAt: AT }],
      });
      await webhook({ summary: 'Please fix' }, { kind: 'ci_failure', actor: 'test' });
      poll();
      await webhook({ summary: 'Please fix' });
      poll();
      await waitUntil(() => agentReports().length === 1);
      await settle();

      expect(rows()).toHaveLength(1);
      const [report] = reports(overseerMain());
      expect(report.content).toContain(`Link: ${PR_URL}`);
      expect(report.content.match(/^Status: /gm)).toHaveLength(2);
      expect(report.content).toContain('Status: Changes requested by reviewer: Please fix');
      expect(report.content).toContain('Status: CI failed');
      expect(JSON.parse(report.attribution!)).toEqual({
        kind: 'update',
        sessionHref: null,
        work: { href: `/projects/${project.id}/prs/7`, label: 'Open PR' },
      });
      // The delivery does not handle the item.
      expect(listRecentInboxItems(db, { projectId: project.id })).toHaveLength(2);
    });

    test('AS-1 and AS-3: readiness goes one time to the main conversation', async () => {
      enableProjectAgent();
      const task = service.createTask({ role: 'project', projectUuid: project.uuid });
      await runTurn(task, 'a task');
      shepherd();
      poll();
      expect(rows()).toEqual([]);

      savePr({ checkRollupState: 'success' });
      poll();
      poll();
      await waitUntil(() => reports(projectMain()).length === 1);
      await settle();

      expect(reports(projectMain())).toHaveLength(1);
      expect(reports(projectMain())[0].content).toContain('Approved, checks pass');
      expect(reports(task)).toEqual([]);
      expect(reports(overseerMain())).toEqual([]);
    });

    test('AS-2: each failure after a recovery is reported, a disabled category is not', async () => {
      enableProjectAgent({ prReviewFeedback: false });
      shepherd();
      await webhook({ summary: 'A comment' });
      const failures = () =>
        reports(projectMain()).filter((report) => report.content.includes('Status: CI failed'));
      for (const [state, count] of [
        ['failure', 1],
        ['pending', 1],
        ['failure', 1],
        ['success', 2],
        ['failure', 3],
      ] as const) {
        savePr({ checkRollupState: state, reviewDecision: null, reviews: [] });
        poll();
        await settle();
        await waitUntil(() => reports(projectMain()).length >= count);
      }

      expect(failures()).toHaveLength(2);
      expect(reports(projectMain()).some((report) => report.content.includes('A comment'))).toBe(
        false
      );
      expect(reports(overseerMain())).toEqual([]);
      expect(listRecentInboxItems(db, { projectId: project.id })).toHaveLength(1);
    });

    test('a replay of a failure after the recovery is not a new failure', async () => {
      const failure = { kind: 'ci_failure', actor: 'test' } as const;
      const failures = () =>
        reports(overseerMain()).flatMap((r) => r.content.match(/^Status: CI failed/gm) ?? []);
      shepherd();
      await webhook(failure);
      await waitUntil(() => failures().length === 1);
      savePr({ checkRollupState: 'success' });
      poll();
      await settle();

      await webhook(failure);
      await settle();
      expect(failures()).toHaveLength(1);

      await webhook({ ...failure, eventAt: new Date(Date.now() + 1000).toISOString() });
      await waitUntil(() => failures().length === 2);
    });

    test('a later comment on the same inbox item is a new report', async () => {
      savePr();
      await webhook({ summary: 'First' });
      await waitUntil(() => agentReports().length === 1);
      await webhook({ summary: 'Second', eventAt: new Date().toISOString() });
      await waitUntil(() => reports(overseerMain()).length === 2);

      expect(listRecentInboxItems(db, { projectId: project.id })).toHaveLength(1);
    });

    test('an event without a project follows the overseer selection', async () => {
      enableProjectAgent();
      setOverseerEventSettings(db, resolveAgentEvents({ prCiStatus: false }));
      const url = 'https://github.com/other/repo/pull/1';
      enrollPrShepherd(
        db,
        savePr({
          prUrl: url,
          owner: 'other',
          repo: 'repo',
          prNumber: 1,
          checkRollupState: 'failure',
          mergeable: 'CONFLICTING',
        }),
        'auto'
      );
      poll();
      await waitUntil(() => agentReports().length === 1);
      await settle();

      expect(reports(overseerMain())).toHaveLength(1);
      expect(reports(overseerMain())[0].content).toContain('merge conflicts');
      expect(reports(overseerMain())[0].content).not.toContain('CI failed');
    });

    test('each scheduled run is reported, with its proposals', async () => {
      const task = createScheduledTask(db, project.id, {
        name: 'Daily check',
        cron: '0 9 * * *',
        timezone: 'UTC',
        prompt: 'Check',
        outputSchema: { type: 'object' },
        proposalTypes: ['chat'],
        notifyWhenEmpty: true,
        resultCommand: null,
        resultCommandMode: 'manual',
        executor: 'claude-code',
        model: null,
        enabled: true,
        nextRunAt: null,
      });
      const start = () => {
        const started = startScheduledTaskRun(db, { scheduledTaskId: task.id, reason: 'manual' });
        if (started.status !== 'started') throw new Error('A run is active');
        return started.run;
      };
      for (let index = 0; index < 2; index++) {
        const run = start();
        failScheduledTaskRun(db, run.id, {
          error: 'Same error',
          inboxItem: { title: 'Daily check did not complete', summary: 'Same error' },
        });
      }
      const run = start();
      completeScheduledTaskRun(db, run.id, {
        summary: 'Done',
        nothingToReport: false,
        data: null,
        proposals: [{ type: 'chat', payload: {} as never }],
        inboxItem: { title: 'Daily check: 1 proposal', summary: 'Done' },
      });
      await waitUntil(() => reports(overseerMain()).length === 3);
      await settle();

      const contents = reports(overseerMain()).map((report) => report.content);
      expect(contents).toHaveLength(3);
      expect(contents[2]).toContain(`/projects/${project.id}/scheduled/runs/${run.id}`);
      expect(contents[2]).toContain('1 proposal waits for a decision');
      expect(contents[2]).toContain('Daily check: 1 proposal: Done');
    });

    test('Boardflow items and correct reports are reported one time', async () => {
      const item = (id: string) =>
        ({
          id,
          reason: 'mention',
          excerpt: `Question ${id}`,
          url: 'https://board.example/t/1',
          created_at: AT,
          read_at: null,
          project: null,
          thread: { id: 't1', title: 'A thread', url: 'https://board.example/t/1' },
          event: {
            type: 'message.created',
            message_id: `m-${id}`,
            payload: {},
            actor: { label: 'Sam', display_name: 'Sam' },
          },
        }) as never;
      syncBoardflowInboxItems(db, project.id, [item('1')], { complete: true });
      await waitUntil(() => reports(overseerMain()).length === 1);
      syncBoardflowInboxItems(db, project.id, [item('1')], { complete: true });
      syncBoardflowInboxItems(db, project.id, [item('1'), item('2')], { complete: true });
      await waitUntil(() => reports(overseerMain()).length === 2);

      const runId = startCorrectRun(db, {
        projectId: project.id,
        reason: 'interval',
        since: new Date(AT),
      } as never)!;
      completeCorrectRun(db, runId, {
        summary: '1 class',
        report: 'report',
        reportData: {},
        classes: [],
        proposalCount: 1,
        inboxItem: { kind: 'correct_report', projectId: project.id, prTitle: 'Mistakes' },
      });
      await waitUntil(() => reports(overseerMain()).length === 3);
      await settle();

      const contents = reports(overseerMain()).map((report) => report.content);
      expect(contents).toHaveLength(3);
      expect(contents[0]).toContain('mention by Sam: Question 1');
      expect(contents[0]).toContain('Link: https://board.example/t/1');
      expect(contents[1]).toContain('Question 2');
      expect(contents[2]).toContain('1 new proposal waits for a decision');
    });

    test('AS-4: an escalated event goes to the overseer one time, also when suppressed', async () => {
      setOverseerEventSettings(db, resolveAgentEvents({ boardflow: false }));
      const agent = await projectAgentWithQuestion();

      // The turn started from an event, and escalation starts no work.
      const first = await agent.request('EscalateTimEvent', {
        eventId: 'boardflow:q1',
        reason: 'The user must choose.',
      });
      const second = await agent.request('EscalateTimEvent', { eventId: 'boardflow:q1' });
      await waitUntil(() => reports(overseerMain()).length === 1);
      await settle();

      expect(first).toEqual({ ok: true, text: expect.stringContaining('Escalated.') });
      expect(second).toEqual({ ok: true, text: expect.stringContaining('escalated already') });
      expect(reports(overseerMain())).toHaveLength(1);
      const [{ content }] = reports(overseerMain());
      expect(content).toContain('Link: https://board.example/t/1');
      expect(content).toContain('Which option?');
      expect(content).toContain('The user must choose.');
      expect(db.query('SELECT acknowledged_at FROM boardflow_inbox_item').get()).toEqual({
        acknowledged_at: null,
      });
    });

    test('a project agent can escalate only an event that it got', async () => {
      const agent = await projectAgentWithQuestion();
      recordProjectEvent(db, {
        eventKey: 'other',
        projectId: null,
        category: 'boardflow',
        objectKey: 'other',
        subject: 'Other',
        status: 'Other',
        link: 'https://board.example/t/2',
        workHref: 'https://board.example/t/2',
        workLabel: 'Open',
      });
      await waitUntil(() => reports(overseerMain()).length === 1);

      for (const eventId of ['other', 'events:other', 'unknown']) {
        expect((await agent.request('EscalateTimEvent', { eventId })).ok).toBe(false);
      }
    });

    test('a failed send of an escalated event is tried again', async () => {
      const agent = await projectAgentWithQuestion();
      spawnError = 'No binary';
      await agent.request('EscalateTimEvent', { eventId: 'boardflow:q1' });
      const main = overseerMain();
      await waitUntil(() => getAgentConversation(db, main.id)!.last_error !== null);
      const escalated = () => rows().find((row) => row.event_key === 'boardflow:q1:escalated')!;
      expect(escalated().delivered_at).toBeNull();

      spawnError = null;
      await service.sendMessage(main.id, 'try again');
      await waitUntil(() => escalated().delivered_at !== null);
      await settle();
      expect(agentReports().filter((text) => text.includes('escalated an event'))).toHaveLength(1);
    });
  });

  describe('unread reports', () => {
    const unread = () => getAgentUnreadState(db).reports;

    function ask(id: string): void {
      recordProjectEvent(db, {
        eventKey: id,
        projectId: project.id,
        category: 'boardflow',
        objectKey: id,
        subject: `Thread ${id}`,
        status: 'Which option?',
        link: 'https://board.example/t/1',
        workHref: 'https://board.example/t/1',
        workLabel: 'Open',
      });
      delivery.schedule();
    }

    /** The sleeping overseer got one event, and its turn still runs. */
    async function overseerWithEvent(): Promise<TestSession> {
      ask('q1');
      await waitUntil(() => launches.length === 1);
      return launches[0].agent;
    }

    test('a response about an event is unread after its turn, until the user reads it', async () => {
      const agent = await overseerWithEvent();
      agent.respond('Sam asks which option to use.');
      await settle();
      expect(unread()).toEqual([]);

      agent.endTurn();
      await waitUntil(() => unread().length === 1);
      const [report] = unread();
      expect(report).toMatchObject({
        conversationId: overseerMain().id,
        projectId: null,
        kind: 'main',
        agentName: 'Overseer',
        href: '/overseer',
        preview: 'Sam asks which option to use.',
        trigger: { kind: 'update', sessionHref: null },
      });
      expect(getAgentUnreadState(db).reportingChatIds).toEqual([launches[0].chatId]);
      // A second load, as after a reconnect, has the same report.
      expect(unread()).toEqual([report]);

      expect(markAgentConversationRead(db, report.conversationId, report.seq)).toBe(true);
      expect(markAgentConversationRead(db, report.conversationId, report.seq - 1)).toBe(false);
      expect(unread()).toEqual([]);
    });

    test('a response to the user is not a report', async () => {
      await runTurn(overseerMain(), 'question');
      await settle();

      expect(unread()).toEqual([]);
      expect(getAgentUnreadState(db).reportingChatIds).toEqual([]);
    });

    test('an unread report stays after a server restart and a replay', async () => {
      const agent = await overseerWithEvent();
      agent.endTurn('A report.');
      await waitUntil(() => unread().length === 1);
      const before = unread();

      stopServer();
      startServer();
      agent.connect(manager);
      await settle();

      expect(unread()).toEqual(before);
    });

    test('a task conversation links to itself, and its report needs its event', async () => {
      const main = overseerMain();
      const task = service.createTask(OVERSEER);
      await service.send(task.id, { source: 'event', content: 'A child needs input.' });
      launches[0].agent.endTurn('The worker asks a question.');
      await waitUntil(() => unread().length === 1);

      expect(unread()[0]).toMatchObject({
        conversationId: task.id,
        kind: 'task',
        href: `/overseer?conversation=${task.id}`,
      });
      expect(task.id).not.toBe(main.id);
    });

    test('a waiting session has its link, to match the session notification', async () => {
      const user = userSession();
      user.prompt('p1', 'Continue?');
      await waitUntil(() => launches.length === 1);
      launches[0].agent.endTurn('Your session waits.');
      await waitUntil(() => unread().length === 1);

      expect(unread()[0].trigger).toEqual({
        kind: 'needs_input',
        sessionHref: `/projects/all/sessions/${user.connectionId}`,
      });
    });

    test('an escalated event is unread only for the overseer', async () => {
      const agent = await projectAgentWithQuestion();
      // A comment before the escalation is not a report either.
      agent.respond('I look at the question.');
      await agent.request('EscalateTimEvent', { eventId: 'boardflow:q1' });
      agent.endTurn('I escalated it.');
      await waitUntil(() => reports(overseerMain()).length === 1);
      await waitUntil(() => launches.length === 2);
      launches[1].agent.endTurn('You must choose an option.');
      await waitUntil(() => unread().length > 0);
      await settle();

      expect(unread()).toEqual([
        expect.objectContaining({ projectId: null, preview: 'You must choose an option.' }),
      ]);

      // Reading changes no inbox state.
      markAgentConversationRead(db, unread()[0].conversationId, unread()[0].seq);
      expect(unread()).toEqual([]);
      expect(db.query('SELECT acknowledged_at FROM boardflow_inbox_item').get()).toEqual({
        acknowledged_at: null,
      });
      expect(listRecentInboxItems(db, {}).every((item) => item.read_at === null)).toBe(true);
    });

    test('a project agent report is unread for its project, also after the inbox item is done', async () => {
      const agent = await projectAgentWithQuestion();
      agent.endTurn('Sam asks which option to use.');
      await waitUntil(() => unread().length === 1);
      db.run("UPDATE boardflow_inbox_item SET acknowledged_at = '2026-01-01T00:00:00.000Z'");

      expect(unread()).toEqual([
        expect.objectContaining({
          projectId: project.id,
          href: `/projects/${project.id}/agent`,
          preview: 'Sam asks which option to use.',
        }),
      ]);

      // A disabled agent has no page to read it on.
      setProjectSetting(db, project.id, 'projectAgent', { enabled: false });
      expect(unread()).toEqual([]);
    });
  });
});
