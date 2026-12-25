// The plan action tools of the agents, through the real session tools, launch path, reservations,
// and runner hub. Only the process start of the server and the managed machines are replaced.

import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { openDatabase } from '$tim/db/database.js';
import { markJobFinished, recordJobStart } from '$tim/db/job.js';
import { cancelManagedLaunch, enqueueManagedLaunch } from '$tim/db/managed_machine.js';
import { upsertPlanInTransaction, type UpsertPlanInput } from '$tim/db/plan.js';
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

import { RunnerTestServer, waitUntil, type TestRunner } from '../test-utils/runner_connection.js';
import { TestSession } from '../test-utils/test_session.js';
import { AgentConversationService, type AgentOwner } from './agent_conversations.js';
import { createPlanActionBatchAction } from './agent_plan_actions.js';
import type { ManagedLaunchService } from './ephemeral/managed_launch_service.js';
import { resetLaunchLockState, setLaunchLock } from './launch_lock.js';
import {
  setManagedLaunchService,
  setRemoteLaunchClient,
  setRunnerHub,
  setSessionManager,
} from './session_context.js';
import { SessionToolService } from './session_tools.js';

let db: Database;
let config: Record<string, unknown>;

vi.mock('./init.js', () => ({ getServerContext: async () => ({ db, config }) }));
vi.mock('$tim/launch/spawn_process.js', () => ({
  spawnDetachedTimProcess: vi.fn(async () => ({ success: true })),
}));

const spawn = vi.mocked(spawnDetachedTimProcess);

describe('plan actions of agents', () => {
  let tempDir: string;
  let server: RunnerTestServer;
  let service: AgentConversationService;
  let app: Project;
  let other: Project;
  let agents: Map<string, TestSession>;
  let launches: ActionLaunchSpec[];
  /** The runner does not answer launch requests while this is true. */
  let silentRunner: boolean;
  const stoppers: Array<() => void> = [];
  const originalEnv = { ...process.env };

  beforeEach(() => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-plan-actions-test-')));
    process.env.XDG_CACHE_HOME = path.join(tempDir, 'cache');
    process.env.XDG_DATA_HOME = path.join(tempDir, 'data');
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'config');
    spawn.mockClear();
    resetLaunchLockState();
    db = openDatabase(':memory:');
    config = {};
    app = addProject('app');
    other = addProject('other');
    setProjectSetting(db, app.id, 'projectAgent', { enabled: true });
    agents = new Map();
    launches = [];
    silentRunner = false;

    server = new RunnerTestServer(db, { launchTimeoutMs: 100 });
    const { manager, hub, client } = server;
    setSessionManager(manager);
    setRunnerHub(hub);
    setRemoteLaunchClient(client);
    let connectionCount = 0;
    const approvalDeps = { db, manager, hub };
    service = new AgentConversationService({
      db,
      config: config as never,
      manager,
      hub: null,
      spawn: async (options: SpawnDetachedTimProcessOptions) => {
        const chatId = options.args[options.args.indexOf('--project-chat-id') + 1];
        const agent = new TestSession(manager, `agent-${++connectionCount}`, { chatId });
        agent.structured({ type: 'user_terminal_input', content: options.args.at(-1)! });
        agent.structured({ type: 'agent_session_start', executor: 'codex', threadId: chatId });
        agents.set(chatId, agent);
        return { success: true as const };
      },
      approvalActions: { start_plan_actions: createPlanActionBatchAction(approvalDeps) },
      pollMs: 5,
      recheckMs: 20,
    });
    const tools = new SessionToolService({
      db,
      hub,
      remoteLaunchClient: client,
      manager,
      agentConversations: service,
    });
    stoppers.push(
      () => service.stop(),
      () => tools.stop()
    );
    service.start();
    tools.start();
    service.localDiscoveryComplete();
  });

  afterEach(() => {
    for (const stop of stoppers.splice(0).reverse()) stop();
    resetLaunchLockState();
    setManagedLaunchService(null);
    setRemoteLaunchClient(null);
    setRunnerHub(null);
    setSessionManager(null);
    server.stop();
    db.close(false);
    fs.rmSync(tempDir, { recursive: true, force: true });
    for (const name of ['XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME']) {
      if (originalEnv[name] === undefined) delete process.env[name];
      else process.env[name] = originalEnv[name];
    }
  });

  function addProject(name: string, options: { kind?: 'directory' } = {}): Project {
    const project = getOrCreateProject(db, `github.com__acme__${name}`, {
      origin: 'created',
      remoteUrl: `git@github.com:acme/${name}.git`,
      ...options,
    });
    const workspacePath = path.join(tempDir, name);
    fs.mkdirSync(workspacePath);
    recordWorkspace(db, {
      projectId: project.id,
      taskId: name,
      workspacePath,
      workspaceType: 'primary',
    });
    return project;
  }

  function addPlan(
    project: Project,
    planId: number,
    fields: Partial<UpsertPlanInput> = {}
  ): string {
    const uuid = crypto.randomUUID();
    upsertPlanInTransaction(db, project.id, {
      uuid,
      planId,
      title: `Plan ${planId}`,
      status: 'pending',
      simple: true,
      ...fields,
    });
    return uuid;
  }

  async function working(role: AgentOwner['role'] = 'overseer') {
    const owner: AgentOwner = role === 'overseer' ? { role } : { role, projectUuid: app.uuid };
    const conversation = service.createTask(owner);
    await service.sendMessage(conversation.id, 'Run the plans');
    const chatId = [...agents.keys()].at(-1)!;
    return { conversation, agent: agents.get(chatId)! };
  }

  /** Connects a runner host that has the project `app`. */
  async function addRunner(): Promise<TestRunner> {
    server.addHost('laptop', 'Laptop');
    setProjectHostLocation(db, {
      projectId: app.id,
      hostId: 'laptop',
      path: '/home/laptop/app',
      state: 'ready',
    });
    return server.connect('laptop', (message, runner) => {
      if (message.type === 'request_report') {
        runner.send({ type: 'report', projects: [], workspaces: [] });
      }
      if (message.type !== 'launch_request') return;
      launches.push(message.launch as ActionLaunchSpec);
      if (!silentRunner) {
        runner.send({ type: 'launch_result', requestId: message.requestId, ok: true });
      }
    });
  }

  const requireHost = (hostId: string): void => {
    setProjectSetting(db, app.id, HOST_POLICY_SETTING_KEY, { mode: 'required', hostId });
  };

  const launchId = (text: string): string => /Launch ID: (\S+)/.exec(text)![1];

  test('refuses plans that cannot start, with the reason, and starts nothing', async () => {
    const stub = addPlan(app, 1, { simple: false });
    const busy = addPlan(app, 2);
    setLaunchLock(busy);
    const directory = addProject('files', { kind: 'directory' });
    const inDirectory = addPlan(directory, 3);
    const { agent } = await working();

    const blocked = await agent.request('StartTimPlanAction', { action: 'agent', plans: [stub] });
    expect(blocked.text).toContain('It did not start: Plan is not eligible for agent');
    const inUse = await agent.request('StartTimPlanAction', { action: 'agent', plans: [busy] });
    expect(inUse.text).toContain('It did not start: The plan is busy.');
    const noGit = await agent.request('StartTimPlanAction', {
      action: 'agent',
      plans: [inDirectory],
    });
    expect(noGit.text).toMatch(/It did not start: .*directory/i);

    expect(spawn).not.toHaveBeenCalled();
    expect((await agent.request('ListTimPlanActions')).text).toContain('did not start any');

    // The same stub is ready for planning.
    const planning = await agent.request('StartTimPlanAction', {
      action: 'generate',
      plans: [stub],
    });
    expect(planning.text).toContain('The work started.');
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  test('a project agent cannot start a plan of another project', async () => {
    const mine = addPlan(app, 1);
    const theirs = addPlan(other, 2);
    const { agent } = await working('project');

    for (const plans of [[mine, theirs], [crypto.randomUUID()]]) {
      const result = await agent.request('StartTimPlanAction', { action: 'agent', plans });
      expect(result.ok).toBe(false);
      expect(result.text).toContain('not found');
    }
    expect(spawn).not.toHaveBeenCalled();
  });

  test('starts three plans without an approval', async () => {
    const plans = [1, 2, 3].map((id) => addPlan(app, id));
    const { conversation, agent } = await working('project');

    const result = await agent.request('StartTimPlanAction', { action: 'agent', plans });

    expect(result.text.match(/The work started\./g)).toHaveLength(3);
    expect(spawn).toHaveBeenCalledTimes(3);
    expect(service.listApprovals(conversation.id)).toEqual([]);
  });

  test('four plans start only after the approval of the user', async () => {
    const plans = [1, 2, 3, 4].map((id) => addPlan(app, id));
    const { conversation, agent } = await working('project');

    const proposal = await agent.request('StartTimPlanAction', { action: 'agent', plans });

    const [card] = service.listApprovals(conversation.id);
    expect(proposal.text).toContain(`Approval ID: ${card.id}`);
    expect(card.targets).toHaveLength(4);
    expect(spawn).not.toHaveBeenCalled();
    agent.endTurn('I wait.');

    await service.decideApproval(conversation.id, card.id, 'approve');
    await waitUntil(() => agent.inputs.length === 1);

    expect(spawn).toHaveBeenCalledTimes(4);
    const list = await agent.request('ListTimPlanActions');
    expect(list.text).toContain('4 launches');
  });

  test('runs on the required host, and never on another host when it is offline', async () => {
    const first = addPlan(app, 1);
    const second = addPlan(app, 2);
    const runner = await addRunner();
    requireHost('laptop');
    const { agent } = await working();

    const started = await agent.request('StartTimPlanAction', { action: 'agent', plans: [first] });
    expect(started.text).toContain('Host: Laptop');
    expect(launches).toHaveLength(1);

    await runner.close();
    const refused = await agent.request('StartTimPlanAction', { action: 'agent', plans: [second] });
    expect(refused.text).toContain('It did not start: Host Laptop is offline.');
    expect(launches).toHaveLength(1);
    expect(spawn).not.toHaveBeenCalled();
  });

  test('an uncertain launch becomes its session, and never starts twice', async () => {
    const plan = addPlan(app, 1);
    await addRunner();
    requireHost('laptop');
    silentRunner = true;
    const { agent } = await working();
    const args = { action: 'agent', plans: [plan], requestId: 'first' };

    const uncertain = await agent.request('StartTimPlanAction', args);
    expect(uncertain.text).toContain('The start is not confirmed');
    expect(uncertain.text).toContain('State: unconfirmed');
    const id = launchId(uncertain.text);
    for (const retry of [args, { ...args, requestId: undefined }]) {
      const again = await agent.request('StartTimPlanAction', retry);
      expect(again.text).toContain('tim did not start it again');
      expect(again.text).toContain(id);
    }
    expect((await agent.request('ReadTimPlanAction', { launchId: id })).text).toContain(
      'State: unconfirmed'
    );

    const run = new TestSession(server.manager, 'laptop-run', {
      command: 'agent',
      host: { hostId: 'laptop', hostName: 'Laptop' },
      launchRequestId: id,
    });
    const running = await agent.request('ReadTimPlanAction', { launchId: id });
    expect(running.text).toContain('State: running');
    expect(running.text).toContain('Session ID: laptop-run');
    expect(running.text).not.toContain('Error:');

    run.startAgent();
    run.endTurn('All tasks are complete.');
    run.disconnect();
    const finished = await agent.request('ReadTimPlanAction', { launchId: id });
    expect(finished.text).toContain('State: finished');
    expect(finished.text).toContain('All tasks are complete.');
    // The same request ID still gives the finished launch.
    expect((await agent.request('StartTimPlanAction', args)).text).toContain(id);
    expect(launches).toHaveLength(1);
  });

  test('reports the failed result of a local launch', async () => {
    const plan = addPlan(app, 1);
    const { agent } = await working('project');
    const started = await agent.request('StartTimPlanAction', {
      action: 'generate',
      plans: [plan],
    });
    const id = launchId(started.text);
    const run = new TestSession(server.manager, 'local-run', {
      command: 'generate',
      launchRequestId: id,
    });
    const jobId = recordJobStart(db, {
      projectId: app.id,
      jobType: 'generate',
      planUuid: plan,
      launchRequestId: id,
    });
    run.startAgent();
    run.endTurn('The generation failed.', false);
    markJobFinished(db, jobId, 'failed');
    run.disconnect();

    const result = await agent.request('ReadTimPlanAction', { launchId: id });
    expect(result.text).toContain('State: failed');
    expect(result.text).toContain('The generation failed.');
    expect(result.text).toContain('Job ID:');

    const another = await working('project');
    const foreign = await another.agent.request('ReadTimPlanAction', { launchId: id });
    expect(foreign.ok).toBe(false);
  });

  test('a queued managed launch can be cancelled, and then shows no success', async () => {
    const plan = addPlan(app, 1);
    config = { managedMachines: { provider: 'sprites' } };
    const enqueue = vi.fn((input: Parameters<ManagedLaunchService['enqueueLaunch']>[0]) => {
      enqueueManagedLaunch(db, { ...input, provider: 'sprites' });
    });
    setManagedLaunchService({
      enqueueLaunch: enqueue,
      cancelLaunch: (requestId: string) => cancelManagedLaunch(db, requestId),
    } as unknown as ManagedLaunchService);
    const { agent } = await working();
    const args = { action: 'agent', plans: [plan], provider: 'sprites' };

    const queued = await agent.request('StartTimPlanAction', args);
    expect(queued.text).toContain('State: queued');
    expect(queued.text).toContain('Host: a managed machine');
    const id = launchId(queued.text);
    expect((await agent.request('StartTimPlanAction', args)).text).toContain(id);

    const cancelled = await agent.request('CancelTimPlanAction', { launchId: id });
    expect(cancelled.text).toContain('State: cancelled');
    const read = await agent.request('ReadTimPlanAction', { launchId: id });
    expect(read.text).toContain('State: cancelled');
    expect(read.text).not.toContain('finished');
    expect((await agent.request('CancelTimPlanAction', { launchId: id })).ok).toBe(false);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(spawn).not.toHaveBeenCalled();
  });
});
