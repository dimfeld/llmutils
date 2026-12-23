import fs from 'node:fs';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { PlanRow } from '../../db/plan.js';
import type { AgentMultiPlan } from './orchestrator.js';

const mocks = vi.hoisted(() => ({
  getGitRoot: vi.fn(),
  resolveProjectContext: vi.fn(),
  getDatabase: vi.fn(),
  getProjectSetting: vi.fn(),
  getProjectById: vi.fn(),
  beginSyncBatch: vi.fn(),
  addPlanSetScalarToBatch: vi.fn(),
  loadEffectiveConfig: vi.fn(),
  getPlanByPlanId: vi.fn(),
  getPlanByUuid: vi.fn(),
  getAgentMultiPlansForProject: vi.fn(),
  buildWorkspaceCommandEnv: vi.fn(async () => ({ PATH: '/usr/bin' })),
  isTunnelActive: vi.fn(),
  createLogFile: vi.fn(() => ({ fd: 7, path: '/tmp/agent-multi-child.log' })),
  runWithHeadlessAdapterIfEnabled: vi.fn(),
  updateHeadlessSessionInfo: vi.fn(),
  multiAgentRunnerConstructor: vi.fn(),
  multiAgentRunnerRun: vi.fn(),
}));

vi.mock('../../../common/env.js', () => ({
  buildWorkspaceCommandEnv: mocks.buildWorkspaceCommandEnv,
}));

vi.mock('../../../common/log_files.js', () => ({
  createLogFile: mocks.createLogFile,
}));

vi.mock('../../../common/git.js', () => ({
  getGitRoot: mocks.getGitRoot,
}));

vi.mock('../../plan_materialize.js', () => ({
  resolveProjectContext: mocks.resolveProjectContext,
}));

vi.mock('../../db/project_settings.js', () => ({ getProjectSetting: mocks.getProjectSetting }));
vi.mock('../../db/project.js', () => ({ getProjectById: mocks.getProjectById }));
vi.mock('../../configLoader.js', () => ({ loadEffectiveConfig: mocks.loadEffectiveConfig }));
vi.mock('../../sync/write_router.js', () => ({
  beginSyncBatch: mocks.beginSyncBatch,
  addPlanSetScalarToBatch: mocks.addPlanSetScalarToBatch,
}));

vi.mock('../../db/database.js', () => ({
  getDatabase: mocks.getDatabase,
}));

vi.mock('../../db/plan.js', () => ({
  getPlanByPlanId: mocks.getPlanByPlanId,
  getPlanByUuid: mocks.getPlanByUuid,
}));

vi.mock('./plan_loader.js', () => ({
  getAgentMultiPlansForProject: mocks.getAgentMultiPlansForProject,
}));

vi.mock('../../../logging/tunnel_client.js', () => ({
  isTunnelActive: mocks.isTunnelActive,
}));

vi.mock('../../headless.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../headless.js')>();
  return {
    ...actual,
    runWithHeadlessAdapterIfEnabled: mocks.runWithHeadlessAdapterIfEnabled,
    updateHeadlessSessionInfo: mocks.updateHeadlessSessionInfo,
  };
});

vi.mock('./orchestrator.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./orchestrator.js')>();
  return {
    ...actual,
    MultiAgentRunner: class {
      constructor(options: ConstructorParameters<typeof actual.MultiAgentRunner>[0]) {
        mocks.multiAgentRunnerConstructor(options);
      }

      async run(): Promise<{ success: boolean; states: Map<string, never> }> {
        return mocks.multiAgentRunnerRun();
      }
    },
  };
});

import { buildWorkspaceCommandEnv } from '../../../common/env.js';
import { buildChildAgentArgs, createBunSpawnAgent, handleAgentMultiCommand } from './command.js';

function makeAgentPlan(overrides: Partial<AgentMultiPlan> = {}): AgentMultiPlan {
  return {
    uuid: 'plan-101',
    planId: 101,
    title: 'Child 101',
    status: 'pending',
    taskCount: 1,
    doneTaskCount: 0,
    planned: true,
    dependencies: [],
    parentUuid: 'epic-1',
    ...overrides,
  };
}

function makePlanRow(overrides: Partial<PlanRow> = {}): PlanRow {
  return {
    uuid: 'epic-1',
    project_id: 123,
    plan_id: 100,
    title: 'Epic 100',
    goal: null,
    note: null,
    details: null,
    status: 'pending',
    priority: 'medium',
    branch: null,
    simple: null,
    tdd: null,
    discovered_from: null,
    issue: null,
    pull_request: null,
    assigned_to: null,
    base_branch: null,
    base_commit: null,
    base_change_id: null,
    temp: null,
    docs: null,
    changed_files: null,
    plan_generated_at: null,
    review_issues: null,
    docs_updated_at: null,
    lessons_applied_at: null,
    parent_uuid: null,
    base_plan_uuid: null,
    epic: 1,
    revision: 1,
    created_at: '2026-05-15T00:00:00.000Z',
    updated_at: '2026-05-15T00:00:00.000Z',
    ...overrides,
  };
}

describe('agent-multi command', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('TIM_PATH', '');
    mocks.getProjectSetting.mockReturnValue(null);
    mocks.getGitRoot.mockResolvedValue('/repo');
    mocks.resolveProjectContext.mockResolvedValue({ projectId: 123 });
    mocks.getDatabase.mockReturnValue({ __db: true });
    mocks.getPlanByPlanId.mockReturnValue(null);
    mocks.getPlanByUuid.mockReturnValue(null);
    mocks.getAgentMultiPlansForProject.mockReturnValue([]);
    mocks.isTunnelActive.mockReturnValue(false);
    mocks.runWithHeadlessAdapterIfEnabled.mockImplementation(async (options: any) =>
      options.callback()
    );
    mocks.multiAgentRunnerRun.mockResolvedValue({ success: true, states: new Map() });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  test('createBunSpawnAgent adds safe child flags for plain CLI defaults', async () => {
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue({
      exited: Promise.resolve(0),
      pid: 1234,
    } as never);
    const closeSpy = vi.spyOn(fs, 'closeSync').mockImplementation(() => {});

    const spawnAgent = await createBunSpawnAgent({ cwd: '/tmp/repo' });

    const result = await spawnAgent(101, '/tmp/repo');

    expect(result.pid).toBe(1234);
    expect(buildWorkspaceCommandEnv).toHaveBeenCalledWith('/tmp/repo', undefined, {
      inheritedEnv: expect.any(Object),
    });
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const [args, options] = spawnSpy.mock.calls[0];
    expect(args).toEqual(['tim', 'agent', '101', '--auto-workspace', '--no-terminal-input']);
    expect(options).toMatchObject({
      cwd: '/tmp/repo',
      env: { PATH: '/usr/bin' },
      stdin: 'ignore',
      stdout: 7,
      stderr: 7,
      detached: true,
    });
    expect(closeSpy).toHaveBeenCalledWith(7);
  });

  test('createBunSpawnAgent uses and preserves TIM_PATH', async () => {
    vi.stubEnv('TIM_PATH', '/opt/tim/bin/tim');
    mocks.buildWorkspaceCommandEnv.mockResolvedValue({ PATH: '/usr/bin' });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue({
      exited: Promise.resolve(0),
      pid: 1234,
    } as never);
    vi.spyOn(fs, 'closeSync').mockImplementation(() => {});

    const spawnAgent = await createBunSpawnAgent({ cwd: '/tmp/repo' });
    await spawnAgent(101, '/tmp/repo');

    expect(spawnSpy.mock.calls[0][0]).toEqual([
      '/opt/tim/bin/tim',
      'agent',
      '101',
      '--auto-workspace',
      '--no-terminal-input',
    ]);
    expect(buildWorkspaceCommandEnv).toHaveBeenCalledWith('/tmp/repo', undefined, {
      inheritedEnv: expect.objectContaining({ TIM_PATH: '/opt/tim/bin/tim' }),
    });
  });

  test('createBunSpawnAgent builds env per child cwd without parent-rendered tim context', async () => {
    vi.stubEnv('TIM_PLAN_ID', 'parent-plan');
    vi.stubEnv('TIM_WORKSPACE_ID', 'parent-workspace');
    vi.stubEnv('TIM_BRANCH', 'parent-branch');
    vi.stubEnv('TIM_EXECUTOR', 'parent-executor');
    vi.stubEnv('TIM_DATABASE_NAME', 'parent-rendered-custom');
    vi.stubEnv('TIM_DATABASE_FILENAME', 'shared-agent-multi.db');
    vi.stubEnv('TIM_LOAD_GLOBAL_CONFIG', '0');
    vi.stubEnv('TIM_OUTPUT_SOCKET', '/tmp/tim.sock');
    vi.stubEnv('TIM_RUNNER_SERVER_URL', 'https://tim.example.com');
    vi.stubEnv('TIM_RUNNER_TOKEN', 'host-token');
    vi.stubEnv('TIM_SUMMARY_ENABLED', '1');
    vi.stubEnv('TIM_PATH', '/opt/tim/bin/tim');
    vi.stubEnv('NON_TIM_VALUE', 'kept');
    mocks.buildWorkspaceCommandEnv.mockResolvedValueOnce({ PATH: '/usr/bin', CHILD: 'one' });
    mocks.buildWorkspaceCommandEnv.mockResolvedValueOnce({ PATH: '/usr/bin', CHILD: 'two' });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue({
      exited: Promise.resolve(0),
      pid: 1234,
    } as never);
    vi.spyOn(fs, 'closeSync').mockImplementation(() => {});

    const spawnAgent = await createBunSpawnAgent({ cwd: '/tmp/repo' });

    await spawnAgent(101, '/tmp/child-a');
    await spawnAgent(102, '/tmp/child-b');

    expect(buildWorkspaceCommandEnv).toHaveBeenCalledTimes(2);
    expect(buildWorkspaceCommandEnv).toHaveBeenNthCalledWith(1, '/tmp/child-a', undefined, {
      inheritedEnv: expect.objectContaining({
        TIM_DATABASE_FILENAME: 'shared-agent-multi.db',
        TIM_LOAD_GLOBAL_CONFIG: '0',
        TIM_OUTPUT_SOCKET: '/tmp/tim.sock',
        TIM_PATH: '/opt/tim/bin/tim',
        NON_TIM_VALUE: 'kept',
      }),
    });
    expect(buildWorkspaceCommandEnv).toHaveBeenNthCalledWith(2, '/tmp/child-b', undefined, {
      inheritedEnv: expect.objectContaining({
        TIM_DATABASE_FILENAME: 'shared-agent-multi.db',
        TIM_LOAD_GLOBAL_CONFIG: '0',
        TIM_OUTPUT_SOCKET: '/tmp/tim.sock',
        TIM_PATH: '/opt/tim/bin/tim',
        NON_TIM_VALUE: 'kept',
      }),
    });

    const inheritedEnv = vi.mocked(buildWorkspaceCommandEnv).mock.calls[0][2]?.inheritedEnv;
    expect(inheritedEnv).not.toHaveProperty('TIM_PLAN_ID');
    expect(inheritedEnv).not.toHaveProperty('TIM_WORKSPACE_ID');
    expect(inheritedEnv).not.toHaveProperty('TIM_BRANCH');
    expect(inheritedEnv).not.toHaveProperty('TIM_EXECUTOR');
    expect(inheritedEnv).not.toHaveProperty('TIM_DATABASE_NAME');
    expect(inheritedEnv).toMatchObject({
      TIM_DATABASE_FILENAME: 'shared-agent-multi.db',
      TIM_LOAD_GLOBAL_CONFIG: '0',
      TIM_OUTPUT_SOCKET: '/tmp/tim.sock',
      TIM_RUNNER_SERVER_URL: 'https://tim.example.com',
      TIM_RUNNER_TOKEN: 'host-token',
      TIM_SUMMARY_ENABLED: '1',
      TIM_PATH: '/opt/tim/bin/tim',
      NON_TIM_VALUE: 'kept',
    });
    expect(spawnSpy.mock.calls[0][1]?.env).toEqual({ PATH: '/usr/bin', CHILD: 'one' });
    expect(spawnSpy.mock.calls[1][1]?.env).toEqual({ PATH: '/usr/bin', CHILD: 'two' });
  });

  test('createBunSpawnAgent rejects before spawning when child env construction fails', async () => {
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue({
      exited: Promise.resolve(0),
      pid: 1234,
    } as never);
    const closeSpy = vi.spyOn(fs, 'closeSync').mockImplementation(() => {});
    mocks.buildWorkspaceCommandEnv.mockRejectedValueOnce(new Error('bad env template'));

    const spawnAgent = await createBunSpawnAgent({ cwd: '/tmp/repo' });

    await expect(spawnAgent(101, '/tmp/child-a')).rejects.toThrow('bad env template');
    expect(buildWorkspaceCommandEnv).toHaveBeenCalledWith('/tmp/child-a', undefined, {
      inheritedEnv: expect.any(Object),
    });
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(mocks.createLogFile).not.toHaveBeenCalled();
    expect(closeSpy).not.toHaveBeenCalled();
  });

  test('child agent args default to non-interactive stdin', () => {
    expect(buildChildAgentArgs(101)).toEqual([
      'agent',
      '101',
      '--auto-workspace',
      '--no-terminal-input',
    ]);
  });

  test('child agent args only omit no-terminal-input for explicit terminal input', () => {
    expect(buildChildAgentArgs(101, { terminalInput: true })).toEqual([
      'agent',
      '101',
      '--auto-workspace',
    ]);
  });

  test('queues all selected plans when automatic execution is enabled', async () => {
    const commit = vi.fn(async () => {});
    mocks.getProjectSetting.mockReturnValue({ enabled: true, maxConcurrent: 2 });
    mocks.getProjectById.mockReturnValue({ uuid: 'project-uuid' });
    mocks.loadEffectiveConfig.mockResolvedValue({});
    mocks.beginSyncBatch.mockResolvedValue({ commit });
    mocks.getAgentMultiPlansForProject.mockReturnValue([
      makeAgentPlan({ uuid: 'child-101', planId: 101 }),
      makeAgentPlan({ uuid: 'child-102', planId: 102 }),
    ]);
    mocks.getPlanByUuid.mockReturnValue(makePlanRow({ revision: 1 }));

    await handleAgentMultiCommand([101, 102], { maxParallel: 3 }, {});

    expect(mocks.addPlanSetScalarToBatch).toHaveBeenCalledTimes(2);
    expect(mocks.addPlanSetScalarToBatch).toHaveBeenCalledWith(
      expect.anything(),
      'project-uuid',
      expect.objectContaining({ planUuid: 'child-101', field: 'status', value: 'queued' })
    );
    expect(commit).toHaveBeenCalledOnce();
    expect(mocks.multiAgentRunnerConstructor).not.toHaveBeenCalled();
  });

  test('attributes headless session to inferred shared parent when --epic is omitted', async () => {
    const parentRow = makePlanRow({ uuid: 'epic-1', plan_id: 100, title: 'Parent epic' });
    mocks.getAgentMultiPlansForProject.mockReturnValue([
      makeAgentPlan({ uuid: 'child-101', planId: 101, parentUuid: 'epic-1' }),
      makeAgentPlan({ uuid: 'child-102', planId: 102, parentUuid: 'epic-1' }),
      makeAgentPlan({ uuid: 'epic-1', planId: 100, taskCount: 0, doneTaskCount: 0 }),
    ]);
    mocks.getPlanByUuid.mockReturnValue(parentRow);

    await handleAgentMultiCommand([101, 102], { maxParallel: 3 }, {});

    expect(mocks.getPlanByPlanId).not.toHaveBeenCalled();
    expect(mocks.getPlanByUuid).toHaveBeenCalledWith({ __db: true }, 'epic-1');
    expect(mocks.runWithHeadlessAdapterIfEnabled).toHaveBeenCalledWith(
      expect.objectContaining({
        command: 'agent-multi',
        interactive: false,
      })
    );
    expect(mocks.updateHeadlessSessionInfo).toHaveBeenCalledWith({
      planId: 100,
      planUuid: 'epic-1',
      planTitle: 'Parent epic',
    });
  });

  test('preserves explicit --epic headless attribution', async () => {
    const epicRow = makePlanRow({ uuid: 'explicit-epic', plan_id: 200, title: 'Explicit epic' });
    mocks.getPlanByPlanId.mockReturnValue(epicRow);
    mocks.getAgentMultiPlansForProject.mockReturnValue([
      makeAgentPlan({ uuid: 'child-201', planId: 201, parentUuid: 'explicit-epic' }),
      makeAgentPlan({ uuid: 'child-202', planId: 202, parentUuid: 'explicit-epic' }),
    ]);

    await handleAgentMultiCommand([201, 202], { epic: 200, maxParallel: 3 }, {});

    expect(mocks.getPlanByPlanId).toHaveBeenCalledWith({ __db: true }, 123, 200);
    expect(mocks.getPlanByUuid).not.toHaveBeenCalled();
    expect(mocks.runWithHeadlessAdapterIfEnabled).toHaveBeenCalledWith(
      expect.objectContaining({
        interactive: false,
      })
    );
    expect(mocks.updateHeadlessSessionInfo).toHaveBeenCalledWith({
      planId: 200,
      planUuid: 'explicit-epic',
      planTitle: 'Explicit epic',
    });
  });

  test('leaves root-level sibling runs without headless plan attribution', async () => {
    mocks.getAgentMultiPlansForProject.mockReturnValue([
      makeAgentPlan({ uuid: 'root-101', planId: 101, parentUuid: undefined }),
      makeAgentPlan({ uuid: 'root-102', planId: 102, parentUuid: undefined }),
    ]);

    await handleAgentMultiCommand([101, 102], { maxParallel: 3 }, {});

    expect(mocks.getPlanByUuid).not.toHaveBeenCalled();
    expect(mocks.runWithHeadlessAdapterIfEnabled).toHaveBeenCalledWith(
      expect.objectContaining({
        interactive: false,
      })
    );
    expect(mocks.updateHeadlessSessionInfo).not.toHaveBeenCalled();
  });

  test('accepts a planned plan whose legacy tasks are all done', async () => {
    mocks.getAgentMultiPlansForProject.mockReturnValue([
      makeAgentPlan({
        uuid: 'root-101',
        planId: 101,
        parentUuid: undefined,
        status: 'in_progress',
        taskCount: 2,
        doneTaskCount: 2,
      }),
    ]);

    await handleAgentMultiCommand([101], { maxParallel: 1 }, {});

    expect(mocks.runWithHeadlessAdapterIfEnabled).toHaveBeenCalled();
  });

  test('refuses an unplanned plan that is not simple', async () => {
    mocks.getAgentMultiPlansForProject.mockReturnValue([
      makeAgentPlan({
        uuid: 'root-101',
        planId: 101,
        parentUuid: undefined,
        taskCount: 0,
        planned: false,
      }),
    ]);

    await expect(handleAgentMultiCommand([101], { maxParallel: 1 }, {})).rejects.toThrow(
      'Plan 101 is not eligible for agent-multi because it is not planned'
    );
  });

  test('keeps the orchestrator headless session non-interactive even without --non-interactive', async () => {
    mocks.getAgentMultiPlansForProject.mockReturnValue([makeAgentPlan({ uuid: 'child-101' })]);

    await handleAgentMultiCommand([101], { maxParallel: 3 }, {});

    expect(mocks.runWithHeadlessAdapterIfEnabled).toHaveBeenCalledWith(
      expect.objectContaining({
        command: 'agent-multi',
        interactive: false,
      })
    );
  });
});
