// The automatic actions of agents after events: who owns the fixes of a PR, and what an agent can
// start in a turn that tim started for an event. Only the process start is replaced.

import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { openDatabase } from '$tim/db/database.js';
import { upsertPlanInTransaction, getPlanByUuid } from '$tim/db/plan.js';
import { requestPrDraftPreparations } from '$tim/db/pr_draft_preparation.js';
import { recordPrCiState, recordPrEvent } from '$tim/db/project_event.js';
import { enrollPrShepherd, setPrShepherdBotEnabled } from '$tim/db/pr_shepherd.js';
import { upsertPrStatus, type UpsertPrStatusInput } from '$tim/db/pr_status.js';
import { getOrCreateProject, type Project } from '$tim/db/project.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import { insertShepherdBotTrigger, setShepherdBotRunning } from '$tim/db/shepherd_bot.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import {
  spawnDetachedTimProcess,
  type SpawnDetachedTimProcessOptions,
} from '$tim/launch/spawn_process.js';

import { RunnerTestServer, waitUntil } from '../test-utils/runner_connection.js';
import { TestSession } from '../test-utils/test_session.js';
import { EVENT_TURN_LIMIT_REFUSAL, EVENT_TURN_REFUSAL } from './agent_action_policy.js';
import { AgentConversationService, type AgentOwner } from './agent_conversations.js';
import { AgentEventDelivery } from './agent_event_delivery.js';
import { createPlanDeleteAction } from './agent_plan_tools.js';
import { findAutomationOwner } from './automation_ownership.js';
import { resetLaunchLockState } from './launch_lock.js';
import { setRemoteLaunchClient, setRunnerHub, setSessionManager } from './session_context.js';
import { SessionToolService } from './session_tools.js';

let db: Database;
let config: Record<string, unknown>;

vi.mock('./init.js', () => ({ getServerContext: async () => ({ db, config }) }));
vi.mock('$tim/launch/spawn_process.js', () => ({
  spawnDetachedTimProcess: vi.fn(async () => ({ success: true })),
}));

const spawn = vi.mocked(spawnDetachedTimProcess);

describe('automatic agent actions', () => {
  let tempDir: string;
  let server: RunnerTestServer;
  let service: AgentConversationService;
  let delivery: AgentEventDelivery;
  let project: Project;
  /** The processes of the agent conversations, in the order of their starts. */
  let agents: TestSession[];
  const stoppers: Array<() => void> = [];
  const originalEnv = { ...process.env };

  beforeEach(() => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-automation-test-')));
    process.env.XDG_CACHE_HOME = path.join(tempDir, 'cache');
    process.env.XDG_DATA_HOME = path.join(tempDir, 'data');
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'config');
    spawn.mockClear();
    resetLaunchLockState();
    db = openDatabase(':memory:');
    config = { githubUsername: 'me' };
    project = getOrCreateProject(db, 'github.com__acme__app', {
      origin: 'created',
      projectAgent: null,
      remoteUrl: 'git@github.com:acme/app.git',
    });
    const workspacePath = path.join(tempDir, 'app');
    fs.mkdirSync(workspacePath);
    recordWorkspace(db, {
      projectId: project.id,
      taskId: 'app',
      workspacePath,
      workspaceType: 'primary',
    });
    agents = [];

    server = new RunnerTestServer(db, { launchTimeoutMs: 100 });
    const { manager, hub, client } = server;
    setSessionManager(manager);
    setRunnerHub(hub);
    setRemoteLaunchClient(client);
    service = new AgentConversationService({
      db,
      config: config as never,
      manager,
      hub: null,
      spawn: async (options: SpawnDetachedTimProcessOptions) => {
        const chatId = options.args[options.args.indexOf('--project-chat-id') + 1];
        const agent = new TestSession(manager, `agent-${agents.length + 1}`, { chatId });
        agent.structured({ type: 'user_terminal_input', content: options.args.at(-1)! });
        agent.structured({ type: 'agent_session_start', executor: 'codex', threadId: chatId });
        agents.push(agent);
        return { success: true as const };
      },
      approvalActions: { delete_plan: createPlanDeleteAction(db, config as never) },
      pollMs: 5,
      recheckMs: 20,
    });
    delivery = new AgentEventDelivery({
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
    stoppers.push(
      () => service.stop(),
      () => delivery.stop(),
      () => tools.stop()
    );
    service.start();
    delivery.start();
    tools.start();
    service.localDiscoveryComplete();
    delivery.localDiscoveryComplete();
  });

  afterEach(() => {
    for (const stop of stoppers.splice(0).reverse()) stop();
    resetLaunchLockState();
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

  const prUrl = (prNumber: number): string => `https://github.com/acme/app/pull/${prNumber}`;

  /** An open PR of the user with a failing check. Returns the ID of its status. */
  function addPr(prNumber: number, fields: Partial<UpsertPrStatusInput> = {}): number {
    const { status } = upsertPrStatus(db, {
      prUrl: prUrl(prNumber),
      owner: 'acme',
      repo: 'app',
      prNumber,
      author: 'me',
      title: 'Add it',
      state: 'open',
      draft: false,
      headBranch: `branch-${prNumber}`,
      baseBranch: 'main',
      checkRollupState: 'failure',
      checks: [{ name: 'unit', source: 'check_run', status: 'completed', conclusion: 'failure' }],
      lastFetchedAt: new Date().toISOString(),
      ...fields,
    });
    enrollPrShepherd(db, status.id, 'auto');
    return status.id;
  }

  const target = (prNumber: number) => ({
    projectId: project.id,
    prUrl: prUrl(prNumber),
    prNumber,
    repo: 'acme/app',
    title: 'Add it',
  });

  const failCi = (prNumber: number): boolean => recordPrCiState(db, target(prNumber), 'failing');

  const owner = (prNumber: number) =>
    findAutomationOwner({ db, manager: server.manager, hub: server.hub }, prUrl(prNumber));

  const ciFix = (agent: TestSession, prNumber = 7) =>
    agent.request('StartTimPrAction', {
      action: 'ci-fix',
      project: String(project.id),
      prNumber,
    });

  /** The process of the main conversation of an agent, which waits for its next message. */
  async function idle(role: AgentOwner['role']): Promise<TestSession> {
    const conversationOwner: AgentOwner =
      role === 'overseer' ? { role } : { role, projectUuid: project.uuid };
    const count = agents.length;
    await service.sendMessage(service.getOrCreateMain(conversationOwner).id, 'hello');
    agents[count].endTurn('ok');
    return agents[count];
  }

  /** The text of the next message that the process gets. */
  async function nextInput(agent: TestSession, count = 1): Promise<string> {
    await waitUntil(() => agent.inputs.length === count);
    return agent.inputs[count - 1].content;
  }

  describe('ownership', () => {
    test('a monitored PR has no owner without the bot, or when the bot does not watch it', () => {
      const id = addPr(7);
      expect(owner(7)).toBeNull();

      setPrShepherdBotEnabled(db, id, true);
      expect(owner(7)).toBeNull();

      setPrShepherdBotEnabled(db, id, false);
      setShepherdBotRunning(db, project.id, true);
      expect(owner(7)).toBeNull();
    });

    test('the bot owns a watched PR, with a waiting trigger', () => {
      const id = addPr(7);
      setPrShepherdBotEnabled(db, id, true);
      setShepherdBotRunning(db, project.id, true);
      expect(owner(7)?.kind).toBe('shepherd_bot');
      expect(owner(7)?.reason).not.toContain('A trigger waits');

      insertShepherdBotTrigger(db, {
        projectId: project.id,
        prUrl: prUrl(7),
        kind: 'pr_changed',
        dueAt: new Date(Date.now() + 60_000),
      });
      expect(owner(7)?.reason).toContain('A trigger waits');
    });

    test('a watched lower PR makes the bot the owner of the stack', () => {
      const lower = addPr(6);
      addPr(7, { baseBranch: 'branch-6' });
      setPrShepherdBotEnabled(db, lower, true);
      setShepherdBotRunning(db, project.id, true);

      expect(owner(7)?.kind).toBe('shepherd_bot');
    });

    test('a draft under preparation is owned by draft preparation', () => {
      const id = addPr(7, { draft: true });
      requestPrDraftPreparations(db, {
        prStatusIds: [id],
        projectId: project.id,
        planUuid: null,
        batchId: 'batch',
        agentEndedAt: new Date().toISOString(),
      });

      expect(owner(7)?.kind).toBe('draft_preparation');
    });

    test('a session on the PR owns it', () => {
      addPr(7);
      new TestSession(server.manager, 'run', { command: 'ci-fix', linkedPrUrl: prUrl(7) });

      expect(owner(7)?.kind).toBe('active_work');
    });

    test('the reports about a PR give the automation status', async () => {
      addPr(7);
      addPr(8);
      setPrShepherdBotEnabled(db, addPr(9), true);
      setShepherdBotRunning(db, project.id, true);
      const agent = await idle('overseer');

      failCi(7);
      expect(await nextInput(agent)).toContain('Automation: No automatic fix owner.');
      agent.endTurn('ok');
      failCi(9);
      expect(await nextInput(agent, 2)).toContain('Do not start a fix. Report or escalate only.');
      agent.endTurn('ok');

      const user = new TestSession(server.manager, 'user-run', {
        command: 'chat',
        linkedPrUrl: prUrl(8),
      });
      user.startAgent();
      user.prompt('p1', 'Continue?');
      expect(await nextInput(agent, 3)).toContain(
        'Automation: Work on this PR or its stack is in progress.'
      );
    });
  });

  test('AS-2: an event turn starts one eligible CI fix, and its report starts no other', async () => {
    addPr(7);
    addPr(8);
    setProjectSetting(db, project.id, 'projectAgent', { enabled: true });
    const agent = await idle('project');
    failCi(7);
    await nextInput(agent);

    const other = await agent.request('StartTimSession', { prompt: 'x' });
    expect(other).toEqual({ ok: false, text: EVENT_TURN_REFUSAL });
    const started = await ciFix(agent);
    expect(started.text).toContain('The work started.');
    expect((await ciFix(agent, 8)).text).toBe(EVENT_TURN_LIMIT_REFUSAL);
    // A repeated request starts nothing, so it needs no action of the turn.
    expect((await ciFix(agent)).text).toContain('tim did not start it again');
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(service.listApprovals(service.getOrCreateMain(projectOwner()).id)).toEqual([]);
    agent.endTurn('I started the fix.');

    const run = new TestSession(server.manager, 'fix-run', {
      command: 'ci-fix',
      launchRequestId: /Launch ID: (\S+)/.exec(started.text)![1],
    });
    run.startAgent();
    run.endTurn('The fix failed.', false);
    run.disconnect();
    const report = await nextInput(agent, 2);
    expect(report).toContain('Event: The action failed.');
    expect(report).toContain('The fix failed.');
    expect((await ciFix(agent)).text).toBe(EVENT_TURN_LIMIT_REFUSAL);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  const projectOwner = (): AgentOwner => ({ role: 'project', projectUuid: project.uuid });

  test('a second event of the same PR starts no second fix', async () => {
    addPr(7);
    const agent = await idle('overseer');
    failCi(7);
    await nextInput(agent);
    expect((await ciFix(agent)).text).toContain('The work started.');
    agent.endTurn('I started the fix.');

    expect(failCi(7)).toBe(false);
    recordPrEvent(db, target(7), { key: 'more', category: 'prCiStatus', status: 'CI failed' });
    await nextInput(agent, 2);
    const second = await ciFix(agent);
    // The same work in progress is the known launch.
    expect(second.text).toContain('tim did not start it again');
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  test('AS-1: the bot keeps its fix, also after escalation and delegation', async () => {
    setPrShepherdBotEnabled(db, addPr(7), true);
    setShepherdBotRunning(db, project.id, true);
    insertShepherdBotTrigger(db, {
      projectId: project.id,
      prUrl: prUrl(7),
      kind: 'pr_changed',
      dueAt: new Date(Date.now() + 60_000),
    });
    setProjectSetting(db, project.id, 'projectAgent', { enabled: true });
    const overseer = await idle('overseer');
    const agent = await idle('project');
    failCi(7);
    const eventId = /Event ID: (\S+)/.exec(await nextInput(agent))![1];

    const refused = await ciFix(agent);
    expect(refused.text).toContain('Nothing was started. The shepherd bot owns automatic fixes');
    expect((await agent.request('EscalateTimEvent', { eventId })).ok).toBe(true);
    agent.endTurn('I escalated it.');
    expect(await nextInput(overseer)).toContain('The shepherd bot owns automatic fixes');
    expect((await ciFix(overseer)).text).toContain('The shepherd bot owns automatic fixes');

    const count = agents.length;
    const delegated = await overseer.request('DelegateToTimAgent', {
      projectUuid: project.uuid,
      request: 'Fix the CI of PR 7',
    });
    expect(delegated.ok).toBe(true);
    await waitUntil(() => agents.length === count + 1);
    expect((await ciFix(agents[count])).text).toContain('The shepherd bot owns automatic fixes');
    expect(spawn).not.toHaveBeenCalled();
  });

  test('a delegated request from an event keeps the limit of one action', async () => {
    addPr(7);
    addPr(8);
    setProjectSetting(db, project.id, 'projectAgent', { enabled: true });
    const overseer = await idle('overseer');
    const agent = await idle('project');
    failCi(7);
    const eventId = /Event ID: (\S+)/.exec(await nextInput(agent))![1];
    await agent.request('EscalateTimEvent', { eventId });
    agent.endTurn('I escalated it.');
    await nextInput(overseer);

    const count = agents.length;
    const request = { projectUuid: project.uuid, request: 'Fix the CI of PR 7' };
    expect((await overseer.request('DelegateToTimAgent', request)).ok).toBe(true);
    const again = await overseer.request('DelegateToTimAgent', { ...request, request: 'More' });
    expect(again.text).toBe(EVENT_TURN_LIMIT_REFUSAL);
    await waitUntil(() => agents.length === count + 1);
    const task = agents[count];

    expect((await task.request('StartTimSession', { prompt: 'x' })).text).toBe(EVENT_TURN_REFUSAL);
    expect((await ciFix(task)).text).toContain('The work started.');
    expect((await ciFix(task, 8)).text).toBe(EVENT_TURN_LIMIT_REFUSAL);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  test('an event gives no approval, and a rejected card does nothing', async () => {
    const planUuid = crypto.randomUUID();
    upsertPlanInTransaction(db, project.id, {
      uuid: planUuid,
      planId: 1,
      title: 'Plan 1',
      status: 'pending',
    });
    addPr(7);
    const agent = await idle('overseer');
    failCi(7);
    await nextInput(agent);
    const main = service.getOrCreateMain({ role: 'overseer' });

    const proposal = await agent.request('DeleteTimPlan', { plan: planUuid });
    expect(proposal.text).toContain('needs the approval of the user');
    const [card] = service.listApprovals(main.id);
    agent.endTurn('I wait.');
    await service.decideApproval(main.id, card.id, 'reject');

    expect(getPlanByUuid(db, planUuid)).not.toBeNull();
    expect(spawn).not.toHaveBeenCalled();
  });
});
