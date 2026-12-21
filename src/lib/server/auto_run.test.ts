import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { AgentMultiPlan } from '$tim/commands/agent_multi/orchestrator.js';
import { AUTO_RUN_SETTING_KEY, parseAutoRunSetting } from '$tim/auto_run/settings.js';
import { clearConfigCache, loadGlobalConfigForNotifications } from '$tim/configLoader.js';
import { openDatabase } from '$tim/db/database.js';
import { getPlanByUuid } from '$tim/db/plan.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { writePlanCreate, writeProjectSettingSet } from '$tim/sync/write_router.js';
import { AutoRunScheduler, selectPlansForAvailableSlots, selectQueuedPlans } from './auto_run.js';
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
  test('selects queued plans with unfinished tasks and complete dependencies', () => {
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

  test('selects planned taskless plans and excludes taskless stubs and completed tasks', () => {
    const plans = [
      plan(1, { taskCount: 0, planned: true }),
      plan(2, { taskCount: 0, planned: false }),
      plan(3, { taskCount: 0, planned: false, simple: true }),
      plan(4, { taskCount: 2, doneTaskCount: 2, planned: true }),
    ];

    expect(selectQueuedPlans(plans, new Set(), new Set()).map(({ planId }) => planId)).toEqual([
      1, 3,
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

describe('AutoRunScheduler with the node ID of an old sync section', () => {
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
    await fs.writeFile(
      path.join(tempDir, 'config', 'tim', 'config.yml'),
      'sync:\n  role: main\n  nodeId: didev\n  allowedNodes: []\n'
    );
    clearConfigCache();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    clearConfigCache();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test.each([
    ['runs a queued plan of this node', 'didev', true, null],
    ['does not run a queued plan of another node', 'other-node', false, null],
    ['does not run a plan that runs on a remote host', 'didev', false, 'active'],
    ['does not run a plan whose remote host is offline', 'didev', false, 'host_offline'],
  ] as const)('%s', async (_name, runnerNodeId, runs, remoteSessionState) => {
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
      { enabled: true, maxConcurrent: 1, runnerNodeId },
      'latest'
    );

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

    const scheduler = new AutoRunScheduler(db, config, () => manager);
    await scheduler.runOnce();

    if (runs) {
      // The fake tim does not change the plan, so the scheduler marks it after the exit.
      await vi.waitFor(() => expect(getPlanByUuid(db, planUuid)?.status).toBe('needs_attention'), {
        timeout: 5000,
      });
      expect(await fs.readFile(path.join(tempDir, 'launched'), 'utf8')).toContain('agent 1');
    } else {
      expect(getPlanByUuid(db, planUuid)?.status).toBe('queued');
      await expect(fs.access(path.join(tempDir, 'launched'))).rejects.toThrow();
    }
    scheduler.stop();
    manager.stop();
    db.close(false);
  });
});
