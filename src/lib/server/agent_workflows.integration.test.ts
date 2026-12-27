// Workflows that cross the features of the agents: conversations over a server restart, delegation
// with a launch on a required host, and approval refusals across the roles. The database, the
// filesystem, the services, and the runner hub are real. Only the agent processes and the runner
// are replaced.

import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  getAgentConversation,
  listAgentConversations,
  listAgentMessages,
  listProjectAgentIdentities,
  type AgentConversationRow,
  type AgentProvider,
} from '$tim/db/agent_conversation.js';
import { openDatabase } from '$tim/db/database.js';
import { getPlanByUuid, upsertPlanInTransaction } from '$tim/db/plan.js';
import { recordPrCiState } from '$tim/db/project_event.js';
import { getOrCreateProject, type Project } from '$tim/db/project.js';
import { setProjectHostLocation } from '$tim/db/project_host_location.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import type { ActionLaunchSpec } from '$tim/launch/action_spec.js';
import {
  spawnDetachedTimProcess,
  type SpawnDetachedTimProcessOptions,
} from '$tim/launch/spawn_process.js';
import { HOST_POLICY_SETTING_KEY } from '$tim/projects/host_policy.js';

import { RunnerTestServer, waitUntil } from '../test-utils/runner_connection.js';
import { TestSession } from '../test-utils/test_session.js';
import { AgentConversationService, type AgentOwner } from './agent_conversations.js';
import { AgentEventDelivery } from './agent_event_delivery.js';
import { createPlanDeleteAction } from './agent_plan_tools.js';
import { resetLaunchLockState } from './launch_lock.js';
import { setRemoteLaunchClient, setRunnerHub, setSessionManager } from './session_context.js';
import { SessionToolService } from './session_tools.js';

let db: Database;

vi.mock('./init.js', () => ({ getServerContext: async () => ({ db, config: {} }) }));
vi.mock('$tim/launch/spawn_process.js', () => ({
  spawnDetachedTimProcess: vi.fn(async () => ({ success: true })),
}));

/** The process starts of plan and PR actions on the server machine. */
const localLaunch = vi.mocked(spawnDetachedTimProcess);

const OVERSEER = { role: 'overseer' } as const;

/** One start of the process of an agent conversation. */
interface AgentProcess {
  role: string;
  args: string[];
  prompt: string;
  session: TestSession;
  nativeId: string;
}

describe('agent workflows', () => {
  let tempDir: string;
  let server: RunnerTestServer;
  let service: AgentConversationService;
  let project: Project;
  let processes: AgentProcess[];
  /** The launch requests that the runner got, over all server restarts. */
  let remoteLaunches: ActionLaunchSpec[];
  let hostToken: string;
  let connectionCount: number;
  let stoppers: Array<() => void>;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-workflows-test-')));
    process.env.XDG_CACHE_HOME = path.join(tempDir, 'cache');
    process.env.XDG_DATA_HOME = path.join(tempDir, 'data');
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'config');
    localLaunch.mockClear();
    resetLaunchLockState();
    db = openDatabase(path.join(tempDir, 'tim.db'));
    project = addProject('app');
    enableProjectAgent('codex');
    processes = [];
    remoteLaunches = [];
    hostToken = '';
    connectionCount = 0;
    stoppers = [];
    startServer();
  });

  afterEach(() => {
    stopServer();
    db.close(false);
    fs.rmSync(tempDir, { recursive: true, force: true });
    for (const name of ['XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME']) {
      if (originalEnv[name] === undefined) delete process.env[name];
      else process.env[name] = originalEnv[name];
    }
  });

  function addProject(name: string): Project {
    const added = getOrCreateProject(db, `github.com__acme__${name}`, {
      origin: 'created',
      remoteUrl: `git@github.com:acme/${name}.git`,
    });
    const workspacePath = path.join(tempDir, name);
    fs.mkdirSync(workspacePath);
    recordWorkspace(db, {
      projectId: added.id,
      taskId: name,
      workspacePath,
      workspaceType: 'primary',
    });
    return added;
  }

  function enableProjectAgent(provider: AgentProvider, enabled = true): void {
    setProjectSetting(db, project.id, 'projectAgent', { enabled, provider });
  }

  /** The process of an agent conversation: it echoes its prompt and reports its thread. */
  async function spawnAgent(options: SpawnDetachedTimProcessOptions) {
    const argument = (name: string): string => options.args[options.args.indexOf(name) + 1];
    const chatId = argument('--project-chat-id');
    const resumed = options.args.includes('--resume-thread') ? argument('--resume-thread') : null;
    const nativeId = resumed ?? `thread-${processes.length + 1}`;
    const prompt = options.args.at(-1)!;
    const session = new TestSession(server.manager, `agent-${++connectionCount}`, {
      chatId,
      onReceive: (message, self) => {
        if (message.type === 'end_session') self.disconnect();
      },
    });
    session.structured({ type: 'user_terminal_input', content: prompt });
    session.structured(
      argument('--executor') === 'claude'
        ? { type: 'agent_session_start', executor: 'claude', sessionId: nativeId }
        : { type: 'agent_session_start', executor: 'codex', threadId: nativeId }
    );
    processes.push({
      role: argument('--agent-conversation'),
      args: options.args,
      prompt,
      session,
      nativeId,
    });
    return { success: true as const };
  }

  /** The parts of the web server that hold agent state, on the same database and filesystem. */
  function startServer(): void {
    server = new RunnerTestServer(db, { launchTimeoutMs: 500 });
    const { manager, hub, client } = server;
    setSessionManager(manager);
    setRunnerHub(hub);
    setRemoteLaunchClient(client);
    service = new AgentConversationService({
      db,
      config: {} as never,
      manager,
      hub: null,
      spawn: spawnAgent,
      approvalActions: { delete_plan: createPlanDeleteAction(db, {} as never) },
      pollMs: 5,
      recheckMs: 20,
      readyTimeoutMs: 500,
      stopTimeoutMs: 200,
      startLimitMs: 100,
      reconcileMs: 40,
      requestSettleMs: 30,
    });
    const delivery = new AgentEventDelivery({
      db,
      manager,
      hub,
      conversations: service,
      endDelayMs: 20,
      retryMs: 30,
    });
    const tools = new SessionToolService({
      db,
      hub,
      remoteLaunchClient: client,
      manager,
      agentConversations: service,
    });
    stoppers = [() => tools.stop(), () => delivery.stop(), () => service.stop()];
    service.start();
    delivery.start();
    tools.start();
    service.localDiscoveryComplete();
    delivery.localDiscoveryComplete();
  }

  function stopServer(): void {
    for (const stop of stoppers) stop();
    resetLaunchLockState();
    setRemoteLaunchClient(null);
    setRunnerHub(null);
    setSessionManager(null);
    server.stop();
  }

  /** Restart the web server. The processes in `alive` continue, and connect to the new server. */
  function restartServer(alive: AgentProcess[] = []): void {
    for (const each of processes) each.session.loseServer();
    stopServer();
    startServer();
    for (const each of alive) each.session.connect(server.manager);
  }

  /** Connects a runner that has the project. It confirms each launch request. */
  async function connectRunner(): Promise<void> {
    if (hostToken) server.useHost('laptop', hostToken, 'Laptop');
    else hostToken = server.addHost('laptop', 'Laptop');
    await server.connect('laptop', (message, runner) => {
      if (message.type === 'request_report') {
        runner.send({ type: 'report', projects: [], workspaces: [] });
      }
      if (message.type !== 'launch_request') return;
      remoteLaunches.push(message.launch as ActionLaunchSpec);
      runner.send({ type: 'launch_result', requestId: message.requestId, ok: true });
    });
  }

  const projectOwner = (): AgentOwner => ({ role: 'project', projectUuid: project.uuid });
  const projectProcesses = () => processes.filter((each) => each.role === 'project');
  const projectTasks = (): AgentConversationRow[] =>
    listProjectAgentIdentities(db)
      .flatMap((agent) => listAgentConversations(db, agent.id))
      .filter((conversation) => conversation.kind === 'task');

  function messages(conversation: AgentConversationRow): Array<[string, string]> {
    return listAgentMessages(db, conversation.agent_id, conversation.id).map((message) => [
      message.source,
      message.content,
    ]);
  }

  /** The replies to delegated requests that a conversation has. */
  const replies = (conversation: AgentConversationRow) =>
    messages(conversation).filter(([, content]) => content.startsWith('[Automatic reply'));

  /** Send a message of the user, and return the process that runs the conversation. */
  async function say(conversation: AgentConversationRow, content: string): Promise<AgentProcess> {
    const count = processes.length;
    await service.sendMessage(conversation.id, content);
    if (processes.length > count) return processes[count];
    const chatId = getAgentConversation(db, conversation.id)!.chat_id!;
    return processes.find((each) => each.args.includes(chatId))!;
  }

  function addPlan(): string {
    const uuid = crypto.randomUUID();
    upsertPlanInTransaction(db, project.id, {
      uuid,
      planId: 1,
      title: 'Plan 1',
      status: 'pending',
      simple: true,
    });
    return uuid;
  }

  const failCi = (): boolean =>
    recordPrCiState(
      db,
      {
        projectId: project.id,
        prUrl: 'https://github.com/acme/app/pull/7',
        prNumber: 7,
        repo: 'acme/app',
        title: 'Add it',
      },
      'failing'
    );

  test.each([
    { overseer: 'codex', projectAgent: 'claude' },
    { overseer: 'claude', projectAgent: 'codex' },
  ] as const)(
    'AS-1: conversations continue after a restart (overseer $overseer, project agent $projectAgent)',
    async ({ overseer, projectAgent }) => {
      enableProjectAgent(projectAgent);
      await service.setDefaults(OVERSEER, { provider: overseer, model: null });
      const conversations = [
        // The older conversation of the overseer.
        service.createTask(OVERSEER),
        service.getOrCreateMain(OVERSEER),
        service.getOrCreateMain(projectOwner()),
      ];
      const first: AgentProcess[] = [];
      for (const [index, conversation] of conversations.entries()) {
        first.push(await say(conversation, `question ${index}`));
        first[index].session.endTurn(`answer ${index}`);
      }
      await waitUntil(() =>
        conversations.every((each) => !!getAgentConversation(db, each.id)!.native_id)
      );
      const history = conversations.map(messages);

      // The process of the main conversation survives the restart. The other two ended.
      first[0].session.disconnect();
      first[2].session.disconnect();
      restartServer([first[1]]);
      await Bun.sleep(150);
      expect(processes).toHaveLength(3);
      expect(conversations.map(messages)).toEqual(history);

      // The ongoing conversations first, and then the older one.
      for (const index of [1, 2, 0]) {
        const running = await say(conversations[index], `follow-up ${index}`);
        if (index === 1) {
          expect(running).toBe(first[1]);
          expect(running.session.inputs).toEqual([]);
          expect(running.session.received.at(-1)).toMatchObject({
            type: 'user_input',
            content: 'follow-up 1',
          });
        } else {
          expect(running).not.toBe(first[index]);
          expect(running.prompt).toBe(`follow-up ${index}`);
          expect(running.args[running.args.indexOf('--executor') + 1]).toBe(
            index === 2 ? projectAgent : overseer
          );
          expect(running.args[running.args.indexOf('--resume-thread') + 1]).toBe(
            first[index].nativeId
          );
        }
        running.session.endTurn(`more ${index}`);
        await waitUntil(() => messages(conversations[index]).length === 4);
        expect(messages(conversations[index])).toEqual([
          ...history[index],
          ['user', `follow-up ${index}`],
          ['agent', `more ${index}`],
        ]);
      }
      expect(processes).toHaveLength(5);
      expect(localLaunch).not.toHaveBeenCalled();
    }
  );

  test.each([
    { overseer: 'codex', projectAgent: 'claude' },
    { overseer: 'claude', projectAgent: 'codex' },
  ] as const)(
    'AS-2: a named request starts once on the required host, and its result arrives once after a restart (overseer $overseer, project agent $projectAgent)',
    async ({ overseer, projectAgent }) => {
      addProject('other');
      enableProjectAgent(projectAgent);
      await service.setDefaults(OVERSEER, { provider: overseer, model: null });
      const planUuid = addPlan();
      await connectRunner();
      setProjectHostLocation(db, {
        projectId: project.id,
        hostId: 'laptop',
        path: '/home/laptop/app',
        state: 'ready',
      });
      setProjectSetting(db, project.id, HOST_POLICY_SETTING_KEY, {
        mode: 'required',
        hostId: 'laptop',
      });
      const origin = service.createTask(OVERSEER);
      const boss = await say(origin, 'Ask the app agent to run plan 1');

      // The overseer finds the project that the user named.
      const targets = await boss.session.request('ListTimSessionTargets');
      const section = targets.text
        .split(/(?=^Project)/m)
        .find((part) => part.includes('acme/app'))!;
      expect(section).toContain('Project agent: enabled');
      expect(section).toContain(project.uuid);
      const delegated = await boss.session.request('DelegateToTimAgent', {
        projectUuid: project.uuid,
        request: 'Run plan 1',
      });
      expect(delegated.ok).toBe(true);
      boss.session.endTurn('I asked the app agent.');

      await waitUntil(() => projectProcesses().length === 1);
      const worker = projectProcesses()[0];
      expect(worker.args[worker.args.indexOf('--executor') + 1]).toBe(projectAgent);
      const action = { action: 'agent', plans: [planUuid], requestId: 'run-1' };
      const started = await worker.session.request('StartTimPlanAction', action);
      expect(started.text).toContain('Host: Laptop');
      expect(remoteLaunches).toHaveLength(1);

      // The restart comes before the project agent answers.
      boss.session.disconnect();
      restartServer([worker]);
      await connectRunner();
      expect((await worker.session.request('StartTimPlanAction', action)).text).toContain(
        'tim did not start it again'
      );
      worker.session.endTurn('Plan 1 runs on the laptop.');
      await waitUntil(() => replies(origin).length === 1);
      // The reply wakes the overseer with the thread of the requesting conversation.
      await waitUntil(() => processes.length === 3);
      const woken = processes[2];
      expect(woken.role).toBe('overseer');
      expect(woken.args[woken.args.indexOf('--resume-thread') + 1]).toBe(boss.nativeId);
      expect(woken.prompt).toContain('Plan 1 runs on the laptop.');
      woken.session.endTurn('Done.');

      woken.session.disconnect();
      restartServer([worker]);
      await Bun.sleep(150);

      expect(replies(origin)).toHaveLength(1);
      expect(projectTasks()).toHaveLength(1);
      expect(processes).toHaveLength(3);
      expect(remoteLaunches).toHaveLength(1);
      expect(localLaunch).not.toHaveBeenCalled();
    }
  );

  test('a disabled project agent gets no delegated request', async () => {
    enableProjectAgent('codex', false);
    const origin = service.createTask(OVERSEER);
    const boss = await say(origin, 'Ask the app agent to run plan 1');

    const targets = await boss.session.request('ListTimSessionTargets');
    expect(targets.text).toContain('Project agent: disabled');
    const refused = await boss.session.request('DelegateToTimAgent', {
      projectUuid: project.uuid,
      request: 'Run plan 1',
    });

    expect(refused.ok).toBe(false);
    expect(refused.text).toContain(
      'The agent of this project is disabled. The request was not sent'
    );
    expect(projectTasks()).toEqual([]);
    expect(projectProcesses()).toEqual([]);
    expect(service.listPendingRequests(origin.id)).toEqual([]);
  });

  test('events during a task go one time to their documented conversation', async () => {
    const planUuid = addPlan();
    const origin = service.createTask(OVERSEER);
    const boss = await say(origin, 'Delegate it');
    await boss.session.request('DelegateToTimAgent', {
      projectUuid: project.uuid,
      request: 'Run plan 1',
    });
    boss.session.endTurn('Delegated.');
    await waitUntil(() => projectProcesses().length === 1);
    const worker = projectProcesses()[0];
    const task = projectTasks()[0];
    const started = await worker.session.request('StartTimPlanAction', {
      action: 'agent',
      plans: [planUuid],
    });
    const launchRequestId = /Launch ID: (\S+)/.exec(started.text)![1];

    // Both events arrive while the turn of the task runs.
    const run = new TestSession(server.manager, 'run', { command: 'agent', launchRequestId });
    run.startAgent();
    run.endTurn('All tasks are complete.');
    run.disconnect();
    failCi();

    // The report about work of the task goes into that task.
    await waitUntil(() => worker.session.inputs.length === 1);
    expect(worker.session.inputs[0].content).toContain('All tasks are complete.');
    // The project event goes to the main conversation of the project agent, not to the task.
    await waitUntil(() => projectProcesses().length === 2);
    const main = service.getOrCreateMain(projectOwner());
    expect(projectProcesses()[1].prompt).toContain('CI');
    expect(messages(main).filter(([source]) => source === 'event')).toHaveLength(1);
    await Bun.sleep(150);
    expect(worker.session.inputs).toHaveLength(1);
    expect(projectProcesses()).toHaveLength(2);
    expect(messages(task).filter(([source]) => source === 'event')).toHaveLength(1);
    expect(replies(origin)).toEqual([]);
  });

  test.each([
    { overseer: 'codex', projectAgent: 'claude' },
    { overseer: 'claude', projectAgent: 'codex' },
  ] as const)(
    'AS-3: a rejected action of a delegated request is not tried by the other role (overseer $overseer, project agent $projectAgent)',
    async ({ overseer, projectAgent }) => {
      enableProjectAgent(projectAgent);
      await service.setDefaults(OVERSEER, { provider: overseer, model: null });
      const planUuid = addPlan();
      const overseerMain = service.getOrCreateMain(OVERSEER);
      const boss = await say(overseerMain, 'hello');
      boss.session.endTurn('ok');

      // An automatic event goes to the project agent, which gives it to the overseer.
      failCi();
      await waitUntil(() => projectProcesses().length === 1);
      const reporter = projectProcesses()[0];
      const eventId = /Event ID: (\S+)/.exec(reporter.prompt)![1];
      expect((await reporter.session.request('EscalateTimEvent', { eventId })).ok).toBe(true);
      reporter.session.endTurn('I escalated it.');
      await waitUntil(() => boss.session.inputs.length === 1);

      // The overseer delegates, and the project agent proposes a protected action.
      await boss.session.request('DelegateToTimAgent', {
        projectUuid: project.uuid,
        request: 'Delete plan 1',
      });
      boss.session.endTurn('I delegated it.');
      await waitUntil(() => projectProcesses().length === 2);
      const worker = projectProcesses()[1];
      const task = projectTasks()[0];
      const proposal = await worker.session.request('DeleteTimPlan', { plan: planUuid });
      expect(proposal.text).toContain('needs the approval of the user');
      const [card] = service.listApprovals(task.id);
      worker.session.endTurn('I wait for the user.');
      await service.decideApproval(task.id, card.id, 'reject');
      await waitUntil(() => worker.session.inputs.length === 1);
      expect(worker.session.inputs[0].content).toContain('The user rejected the action');
      const sameRole = await worker.session.request('DeleteTimPlan', { plan: planUuid });
      expect(sameRole.ok).toBe(false);
      expect(sameRole.text).toContain('The user rejected this exact action before');
      worker.session.endTurn('The plan stays.');

      // The reply starts a turn of the overseer, which cannot try it in either way.
      await waitUntil(() => boss.session.inputs.length === 2);
      const again = await boss.session.request('DeleteTimPlan', { plan: planUuid });
      expect(again.ok).toBe(false);
      expect(again.text).toContain('The user rejected this exact action before');
      const delegateAgain = await boss.session.request('DelegateToTimAgent', {
        projectUuid: project.uuid,
        request: 'Delete plan 1 now',
      });
      expect(delegateAgain.ok).toBe(false);
      expect(delegateAgain.text).toContain('Nothing was started');
      expect(service.listApprovals(overseerMain.id)).toEqual([]);
      expect(projectTasks()).toHaveLength(1);
      expect(getPlanByUuid(db, planUuid)).not.toBeNull();
      expect(localLaunch).not.toHaveBeenCalled();

      // When the user asks, the agent can propose it again, and still needs the card.
      boss.session.endTurn('The user rejected it.');
      await say(overseerMain, 'Delete plan 1 after all');
      const asked = await boss.session.request('DeleteTimPlan', { plan: planUuid });
      expect(asked.text).toContain('needs the approval of the user');
      expect(getPlanByUuid(db, planUuid)).not.toBeNull();
    }
  );
});
