import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { AgentMultiPlan } from '$tim/commands/agent_multi/orchestrator.js';
import { AUTO_RUN_SETTING_KEY, parseAutoRunSetting } from '$tim/auto_run/settings.js';
import { clearConfigCache, loadGlobalConfigForNotifications } from '$tim/configLoader.js';
import type { TimConfig } from '$tim/configSchema.js';
import type { Database } from 'bun:sqlite';
import { openDatabase } from '$tim/db/database.js';
import { createRunnerHost, deleteHost, ensureServerHost } from '$tim/db/host.js';
import { getPlanByUuid } from '$tim/db/plan.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import { listAutoRunLaunches } from '$tim/db/auto_run_launch.js';
import { storeRemoteJob } from '$tim/db/job.js';
import { setProjectHostLocation } from '$tim/db/project_host_location.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import type { SpawnDetachedTimProcess } from '$tim/launch/spawn_process.js';
import {
  writePlanCreate,
  writePlanSetStatus,
  writeProjectSettingSet,
} from '$tim/sync/write_router.js';
import { RunnerTestServer, waitUntil, type TestRunner } from '#lib/test-utils/runner_connection.js';
import type { ServerToRunnerMessage } from '$tim/runner/protocol.js';
import { clearUncertainLaunch, resetLaunchLockState, reserveLaunch } from './launch_lock.js';
import { setRemoteLaunchClient, setRunnerHub } from './session_context.js';
import { AutoRunScheduler, selectPlansForAvailableSlots, selectQueuedPlans } from './auto_run.js';
import {
  getSkipMessages,
  setInvalidHostPolicy,
  setProviderHostPolicy,
  setRunnerHostPolicy,
  TEST_RUNNER_HOST_ID,
} from './host_policy.test-helpers.js';
import { SessionManager } from './session_manager.js';

function plan(planId: number, overrides: Partial<AgentMultiPlan> = {}): AgentMultiPlan {
  const taskCount = overrides.taskCount ?? 1;
  return {
    uuid: String(planId),
    planId,
    title: null,
    status: 'queued',
    taskCount,
    doneTaskCount: 0,
    planned: taskCount > 0,
    dependencies: [],
    ...overrides,
  };
}

describe('automatic plan selection', () => {
  test('selects queued runnable plans with complete dependencies', () => {
    const plans = [
      plan(1, { status: 'done' }),
      plan(2, { dependencies: ['1'] }),
      plan(3, { dependencies: ['4'] }),
      plan(4, { status: 'in_progress' }),
      plan(5, { taskCount: 0 }),
      plan(6, { basePlanUuid: '1' }),
      plan(7, { dependencies: ['missing'] }),
      plan(8, { epic: true }),
    ];

    expect(
      selectQueuedPlans(plans, new Set(['6']), new Set()).map((candidate) => candidate.planId)
    ).toEqual([2]);
  });

  test('waits for dependency and base plan sessions to close', () => {
    const plans = [
      plan(1, { status: 'needs_review' }),
      plan(2, { status: 'done' }),
      plan(3, { dependencies: ['1', '2'] }),
      plan(4, { basePlanUuid: '1' }),
    ];

    expect(
      selectQueuedPlans(plans, new Set(), new Set(['1'])).map((candidate) => candidate.planId)
    ).toEqual([]);
    expect(
      selectQueuedPlans(plans, new Set(), new Set()).map((candidate) => candidate.planId)
    ).toEqual([3, 4]);
  });

  test('selects runnable plans regardless of task done counts and excludes stubs', () => {
    const plans = [
      plan(1, { taskCount: 0, planned: true }),
      plan(2, { taskCount: 0, planned: false }),
      plan(3, { taskCount: 0, planned: false, simple: true }),
      plan(4, { taskCount: 2, doneTaskCount: 2, planned: true }),
    ];

    expect(selectQueuedPlans(plans, new Set(), new Set()).map(({ planId }) => planId)).toEqual([
      1, 3, 4,
    ]);
  });

  test('requires an explicit positive limit when enabled', () => {
    expect(parseAutoRunSetting({ enabled: true, maxConcurrent: null })).toBeNull();
    expect(parseAutoRunSetting({ enabled: true, maxConcurrent: 0 })).toBeNull();
    expect(parseAutoRunSetting({ enabled: true, maxConcurrent: 2.5 })).toBeNull();
    expect(parseAutoRunSetting({ enabled: true, maxConcurrent: 2 })).toEqual({
      enabled: true,
      maxConcurrent: 2,
    });
  });

  test('counts each occupied plan one time against the project limit', () => {
    const plans = [plan(1), plan(2), plan(3), plan(4)];
    expect(
      selectPlansForAvailableSlots(plans, ['1', '1', '2', 'other'], ['1'], 3).map((p) => p.planId)
    ).toEqual([3]);
    expect(selectPlansForAvailableSlots(plans, ['1', '2', '3'], [], 3)).toEqual([]);
    expect(selectPlansForAvailableSlots(plans, [], [], 2).map((p) => p.planId)).toEqual([1, 2]);
  });

  test('filters plans with unavailable links before applying the concurrency limit', () => {
    const plans = [plan(1), plan(2)];
    expect(
      selectPlansForAvailableSlots(plans, [], [], 1, (candidate) => candidate.planId !== 1).map(
        ({ planId }) => planId
      )
    ).toEqual([2]);
  });

  test('holds a dependent plan for any session command without using a runner slot', () => {
    const plans = [plan(1, { status: 'done' }), plan(2, { dependencies: ['1'] }), plan(3)];

    expect(
      selectPlansForAvailableSlots(plans, [], ['1'], 2).map((candidate) => candidate.planId)
    ).toEqual([3]);
    expect(
      selectPlansForAvailableSlots(plans, [], [], 2).map((candidate) => candidate.planId)
    ).toEqual([2, 3]);
  });
});

describe('AutoRunScheduler', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-auto-run-test-'));
    vi.stubEnv('XDG_CONFIG_HOME', path.join(tempDir, 'config'));
    vi.stubEnv('XDG_CACHE_HOME', path.join(tempDir, 'cache'));
    vi.stubEnv('XDG_STATE_HOME', path.join(tempDir, 'state'));
    vi.stubEnv('TIM_LOAD_GLOBAL_CONFIG', undefined);
    await fs.mkdir(path.join(tempDir, 'config', 'tim'), { recursive: true });
    await fs.writeFile(path.join(tempDir, 'config', 'tim', 'config.yml'), 'nodeId: didev\n');
    clearConfigCache();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    clearConfigCache();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('marks a plan whose confirmed server run ended without a job', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    resetLaunchLockState();
    const db = openDatabase(path.join(tempDir, 'tim.db'));
    const config = await loadGlobalConfigForNotifications();
    const repoDir = path.join(tempDir, 'repo');
    await fs.mkdir(repoDir);
    const project = getOrCreateProject(db, 'auto-run-repo', { origin: 'created' });
    recordWorkspace(db, {
      projectId: project.id,
      workspacePath: repoDir,
      workspaceType: 'primary',
    });
    const planUuid = crypto.randomUUID();
    await writePlanCreate(db, config, {
      projectUuid: project.uuid,
      planUuid,
      numericPlanId: 1,
      title: 'Queued plan',
      status: 'queued',
      tasks: [{ title: 'Task', description: '' }],
    });
    await writeProjectSettingSet(
      db,
      config,
      project.id,
      AUTO_RUN_SETTING_KEY,
      { enabled: true, maxConcurrent: 1 },
      'latest'
    );
    const manager = new SessionManager(db, { autoPruneIntervalMs: 0 });
    // The process starts, and stops after the early-exit window before it records a job.
    const spawn = vi.fn<SpawnDetachedTimProcess>(async () => ({ success: true }));
    let clock = Date.now();
    const scheduler = new AutoRunScheduler(db, () => manager, {
      spawn,
      now: () => new Date(clock),
    });
    await scheduler.runOnce();
    await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));

    resetLaunchLockState();
    clock += 60 * 60 * 1000;
    await scheduler.runOnce();
    await scheduler.runOnce();

    expect(getPlanByUuid(db, planUuid)?.status).toBe('needs_attention');
    expect(listAutoRunLaunches(db)).toEqual([]);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  test('skips an offline linked host before the queue limit, then starts a plan on its default host', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const db = openDatabase(path.join(tempDir, 'tim.db'));
    const config = await loadGlobalConfigForNotifications();
    const repoDir = path.join(tempDir, 'repo');
    await fs.mkdir(repoDir);
    const project = getOrCreateProject(db, 'auto-run-mixed-hosts', {
      origin: 'created',
      lastGitRoot: repoDir,
    });
    ensureServerHost(db, {
      hostId: 'server-node',
      name: 'Server',
      platform: 'linux',
      version: '1',
    });
    createRunnerHost(db, { hostId: 'mac-laptop', name: 'Mac' });
    recordWorkspace(db, {
      projectId: project.id,
      workspacePath: repoDir,
      workspaceType: 'primary',
    });
    setProjectHostLocation(db, {
      projectId: project.id,
      hostId: 'mac-laptop',
      path: '/Users/me/repo',
      state: 'ready',
    });
    setProjectSetting(db, project.id, 'hostPolicy', { mode: 'default', hostId: 'server-node' });

    const linkedUuid = crypto.randomUUID();
    const defaultUuid = crypto.randomUUID();
    await writePlanCreate(db, config, {
      projectUuid: project.uuid,
      planUuid: linkedUuid,
      numericPlanId: 1,
      title: 'Use the Mac',
      status: 'queued',
      hostId: 'mac-laptop',
      tasks: [{ title: 'Task', description: '' }],
    });
    await writePlanCreate(db, config, {
      projectUuid: project.uuid,
      planUuid: defaultUuid,
      numericPlanId: 2,
      title: 'Use the server',
      status: 'queued',
      tasks: [{ title: 'Task', description: '' }],
    });
    await writeProjectSettingSet(
      db,
      config,
      project.id,
      AUTO_RUN_SETTING_KEY,
      { enabled: true, maxConcurrent: 1 },
      'latest'
    );

    const manager = new SessionManager(db, { autoPruneIntervalMs: 0 });
    const spawn = vi.fn<SpawnDetachedTimProcess>(async () => ({ success: true, earlyExit: true }));
    const scheduler = new AutoRunScheduler(db, () => manager, { spawn });
    await scheduler.runOnce();

    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    await waitUntil(() => listAutoRunLaunches(db).length === 0);
    expect(spawn.mock.calls[0][0].args.slice(0, 2)).toEqual(['agent', '2']);
    expect(getPlanByUuid(db, linkedUuid)?.status).toBe('queued');
    expect(getPlanByUuid(db, defaultUuid)?.host_id).toBeNull();

    scheduler.stop();
    manager.stop();
    db.close(false);
  });

  test.each([
    ['runs a queued plan without a policy', 'any', true, null],
    ['ignores the stored node ID of another machine', 'old-node-id', true, null],
    ['does not run a plan of a project with a default runner host', 'default', false, null],
    ['does not run a plan of a project with a required runner host', 'required', false, null],
    ['does not run a plan when the policy host was removed', 'removed', false, null],
    ['does not run a plan of a project with a default provider', 'provider', false, null],
    ['does not run a plan of a project with an invalid policy', 'invalid', false, null],
    ['does not run a plan of a project that is not on the server', 'no-workspace', false, null],
    ['does not run a plan that runs on a remote host', 'any', false, 'active'],
    ['does not run a plan whose remote host is offline', 'any', false, 'host_offline'],
  ] as const)('%s', async (_name, setup, runs, remoteSessionState) => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const db = openDatabase(path.join(tempDir, 'tim.db'));
    const config = await loadGlobalConfigForNotifications();
    const repoDir = path.join(tempDir, 'repo');
    await fs.mkdir(repoDir);
    const project = getOrCreateProject(db, 'auto-run-repo', {
      origin: 'created',
      lastGitRoot: repoDir,
    });
    const planUuid = crypto.randomUUID();
    await writePlanCreate(db, config, {
      projectUuid: project.uuid,
      planUuid,
      numericPlanId: 1,
      title: 'Queued plan',
      status: 'queued',
      tasks: [{ title: 'Task', description: '' }],
    });
    await writeProjectSettingSet(
      db,
      config,
      project.id,
      AUTO_RUN_SETTING_KEY,
      {
        enabled: true,
        maxConcurrent: 1,
        ...(setup === 'old-node-id' ? { runnerNodeId: 'other-node' } : {}),
      },
      'latest'
    );
    if (setup !== 'no-workspace') {
      recordWorkspace(db, {
        projectId: project.id,
        workspacePath: repoDir,
        workspaceType: 'primary',
      });
    }
    if (setup === 'default' || setup === 'required' || setup === 'removed') {
      setRunnerHostPolicy(db, project.id, setup === 'default' ? 'default' : 'required');
      if (setup === 'removed') deleteHost(db, TEST_RUNNER_HOST_ID);
    }
    if (setup === 'provider') setProviderHostPolicy(db, project.id, 'default');
    if (setup === 'invalid') setInvalidHostPolicy(db, project.id);

    const manager = new SessionManager(db, { autoPruneIntervalMs: 0 });
    if (remoteSessionState) {
      // The same plan runs as an agent session on a remote host.
      manager.handleWebSocketConnect('laptop:s1', () => {}, undefined, {
        hostId: 'laptop',
        hostName: 'Laptop',
      });
      manager.handleWebSocketMessage('laptop:s1', {
        type: 'session_info',
        sessionId: 's1',
        command: 'agent',
        planUuid,
      });
      if (remoteSessionState === 'host_offline') {
        manager.markHostOffline('laptop:s1');
      }
    }

    // The fake process exits at once, without a change of the plan.
    const spawn = vi.fn<SpawnDetachedTimProcess>(async () => ({ success: true, earlyExit: true }));
    const scheduler = new AutoRunScheduler(db, () => manager, { spawn });
    await scheduler.runOnce();

    if (runs) {
      await vi.waitFor(() => expect(getPlanByUuid(db, planUuid)?.status).toBe('needs_attention'), {
        timeout: 5000,
      });
      expect(spawn.mock.calls[0][0].args.slice(0, 2)).toEqual(['agent', '1']);
    } else {
      await scheduler.runOnce();
      expect(getPlanByUuid(db, planUuid)?.status).toBe('queued');
      expect(spawn).not.toHaveBeenCalled();
    }
    // A skipped project is logged once, not on each run.
    expect(getSkipMessages(info)).toHaveLength(runs || remoteSessionState ? 0 : 1);
    scheduler.stop();
    manager.stop();
    db.close(false);
  });
});

describe('AutoRunScheduler on a runner host', () => {
  let tempDir: string;
  let db: Database;
  let server: RunnerTestServer;
  let config: TimConfig;
  let projectId: number;
  let projectUuid: string;
  let clock: number;
  const schedulers: AutoRunScheduler[] = [];

  type LaunchRequest = Extract<ServerToRunnerMessage, { type: 'launch_request' }>;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-auto-run-host-test-'));
    vi.stubEnv('XDG_CONFIG_HOME', path.join(tempDir, 'config'));
    vi.stubEnv('XDG_CACHE_HOME', path.join(tempDir, 'cache'));
    vi.stubEnv('TIM_LOAD_GLOBAL_CONFIG', undefined);
    clearConfigCache();
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    resetLaunchLockState();
    clock = Date.now();
    db = openDatabase(path.join(tempDir, 'tim.db'));
    config = await loadGlobalConfigForNotifications();
    // The project is only on the runner host.
    const project = getOrCreateProject(db, 'runner-only-repo', { origin: 'created' });
    projectId = project.id;
    projectUuid = project.uuid;
    server = new RunnerTestServer(db);
    server.addHost('laptop', 'Laptop');
    setRunnerHub(server.hub);
    setRemoteLaunchClient(server.client);
    setProjectHostLocation(db, {
      projectId,
      hostId: 'laptop',
      path: '/home/me/repo',
      state: 'ready',
    });
    setProjectSetting(db, projectId, 'hostPolicy', { mode: 'required', hostId: 'laptop' });
    await writeProjectSettingSet(
      db,
      config,
      projectId,
      AUTO_RUN_SETTING_KEY,
      { enabled: true, maxConcurrent: 1 },
      'latest'
    );
  });

  afterEach(async () => {
    for (const scheduler of schedulers.splice(0)) scheduler.stop();
    setRunnerHub(null);
    setRemoteLaunchClient(null);
    server.stop();
    resetLaunchLockState();
    db.close(false);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    clearConfigCache();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function addPlan(numericPlanId: number, hostId?: string, tags?: string[]): Promise<string> {
    const planUuid = crypto.randomUUID();
    await writePlanCreate(db, config, {
      projectUuid,
      planUuid,
      numericPlanId,
      title: `Plan ${numericPlanId}`,
      status: 'queued',
      hostId,
      tags,
      tasks: [{ title: 'Task', description: '' }],
    });
    return planUuid;
  }

  function scheduler(): AutoRunScheduler {
    const created = new AutoRunScheduler(db, () => server.manager, { now: () => new Date(clock) });
    schedulers.push(created);
    return created;
  }

  function status(planUuid: string): string | undefined {
    return getPlanByUuid(db, planUuid)?.status;
  }

  const requests: LaunchRequest[] = [];
  async function connect(
    answer: { ok: boolean; error?: string } = { ok: true }
  ): Promise<TestRunner> {
    requests.length = 0;
    return await server.connect('laptop', (message, runner) => {
      if (message.type !== 'launch_request') return;
      requests.push(message);
      runner.send({ type: 'launch_result', requestId: message.requestId, ...answer });
    });
  }

  function reportJob(
    planUuid: string,
    requestId: string,
    jobStatus: 'running' | 'completed' | 'failed',
    uuid = 'job-1'
  ): void {
    storeRemoteJob(db, 'laptop', {
      uuid,
      projectUuid,
      jobType: 'agent',
      planId: 1,
      planUuid,
      planTitle: null,
      prUrl: null,
      prNumber: null,
      workspacePath: null,
      gitRemote: null,
      buildSha: null,
      buildTime: null,
      binaryPath: null,
      launchRequestId: requestId,
      status: jobStatus,
      startedAt: new Date(clock).toISOString(),
      finishedAt: jobStatus === 'running' ? null : new Date(clock).toISOString(),
    });
  }

  async function startRun(auto: AutoRunScheduler): Promise<string> {
    await auto.runOnce();
    await waitUntil(() => requests.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    return requests[0].requestId;
  }

  test('waits for an offline host without a fallback, then starts one time', async () => {
    const planUuid = await addPlan(1);
    const auto = scheduler();
    await auto.runOnce();
    await auto.runOnce();
    expect(status(planUuid)).toBe('queued');
    expect(listAutoRunLaunches(db)).toEqual([]);
    expect(getSkipMessages(vi.mocked(console.info))).toHaveLength(1);

    await connect();
    await startRun(auto);
    await auto.runOnce();
    expect(requests).toHaveLength(1);
    expect(requests[0].launch).toMatchObject({
      kind: 'plan-action',
      planUuid,
      action: { type: 'agent' },
      target: { path: '/home/me/repo' },
    });
    expect(status(planUuid)).toBe('queued');
  });

  test('starts a linked plan on its host when the project default is offline', async () => {
    server.addHost('desk', 'Desk');
    setProjectSetting(db, projectId, 'hostPolicy', { mode: 'default', hostId: 'desk' });
    const planUuid = await addPlan(1, 'laptop');
    await connect();

    const requestId = await startRun(scheduler());

    expect(requests[0].requestId).toBe(requestId);
    expect(requests[0].launch).toMatchObject({
      kind: 'plan-action',
      planUuid,
      target: { path: '/home/me/repo' },
    });
    expect(listAutoRunLaunches(db)).toMatchObject([{ plan_uuid: planUuid, host_id: 'laptop' }]);
    expect(status(planUuid)).toBe('queued');
  });

  test('starts a tagged plan on the host of its tag rule, without a plan link', async () => {
    server.addHost('desk', 'Desk');
    setProjectSetting(db, projectId, 'hostPolicy', { mode: 'default', hostId: 'desk' });
    setProjectSetting(db, projectId, 'tagHostRules', [{ tag: 'gpu', hostId: 'laptop' }]);
    const planUuid = await addPlan(1, undefined, ['gpu']);
    await connect();

    await startRun(scheduler());

    expect(requests[0].launch).toMatchObject({ planUuid, target: { path: '/home/me/repo' } });
    expect(listAutoRunLaunches(db)).toMatchObject([{ plan_uuid: planUuid, host_id: 'laptop' }]);
    expect(getPlanByUuid(db, planUuid)?.host_id).toBeNull();
  });

  test('keeps a full queue waiting until the run ends, also with a late job result', async () => {
    const first = await addPlan(1);
    const second = await addPlan(2);
    await connect();
    const auto = scheduler();
    const requestId = await startRun(auto);

    // No job arrived yet. The reservation keeps the slot.
    await auto.runOnce();
    expect(requests).toHaveLength(1);
    expect(status(first)).toBe('queued');

    await writePlanSetStatus(db, config, projectUuid, first, 'in_progress');
    reportJob(first, requestId, 'running');
    await auto.runOnce();
    expect(requests).toHaveLength(1);

    await writePlanSetStatus(db, config, projectUuid, first, 'needs_review');
    reportJob(first, requestId, 'completed');
    await auto.runOnce();
    await waitUntil(() => requests.length === 2);
    expect(status(first)).toBe('needs_review');
    expect(requests[1].launch).toMatchObject({ planUuid: second });
  });

  test('marks a plan when its run ended and the plan is not finished', async () => {
    const planUuid = await addPlan(1);
    await connect();
    const auto = scheduler();
    const requestId = await startRun(auto);
    await writePlanSetStatus(db, config, projectUuid, planUuid, 'in_progress');
    // For example a process that died with a reboot: the runner reports its job as failed.
    reportJob(planUuid, requestId, 'failed');
    await auto.runOnce();
    expect(status(planUuid)).toBe('needs_attention');
    expect(listAutoRunLaunches(db)).toEqual([]);
  });

  test('marks a plan after a confirmed start failure', async () => {
    const planUuid = await addPlan(1);
    await connect({ ok: false, error: 'The directory does not exist.' });
    await scheduler().runOnce();
    await waitUntil(() => status(planUuid) === 'needs_attention');
    expect(listAutoRunLaunches(db)).toEqual([]);
  });

  test('keeps the slot through a disconnect and a server restart', async () => {
    const planUuid = await addPlan(1);
    await addPlan(2);
    const runner = await connect();
    const requestId = await startRun(scheduler());
    await runner.close();
    clock += 60 * 60 * 1000;

    // A restart of the server: no reservation in memory and no session.
    resetLaunchLockState();
    const restarted = scheduler();
    await restarted.runOnce();
    expect(listAutoRunLaunches(db)).toMatchObject([{ plan_uuid: planUuid, request_id: requestId }]);

    await connect();
    await restarted.runOnce();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(requests).toEqual([]);
    expect(status(planUuid)).toBe('queued');

    reportJob(planUuid, requestId, 'running');
    clock += 60 * 60 * 1000;
    await restarted.runOnce();
    expect(listAutoRunLaunches(db)).toMatchObject([{ job_uuid: 'job-1' }]);
    expect(requests).toEqual([]);
  });

  test('frees the slot of an unknown launch only when the user clears it', async () => {
    const planUuid = await addPlan(1);
    const runner = await connect();
    const requestId = await startRun(scheduler());
    await runner.close();
    resetLaunchLockState();
    const restarted = scheduler();
    await restarted.runOnce();
    expect(listAutoRunLaunches(db)).toHaveLength(1);

    expect(clearUncertainLaunch(db, requestId)).toBe(true);
    expect(listAutoRunLaunches(db)).toEqual([]);
    expect(status(planUuid)).toBe('queued');
  });

  test('leaves a plan queued while the user has a launch for it', async () => {
    const planUuid = await addPlan(1);
    await connect();
    reserveLaunch(db, { command: 'generate', planUuids: [planUuid] });
    await scheduler().runOnce();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(requests).toEqual([]);
    expect(status(planUuid)).toBe('queued');
  });

  test('leaves the plans queued for a runner with an older version', async () => {
    const planUuid = await addPlan(1);
    await server.connect('laptop', undefined, []);
    await scheduler().runOnce();
    expect(status(planUuid)).toBe('queued');
    expect(getSkipMessages(vi.mocked(console.info))).toEqual([
      expect.stringContaining('Update tim on host Laptop.'),
    ]);
  });
});
