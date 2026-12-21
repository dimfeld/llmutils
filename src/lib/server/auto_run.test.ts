import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { AgentMultiPlan } from '$tim/commands/agent_multi/orchestrator.js';
import { AUTO_RUN_SETTING_KEY, parseAutoRunSetting } from '$tim/auto_run/settings.js';
import { clearConfigCache, loadGlobalConfigForNotifications } from '$tim/configLoader.js';
import { openDatabase } from '$tim/db/database.js';
import { deleteHost } from '$tim/db/host.js';
import { getPlanByUuid } from '$tim/db/plan.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import { writePlanCreate, writeProjectSettingSet } from '$tim/sync/write_router.js';
import { AutoRunScheduler, selectPlansForAvailableSlots, selectQueuedPlans } from './auto_run.js';
import {
  getSkipMessages,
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

  test('counts live sessions and launches against the project limit', () => {
    const plans = [plan(1), plan(2), plan(3), plan(4)];
    expect(
      selectPlansForAvailableSlots(plans, ['1'], ['1'], new Set(['2']), 3).map((p) => p.planId)
    ).toEqual([3]);
    expect(selectPlansForAvailableSlots(plans, ['1', '1'], ['1', '1'], new Set(['2']), 3)).toEqual(
      []
    );
    expect(selectPlansForAvailableSlots(plans, [], [], new Set(), 2).map((p) => p.planId)).toEqual([
      1, 2,
    ]);
  });

  test('holds a dependent plan for any session command without using a runner slot', () => {
    const plans = [plan(1, { status: 'done' }), plan(2, { dependencies: ['1'] }), plan(3)];

    expect(
      selectPlansForAvailableSlots(plans, [], ['1'], new Set(), 2).map(
        (candidate) => candidate.planId
      )
    ).toEqual([3]);
    expect(
      selectPlansForAvailableSlots(plans, [], [], new Set(), 2).map((candidate) => candidate.planId)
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
    // The fake tim records its arguments and exits at once.
    const timPath = path.join(tempDir, 'fake-tim');
    await fs.writeFile(timPath, `#!/bin/sh\necho "$@" > "${tempDir}/launched"\n`, { mode: 0o755 });
    vi.stubEnv('TIM_PATH', timPath);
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

  test.each([
    ['runs a queued plan without a policy', 'any', true, null],
    ['ignores the stored node ID of another machine', 'old-node-id', true, null],
    ['does not run a plan of a project with a default runner host', 'default', false, null],
    ['does not run a plan of a project with a required runner host', 'required', false, null],
    ['does not run a plan when the policy host was removed', 'removed', false, null],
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

    const scheduler = new AutoRunScheduler(db, () => manager);
    await scheduler.runOnce();

    if (runs) {
      // The fake tim does not change the plan, so the scheduler marks it after the exit.
      await vi.waitFor(() => expect(getPlanByUuid(db, planUuid)?.status).toBe('needs_attention'), {
        timeout: 5000,
      });
      expect(await fs.readFile(path.join(tempDir, 'launched'), 'utf8')).toContain('agent 1');
    } else {
      await scheduler.runOnce();
      expect(getPlanByUuid(db, planUuid)?.status).toBe('queued');
      await expect(fs.access(path.join(tempDir, 'launched'))).rejects.toThrow();
    }
    // A skipped project is logged once, not on each run.
    expect(getSkipMessages(info)).toHaveLength(runs || remoteSessionState ? 0 : 1);
    scheduler.stop();
    manager.stop();
    db.close(false);
  });
});
