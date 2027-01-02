// The plan and PR action tools of the agents, through the real session tools, launch path, reservations,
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
import { upsertPrStatus, type UpsertPrStatusInput } from '$tim/db/pr_status.js';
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
import { createPlanActionBatchAction, createPlanMergeAction } from './agent_plan_actions.js';
import { createPrActionApprovalAction } from './agent_pr_actions.js';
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

describe('plan and PR actions of agents', () => {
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
      approvalActions: {
        start_plan_actions: createPlanActionBatchAction(approvalDeps),
        merge_plan: createPlanMergeAction(approvalDeps),
        start_pr_actions: createPrActionApprovalAction(approvalDeps),
      },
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
    expect((await agent.request('ListTimActions')).text).toContain('did not start any');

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
    const list = await agent.request('ListTimActions');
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
    expect((await agent.request('ReadTimAction', { launchId: id })).text).toContain(
      'State: unconfirmed'
    );

    const run = new TestSession(server.manager, 'laptop-run', {
      command: 'agent',
      host: { hostId: 'laptop', hostName: 'Laptop' },
      launchRequestId: id,
    });
    const running = await agent.request('ReadTimAction', { launchId: id });
    expect(running.text).toContain('State: running');
    expect(running.text).toContain('Session ID: laptop-run');
    expect(running.text).not.toContain('Error:');

    run.startAgent();
    run.endTurn('All tasks are complete.');
    run.disconnect();
    const finished = await agent.request('ReadTimAction', { launchId: id });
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

    const result = await agent.request('ReadTimAction', { launchId: id });
    expect(result.text).toContain('State: failed');
    expect(result.text).toContain('The generation failed.');
    expect(result.text).toContain('Job ID:');

    const another = await working('project');
    const foreign = await another.agent.request('ReadTimAction', { launchId: id });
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

    const cancelled = await agent.request('CancelTimAction', { launchId: id });
    expect(cancelled.text).toContain('State: cancelled');
    const read = await agent.request('ReadTimAction', { launchId: id });
    expect(read.text).toContain('State: cancelled');
    expect(read.text).not.toContain('finished');
    expect((await agent.request('CancelTimAction', { launchId: id })).ok).toBe(false);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(spawn).not.toHaveBeenCalled();
  });

  function useTrunkWorkflow(): void {
    const directory = path.join(tempDir, 'app', '.tim', 'config');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'tim.yml'), 'developmentWorkflow: trunk-based\n');
  }

  test('refuses a merge in a project that is not trunk-based, without a card', async () => {
    const plan = addPlan(app, 1, { status: 'needs_review' });
    const { conversation, agent } = await working('project');

    const result = await agent.request('StartTimPlanAction', { action: 'merge', plans: [plan] });

    expect(result.ok).toBe(false);
    expect(result.text).toContain('only for trunk-based projects');
    expect(service.listApprovals(conversation.id)).toEqual([]);
    expect(spawn).not.toHaveBeenCalled();
  });

  test('refuses a merge that cannot run, without a card', async () => {
    useTrunkWorkflow();
    const unfinished = addPlan(app, 1, { status: 'in_progress' });
    const ready = addPlan(app, 2, { status: 'needs_review' });
    const theirs = addPlan(other, 3, { status: 'needs_review' });
    const { conversation, agent } = await working('project');
    const merge = (plans: string[], extra: Record<string, string> = {}) =>
      agent.request('StartTimPlanAction', { action: 'merge', plans, ...extra });

    const notEligible = await merge([ready, unfinished]);
    expect(notEligible.text).toContain('Plan is not eligible for merge');
    expect(notEligible.text).toContain('Its status is "in_progress"');
    expect((await merge([theirs])).text).toContain('not found');
    expect((await merge([ready], { provider: 'sprites' })).text).toContain(
      'A managed machine cannot run merge'
    );
    expect(service.listApprovals(conversation.id)).toEqual([]);
    expect(spawn).not.toHaveBeenCalled();
  });

  test('leaves the workflow check to the launch without a checkout on the server', async () => {
    db.prepare('DELETE FROM workspace WHERE project_id = ?').run(app.id);
    const plan = addPlan(app, 1, { status: 'needs_review' });
    const { conversation, agent } = await working('project');

    await agent.request('StartTimPlanAction', { action: 'merge', plans: [plan] });

    expect(service.listApprovals(conversation.id)).toHaveLength(1);
  });

  test.each([
    { outcome: 'finished', job: 'completed' },
    { outcome: 'failed', job: 'failed' },
  ] as const)('merges after the approval, and reports $outcome', async ({ outcome, job }) => {
    useTrunkWorkflow();
    const plan = addPlan(app, 1, { status: 'needs_review', branch: 'plan-one' });
    const { conversation, agent } = await working('project');
    const args = { action: 'merge', plans: [plan] };

    const proposal = await agent.request('StartTimPlanAction', args);
    const [card] = service.listApprovals(conversation.id);
    expect(proposal.text).toContain(`Approval ID: ${card.id}`);
    expect(card.operation).toBe('merge_plan');
    expect(card.targets[0].details).toEqual(
      expect.arrayContaining([
        { label: 'Status', value: 'needs_review' },
        { label: 'Branch', value: 'plan-one' },
      ])
    );
    expect(spawn).not.toHaveBeenCalled();
    agent.endTurn('I wait.');

    await service.decideApproval(conversation.id, card.id, 'approve');
    await waitUntil(() => agent.inputs.length === 1);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0][0].args.slice(0, 2)).toEqual(['merge', '1']);

    const id = launchId((agent.inputs[0] as { content: string }).content);
    // A repeated request for the merge in progress needs no card.
    const again = await agent.request('StartTimPlanAction', args);
    expect(again.text).toContain('tim did not start it again');
    expect(service.listApprovals(conversation.id)).toEqual([]);

    const run = new TestSession(server.manager, 'merge-run', {
      command: 'merge',
      launchRequestId: id,
    });
    const jobId = recordJobStart(db, {
      projectId: app.id,
      jobType: 'merge',
      planUuid: plan,
      launchRequestId: id,
    });
    markJobFinished(db, jobId, job);
    run.disconnect();

    expect((await agent.request('ReadTimAction', { launchId: id })).text).toContain(
      `State: ${outcome}`
    );
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  test('queues a new simple plan and an unplanned plan without a generate step', async () => {
    const stub = addPlan(app, 1, { simple: false });
    const { agent } = await working('project');

    const created = await agent.request('CreateTimPlan', {
      title: 'Queued work',
      simple: true,
      status: 'queued',
    });
    expect(created.ok).toBe(true);
    const revision = Number(
      /Revision: (\d+)/.exec((await agent.request('GetTimPlan', { plan: stub })).text)![1]
    );
    const updated = await agent.request('UpdateTimPlan', {
      plan: stub,
      revision,
      simple: true,
      status: 'queued',
    });
    expect(updated.text).toContain('The plan was updated.');
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM plan WHERE status = 'queued' AND simple = 1").get()
    ).toEqual({ n: 2 });
    const notSimple = await agent.request('CreateTimPlan', { title: 'Big', status: 'queued' });
    expect(notSimple.text).toContain('Only a simple plan can be queued');
  });

  /** An open PR of the configured user with a failing check and an unresolved review thread. */
  function addPr(
    project: Project,
    prNumber: number,
    fields: Partial<UpsertPrStatusInput> = {}
  ): string {
    config = { githubUsername: 'me' };
    const repo = project.repository_id.split('__').at(-1)!;
    const prUrl = `https://github.com/acme/${repo}/pull/${prNumber}`;
    upsertPrStatus(db, {
      prUrl,
      owner: 'acme',
      repo,
      prNumber,
      author: 'me',
      title: `PR of ${repo}`,
      state: 'open',
      draft: false,
      headBranch: `branch-${prNumber}`,
      baseBranch: 'main',
      checkRollupState: 'failure',
      checks: [{ name: 'unit', source: 'check_run', status: 'completed', conclusion: 'failure' }],
      reviewThreads: [
        {
          threadId: `thread-${repo}-${prNumber}`,
          path: 'src/a.ts',
          line: 4,
          isResolved: false,
          isOutdated: false,
          comments: [{ commentId: `c-${repo}-${prNumber}`, author: 'rev', body: 'Fix this name' }],
        },
      ],
      lastFetchedAt: new Date().toISOString(),
      ...fields,
    });
    return prUrl;
  }

  function ignoreChecks(patterns: string[]): void {
    const directory = path.join(tempDir, 'app', '.tim', 'config');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, 'tim.yml'),
      `ciFix:\n  ignoredChecks: ${JSON.stringify(patterns)}\n`
    );
  }

  test('reads the status of the PR of the right project', async () => {
    addPr(app, 7);
    const otherUrl = addPr(other, 7, { checkRollupState: null, checks: [], reviewThreads: [] });
    const { agent } = await working();

    const mine = await agent.request('ReadTimPrStatus', { project: String(app.id), prNumber: 7 });
    expect(mine.text).toContain('PR of app');
    expect(mine.text).toContain('- unit: failing (failure)');
    expect(mine.text).toContain('Unresolved review threads: 1');
    expect(mine.text).toContain('src/a.ts:4 (rev): Fix this name');
    expect(mine.text).toContain('pr-fix: eligible');
    expect(mine.text).toContain('ci-fix: eligible');

    const theirs = await agent.request('ReadTimPrStatus', { prUrl: otherUrl });
    expect(theirs.text).toContain('PR of other');
    expect(theirs.text).toContain('Checks: unknown or none');
    expect(theirs.text).toContain('Mergeable: unknown');
    expect(theirs.text).toContain('pr-fix: not eligible: No unresolved review threads');
    expect(theirs.text).toContain('ci-fix: not eligible');
  });

  test('reports a PR without stored status, and a project without Git', async () => {
    const files = String(addProject('files', { kind: 'directory' }).id);
    const { agent } = await working();

    const unknown = await agent.request('ReadTimPrStatus', {
      project: String(app.id),
      prNumber: 99,
    });
    expect(unknown.text).toContain('tim has no status for this PR');
    const noGit = await agent.request('ReadTimPrStatus', { project: files, prNumber: 1 });
    expect(noGit.ok).toBe(false);
    expect(noGit.text).toContain('directory project');
    const start = await agent.request('StartTimPrAction', {
      action: 'pr-fix',
      project: files,
      prNumber: 1,
    });
    expect(start.text).toContain('directory project');
    expect(spawn).not.toHaveBeenCalled();
  });

  test('a project agent cannot use the PRs of another project', async () => {
    const theirs = addPr(other, 2);
    const { agent } = await working('project');

    for (const reference of [{ prUrl: theirs }, { project: String(other.id), prNumber: 2 }]) {
      for (const [tool, args] of [
        ['ReadTimPrStatus', reference],
        ['StartTimPrAction', { action: 'pr-fix', ...reference }],
      ] as const) {
        const result = await agent.request(tool, args);
        expect(result.ok).toBe(false);
        expect(result.text).toContain('only use the PRs of its own project');
      }
    }
    expect(spawn).not.toHaveBeenCalled();
  });

  test.each(['pr-fix', 'ci-fix'])('starts %s and tracks it to its result', async (action) => {
    const prUrl = addPr(app, 7);
    const { agent } = await working('project');
    const args = { action, prNumber: 7, requestId: 'first' };

    const started = await agent.request('StartTimPrAction', args);
    expect(started.text).toContain('The work started.');
    expect(spawn).toHaveBeenCalledTimes(1);
    const id = launchId(started.text);

    const run = new TestSession(server.manager, 'fix-run', {
      command: action,
      launchRequestId: id,
    });
    run.startAgent();
    run.endTurn('The fix is pushed.');
    run.disconnect();

    const result = await agent.request('ReadTimAction', { launchId: id });
    expect(result.text).toContain(`${action} of PR #7`);
    expect(result.text).toContain(prUrl);
    expect(result.text).toContain('State: finished');
    expect(result.text).toContain('The fix is pushed.');
    expect((await agent.request('ListTimActions')).text).toContain(`${action} of PR #7`);

    const again = await agent.request('StartTimPrAction', args);
    expect(again.text).toContain('tim did not start it again');
    expect(again.text).toContain(id);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  test('refuses ci-fix when only ignored checks fail', async () => {
    ignoreChecks(['unit']);
    addPr(app, 7);
    const { agent } = await working();

    const status = await agent.request('ReadTimPrStatus', { project: String(app.id), prNumber: 7 });
    expect(status.text).toContain('ignored by ciFix.ignoredChecks');
    const result = await agent.request('StartTimPrAction', {
      action: 'ci-fix',
      project: String(app.id),
      prNumber: 7,
    });
    expect(result.ok).toBe(false);
    expect(result.text).toContain('did not start: PR is not eligible for CI fix');
    expect(result.text).toContain('Only checks that ciFix.ignoredChecks excludes fail: unit');
    expect(spawn).not.toHaveBeenCalled();
    expect((await agent.request('ListTimActions')).text).toContain('did not start any');
  });

  test('refuses a stack fix while a fix runs on another PR of the stack', async () => {
    addPr(app, 1);
    const upper = addPr(app, 2, { baseBranch: 'branch-1' });
    new TestSession(server.manager, 'busy-run', { command: 'pr-fix', linkedPrUrl: upper });
    const { agent } = await working();

    const result = await agent.request('StartTimPrAction', {
      action: 'pr-fix',
      project: String(app.id),
      prNumber: 1,
      stack: true,
    });
    expect(result.ok).toBe(false);
    expect(result.text).toContain('The PR is busy.');
    expect(result.text).toContain('busy-run');
    expect(spawn).not.toHaveBeenCalled();
  });

  test('starts a PR fix on the required host, and refuses it while the host is offline', async () => {
    addPr(app, 1);
    addPr(app, 2);
    const runner = await addRunner();
    requireHost('laptop');
    const { agent } = await working('project');

    const started = await agent.request('StartTimPrAction', { action: 'pr-fix', prNumber: 1 });
    expect(started.text).toContain('Host: Laptop');
    expect(launches).toHaveLength(1);

    await runner.close();
    const refused = await agent.request('StartTimPrAction', { action: 'pr-fix', prNumber: 2 });
    expect(refused.ok).toBe(false);
    expect(refused.text).toContain('Host Laptop is offline.');
    expect(launches).toHaveLength(1);
    expect(spawn).not.toHaveBeenCalled();
  });

  test('a fourth PR fix in one turn starts only after the approval of the user', async () => {
    for (const prNumber of [1, 2, 3, 4]) addPr(app, prNumber);
    const { conversation, agent } = await working('project');

    for (const prNumber of [1, 2, 3]) {
      await agent.request('StartTimPrAction', { action: 'pr-fix', prNumber });
    }
    const proposal = await agent.request('StartTimPrAction', { action: 'pr-fix', prNumber: 4 });
    const [card] = service.listApprovals(conversation.id);
    expect(proposal.text).toContain(`Approval ID: ${card.id}`);
    expect(spawn).toHaveBeenCalledTimes(3);
    agent.endTurn('I wait.');

    await service.decideApproval(conversation.id, card.id, 'approve');
    await waitUntil(() => agent.inputs.length === 1);

    expect(spawn).toHaveBeenCalledTimes(4);
    expect((await agent.request('ListTimActions')).text).toContain('4 launches');
  });
});
