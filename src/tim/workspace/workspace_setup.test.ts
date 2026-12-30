import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { getOrCreateProject, getProject } from '../db/project.js';
import { getWorkspaceByPath, recordWorkspace, type WorkspaceType } from '../db/workspace.js';
import type { TimConfig } from '../configSchema.js';
import * as git from '../../common/git.js';
import { resolvePlanByNumericId } from '../plans.js';
import { WorkspaceAutoSelector } from './workspace_auto_selector.js';
import { WorkspaceAlreadyLocked, WorkspaceLock } from './workspace_lock.js';
import * as workspaceManager from './workspace_manager.js';
import { BranchPrefixValidationError } from '../commands/branch.js';
import * as planMaterialize from '../plan_materialize.js';
import { setupTrunkWorkspace, setupWorkspace } from './workspace_setup.js';
import { writePlanFile } from '../plans.js';
import { setPlanBaseTracking } from '../db/plan.js';
import {
  consumeLaunchedProjectRepositoryId,
  resetLaunchedProjectRepositoryIdForTests,
  TIM_PROJECT_REPOSITORY_ID_ENV,
} from '../session_environment.js';

// Partially mock db/plan.js: replace only setPlanBaseTracking so we can verify tracking calls
// while leaving all other DB functions (nonSyncedUpsertPlan, getPlanByPlanId, etc.) as real implementations.
vi.mock('../db/plan.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db/plan.js')>();
  return {
    ...actual,
    setPlanBaseTracking: vi.fn(),
  };
});

describe('setupWorkspace', () => {
  let tempDir: string;
  let baseDir: string;
  let planFile: string;
  let configDir: string;
  let originalXdgConfigHome: string | undefined;
  let originalXdgDataHome: string | undefined;

  const config: TimConfig = {
    workspaceCreation: {
      repositoryId: 'github.com/test/repo',
      cloneLocation: '/tmp',
    },
  };

  async function seedWorkspace(
    workspacePath: string,
    taskId: string,
    workspaceType?: WorkspaceType
  ): Promise<void> {
    const db = getDatabase();
    const project = getOrCreateProject(db, 'github.com/test/repo', { origin: 'created' });
    recordWorkspace(db, {
      projectId: project.id,
      workspacePath,
      taskId,
      originalPlanFilePath: planFile,
      ...(workspaceType && { workspaceType }),
    });
  }

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-setup-test-'));
    baseDir = path.join(tempDir, 'repo');
    // A repository marker, so that the project of baseDir is a repository project and not a
    // directory project, which refuses workspaces.
    await fs.mkdir(path.join(baseDir, '.git'), { recursive: true });

    planFile = path.join(baseDir, 'task.plan.md');
    // Most tests exercise workspace setup without valid plan data.
    await fs.writeFile(planFile, '---\nid: 10\ntasks: null\n---\n\nPlan details\n');

    configDir = path.join(tempDir, 'xdg-config');
    await fs.mkdir(configDir, { recursive: true });

    originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
    originalXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.XDG_CONFIG_HOME = configDir;
    process.env.XDG_DATA_HOME = path.join(tempDir, 'xdg-data');

    closeDatabaseForTesting();
    WorkspaceLock.setTestPid(undefined);
  });

  afterEach(async () => {
    await WorkspaceLock.releaseLock(baseDir, { force: true });

    closeDatabaseForTesting();
    WorkspaceLock.setTestPid(undefined);

    if (originalXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    }
    if (originalXdgDataHome === undefined) {
      delete process.env.XDG_DATA_HOME;
    } else {
      process.env.XDG_DATA_HOME = originalXdgDataHome;
    }
    resetLaunchedProjectRepositoryIdForTests();

    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('uses auto-workspace selector and points new workspaces at the workspace plan path', async () => {
    const autoWorkspacePath = path.join(tempDir, 'workspace-auto');
    await fs.mkdir(autoWorkspacePath, { recursive: true });
    const trackStack = vi.spyOn(git, 'trackJjSessionBookmarks').mockResolvedValue(undefined);

    const selectWorkspaceSpy = vi
      .spyOn(WorkspaceAutoSelector.prototype, 'selectWorkspace')
      .mockResolvedValue({
        workspace: {
          taskId: 'task-auto',
          workspacePath: autoWorkspacePath,
          originalPlanFilePath: planFile,
          createdAt: new Date().toISOString(),
        },
        isNew: true,
        clearedStaleLock: false,
      });
    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({ success: true });

    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    const result = await setupWorkspace(
      {
        autoWorkspace: true,
        workspace: 'task-auto',
        nonInteractive: true,
      },
      baseDir,
      planFile,
      config,
      'tim generate'
    );

    expect(selectWorkspaceSpy).toHaveBeenCalledWith('task-auto', planFile, {
      interactive: false,
      preferNewWorkspace: undefined,
      createBranch: undefined,
      base: undefined,
      branchName: undefined,
      planData: undefined,
      fallbackToTrunkOnMissingBase: false,
    });
    expect(result.baseDir).toBe(autoWorkspacePath);
    expect(trackStack).toHaveBeenCalledWith(autoWorkspacePath);
    expect(result.workspaceTaskId).toBe('task-auto');
    expect(result.isNewWorkspace).toBe(true);

    const copiedPlanFile = path.join(autoWorkspacePath, path.basename(planFile));
    expect(result.planFile).toBe(copiedPlanFile);
    expect(
      await fs
        .access(result.planFile)
        .then(() => true)
        .catch(() => false)
    ).toBe(true);
  });

  test('preserves relative plan path for new selected workspaces', async () => {
    const autoWorkspacePath = path.join(tempDir, 'workspace-auto-nested-plan');
    await fs.mkdir(autoWorkspacePath, { recursive: true });

    const nestedPlanFile = path.join(baseDir, 'tasks', 'nested', 'task.plan.md');
    await fs.mkdir(path.dirname(nestedPlanFile), { recursive: true });
    await fs.writeFile(nestedPlanFile, '---\nid: 11\n---\n\nNested plan details\n');

    vi.spyOn(WorkspaceAutoSelector.prototype, 'selectWorkspace').mockResolvedValue({
      workspace: {
        taskId: 'task-auto-nested-plan',
        workspacePath: autoWorkspacePath,
        originalPlanFilePath: nestedPlanFile,
        createdAt: new Date().toISOString(),
      },
      isNew: true,
      clearedStaleLock: false,
    });
    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({ success: true });

    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    const result = await setupWorkspace(
      {
        autoWorkspace: true,
        workspace: 'task-auto-nested-plan',
        nonInteractive: true,
      },
      baseDir,
      nestedPlanFile,
      config,
      'tim generate'
    );

    const copiedPlanFile = path.join(autoWorkspacePath, 'tasks', 'nested', 'task.plan.md');
    expect(result.planFile).toBe(copiedPlanFile);
    expect(
      await fs
        .access(result.planFile)
        .then(() => true)
        .catch(() => false)
    ).toBe(true);
  });

  test('preserves relative plan path when reusing an existing manual workspace', async () => {
    const existingWorkspacePath = path.join(tempDir, 'workspace-existing-nested-plan');
    await fs.mkdir(existingWorkspacePath, { recursive: true });

    const nestedPlanFile = path.join(baseDir, 'tasks', 'manual', 'task.plan.md');
    await fs.mkdir(path.dirname(nestedPlanFile), { recursive: true });
    await fs.writeFile(nestedPlanFile, '---\nid: 12\n---\n\nManual nested plan details\n');
    planFile = nestedPlanFile;

    await seedWorkspace(existingWorkspacePath, 'task-existing-nested-plan');
    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({ success: true });
    const updateSpy = vi
      .spyOn(workspaceManager, 'runWorkspaceUpdateCommands')
      .mockResolvedValue(true);

    const result = await setupWorkspace(
      {
        workspace: 'task-existing-nested-plan',
      },
      baseDir,
      nestedPlanFile,
      config,
      'tim generate'
    );

    const copiedPlanFile = path.join(existingWorkspacePath, 'tasks', 'manual', 'task.plan.md');
    expect(result.planFile).toBe(copiedPlanFile);
    expect(await fs.readFile(result.planFile, 'utf8')).toContain('Manual nested plan details');
    expect(updateSpy).toHaveBeenCalledWith(
      existingWorkspacePath,
      config,
      'task-existing-nested-plan',
      copiedPlanFile,
      expect.any(Object)
    );
  });

  test('merges lifecycle env when selecting an existing workspace', async () => {
    const existingWorkspacePath = path.join(tempDir, 'workspace-env-merge');
    await fs.mkdir(existingWorkspacePath, { recursive: true });
    await fs.writeFile(
      path.join(existingWorkspacePath, '.env'),
      'SHARED_VALUE=old\nWORKSPACE_PORT=4100\nREMOVE_ME=old\n'
    );

    await seedWorkspace(existingWorkspacePath, 'task-env-merge');
    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({ success: true });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    await setupWorkspace(
      {
        workspace: 'task-env-merge',
      },
      baseDir,
      planFile,
      {
        ...config,
        lifecycle: {
          env: {
            SHARED_VALUE: 'new',
            ADDED_VALUE: 'added',
            REMOVE_ME: null,
          },
        },
      },
      'tim generate'
    );

    expect(await fs.readFile(path.join(existingWorkspacePath, '.env'), 'utf-8')).toBe(
      "SHARED_VALUE='new'\nWORKSPACE_PORT=4100\nADDED_VALUE='added'\n"
    );
  });

  test('does not pass a preferred plan to the auto-workspace selector', async () => {
    const autoWorkspacePath = path.join(tempDir, 'workspace-auto-plan-uuid');
    await fs.mkdir(autoWorkspacePath, { recursive: true });

    const selectWorkspaceSpy = vi
      .spyOn(WorkspaceAutoSelector.prototype, 'selectWorkspace')
      .mockResolvedValue({
        workspace: {
          taskId: 'task-auto-plan-uuid',
          workspacePath: autoWorkspacePath,
          originalPlanFilePath: planFile,
          createdAt: new Date().toISOString(),
        },
        isNew: false,
        clearedStaleLock: false,
      });
    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({ success: true });

    await setupWorkspace(
      {
        autoWorkspace: true,
        workspace: 'task-auto-plan-uuid',
        planUuid: '11111111-1111-4111-8111-111111111111',
      },
      baseDir,
      planFile,
      config,
      'tim generate'
    );

    expect(selectWorkspaceSpy).toHaveBeenCalledWith('task-auto-plan-uuid', planFile, {
      interactive: true,
      preferNewWorkspace: undefined,
      createBranch: undefined,
      base: undefined,
      branchName: undefined,
      planData: undefined,
      fallbackToTrunkOnMissingBase: false,
    });
  });

  test('materializes DB-backed plans when a plan ID is provided without a source file', async () => {
    await Bun.$`git init`.cwd(baseDir).quiet();
    await Bun.$`git remote add origin https://example.com/test/repo.git`.cwd(baseDir).quiet();

    await writePlanFile(
      null,
      {
        id: 44,
        uuid: '44444444-4444-4444-8444-444444444444',
        title: 'DB-backed workspace plan',
        goal: 'Exercise workspace materialization',
        details: 'Materialize from DB into the current workspace.',
        status: 'pending',
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );

    const result = await setupWorkspace(
      {
        planId: 44,
      },
      baseDir,
      undefined,
      config,
      'tim generate'
    );

    expect(result.baseDir).toBe(baseDir);
    expect(result.planFile).toBe(path.join(baseDir, '.tim', 'plans', '44.plan.md'));
    expect(await fs.readFile(result.planFile, 'utf8')).toContain('DB-backed workspace plan');
  });

  test('materializes DB-backed plans into reused workspaces with existing branches', async () => {
    const existingWorkspacePath = path.join(tempDir, 'workspace-existing-db-plan');
    await fs.mkdir(existingWorkspacePath, { recursive: true });
    await Bun.$`git init`.cwd(baseDir).quiet();
    await Bun.$`git remote add origin https://example.com/test/repo.git`.cwd(baseDir).quiet();
    await Bun.$`git init`.cwd(existingWorkspacePath).quiet();
    await Bun.$`git remote add origin https://example.com/test/repo.git`
      .cwd(existingWorkspacePath)
      .quiet();
    await seedWorkspace(existingWorkspacePath, 'task-existing-db-plan');

    await writePlanFile(
      null,
      {
        id: 45,
        uuid: '55555555-5555-4555-8555-555555555555',
        title: 'DB-only reused workspace plan',
        goal: 'Ensure reused workspaces still materialize the plan',
        details:
          'The workspace should receive a materialized file even without a source task file.',
        status: 'pending',
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );

    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({
      success: true,
      reusedExistingBranch: true,
    });
    const updateSpy = vi
      .spyOn(workspaceManager, 'runWorkspaceUpdateCommands')
      .mockResolvedValue(true);

    const result = await setupWorkspace(
      {
        workspace: 'task-existing-db-plan',
        planId: 45,
      },
      baseDir,
      undefined,
      config,
      'tim generate'
    );

    expect(result.baseDir).toBe(existingWorkspacePath);
    expect(result.planFile).toBe(path.join(existingWorkspacePath, '.tim', 'plans', '45.plan.md'));
    expect(await fs.readFile(result.planFile, 'utf8')).toContain('DB-only reused workspace plan');
    expect(updateSpy).toHaveBeenCalledWith(
      existingWorkspacePath,
      config,
      'task-existing-db-plan',
      result.planFile,
      expect.any(Object)
    );
  });

  test('re-materializes plan from DB even when workspace has edits on reused branches', async () => {
    const existingWorkspacePath = path.join(tempDir, 'workspace-existing-db-plan-with-edits');
    await fs.mkdir(existingWorkspacePath, { recursive: true });
    await Bun.$`git init`.cwd(baseDir).quiet();
    await Bun.$`git remote add origin https://example.com/test/repo.git`.cwd(baseDir).quiet();
    await Bun.$`git init`.cwd(existingWorkspacePath).quiet();
    await Bun.$`git remote add origin https://example.com/test/repo.git`
      .cwd(existingWorkspacePath)
      .quiet();
    await seedWorkspace(existingWorkspacePath, 'task-existing-db-plan-with-edits');

    await writePlanFile(
      null,
      {
        id: 46,
        uuid: '66666666-6666-4666-8666-666666666666',
        title: 'DB copy',
        goal: 'DB version should win',
        details: 'DB content is authoritative',
        status: 'pending',
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );

    const workspaceMaterializedPath = path.join(
      existingWorkspacePath,
      '.tim',
      'plans',
      '46.plan.md'
    );
    await writePlanFile(
      workspaceMaterializedPath,
      {
        id: 46,
        uuid: '66666666-6666-4666-8666-666666666666',
        title: 'Workspace edited copy',
        goal: 'Old workspace edits',
        details: 'Workspace version should be overwritten by DB',
        status: 'in_progress',
        tasks: [],
      },
      { cwdForIdentity: existingWorkspacePath, skipDb: true }
    );

    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({
      success: true,
      reusedExistingBranch: true,
    });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    const result = await setupWorkspace(
      {
        workspace: 'task-existing-db-plan-with-edits',
        planId: 46,
      },
      baseDir,
      undefined,
      config,
      'tim generate'
    );

    // DB version should overwrite workspace edits during setup
    expect(await fs.readFile(result.planFile, 'utf8')).toContain('DB copy');
    const resolved = await resolvePlanByNumericId(46, baseDir);
    expect(resolved.plan.title).toBe('DB copy');
    expect(resolved.plan.details).toContain('DB content is authoritative');
    expect(resolved.plan.status).toBe('pending');
  });

  test.each([
    { name: 'removes the earlier plan for a run without a plan', planId: undefined },
    { name: 'records the plan of the run', planId: 47 },
  ])('a reused workspace $name', async ({ planId }) => {
    const workspacePath = path.join(tempDir, 'workspace-previous-plan');
    await fs.mkdir(workspacePath, { recursive: true });
    await writePlanFile(planFile, {
      id: 47,
      title: 'Current plan',
      goal: 'Do the current work',
      tasks: [],
    });
    const db = getDatabase();
    const project = getOrCreateProject(db, 'workspace-setup-previous-plan', {
      origin: 'discovered',
    });
    recordWorkspace(db, {
      projectId: project.id,
      workspacePath,
      taskId: 'task-previous-plan',
      planId: '12',
      planTitle: 'Earlier plan',
      description: '12 - Earlier plan',
    });

    vi.spyOn(WorkspaceAutoSelector.prototype, 'selectWorkspace').mockResolvedValue({
      workspace: {
        taskId: 'task-previous-plan',
        workspacePath,
        createdAt: new Date().toISOString(),
      },
      isNew: false,
      clearedStaleLock: false,
    });
    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({ success: true });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    await setupWorkspace(
      { autoWorkspace: true, nonInteractive: true },
      baseDir,
      planId === undefined ? undefined : planFile,
      config,
      'tim pr fix-ci'
    );

    const row = getWorkspaceByPath(db, workspacePath);
    expect(row?.plan_id).toBe(planId === undefined ? null : '47');
    expect(row?.plan_title).toBe(planId === undefined ? null : 'Current plan');
  });

  test('passes createBranch and base to auto-workspace selector', async () => {
    const selectWorkspaceSpy = vi
      .spyOn(WorkspaceAutoSelector.prototype, 'selectWorkspace')
      .mockResolvedValue(null);

    await expect(
      setupWorkspace(
        {
          autoWorkspace: true,
          createBranch: true,
          requireWorkspace: true,
        },
        baseDir,
        planFile,
        config,
        'tim generate'
      )
    ).rejects.toThrow('Workspace creation was required but failed. Exiting.');

    expect(selectWorkspaceSpy).toHaveBeenCalledWith(
      expect.any(String),
      planFile,
      expect.objectContaining({
        createBranch: true,
        fallbackToTrunkOnMissingBase: false,
      })
    );
  });

  test('keeps a branch request for a project chat without a plan', async () => {
    const selectWorkspaceSpy = vi
      .spyOn(WorkspaceAutoSelector.prototype, 'selectWorkspace')
      .mockResolvedValue(null);

    await expect(
      setupWorkspace(
        {
          autoWorkspace: true,
          checkoutBranch: 'main',
          branchName: 'chat/11111111-1111-4111-8111-111111111111',
          createBranch: true,
          requireWorkspace: true,
        },
        baseDir,
        undefined,
        config,
        'tim chat'
      )
    ).rejects.toThrow('Workspace creation was required but failed. Exiting.');

    expect(selectWorkspaceSpy).toHaveBeenCalledWith(
      expect.any(String),
      undefined,
      expect.objectContaining({
        createBranch: true,
        base: 'main',
        branchName: 'chat/11111111-1111-4111-8111-111111111111',
      })
    );
  });

  test('passes plan-derived branch context to the auto-workspace selector', async () => {
    const selectWorkspaceSpy = vi
      .spyOn(WorkspaceAutoSelector.prototype, 'selectWorkspace')
      .mockResolvedValue(null);
    const planWithBranchFile = path.join(baseDir, 'auto-plan-branch.plan.md');
    await fs.writeFile(
      planWithBranchFile,
      [
        '---',
        'id: 52',
        'title: Auto workspace branch settings',
        'branch: feature/auto-plan',
        'baseBranch: release/auto-base',
        'tasks: []',
        '---',
        '',
      ].join('\n')
    );

    await expect(
      setupWorkspace(
        {
          autoWorkspace: true,
          workspace: 'task-auto-plan-branch',
          createBranch: true,
          requireWorkspace: true,
        },
        baseDir,
        planWithBranchFile,
        config,
        'tim generate'
      )
    ).rejects.toThrow('Workspace creation was required but failed. Exiting.');

    expect(selectWorkspaceSpy).toHaveBeenCalledWith(
      'task-auto-plan-branch',
      planWithBranchFile,
      expect.objectContaining({
        createBranch: true,
        base: 'release/auto-base',
        branchName: 'feature/auto-plan',
        fallbackToTrunkOnMissingBase: false,
        planData: expect.objectContaining({
          id: 52,
          branch: 'feature/auto-plan',
          baseBranch: 'release/auto-base',
        }),
      })
    );
  });

  test('falls back to current directory when auto-workspace selector returns null and requireWorkspace is false', async () => {
    const selectWorkspaceSpy = vi
      .spyOn(WorkspaceAutoSelector.prototype, 'selectWorkspace')
      .mockResolvedValue(null);

    const result = await setupWorkspace(
      {
        autoWorkspace: true,
        workspace: 'task-auto-null',
      },
      baseDir,
      planFile,
      config,
      'tim generate'
    );

    expect(selectWorkspaceSpy).toHaveBeenCalledWith('task-auto-null', planFile, {
      interactive: true,
      preferNewWorkspace: undefined,
      createBranch: undefined,
      base: undefined,
      branchName: undefined,
      planData: undefined,
      fallbackToTrunkOnMissingBase: false,
    });
    expect(result.baseDir).toBe(baseDir);
    expect(result.planFile).toBe(planFile);
    expect(result.workspaceTaskId).toBeUndefined();
    expect(result.isNewWorkspace).toBeUndefined();
    const lock = await WorkspaceLock.getLockInfo(baseDir);
    expect(lock?.type).toBe('pid');
    expect(lock?.command).toBe('tim generate');
  });

  test('setupTrunkWorkspace asks for an auto workspace on trunk and never falls back to the current directory', async () => {
    vi.spyOn(git, 'getRemoteTrunkBranch').mockResolvedValue('main');
    const selectWorkspaceSpy = vi
      .spyOn(WorkspaceAutoSelector.prototype, 'selectWorkspace')
      .mockResolvedValue(null);

    await expect(
      setupTrunkWorkspace(baseDir, config, 'tim boardflow-inbox prepare', { nonInteractive: true })
    ).rejects.toThrow('Workspace creation was required but failed');

    expect(selectWorkspaceSpy).toHaveBeenCalledWith(
      expect.any(String),
      undefined,
      expect.objectContaining({ createBranch: false, base: 'main' })
    );
    expect(await WorkspaceLock.getLockInfo(baseDir)).toBeNull();
  });

  test('setupTrunkWorkspace clones a local trunk without origin and reuses it on the next chat', async () => {
    const init = Bun.spawnSync(['git', 'init', '--quiet', '--initial-branch=main', baseDir]);
    expect(init.exitCode).toBe(0);
    const configureName = Bun.spawnSync(['git', 'config', 'user.name', 'Workspace Test'], {
      cwd: baseDir,
    });
    const configureEmail = Bun.spawnSync(['git', 'config', 'user.email', 'workspace@example.com'], {
      cwd: baseDir,
    });
    await fs.writeFile(path.join(baseDir, 'README.md'), 'local trunk source\n');
    const add = Bun.spawnSync(['git', 'add', 'README.md'], { cwd: baseDir });
    const commit = Bun.spawnSync(['git', 'commit', '-m', 'Initial'], { cwd: baseDir });
    expect(configureName.exitCode).toBe(0);
    expect(configureEmail.exitCode).toBe(0);
    expect(add.exitCode).toBe(0);
    expect(commit.exitCode).toBe(0);

    const serverRepositoryId = 'local__server-project';
    process.env[TIM_PROJECT_REPOSITORY_ID_ENV] = serverRepositoryId;
    expect(consumeLaunchedProjectRepositoryId()).toBe(serverRepositoryId);
    const noWorkspaceConfig: TimConfig = { ...config, workspaceCreation: undefined };

    const firstPath = await setupTrunkWorkspace(baseDir, noWorkspaceConfig, 'tim chat', {
      nonInteractive: true,
    });
    expect(firstPath).not.toBe(baseDir);
    expect(
      Bun.spawnSync(['git', 'branch', '--show-current'], { cwd: firstPath })
        .stdout.toString()
        .trim()
    ).toBe('main');
    expect(Bun.spawnSync(['git', 'remote', 'get-url', 'origin'], { cwd: firstPath }).exitCode).toBe(
      0
    );
    const db = getDatabase();
    const project = getProject(db, serverRepositoryId);
    expect(project).not.toBeNull();
    expect(getWorkspaceByPath(db, firstPath)?.project_id).toBe(project?.id);

    await WorkspaceLock.releaseLock(firstPath, { force: true });
    const secondPath = await setupTrunkWorkspace(baseDir, noWorkspaceConfig, 'tim chat', {
      nonInteractive: true,
    });
    expect(secondPath).toBe(firstPath);
    expect(
      Bun.spawnSync(['git', 'branch', '--show-current'], { cwd: secondPath })
        .stdout.toString()
        .trim()
    ).toBe('main');
    await WorkspaceLock.releaseLock(secondPath, { force: true });
  });

  test('throws when auto-workspace selector returns null and requireWorkspace is true', async () => {
    vi.spyOn(WorkspaceAutoSelector.prototype, 'selectWorkspace').mockResolvedValue(null);

    await expect(
      setupWorkspace(
        {
          autoWorkspace: true,
          workspace: 'task-auto-required',
          requireWorkspace: true,
        },
        baseDir,
        planFile,
        config,
        'tim generate'
      )
    ).rejects.toThrow('Workspace creation was required but failed');

    expect(await WorkspaceLock.getLockInfo(baseDir)).toBeNull();
  });

  test('auto-workspace selection of existing workspace acquires lock and sets cleanup handlers', async () => {
    const autoWorkspacePath = path.join(tempDir, 'workspace-auto-existing');
    await fs.mkdir(autoWorkspacePath, { recursive: true });

    vi.spyOn(WorkspaceAutoSelector.prototype, 'selectWorkspace').mockResolvedValue({
      workspace: {
        taskId: 'task-auto-existing',
        workspacePath: autoWorkspacePath,
        originalPlanFilePath: planFile,
        createdAt: new Date().toISOString(),
      },
      isNew: false,
      clearedStaleLock: false,
    });
    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({ success: true });

    const acquireLockSpy = vi.spyOn(WorkspaceLock, 'acquireLock');
    const setupCleanupHandlersSpy = vi.spyOn(WorkspaceLock, 'setupCleanupHandlers');

    const result = await setupWorkspace(
      {
        autoWorkspace: true,
        workspace: 'task-auto-existing',
      },
      baseDir,
      planFile,
      config,
      'tim generate'
    );

    expect(result.baseDir).toBe(autoWorkspacePath);
    expect(result.workspaceTaskId).toBe('task-auto-existing');
    expect(result.isNewWorkspace).toBe(false);
    expect(acquireLockSpy).toHaveBeenCalledWith(
      autoWorkspacePath,
      'tim generate --workspace task-auto-existing',
      { type: 'pid' }
    );
    expect(setupCleanupHandlersSpy).toHaveBeenCalledWith(autoWorkspacePath, 'pid');
  });

  test('auto-workspace retries selection when selected workspace is locked before acquisition', async () => {
    const racedWorkspacePath = path.join(tempDir, 'workspace-auto-raced');
    const fallbackWorkspacePath = path.join(tempDir, 'workspace-auto-fallback');
    await fs.mkdir(racedWorkspacePath, { recursive: true });
    await fs.mkdir(fallbackWorkspacePath, { recursive: true });
    await seedWorkspace(racedWorkspacePath, 'task-auto-raced');
    await seedWorkspace(fallbackWorkspacePath, 'task-auto-fallback');
    await WorkspaceLock.acquireLock(racedWorkspacePath, 'concurrent agent', { type: 'pid' });

    const selectWorkspaceSpy = vi
      .spyOn(WorkspaceAutoSelector.prototype, 'selectWorkspace')
      .mockResolvedValueOnce({
        workspace: {
          taskId: 'task-auto-raced',
          workspacePath: racedWorkspacePath,
          originalPlanFilePath: planFile,
          createdAt: new Date().toISOString(),
        },
        isNew: false,
        clearedStaleLock: false,
      })
      .mockResolvedValueOnce({
        workspace: {
          taskId: 'task-auto-fallback',
          workspacePath: fallbackWorkspacePath,
          originalPlanFilePath: planFile,
          createdAt: new Date().toISOString(),
        },
        isNew: false,
        clearedStaleLock: false,
      });
    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({ success: true });

    const result = await setupWorkspace(
      {
        autoWorkspace: true,
        workspace: 'task-auto',
        nonInteractive: true,
      },
      baseDir,
      planFile,
      config,
      'tim generate'
    );

    expect(result.baseDir).toBe(fallbackWorkspacePath);
    expect(selectWorkspaceSpy).toHaveBeenNthCalledWith(
      2,
      'task-auto',
      planFile,
      expect.objectContaining({
        excludedWorkspacePaths: [racedWorkspacePath],
      })
    );
    expect((await WorkspaceLock.getLockInfo(fallbackWorkspacePath))?.type).toBe('pid');

    await WorkspaceLock.releaseLock(racedWorkspacePath, { force: true });
    await WorkspaceLock.releaseLock(fallbackWorkspacePath, { force: true });
  });

  test('auto-workspace creates branch directly in workspace and resets an auto workspace to remote', async () => {
    const autoWorkspacePath = path.join(tempDir, 'workspace-auto-existing-plan-branch');
    await fs.mkdir(autoWorkspacePath, { recursive: true });
    await seedWorkspace(autoWorkspacePath, 'task-auto-existing-plan-branch');

    const validPlanFile = path.join(baseDir, 'valid.plan.md');
    await fs.writeFile(
      validPlanFile,
      ['---', 'id: 42', 'title: Sync base before plan branch reuse', 'tasks: []', '---', ''].join(
        '\n'
      )
    );

    vi.spyOn(WorkspaceAutoSelector.prototype, 'selectWorkspace').mockResolvedValue({
      workspace: {
        taskId: 'task-auto-existing-plan-branch',
        workspacePath: autoWorkspacePath,
        originalPlanFilePath: validPlanFile,
        createdAt: new Date().toISOString(),
        workspaceType: 'auto',
      },
      isNew: false,
      clearedStaleLock: false,
    });
    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });

    const prepareSpy = vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({
      success: true,
      actualBranchName: '42-sync-base-before-plan-branch-reuse',
    });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    await setupWorkspace(
      {
        autoWorkspace: true,
        workspace: 'task-auto-existing-plan-branch',
      },
      baseDir,
      validPlanFile,
      config,
      'tim generate'
    );

    expect(prepareSpy).toHaveBeenCalledTimes(1);
    expect(prepareSpy).toHaveBeenCalledWith(autoWorkspacePath, {
      baseBranch: undefined,
      branchName: '42-sync-base-before-plan-branch-reuse',
      createBranch: true,
      resetToRemote: true,
    });
  });

  test('auto-workspace skips branch creation and does not reset a standard workspace', async () => {
    const autoWorkspacePath = path.join(tempDir, 'workspace-auto-existing-no-branch');
    await fs.mkdir(autoWorkspacePath, { recursive: true });
    await seedWorkspace(autoWorkspacePath, 'task-auto-existing-no-branch');

    vi.spyOn(WorkspaceAutoSelector.prototype, 'selectWorkspace').mockResolvedValue({
      workspace: {
        taskId: 'task-auto-existing-no-branch',
        workspacePath: autoWorkspacePath,
        originalPlanFilePath: planFile,
        createdAt: new Date().toISOString(),
        workspaceType: 'standard',
      },
      isNew: false,
      clearedStaleLock: false,
    });
    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    const prepareSpy = vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({
      success: true,
    });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    await setupWorkspace(
      {
        autoWorkspace: true,
        workspace: 'task-auto-existing-no-branch',
        createBranch: false,
      },
      baseDir,
      planFile,
      config,
      'tim generate'
    );

    expect(prepareSpy).toHaveBeenCalledWith(autoWorkspacePath, {
      baseBranch: undefined,
      branchName: 'task-auto-existing-no-branch',
      createBranch: false,
    });
  });

  test('resets an existing auto workspace chosen by task ID', async () => {
    const existingWorkspacePath = path.join(tempDir, 'workspace-existing-auto-type');
    await fs.mkdir(existingWorkspacePath, { recursive: true });
    await seedWorkspace(existingWorkspacePath, 'task-existing-auto-type', 'auto');

    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    const prepareSpy = vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({
      success: true,
    });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    await setupWorkspace(
      { workspace: 'task-existing-auto-type' },
      baseDir,
      planFile,
      config,
      'tim generate'
    );

    expect(prepareSpy).toHaveBeenCalledWith(existingWorkspacePath, {
      baseBranch: undefined,
      branchName: 'task-existing-auto-type',
      createBranch: true,
      resetToRemote: true,
    });
  });

  test('prepares existing workspace, copies plan, and runs workspace update commands in order', async () => {
    const existingWorkspacePath = path.join(tempDir, 'workspace-existing-prep');
    await fs.mkdir(existingWorkspacePath, { recursive: true });
    await seedWorkspace(existingWorkspacePath, 'task-existing-prep');
    const copiedPlanFile = path.join(existingWorkspacePath, path.basename(planFile));
    const ensureMaterializeDirSpy = vi
      .spyOn(planMaterialize, 'ensureMaterializeDir')
      .mockResolvedValue(path.join(existingWorkspacePath, '.tim', 'plans'));

    const callOrder: string[] = [];
    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    const prepareSpy = vi
      .spyOn(workspaceManager, 'prepareExistingWorkspace')
      .mockImplementation(async () => {
        expect(await WorkspaceLock.getLockInfo(existingWorkspacePath)).not.toBeNull();
        callOrder.push('prepare');
        return { success: true };
      });
    const updateSpy = vi
      .spyOn(workspaceManager, 'runWorkspaceUpdateCommands')
      .mockImplementation(async (_workspacePath, _config, _taskId, planFilePath) => {
        expect(planFilePath).toBe(copiedPlanFile);
        expect(await fs.readFile(copiedPlanFile, 'utf8')).toContain('Plan details');
        callOrder.push('update');
        return true;
      });

    const result = await setupWorkspace(
      {
        workspace: 'task-existing-prep',
      },
      baseDir,
      planFile,
      config,
      'tim generate'
    );

    expect(prepareSpy).toHaveBeenCalledWith(existingWorkspacePath, {
      baseBranch: undefined,
      branchName: 'task-existing-prep',
      createBranch: true,
    });
    expect(updateSpy).toHaveBeenCalledWith(
      existingWorkspacePath,
      config,
      'task-existing-prep',
      copiedPlanFile,
      expect.any(Object)
    );
    expect(ensureMaterializeDirSpy).toHaveBeenCalledWith(existingWorkspacePath);
    expect(callOrder).toEqual(['prepare', 'update']);
    expect(result.baseDir).toBe(existingWorkspacePath);
  });

  test('uses branch command plan naming when plan file is valid', async () => {
    const existingWorkspacePath = path.join(tempDir, 'workspace-existing-plan-branch-name');
    await fs.mkdir(existingWorkspacePath, { recursive: true });
    await seedWorkspace(existingWorkspacePath, 'task-existing-plan-branch-name');

    const validPlanFile = path.join(baseDir, 'valid.plan.md');
    await fs.writeFile(
      validPlanFile,
      [
        '---',
        'id: 42',
        'title: Add workspace branch naming',
        'tasks: []',
        '---',
        '',
        'Plan details',
        '',
      ].join('\n')
    );

    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    const prepareSpy = vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({
      success: true,
    });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    await setupWorkspace(
      {
        workspace: 'task-existing-plan-branch-name',
      },
      baseDir,
      validPlanFile,
      config,
      'tim generate'
    );

    expect(prepareSpy).toHaveBeenCalledWith(existingWorkspacePath, {
      baseBranch: undefined,
      branchName: '42-add-workspace-branch-naming',
      createBranch: true,
    });
  });

  test('throws when branch prefix validation fails during branch name resolution', async () => {
    const invalidPrefixPlanFile = path.join(baseDir, 'invalid-prefix.plan.md');
    await fs.writeFile(
      invalidPrefixPlanFile,
      [
        '---',
        'id: 43',
        'title: Trigger invalid branch prefix',
        'tasks: []',
        '---',
        '',
        'Plan details',
        '',
      ].join('\n')
    );

    await expect(
      setupWorkspace(
        {},
        baseDir,
        invalidPrefixPlanFile,
        {
          ...config,
          branchPrefix: 'invalid prefix',
        },
        'tim generate'
      )
    ).rejects.toBeInstanceOf(BranchPrefixValidationError);
  });

  test('throws BranchPrefixValidationError through setupWorkspace when requireBranchPrefix is true and no prefix is configured', async () => {
    const noPrefixPlanFile = path.join(baseDir, 'require-prefix-no-prefix.plan.md');
    await fs.writeFile(
      noPrefixPlanFile,
      [
        '---',
        'id: 43',
        'title: Plan without explicit branch',
        'tasks: []',
        '---',
        '',
        'Plan details',
        '',
      ].join('\n')
    );

    await expect(
      setupWorkspace(
        {},
        baseDir,
        noPrefixPlanFile,
        {
          ...config,
          requireBranchPrefix: true,
        },
        'tim generate'
      )
    ).rejects.toBeInstanceOf(BranchPrefixValidationError);
  });

  test('propagates error when project context resolution fails for branch prefix lookup', async () => {
    const existingWorkspacePath = path.join(tempDir, 'workspace-existing-project-context-fails');
    await fs.mkdir(existingWorkspacePath, { recursive: true });
    await seedWorkspace(existingWorkspacePath, 'task-project-context-fails');

    const validPlanFile = path.join(baseDir, 'project-context-fails.plan.md');
    await fs.writeFile(
      validPlanFile,
      [
        '---',
        'id: 44',
        'title: Continue when project context fails',
        'tasks: []',
        '---',
        '',
        'Plan details',
        '',
      ].join('\n')
    );

    vi.spyOn(planMaterialize, 'resolveProjectContext').mockRejectedValue(
      new Error('project context unavailable')
    );

    await expect(
      setupWorkspace(
        {
          workspace: 'task-project-context-fails',
        },
        baseDir,
        validPlanFile,
        config,
        'tim generate'
      )
    ).rejects.toThrow('project context unavailable');
  });

  test('omits plan file path for update commands when plan copy into existing workspace fails', async () => {
    const existingWorkspacePath = path.join(tempDir, 'workspace-existing-copy-fails');
    await fs.mkdir(existingWorkspacePath, { recursive: true });
    await seedWorkspace(existingWorkspacePath, 'task-existing-copy-fails');

    const missingPlanFile = path.join(baseDir, 'tasks', 'missing', 'task.plan.md');
    const updateSpy = vi
      .spyOn(workspaceManager, 'runWorkspaceUpdateCommands')
      .mockResolvedValue(true);
    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({ success: true });

    await setupWorkspace(
      {
        workspace: 'task-existing-copy-fails',
      },
      baseDir,
      missingPlanFile,
      config,
      'tim generate'
    );

    expect(updateSpy).toHaveBeenCalledWith(
      existingWorkspacePath,
      config,
      'task-existing-copy-fails',
      undefined,
      expect.any(Object)
    );
  });

  test('acquires lock before checking working copy status for existing workspace', async () => {
    const existingWorkspacePath = path.join(tempDir, 'workspace-existing-lock-before-dirty-check');
    await fs.mkdir(existingWorkspacePath, { recursive: true });
    await seedWorkspace(existingWorkspacePath, 'task-lock-before-dirty-check');

    const callOrder: string[] = [];
    vi.spyOn(git, 'getWorkingCopyStatus').mockImplementation(async (workspacePath) => {
      expect(workspacePath).toBe(existingWorkspacePath);
      expect(await WorkspaceLock.getLockInfo(existingWorkspacePath)).not.toBeNull();
      callOrder.push('dirty-check');
      return { hasChanges: false, checkFailed: false };
    });
    vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockImplementation(async () => {
      callOrder.push('prepare');
      return { success: true };
    });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    await setupWorkspace(
      {
        workspace: 'task-lock-before-dirty-check',
      },
      baseDir,
      planFile,
      config,
      'tim generate'
    );

    expect(callOrder).toEqual(['dirty-check', 'prepare']);
  });

  test('prepares newly created workspace the same as existing workspaces', async () => {
    const createdWorkspacePath = path.join(tempDir, 'workspace-new-no-prepare');
    await fs.mkdir(createdWorkspacePath, { recursive: true });

    const createWorkspaceSpy = vi.spyOn(workspaceManager, 'createWorkspace').mockResolvedValue({
      path: createdWorkspacePath,
      taskId: 'task-new-prepare',
      originalPlanFilePath: planFile,
      planFilePathInWorkspace: path.join(createdWorkspacePath, path.basename(planFile)),
    });
    const getWorkingCopyStatusSpy = vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    const prepareSpy = vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({
      success: true,
    });
    const updateSpy = vi
      .spyOn(workspaceManager, 'runWorkspaceUpdateCommands')
      .mockResolvedValue(true);

    const result = await setupWorkspace(
      {
        workspace: 'task-new-prepare',
        newWorkspace: true,
      },
      baseDir,
      planFile,
      config,
      'tim generate'
    );

    expect(createWorkspaceSpy).toHaveBeenCalled();
    expect(getWorkingCopyStatusSpy).toHaveBeenCalled();
    expect(prepareSpy).toHaveBeenCalled();
    expect(updateSpy).toHaveBeenCalled();
    expect(result.baseDir).toBe(createdWorkspacePath);
    expect(result.isNewWorkspace).toBe(true);
  });

  test('marks newly created workspace branches as created during setup when createWorkspace made a local branch', async () => {
    const createdWorkspacePath = path.join(tempDir, 'workspace-new-branch-created');
    await fs.mkdir(createdWorkspacePath, { recursive: true });

    vi.spyOn(workspaceManager, 'createWorkspace').mockResolvedValue({
      path: createdWorkspacePath,
      taskId: 'task-new-branch-created',
      originalPlanFilePath: planFile,
      planFilePathInWorkspace: path.join(createdWorkspacePath, path.basename(planFile)),
      checkedOutRemoteBranch: false,
    });
    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    const prepareSpy = vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({
      success: true,
    });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    const result = await setupWorkspace(
      {
        workspace: 'task-new-branch-created',
        newWorkspace: true,
        createBranch: true,
      },
      baseDir,
      planFile,
      config,
      'tim generate'
    );

    expect(result.branchCreatedDuringSetup).toBe(true);
    expect(prepareSpy).not.toHaveBeenCalled();
  });

  test('stashes uncommitted Git changes and reuses the existing workspace', async () => {
    const existingWorkspacePath = path.join(tempDir, 'workspace-existing-dirty');
    await fs.mkdir(existingWorkspacePath, { recursive: true });
    await seedWorkspace(existingWorkspacePath, 'task-existing-dirty');

    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: true,
      checkFailed: false,
      output: ' M file.ts',
    });
    vi.spyOn(git, 'getUsingJj').mockResolvedValue(false);
    const stashSpy = vi
      .spyOn(git, 'stashUncommittedGitChanges')
      .mockResolvedValue('tim: leftover changes before workspace reuse');
    const prepareSpy = vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({
      success: true,
    });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    await expect(
      setupWorkspace(
        {
          workspace: 'task-existing-dirty',
        },
        baseDir,
        planFile,
        config,
        'tim generate'
      )
    ).resolves.toMatchObject({
      baseDir: existingWorkspacePath,
      workspaceTaskId: 'task-existing-dirty',
    });

    expect(stashSpy).toHaveBeenCalledWith(
      existingWorkspacePath,
      'leftover changes before workspace reuse'
    );
    expect(stashSpy.mock.invocationCallOrder[0]).toBeLessThan(
      prepareSpy.mock.invocationCallOrder[0]
    );
  });

  test('releases the lock when stashing uncommitted Git changes fails', async () => {
    const existingWorkspacePath = path.join(tempDir, 'workspace-existing-stash-fail');
    await fs.mkdir(existingWorkspacePath, { recursive: true });
    await seedWorkspace(existingWorkspacePath, 'task-existing-stash-fail');

    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: true,
      checkFailed: false,
      output: ' M file.ts',
    });
    vi.spyOn(git, 'getUsingJj').mockResolvedValue(false);
    vi.spyOn(git, 'stashUncommittedGitChanges').mockRejectedValue(new Error('stash failed'));
    const prepareSpy = vi.spyOn(workspaceManager, 'prepareExistingWorkspace');

    await expect(
      setupWorkspace(
        {
          workspace: 'task-existing-stash-fail',
        },
        baseDir,
        planFile,
        config,
        'tim generate'
      )
    ).rejects.toThrow('stash failed');

    expect(prepareSpy).not.toHaveBeenCalled();
    expect(await WorkspaceLock.getLockInfo(existingWorkspacePath)).toBeNull();
  });

  test('does not fail on dirty existing workspace when using jj', async () => {
    const existingWorkspacePath = path.join(tempDir, 'workspace-existing-dirty-jj');
    await fs.mkdir(existingWorkspacePath, { recursive: true });
    await seedWorkspace(existingWorkspacePath, 'task-existing-dirty-jj');

    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: true,
      checkFailed: false,
      output: 'diff output',
    });
    vi.spyOn(git, 'getUsingJj').mockResolvedValue(true);
    const prepareSpy = vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({
      success: true,
    });
    const updateSpy = vi
      .spyOn(workspaceManager, 'runWorkspaceUpdateCommands')
      .mockResolvedValue(true);

    await expect(
      setupWorkspace(
        {
          workspace: 'task-existing-dirty-jj',
        },
        baseDir,
        planFile,
        config,
        'tim generate'
      )
    ).resolves.toMatchObject({
      baseDir: existingWorkspacePath,
      workspaceTaskId: 'task-existing-dirty-jj',
    });

    expect(prepareSpy).toHaveBeenCalled();
    expect(updateSpy).toHaveBeenCalled();
  });

  test('aborts setup when workspace update command fails with allowFailure false', async () => {
    const existingWorkspacePath = path.join(tempDir, 'workspace-existing-update-fail-hard');
    await fs.mkdir(existingWorkspacePath, { recursive: true });
    await seedWorkspace(existingWorkspacePath, 'task-update-fail-hard');

    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({ success: true });

    const configWithHardFailingUpdate: TimConfig = {
      workspaceCreation: {
        repositoryId: 'github.com/test/repo',
        cloneLocation: '/tmp',
        workspaceUpdateCommands: [
          {
            title: 'Fail update command',
            command: 'exit 1',
            allowFailure: false,
          },
        ],
      },
    };

    await expect(
      setupWorkspace(
        {
          workspace: 'task-update-fail-hard',
        },
        baseDir,
        planFile,
        configWithHardFailingUpdate,
        'tim generate'
      )
    ).rejects.toThrow('Failed to run workspace update commands');

    expect(await WorkspaceLock.getLockInfo(existingWorkspacePath)).toBeNull();
  });

  test('continues setup when workspace update command fails with allowFailure true', async () => {
    const existingWorkspacePath = path.join(tempDir, 'workspace-existing-update-fail-soft');
    await fs.mkdir(existingWorkspacePath, { recursive: true });
    await seedWorkspace(existingWorkspacePath, 'task-update-fail-soft');

    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({ success: true });

    const configWithSoftFailingUpdate: TimConfig = {
      workspaceCreation: {
        repositoryId: 'github.com/test/repo',
        cloneLocation: '/tmp',
        workspaceUpdateCommands: [
          {
            title: 'Fail update command softly',
            command: 'exit 1',
            allowFailure: true,
          },
        ],
      },
    };

    const result = await setupWorkspace(
      {
        workspace: 'task-update-fail-soft',
      },
      baseDir,
      planFile,
      configWithSoftFailingUpdate,
      'tim generate'
    );

    expect(result.baseDir).toBe(existingWorkspacePath);
    expect(result.workspaceTaskId).toBe('task-update-fail-soft');
  });

  test('does not update plan branch metadata to the allocated workspace branch', async () => {
    const existingWorkspacePath = path.join(tempDir, 'workspace-existing-branch-metadata');
    await fs.mkdir(existingWorkspacePath, { recursive: true });
    await seedWorkspace(existingWorkspacePath, 'task-existing-branch-metadata');

    const validPlanFile = path.join(baseDir, 'branch-metadata.plan.md');
    await fs.writeFile(
      validPlanFile,
      ['---', 'id: 88', 'title: Keep branch metadata in sync', 'tasks: []', '---', ''].join('\n')
    );

    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    const prepareSpy = vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({
      success: true,
      actualBranchName: '88-keep-branch-metadata-in-sync-2',
    });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    await setupWorkspace(
      {
        workspace: 'task-existing-branch-metadata',
      },
      baseDir,
      validPlanFile,
      config,
      'tim generate'
    );

    expect(prepareSpy).toHaveBeenCalledWith(existingWorkspacePath, {
      baseBranch: undefined,
      branchName: '88-keep-branch-metadata-in-sync',
      createBranch: true,
    });
    expect(await fs.readFile(validPlanFile, 'utf8')).not.toContain('branch:');
  });

  test('uses parent plan branch as base when available on the parent plan', async () => {
    const existingWorkspacePath = path.join(tempDir, 'workspace-existing-parent-base');
    await fs.mkdir(existingWorkspacePath, { recursive: true });
    await seedWorkspace(existingWorkspacePath, 'task-existing-parent-base');

    const parentPlanFile = path.join(baseDir, 'parent.plan.md');
    const childPlanFile = path.join(baseDir, 'child.plan.md');
    await writePlanFile(
      parentPlanFile,
      {
        id: 20,
        title: 'Parent plan',
        goal: 'Provide base branch metadata',
        branch: 'feature/parent-plan',
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );
    await writePlanFile(
      childPlanFile,
      {
        id: 21,
        title: 'Child plan',
        goal: 'Inherit parent base branch',
        parent: 20,
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );

    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });

    const prepareSpy = vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({
      success: true,
    });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    await setupWorkspace(
      {
        workspace: 'task-existing-parent-base',
      },
      baseDir,
      childPlanFile,
      config,
      'tim generate'
    );

    expect(prepareSpy).toHaveBeenCalledWith(existingWorkspacePath, {
      baseBranch: 'feature/parent-plan',
      branchName: '21-child-plan',
      createBranch: true,
      fallbackToTrunkOnMissingBase: true,
      baseBranchSource: 'parent',
    });
  });

  test('skipBaseTracking checks out another branch without a change of the plan', async () => {
    const workspacePath = path.join(tempDir, 'workspace-skip-base-tracking');
    await fs.mkdir(workspacePath, { recursive: true });
    await seedWorkspace(workspacePath, 'task-skip-base-tracking');
    await writePlanFile(
      path.join(baseDir, 'parent.plan.md'),
      { id: 20, title: 'Parent plan', goal: 'Parent', branch: 'feature/parent-plan', tasks: [] },
      { cwdForIdentity: baseDir }
    );
    const epicFile = path.join(baseDir, 'epic.plan.md');
    await writePlanFile(
      epicFile,
      { id: 21, title: 'Nested epic', goal: 'Epic', epic: true, parent: 20, tasks: [] },
      { cwdForIdentity: baseDir }
    );
    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    const prepareSpy = vi
      .spyOn(workspaceManager, 'prepareExistingWorkspace')
      .mockResolvedValue({ success: true });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    vi.mocked(setPlanBaseTracking).mockClear();
    await setupWorkspace(
      {
        workspace: 'task-skip-base-tracking',
        checkoutBranch: 'child-branch',
        createBranch: false,
        skipBaseTracking: true,
      },
      baseDir,
      epicFile,
      config,
      'tim proof'
    );

    expect(prepareSpy).toHaveBeenCalledWith(
      workspacePath,
      expect.objectContaining({ baseBranch: 'child-branch', createBranch: false })
    );
    expect(setPlanBaseTracking).not.toHaveBeenCalled();
  });

  test('resolves parent plan branch from the tasks root when parent is in a sibling folder', async () => {
    const existingWorkspacePath = path.join(tempDir, 'workspace-existing-parent-sibling');
    await fs.mkdir(existingWorkspacePath, { recursive: true });
    await seedWorkspace(existingWorkspacePath, 'task-existing-parent-sibling');

    const childDir = path.join(baseDir, 'tasks', 'a');
    const parentDir = path.join(baseDir, 'tasks', 'b');
    await fs.mkdir(childDir, { recursive: true });
    await fs.mkdir(parentDir, { recursive: true });

    const parentPlanFile = path.join(parentDir, '20-parent.plan.md');
    const childPlanFile = path.join(childDir, '21-child.plan.md');
    await writePlanFile(
      parentPlanFile,
      {
        id: 20,
        title: 'Parent plan',
        goal: 'Provide base branch metadata',
        branch: 'feature/parent-plan',
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );
    await writePlanFile(
      childPlanFile,
      {
        id: 21,
        title: 'Child plan',
        goal: 'Inherit parent base branch',
        parent: 20,
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );

    const configWithTasksDir: TimConfig = {
      ...config,
      paths: {
        tasks: 'tasks',
      },
    };

    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    const prepareSpy = vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({
      success: true,
    });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    await setupWorkspace(
      {
        workspace: 'task-existing-parent-sibling',
      },
      baseDir,
      childPlanFile,
      configWithTasksDir,
      'tim generate'
    );

    expect(prepareSpy).toHaveBeenCalledWith(existingWorkspacePath, {
      baseBranch: 'feature/parent-plan',
      branchName: '21-child-plan',
      createBranch: true,
      fallbackToTrunkOnMissingBase: true,
      baseBranchSource: 'parent',
    });
  });

  test('propagates parent plan DB lookup failures instead of falling back to file scans', async () => {
    const existingWorkspacePath = path.join(tempDir, 'workspace-existing-parent-db-error');
    await fs.mkdir(existingWorkspacePath, { recursive: true });
    await seedWorkspace(existingWorkspacePath, 'task-existing-parent-db-error');

    const childPlanFile = path.join(baseDir, '21-child.plan.md');
    await writePlanFile(
      childPlanFile,
      {
        id: 21,
        title: 'Child plan',
        goal: 'Attempt to inherit a missing parent branch',
        parent: 20,
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );

    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    const prepareSpy = vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({
      success: true,
    });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    await expect(
      setupWorkspace(
        {
          workspace: 'task-existing-parent-db-error',
        },
        baseDir,
        childPlanFile,
        config,
        'tim generate'
      )
    ).rejects.toThrow('No plan found in the database for identifier: 20');

    expect(prepareSpy).not.toHaveBeenCalled();
  });

  test('asks preparation to fall back to trunk for an inferred parent base', async () => {
    const existingWorkspacePath = path.join(tempDir, 'workspace-existing-parent-fallback');
    await fs.mkdir(existingWorkspacePath, { recursive: true });
    await seedWorkspace(existingWorkspacePath, 'task-existing-parent-fallback');

    const parentPlanFile = path.join(baseDir, '20-parent.plan.md');
    const childPlanFile = path.join(baseDir, '21-child.plan.md');
    await writePlanFile(
      parentPlanFile,
      {
        id: 20,
        title: 'Parent plan',
        goal: 'Provide a missing base branch',
        branch: 'feature/missing-parent',
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );
    await writePlanFile(
      childPlanFile,
      {
        id: 21,
        title: 'Child plan',
        goal: 'Inherit a missing base branch',
        parent: 20,
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );

    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    const prepareSpy = vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({
      success: true,
      actualBranchName: '21-child-plan',
      fellBackToTrunk: true,
    });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    const result = await setupWorkspace(
      {
        workspace: 'task-existing-parent-fallback',
      },
      baseDir,
      childPlanFile,
      config,
      'tim generate'
    );

    expect(prepareSpy).toHaveBeenCalledTimes(1);
    expect(prepareSpy).toHaveBeenCalledWith(existingWorkspacePath, {
      baseBranch: 'feature/missing-parent',
      branchName: '21-child-plan',
      createBranch: true,
      fallbackToTrunkOnMissingBase: true,
      baseBranchSource: 'parent',
    });
  });

  test('does not fall back when the plan explicitly sets baseBranch and preparation fails', async () => {
    const existingWorkspacePath = path.join(tempDir, 'workspace-existing-plan-base-explicit');
    await fs.mkdir(existingWorkspacePath, { recursive: true });
    await seedWorkspace(existingWorkspacePath, 'task-existing-plan-base-explicit');

    const explicitBasePlanFile = path.join(baseDir, 'explicit-base.plan.md');
    await fs.writeFile(
      explicitBasePlanFile,
      [
        '---',
        'id: 22',
        'title: Explicit base plan',
        'baseBranch: feature/deleted-base',
        'tasks: []',
        '---',
        '',
      ].join('\n')
    );

    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    const prepareSpy = vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({
      success: false,
      error: 'Failed to checkout base branch "feature/deleted-base"',
    });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    await expect(
      setupWorkspace(
        {
          workspace: 'task-existing-plan-base-explicit',
        },
        baseDir,
        explicitBasePlanFile,
        config,
        'tim generate'
      )
    ).rejects.toThrow('feature/deleted-base');

    expect(prepareSpy).toHaveBeenCalledTimes(1);
    expect(prepareSpy).toHaveBeenCalledWith(existingWorkspacePath, {
      baseBranch: 'feature/deleted-base',
      branchName: '22-explicit-base-plan',
      createBranch: true,
    });
  });

  test('defaults baseBranch to undefined when no plan base is set', async () => {
    const existingWorkspacePath = path.join(tempDir, 'workspace-existing-base-default');
    await fs.mkdir(existingWorkspacePath, { recursive: true });
    await seedWorkspace(existingWorkspacePath, 'task-existing-base-default');

    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    const prepareSpy = vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({
      success: true,
    });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    await setupWorkspace(
      {
        workspace: 'task-existing-base-default',
      },
      baseDir,
      planFile,
      config,
      'tim generate'
    );

    expect(prepareSpy).toHaveBeenCalledWith(existingWorkspacePath, {
      baseBranch: undefined,
      branchName: 'task-existing-base-default',
      createBranch: true,
    });
  });

  test('reuses unlocked workspace from manual workspace selection and acquires lock', async () => {
    const unlockedWorkspacePath = path.join(tempDir, 'workspace-unlocked');
    const lockedWorkspacePath = path.join(tempDir, 'workspace-locked');
    await fs.mkdir(unlockedWorkspacePath, { recursive: true });
    await fs.mkdir(lockedWorkspacePath, { recursive: true });

    // Insert unlocked first and locked second so locked is evaluated first (DESC id ordering).
    await seedWorkspace(unlockedWorkspacePath, 'task-123');
    await seedWorkspace(lockedWorkspacePath, 'task-123');
    await WorkspaceLock.acquireLock(lockedWorkspacePath, 'already-running', { type: 'pid' });
    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({ success: true });

    const acquireLockSpy = vi.spyOn(WorkspaceLock, 'acquireLock');

    const result = await setupWorkspace(
      {
        workspace: 'task-123',
      },
      baseDir,
      planFile,
      config,
      'tim generate'
    );

    expect(result.baseDir).toBe(unlockedWorkspacePath);
    expect(result.workspaceTaskId).toBe('task-123');

    const copiedPlanFile = path.join(unlockedWorkspacePath, path.basename(planFile));
    expect(result.planFile).toBe(copiedPlanFile);
    expect(await fs.readFile(copiedPlanFile, 'utf8')).toContain('Plan details');

    expect(acquireLockSpy).toHaveBeenCalledWith(
      unlockedWorkspacePath,
      'tim generate --workspace task-123',
      { type: 'pid' }
    );

    const lock = await WorkspaceLock.getLockInfo(unlockedWorkspacePath);
    expect(lock?.type).toBe('pid');

    await WorkspaceLock.releaseLock(lockedWorkspacePath, { force: true });
    await WorkspaceLock.releaseLock(unlockedWorkspacePath, { force: true });
  });

  test('creates new manual workspace with --new-workspace and upgrades workspace lock to pid', async () => {
    const createdWorkspacePath = path.join(tempDir, 'workspace-new');
    await fs.mkdir(createdWorkspacePath, { recursive: true });

    const createWorkspaceSpy = vi
      .spyOn(await import('./workspace_manager.js'), 'createWorkspace')
      .mockResolvedValue({
        path: createdWorkspacePath,
        taskId: 'task-new',
        originalPlanFilePath: planFile,
        planFilePathInWorkspace: path.join(createdWorkspacePath, path.basename(planFile)),
      });
    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({ success: true });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    const acquireLockSpy = vi.spyOn(WorkspaceLock, 'acquireLock');
    const setupCleanupHandlersSpy = vi.spyOn(WorkspaceLock, 'setupCleanupHandlers');

    const result = await setupWorkspace(
      {
        workspace: 'task-new',
        newWorkspace: true,
      },
      baseDir,
      planFile,
      config,
      'tim generate'
    );

    expect(createWorkspaceSpy).toHaveBeenCalledWith(baseDir, 'task-new', planFile, config, {});
    expect(result.baseDir).toBe(createdWorkspacePath);
    expect(result.workspaceTaskId).toBe('task-new');
    expect(result.isNewWorkspace).toBe(true);

    expect(acquireLockSpy).toHaveBeenCalledWith(
      createdWorkspacePath,
      'tim generate --workspace task-new',
      { type: 'pid', allowPersistentToPidTransition: true }
    );
    expect(setupCleanupHandlersSpy).toHaveBeenCalledWith(createdWorkspacePath, 'pid');
    expect((await WorkspaceLock.getLockInfo(createdWorkspacePath))?.type).toBe('pid');
  });

  test('passes createBranch and base when creating a new manual workspace', async () => {
    const createdWorkspacePath = path.join(tempDir, 'workspace-new-forwarded-options');
    await fs.mkdir(createdWorkspacePath, { recursive: true });

    const createWorkspaceSpy = vi
      .spyOn(await import('./workspace_manager.js'), 'createWorkspace')
      .mockResolvedValue({
        path: createdWorkspacePath,
        taskId: 'task-options',
        originalPlanFilePath: planFile,
        planFilePathInWorkspace: path.join(createdWorkspacePath, path.basename(planFile)),
      });
    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({ success: true });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    const result = await setupWorkspace(
      {
        workspace: 'task-options',
        newWorkspace: true,
        createBranch: true,
      },
      baseDir,
      planFile,
      config,
      'tim generate'
    );

    expect(createWorkspaceSpy).toHaveBeenCalledWith(baseDir, 'task-options', planFile, config, {
      createBranch: true,
    });
  });

  test('passes plan-defined branch and base to new workspaces before creation', async () => {
    const createdWorkspacePath = path.join(tempDir, 'workspace-new-plan-branch');
    await fs.mkdir(createdWorkspacePath, { recursive: true });

    const planWithBranchFile = path.join(baseDir, 'task-plan-branch.plan.md');
    await fs.writeFile(
      planWithBranchFile,
      [
        '---',
        'id: 24',
        'title: Use explicit branch settings',
        'branch: feature/plan-branch',
        'baseBranch: release/base',
        'tasks: []',
        '---',
        '',
      ].join('\n')
    );

    const createWorkspaceSpy = vi
      .spyOn(await import('./workspace_manager.js'), 'createWorkspace')
      .mockResolvedValue({
        path: createdWorkspacePath,
        taskId: 'task-plan-branch',
        originalPlanFilePath: planWithBranchFile,
        planFilePathInWorkspace: path.join(createdWorkspacePath, path.basename(planWithBranchFile)),
        checkedOutRemoteBranch: false,
      });
    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    const prepareSpy = vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({
      success: true,
    });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    const result = await setupWorkspace(
      {
        workspace: 'task-plan-branch',
        newWorkspace: true,
        createBranch: true,
      },
      baseDir,
      planWithBranchFile,
      config,
      'tim generate'
    );

    expect(createWorkspaceSpy).toHaveBeenCalledWith(
      baseDir,
      'task-plan-branch',
      planWithBranchFile,
      config,
      {
        createBranch: true,
        branchName: 'feature/plan-branch',
        fromBranch: 'release/base',
        baseBranchSource: 'plan',
        planData: expect.objectContaining({
          id: 24,
          branch: 'feature/plan-branch',
          baseBranch: 'release/base',
        }),
      }
    );
    expect(prepareSpy).not.toHaveBeenCalled();
  });

  test('passes parent-derived base branch to new workspaces before creation', async () => {
    const createdWorkspacePath = path.join(tempDir, 'workspace-new-parent-base');
    await fs.mkdir(createdWorkspacePath, { recursive: true });

    const parentPlanFile = path.join(baseDir, 'parent.plan.md');
    const childPlanFile = path.join(baseDir, 'child.plan.md');
    await writePlanFile(
      parentPlanFile,
      {
        id: 30,
        title: 'Parent branch holder',
        branch: 'feature/parent-base',
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );
    await writePlanFile(
      childPlanFile,
      {
        id: 31,
        title: 'Child branch holder',
        parent: 30,
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );

    const createWorkspaceSpy = vi
      .spyOn(await import('./workspace_manager.js'), 'createWorkspace')
      .mockResolvedValue({
        path: createdWorkspacePath,
        taskId: 'task-parent-base',
        originalPlanFilePath: childPlanFile,
        planFilePathInWorkspace: path.join(createdWorkspacePath, path.basename(childPlanFile)),
        checkedOutRemoteBranch: true,
      });
    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({ success: true });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    const result = await setupWorkspace(
      {
        workspace: 'task-parent-base',
        newWorkspace: true,
        createBranch: true,
      },
      baseDir,
      childPlanFile,
      config,
      'tim generate'
    );

    expect(createWorkspaceSpy).toHaveBeenCalledWith(
      baseDir,
      'task-parent-base',
      childPlanFile,
      config,
      {
        createBranch: true,
        branchName: '31-child-branch-holder',
        fromBranch: 'feature/parent-base',
        fallbackToTrunkOnMissingBase: true,
        baseBranchSource: 'parent',
        planData: expect.objectContaining({
          id: 31,
          parent: 30,
        }),
      }
    );
  });

  test('auto-created workspaces retry from trunk when a parent-derived base branch is missing', async () => {
    const autoWorkspacePath = path.join(tempDir, 'workspace-auto-parent-base-fallback');
    await fs.mkdir(autoWorkspacePath, { recursive: true });

    const parentPlanFile = path.join(baseDir, 'parent-auto.plan.md');
    const childPlanFile = path.join(baseDir, 'child-auto.plan.md');
    await writePlanFile(
      parentPlanFile,
      {
        id: 40,
        title: 'Parent auto branch holder',
        branch: 'feature/missing-parent',
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );
    await writePlanFile(
      childPlanFile,
      {
        id: 41,
        title: 'Child auto branch holder',
        parent: 40,
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );

    const selectWorkspaceSpy = vi
      .spyOn(WorkspaceAutoSelector.prototype, 'selectWorkspace')
      .mockResolvedValue({
        workspace: {
          taskId: 'task-auto-parent-base-fallback',
          workspacePath: autoWorkspacePath,
          originalPlanFilePath: childPlanFile,
          createdAt: new Date().toISOString(),
          checkedOutRemoteBranch: false,
        },
        isNew: true,
        clearedStaleLock: false,
      });
    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    const result = await setupWorkspace(
      {
        autoWorkspace: true,
        workspace: 'task-auto-parent-base-fallback',
        createBranch: true,
        nonInteractive: true,
      },
      baseDir,
      childPlanFile,
      config,
      'tim generate'
    );

    expect(selectWorkspaceSpy).toHaveBeenCalledWith(
      'task-auto-parent-base-fallback',
      childPlanFile,
      expect.objectContaining({
        createBranch: true,
        base: 'feature/missing-parent',
        branchName: '41-child-auto-branch-holder',
        fallbackToTrunkOnMissingBase: true,
      })
    );
    expect(result.baseDir).toBe(autoWorkspacePath);
    expect(result.isNewWorkspace).toBe(true);
  });

  test('cp new workspace creates basePlan stacks from trunk when only a stale local predecessor branch exists', async () => {
    const remoteDir = path.join(tempDir, 'origin.git');
    const cloneLocation = path.join(tempDir, 'workspaces');
    const taskId = 'task-stale-baseplan';
    const workspacePath = path.join(cloneLocation, `repo-${taskId}`);

    await Bun.$`git init --bare ${remoteDir}`.quiet();
    await Bun.$`git init -b main`.cwd(baseDir).quiet();
    await Bun.$`git config user.email test@example.com`.cwd(baseDir).quiet();
    await Bun.$`git config user.name "Test User"`.cwd(baseDir).quiet();
    await fs.writeFile(path.join(baseDir, 'main.txt'), 'main\n');
    await Bun.$`git add main.txt`.cwd(baseDir).quiet();
    await Bun.$`git commit -m initial`.cwd(baseDir).quiet();
    await Bun.$`git remote add origin ${remoteDir}`.cwd(baseDir).quiet();
    await Bun.$`git push -u origin main`.cwd(baseDir).quiet();

    await Bun.$`git checkout -b feature/stale-predecessor`.cwd(baseDir).quiet();
    await fs.writeFile(path.join(baseDir, 'predecessor.txt'), 'stale local predecessor\n');
    await Bun.$`git add predecessor.txt`.cwd(baseDir).quiet();
    await Bun.$`git commit -m predecessor`.cwd(baseDir).quiet();
    await Bun.$`git checkout main`.cwd(baseDir).quiet();

    await writePlanFile(
      null,
      {
        id: 50,
        uuid: '50505050-5050-4050-8050-505050505050',
        title: 'Merged predecessor',
        branch: 'feature/stale-predecessor',
        status: 'pending',
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );

    const childPlanFile = path.join(baseDir, 'child-stale-baseplan.plan.md');
    await writePlanFile(
      childPlanFile,
      {
        id: 51,
        uuid: '51515151-5151-4151-8151-515151515151',
        title: 'Child stacked after merged predecessor',
        basePlan: 50,
        status: 'pending',
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );
    await Bun.$`git add child-stale-baseplan.plan.md`.cwd(baseDir).quiet();
    await Bun.$`git commit -m "add child plan"`.cwd(baseDir).quiet();

    const cpConfig: TimConfig = {
      ...config,
      workspaceCreation: {
        repositoryId: 'github.com/test/repo',
        cloneMethod: 'cp',
        sourceDirectory: baseDir,
        cloneLocation,
        createBranch: true,
      },
    };

    const result = await setupWorkspace(
      {
        workspace: taskId,
        newWorkspace: true,
        createBranch: true,
      },
      baseDir,
      childPlanFile,
      cpConfig,
      'tim generate'
    );

    expect(result.baseDir).toBe(workspacePath);
    expect(
      await fs
        .access(path.join(workspacePath, 'predecessor.txt'))
        .then(() => true)
        .catch(() => false)
    ).toBe(false);
    expect((await Bun.$`git rev-parse --abbrev-ref HEAD`.cwd(workspacePath).text()).trim()).toBe(
      '51-child-stacked-after-merged-predecessor'
    );

    await WorkspaceLock.releaseLock(workspacePath, { force: true });
  });

  test('cp new workspace creates basePlan stacks from trunk when predecessor has stale local and remote-tracking refs', async () => {
    const remoteDir = path.join(tempDir, 'origin-stale-remote-ref.git');
    const cloneLocation = path.join(tempDir, 'workspaces-stale-remote-ref');
    const taskId = 'task-stale-baseplan-remote-ref';
    const workspacePath = path.join(cloneLocation, `repo-${taskId}`);
    const predecessorBranch = 'feature/stale-remote-predecessor';

    await Bun.$`git init --bare ${remoteDir}`.quiet();
    await Bun.$`git init -b main`.cwd(baseDir).quiet();
    await Bun.$`git config user.email test@example.com`.cwd(baseDir).quiet();
    await Bun.$`git config user.name "Test User"`.cwd(baseDir).quiet();
    await fs.writeFile(path.join(baseDir, 'main.txt'), 'main\n');
    await Bun.$`git add main.txt`.cwd(baseDir).quiet();
    await Bun.$`git commit -m initial`.cwd(baseDir).quiet();
    await Bun.$`git remote add origin ${remoteDir}`.cwd(baseDir).quiet();
    await Bun.$`git push -u origin main`.cwd(baseDir).quiet();

    await Bun.$`git checkout -b ${predecessorBranch}`.cwd(baseDir).quiet();
    await fs.writeFile(
      path.join(baseDir, 'predecessor.txt'),
      'stale remote-tracking predecessor\n'
    );
    await Bun.$`git add predecessor.txt`.cwd(baseDir).quiet();
    await Bun.$`git commit -m predecessor`.cwd(baseDir).quiet();
    const predecessorCommit = (await Bun.$`git rev-parse HEAD`.cwd(baseDir).text()).trim();
    await Bun.$`git push -u origin ${predecessorBranch}`.cwd(baseDir).quiet();
    await Bun.$`git push origin --delete ${predecessorBranch}`.cwd(baseDir).quiet();
    await Bun.$`git update-ref refs/remotes/origin/${predecessorBranch} ${predecessorCommit}`
      .cwd(baseDir)
      .quiet();
    await Bun.$`git checkout main`.cwd(baseDir).quiet();

    expect(
      (await Bun.$`git show-ref --verify refs/heads/${predecessorBranch}`.cwd(baseDir).nothrow())
        .exitCode
    ).toBe(0);
    expect(
      (
        await Bun.$`git show-ref --verify refs/remotes/origin/${predecessorBranch}`
          .cwd(baseDir)
          .nothrow()
      ).exitCode
    ).toBe(0);
    expect(
      (
        await Bun.$`git ls-remote --exit-code --heads origin ${predecessorBranch}`
          .cwd(baseDir)
          .nothrow()
      ).exitCode
    ).toBe(2);

    await writePlanFile(
      null,
      {
        id: 52,
        uuid: '52525252-5252-4252-8252-525252525252',
        title: 'Merged predecessor with stale remote ref',
        branch: predecessorBranch,
        status: 'pending',
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );

    const childPlanFile = path.join(baseDir, 'child-stale-baseplan-remote-ref.plan.md');
    await writePlanFile(
      childPlanFile,
      {
        id: 53,
        uuid: '53535353-5353-4353-8353-535353535353',
        title: 'Child stacked after stale remote ref predecessor',
        basePlan: 52,
        status: 'pending',
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );
    await Bun.$`git add child-stale-baseplan-remote-ref.plan.md`.cwd(baseDir).quiet();
    await Bun.$`git commit -m "add child plan"`.cwd(baseDir).quiet();

    const cpConfig: TimConfig = {
      ...config,
      workspaceCreation: {
        repositoryId: 'github.com/test/repo',
        cloneMethod: 'cp',
        sourceDirectory: baseDir,
        cloneLocation,
        createBranch: true,
      },
    };

    const result = await setupWorkspace(
      {
        workspace: taskId,
        newWorkspace: true,
        createBranch: true,
      },
      baseDir,
      childPlanFile,
      cpConfig,
      'tim generate'
    );

    expect(result.baseDir).toBe(workspacePath);
    expect(
      (
        await Bun.$`git show-ref --verify refs/heads/${predecessorBranch}`
          .cwd(workspacePath)
          .nothrow()
      ).exitCode
    ).toBe(0);
    expect(
      (
        await Bun.$`git show-ref --verify refs/remotes/origin/${predecessorBranch}`
          .cwd(workspacePath)
          .nothrow()
      ).exitCode
    ).toBe(0);
    expect(
      await fs
        .access(path.join(workspacePath, 'predecessor.txt'))
        .then(() => true)
        .catch(() => false)
    ).toBe(false);
    expect((await Bun.$`git rev-parse --abbrev-ref HEAD`.cwd(workspacePath).text()).trim()).toBe(
      '53-child-stacked-after-stale-remote-ref-predecessor'
    );

    await WorkspaceLock.releaseLock(workspacePath, { force: true });
  });

  test('cp new workspace creates basePlan stacks from the current remote predecessor branch', async () => {
    const remoteDir = path.join(tempDir, 'origin-advanced-baseplan.git');
    const cloneLocation = path.join(tempDir, 'workspaces-advanced-baseplan');
    const taskId = 'task-advanced-baseplan';
    const workspacePath = path.join(cloneLocation, `repo-${taskId}`);
    const predecessorBranch = 'feature/advanced-predecessor';

    await Bun.$`git init --bare ${remoteDir}`.quiet();
    await Bun.$`git init -b main`.cwd(baseDir).quiet();
    await Bun.$`git config user.email test@example.com`.cwd(baseDir).quiet();
    await Bun.$`git config user.name "Test User"`.cwd(baseDir).quiet();
    await fs.writeFile(path.join(baseDir, 'main.txt'), 'main\n');
    await Bun.$`git add main.txt`.cwd(baseDir).quiet();
    await Bun.$`git commit -m initial`.cwd(baseDir).quiet();
    await Bun.$`git remote add origin ${remoteDir}`.cwd(baseDir).quiet();
    await Bun.$`git push -u origin main`.cwd(baseDir).quiet();

    await Bun.$`git checkout -b ${predecessorBranch}`.cwd(baseDir).quiet();
    await fs.writeFile(path.join(baseDir, 'predecessor.txt'), 'stale predecessor\n');
    await Bun.$`git add predecessor.txt`.cwd(baseDir).quiet();
    await Bun.$`git commit -m predecessor-stale`.cwd(baseDir).quiet();
    const stalePredecessorCommit = (await Bun.$`git rev-parse HEAD`.cwd(baseDir).text()).trim();
    await Bun.$`git push -u origin ${predecessorBranch}`.cwd(baseDir).quiet();

    await fs.writeFile(path.join(baseDir, 'remote-advanced.txt'), 'remote advanced\n');
    await Bun.$`git add remote-advanced.txt`.cwd(baseDir).quiet();
    await Bun.$`git commit -m predecessor-advanced`.cwd(baseDir).quiet();
    const advancedPredecessorCommit = (await Bun.$`git rev-parse HEAD`.cwd(baseDir).text()).trim();
    await Bun.$`git push origin ${predecessorBranch}`.cwd(baseDir).quiet();
    await Bun.$`git reset --hard ${stalePredecessorCommit}`.cwd(baseDir).quiet();
    await Bun.$`git checkout main`.cwd(baseDir).quiet();

    await writePlanFile(
      null,
      {
        id: 54,
        uuid: '54545454-5454-4454-8454-545454545454',
        title: 'Advanced predecessor',
        branch: predecessorBranch,
        status: 'pending',
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );

    const childPlanFile = path.join(baseDir, 'child-advanced-baseplan.plan.md');
    await writePlanFile(
      childPlanFile,
      {
        id: 55,
        uuid: '55555555-5555-4555-8555-555555555555',
        title: 'Child stacked after advanced predecessor',
        basePlan: 54,
        status: 'pending',
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );
    await Bun.$`git add child-advanced-baseplan.plan.md`.cwd(baseDir).quiet();
    await Bun.$`git commit -m "add advanced child plan"`.cwd(baseDir).quiet();

    expect(
      (
        await Bun.$`git merge-base --is-ancestor ${advancedPredecessorCommit} HEAD`
          .cwd(baseDir)
          .nothrow()
      ).exitCode
    ).not.toBe(0);

    const cpConfig: TimConfig = {
      ...config,
      workspaceCreation: {
        repositoryId: 'github.com/test/repo',
        cloneMethod: 'cp',
        sourceDirectory: baseDir,
        cloneLocation,
        createBranch: true,
      },
    };

    const result = await setupWorkspace(
      {
        workspace: taskId,
        newWorkspace: true,
        createBranch: true,
      },
      baseDir,
      childPlanFile,
      cpConfig,
      'tim generate'
    );

    expect(result.baseDir).toBe(workspacePath);
    expect(
      (
        await Bun.$`git merge-base --is-ancestor ${advancedPredecessorCommit} HEAD`
          .cwd(workspacePath)
          .nothrow()
      ).exitCode
    ).toBe(0);
    expect(await fs.readFile(path.join(workspacePath, 'remote-advanced.txt'), 'utf-8')).toBe(
      'remote advanced\n'
    );

    await WorkspaceLock.releaseLock(workspacePath, { force: true });
  });

  test('marks branchCreatedDuringSetup false when a new workspace checks out an existing remote branch', async () => {
    const createdWorkspacePath = path.join(tempDir, 'workspace-new-remote-branch');
    await fs.mkdir(createdWorkspacePath, { recursive: true });

    const createWorkspaceSpy = vi
      .spyOn(await import('./workspace_manager.js'), 'createWorkspace')
      .mockResolvedValue({
        path: createdWorkspacePath,
        taskId: 'task-new-remote-branch',
        originalPlanFilePath: planFile,
        planFilePathInWorkspace: path.join(createdWorkspacePath, path.basename(planFile)),
        checkedOutRemoteBranch: true,
      });
    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    const prepareSpy = vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({
      success: true,
    });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    const result = await setupWorkspace(
      {
        workspace: 'task-new-remote-branch',
        newWorkspace: true,
        createBranch: true,
      },
      baseDir,
      planFile,
      config,
      'tim generate'
    );

    expect(createWorkspaceSpy).toHaveBeenCalled();
    expect(result.branchCreatedDuringSetup).toBe(false);
    expect(prepareSpy).not.toHaveBeenCalled();
  });

  test('marks branchCreatedDuringSetup false for auto-created workspaces that reuse a remote branch', async () => {
    const autoWorkspacePath = path.join(tempDir, 'workspace-auto-remote-branch');
    await fs.mkdir(autoWorkspacePath, { recursive: true });

    vi.spyOn(WorkspaceAutoSelector.prototype, 'selectWorkspace').mockResolvedValue({
      workspace: {
        taskId: 'task-auto-remote-branch',
        workspacePath: autoWorkspacePath,
        originalPlanFilePath: planFile,
        createdAt: new Date().toISOString(),
        workspaceType: 'auto',
        checkedOutRemoteBranch: true,
      },
      isNew: true,
      clearedStaleLock: false,
    });
    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    const prepareSpy = vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({
      success: true,
    });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    const result = await setupWorkspace(
      {
        autoWorkspace: true,
        workspace: 'task-auto-remote-branch',
        createBranch: true,
        nonInteractive: true,
      },
      baseDir,
      planFile,
      config,
      'tim generate'
    );

    expect(result.branchCreatedDuringSetup).toBe(false);
    expect(prepareSpy).not.toHaveBeenCalled();
  });

  test('falls back to current directory when workspace creation fails and requireWorkspace is false', async () => {
    vi.spyOn(await import('./workspace_manager.js'), 'createWorkspace').mockResolvedValue(null);

    const result = await setupWorkspace(
      {
        workspace: 'task-fallback',
        newWorkspace: true,
      },
      baseDir,
      planFile,
      config,
      'tim generate'
    );

    expect(result.baseDir).toBe(baseDir);
    expect(result.planFile).toBe(planFile);
    expect(result.workspaceTaskId).toBeUndefined();
    const lock = await WorkspaceLock.getLockInfo(baseDir);
    expect(lock?.type).toBe('pid');
    expect(lock?.command).toBe('tim generate');
  });

  test('creates a new manual workspace when --new-workspace is set and all matching workspaces are locked', async () => {
    const lockedWorkspacePath1 = path.join(tempDir, 'workspace-locked-new-1');
    const lockedWorkspacePath2 = path.join(tempDir, 'workspace-locked-new-2');
    const createdWorkspacePath = path.join(tempDir, 'workspace-created-for-locked');
    await fs.mkdir(lockedWorkspacePath1, { recursive: true });
    await fs.mkdir(lockedWorkspacePath2, { recursive: true });
    await fs.mkdir(createdWorkspacePath, { recursive: true });
    await seedWorkspace(lockedWorkspacePath1, 'task-all-locked-new');
    await seedWorkspace(lockedWorkspacePath2, 'task-all-locked-new');
    await WorkspaceLock.acquireLock(lockedWorkspacePath1, 'already-running-1', { type: 'pid' });
    await WorkspaceLock.acquireLock(lockedWorkspacePath2, 'already-running-2', { type: 'pid' });

    const createWorkspaceSpy = vi
      .spyOn(await import('./workspace_manager.js'), 'createWorkspace')
      .mockResolvedValue({
        path: createdWorkspacePath,
        taskId: 'task-all-locked-new',
        originalPlanFilePath: planFile,
        planFilePathInWorkspace: path.join(createdWorkspacePath, path.basename(planFile)),
      });
    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({ success: true });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    const result = await setupWorkspace(
      {
        workspace: 'task-all-locked-new',
        newWorkspace: true,
      },
      baseDir,
      planFile,
      config,
      'tim generate'
    );

    expect(createWorkspaceSpy).toHaveBeenCalledWith(
      baseDir,
      'task-all-locked-new',
      planFile,
      config,
      {}
    );
    expect(result.baseDir).toBe(createdWorkspacePath);
    expect(result.workspaceTaskId).toBe('task-all-locked-new');
    expect(result.isNewWorkspace).toBe(true);
    expect((await WorkspaceLock.getLockInfo(createdWorkspacePath))?.type).toBe('pid');

    await WorkspaceLock.releaseLock(lockedWorkspacePath1, { force: true });
    await WorkspaceLock.releaseLock(lockedWorkspacePath2, { force: true });
  });

  test('throws when workspace creation fails and requireWorkspace is true', async () => {
    vi.spyOn(await import('./workspace_manager.js'), 'createWorkspace').mockResolvedValue(null);

    await expect(
      setupWorkspace(
        {
          workspace: 'task-required',
          newWorkspace: true,
          requireWorkspace: true,
        },
        baseDir,
        planFile,
        config,
        'tim generate'
      )
    ).rejects.toThrow('Workspace creation was required but failed');

    expect(await WorkspaceLock.getLockInfo(baseDir)).toBeNull();
  });

  test('creates a manual workspace when workspace ID is not found and --new-workspace is not specified', async () => {
    const createdWorkspacePath = path.join(tempDir, 'workspace-created-missing');
    await fs.mkdir(createdWorkspacePath, { recursive: true });

    const createWorkspaceSpy = vi
      .spyOn(await import('./workspace_manager.js'), 'createWorkspace')
      .mockResolvedValue({
        path: createdWorkspacePath,
        taskId: 'task-missing',
        originalPlanFilePath: planFile,
        planFilePathInWorkspace: path.join(createdWorkspacePath, path.basename(planFile)),
      });
    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({ success: true });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    const result = await setupWorkspace(
      {
        workspace: 'task-missing',
      },
      baseDir,
      planFile,
      config,
      'tim generate'
    );

    expect(createWorkspaceSpy).toHaveBeenCalledWith(baseDir, 'task-missing', planFile, config, {});
    expect(result.baseDir).toBe(createdWorkspacePath);
    expect(result.workspaceTaskId).toBe('task-missing');
    expect(result.isNewWorkspace).toBe(true);
  });

  test('throws when all matching manual workspaces are locked', async () => {
    const lockedWorkspacePath1 = path.join(tempDir, 'workspace-locked-1');
    const lockedWorkspacePath2 = path.join(tempDir, 'workspace-locked-2');
    await fs.mkdir(lockedWorkspacePath1, { recursive: true });
    await fs.mkdir(lockedWorkspacePath2, { recursive: true });
    await seedWorkspace(lockedWorkspacePath1, 'task-all-locked');
    await seedWorkspace(lockedWorkspacePath2, 'task-all-locked');
    await WorkspaceLock.acquireLock(lockedWorkspacePath1, 'already-running-1', { type: 'pid' });
    await WorkspaceLock.acquireLock(lockedWorkspacePath2, 'already-running-2', { type: 'pid' });

    await expect(
      setupWorkspace(
        {
          workspace: 'task-all-locked',
        },
        baseDir,
        planFile,
        config,
        'tim generate'
      )
    ).rejects.toThrow('exists but is locked');

    await WorkspaceLock.releaseLock(lockedWorkspacePath1, { force: true });
    await WorkspaceLock.releaseLock(lockedWorkspacePath2, { force: true });
    expect(await WorkspaceLock.getLockInfo(baseDir)).toBeNull();
  });

  test('throws for explicit selection errors instead of silently falling back', async () => {
    const lockedWorkspacePath = path.join(tempDir, 'workspace-locked-only');
    await fs.mkdir(lockedWorkspacePath, { recursive: true });
    await seedWorkspace(lockedWorkspacePath, 'task-locked');
    await WorkspaceLock.acquireLock(lockedWorkspacePath, 'already-running', { type: 'pid' });

    await expect(
      setupWorkspace(
        {
          workspace: 'task-locked',
        },
        baseDir,
        planFile,
        config,
        'tim generate'
      )
    ).rejects.toThrow('exists but is locked');

    await WorkspaceLock.releaseLock(lockedWorkspacePath, { force: true });
    expect(await WorkspaceLock.getLockInfo(baseDir)).toBeNull();
  });

  test('forces new workspace creation with --new-workspace even when unlocked workspace exists', async () => {
    const existingWorkspacePath = path.join(tempDir, 'workspace-existing-unlocked');
    const createdWorkspacePath = path.join(tempDir, 'workspace-created-forced');
    await fs.mkdir(existingWorkspacePath, { recursive: true });
    await fs.mkdir(createdWorkspacePath, { recursive: true });
    await seedWorkspace(existingWorkspacePath, 'task-force-new');

    const createWorkspaceSpy = vi
      .spyOn(await import('./workspace_manager.js'), 'createWorkspace')
      .mockResolvedValue({
        path: createdWorkspacePath,
        taskId: 'task-force-new',
        originalPlanFilePath: planFile,
        planFilePathInWorkspace: path.join(createdWorkspacePath, path.basename(planFile)),
      });
    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({ success: true });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    const result = await setupWorkspace(
      {
        workspace: 'task-force-new',
        newWorkspace: true,
      },
      baseDir,
      planFile,
      config,
      'tim generate'
    );

    expect(createWorkspaceSpy).toHaveBeenCalledWith(
      baseDir,
      'task-force-new',
      planFile,
      config,
      {}
    );
    expect(result.baseDir).toBe(createdWorkspacePath);
    expect(result.workspaceTaskId).toBe('task-force-new');
    expect(result.isNewWorkspace).toBe(true);
    expect(result.baseDir).not.toBe(existingWorkspacePath);
  });

  test('clears stale lock before reusing manual workspace', async () => {
    const staleWorkspacePath = path.join(tempDir, 'workspace-manual-stale');
    await fs.mkdir(staleWorkspacePath, { recursive: true });
    await seedWorkspace(staleWorkspacePath, 'task-manual-stale');

    const getLockInfoSpy = vi.spyOn(WorkspaceLock, 'getLockInfo').mockResolvedValue({
      type: 'pid',
      pid: 999999,
      command: 'stale-command',
      startedAt: new Date().toISOString(),
      hostname: 'test-host',
      version: 2,
    });
    const isLockStaleSpy = vi.spyOn(WorkspaceLock, 'isLockStale').mockResolvedValue(true);
    const clearStaleLockSpy = vi
      .spyOn(WorkspaceLock, 'clearStaleLock')
      .mockResolvedValue(undefined);
    const acquireLockSpy = vi.spyOn(WorkspaceLock, 'acquireLock');
    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({ success: true });

    const result = await setupWorkspace(
      {
        workspace: 'task-manual-stale',
      },
      baseDir,
      planFile,
      config,
      'tim generate'
    );

    expect(getLockInfoSpy).toHaveBeenCalledWith(staleWorkspacePath);
    expect(isLockStaleSpy).toHaveBeenCalled();
    expect(clearStaleLockSpy).toHaveBeenCalledWith(staleWorkspacePath);
    expect(acquireLockSpy).toHaveBeenCalledWith(
      staleWorkspacePath,
      'tim generate --workspace task-manual-stale',
      { type: 'pid' }
    );
    expect(result.baseDir).toBe(staleWorkspacePath);
  });

  test('throws when lock acquisition fails for selected workspace', async () => {
    const unlockedWorkspacePath = path.join(tempDir, 'workspace-unlocked-lock-fail');
    await fs.mkdir(unlockedWorkspacePath, { recursive: true });
    await seedWorkspace(unlockedWorkspacePath, 'task-lock-fail');
    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({ success: true });

    const acquireLockSpy = vi
      .spyOn(WorkspaceLock, 'acquireLock')
      .mockRejectedValue(new Error('failed to acquire workspace lock'));

    await expect(
      setupWorkspace(
        {
          workspace: 'task-lock-fail',
        },
        baseDir,
        planFile,
        config,
        'tim generate'
      )
    ).rejects.toThrow('failed to acquire workspace lock');

    expect(acquireLockSpy).toHaveBeenCalledWith(
      unlockedWorkspacePath,
      'tim generate --workspace task-lock-fail',
      { type: 'pid' }
    );
  });

  test('throws when lock acquisition fails for current directory fallback', async () => {
    const acquireLockSpy = vi
      .spyOn(WorkspaceLock, 'acquireLock')
      .mockRejectedValue(new Error('failed to acquire cwd lock'));

    await expect(setupWorkspace({}, baseDir, planFile, config, 'tim generate')).rejects.toThrow(
      'failed to acquire cwd lock'
    );

    expect(acquireLockSpy).toHaveBeenCalledWith(baseDir, 'tim generate', { type: 'pid' });
  });

  test('allows generate to continue in primary workspace when already locked and override is enabled', async () => {
    const acquireLockSpy = vi
      .spyOn(WorkspaceLock, 'acquireLock')
      .mockRejectedValue(new WorkspaceAlreadyLocked(baseDir, 'pid'));

    const result = await setupWorkspace(
      { allowPrimaryWorkspaceWhenLocked: true },
      baseDir,
      planFile,
      config,
      'tim generate'
    );

    expect(result.baseDir).toBe(baseDir);
    expect(result.planFile).toBe(planFile);
    expect(acquireLockSpy).toHaveBeenCalledWith(baseDir, 'tim generate', { type: 'pid' });
  });

  test('still throws for non-lock errors when primary workspace override is enabled', async () => {
    vi.spyOn(WorkspaceLock, 'acquireLock').mockRejectedValue(
      new Error('failed to acquire cwd lock')
    );

    await expect(
      setupWorkspace(
        { allowPrimaryWorkspaceWhenLocked: true },
        baseDir,
        planFile,
        config,
        'tim generate'
      )
    ).rejects.toThrow('failed to acquire cwd lock');
  });

  test('locks current working directory when no workspace options are provided', async () => {
    const trackStack = vi.spyOn(git, 'trackJjSessionBookmarks').mockResolvedValue(undefined);
    const result = await setupWorkspace({}, baseDir, planFile, config, 'tim generate');

    expect(result.baseDir).toBe(baseDir);
    expect(trackStack).toHaveBeenCalledWith(baseDir);
    expect(result.planFile).toBe(planFile);

    const lock = await WorkspaceLock.getLockInfo(baseDir);
    expect(lock).not.toBeNull();
    expect(lock?.type).toBe('pid');
    expect(lock?.command).toBe('tim generate');

    await WorkspaceLock.releaseLock(baseDir, { force: true });
  });

  test('basePlan takes precedence over parent plan when both are set', async () => {
    // When a plan has both parent and basePlan set, basePlan should win for the base branch
    const existingWorkspacePath = path.join(tempDir, 'workspace-base-plan-beats-parent');
    await fs.mkdir(existingWorkspacePath, { recursive: true });
    await seedWorkspace(existingWorkspacePath, 'task-base-plan-beats-parent');

    // Both plans need to be in the DB; git repo required for resolvePlanByNumericId
    await Bun.$`git init`.cwd(baseDir).quiet();
    await Bun.$`git remote add origin https://example.com/test/repo.git`.cwd(baseDir).quiet();

    // Parent plan (should NOT be used as base)
    await writePlanFile(
      null,
      {
        id: 224,
        uuid: '22422422-2242-4242-8242-224224224224',
        title: 'Parent plan (should not be base)',
        branch: 'feature/parent-branch-to-ignore',
        status: 'pending',
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );

    // BasePlan (should be used as base)
    await writePlanFile(
      null,
      {
        id: 225,
        uuid: '22522522-2252-4252-8252-225225225225',
        title: 'Base plan for stacking (should win)',
        branch: 'feature/base-plan-wins',
        status: 'pending',
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );

    // Child plan with both parent and basePlan set
    const childPlanFile = path.join(baseDir, 'child-base-plan-wins.plan.md');
    await writePlanFile(
      childPlanFile,
      {
        id: 226,
        title: 'Child plan with both parent and basePlan',
        parent: 224,
        basePlan: 225,
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );

    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    const prepareSpy = vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({
      success: true,
    });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    await setupWorkspace(
      {
        workspace: 'task-base-plan-beats-parent',
      },
      baseDir,
      childPlanFile,
      config,
      'tim generate'
    );

    // basePlan's branch should be used as the base, not parent's branch
    expect(prepareSpy).toHaveBeenCalledWith(
      existingWorkspacePath,
      expect.objectContaining({
        baseBranch: 'feature/base-plan-wins',
        branchName: '226-child-plan-with-both-parent-and-baseplan',
      })
    );
    expect(prepareSpy).not.toHaveBeenCalledWith(
      existingWorkspacePath,
      expect.objectContaining({ baseBranch: 'feature/parent-branch-to-ignore' })
    );
  });

  test('uses parent basePlan branch when parent has no explicit branch', async () => {
    const existingWorkspacePath = path.join(tempDir, 'workspace-parent-base-plan-fallback');
    await fs.mkdir(existingWorkspacePath, { recursive: true });
    await seedWorkspace(existingWorkspacePath, 'task-parent-base-plan-fallback');

    await Bun.$`git init`.cwd(baseDir).quiet();
    await Bun.$`git remote add origin https://example.com/test/repo.git`.cwd(baseDir).quiet();

    await writePlanFile(
      null,
      {
        id: 227,
        uuid: '22722722-2272-4272-8272-227227227227',
        title: 'Grandparent base plan',
        branch: 'feature/grandparent-base',
        status: 'pending',
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );
    await writePlanFile(
      null,
      {
        id: 228,
        uuid: '22822822-2282-4282-8282-228228228228',
        title: 'Parent without branch',
        basePlan: 227,
        status: 'pending',
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );

    const childPlanFile = path.join(baseDir, 'child-parent-base-plan.plan.md');
    await writePlanFile(
      childPlanFile,
      {
        id: 229,
        title: 'Child using parent base plan',
        parent: 228,
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );

    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    const prepareSpy = vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({
      success: true,
    });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    await setupWorkspace(
      {
        workspace: 'task-parent-base-plan-fallback',
      },
      baseDir,
      childPlanFile,
      config,
      'tim generate'
    );

    expect(prepareSpy).toHaveBeenCalledWith(
      existingWorkspacePath,
      expect.objectContaining({
        baseBranch: 'feature/grandparent-base',
        branchName: '229-child-using-parent-base-plan',
      })
    );
  });

  test('uses parent baseBranch when parent has no branch or basePlan', async () => {
    const existingWorkspacePath = path.join(tempDir, 'workspace-parent-base-branch-fallback');
    await fs.mkdir(existingWorkspacePath, { recursive: true });
    await seedWorkspace(existingWorkspacePath, 'task-parent-base-branch-fallback');

    await Bun.$`git init`.cwd(baseDir).quiet();
    await Bun.$`git remote add origin https://example.com/test/repo.git`.cwd(baseDir).quiet();

    await writePlanFile(
      null,
      {
        id: 230,
        uuid: '23023023-2302-4302-8302-230230230230',
        title: 'Parent with base branch',
        baseBranch: 'feature/parent-explicit-base',
        status: 'pending',
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );

    const childPlanFile = path.join(baseDir, 'child-parent-base-branch.plan.md');
    await writePlanFile(
      childPlanFile,
      {
        id: 231,
        title: 'Child using parent base branch',
        parent: 230,
        tasks: [],
      },
      { cwdForIdentity: baseDir }
    );

    vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
      hasChanges: false,
      checkFailed: false,
    });
    const prepareSpy = vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({
      success: true,
    });
    vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);

    await setupWorkspace(
      {
        workspace: 'task-parent-base-branch-fallback',
      },
      baseDir,
      childPlanFile,
      config,
      'tim generate'
    );

    expect(prepareSpy).toHaveBeenCalledWith(
      existingWorkspacePath,
      expect.objectContaining({
        baseBranch: 'feature/parent-explicit-base',
        branchName: '231-child-using-parent-base-branch',
      })
    );
  });

  describe('base commit tracking in setupWorkspace', () => {
    // These tests exercise the updateBaseCommitTracking logic through setupWorkspace.
    // They use a plan file with a UUID and baseBranch to trigger the tracking code path.

    beforeEach(() => {
      // Mock getTrunkBranch to avoid needing a real git repo with commits
      vi.spyOn(git, 'getTrunkBranch').mockResolvedValue('main');
      // Reset the setPlanBaseTracking mock before each test
      vi.mocked(setPlanBaseTracking).mockClear();
    });

    test('skips base tracking when baseBranch equals the trunk branch', async () => {
      const planWithTrunkBase = path.join(baseDir, 'trunk-base.plan.md');
      await fs.writeFile(
        planWithTrunkBase,
        [
          '---',
          'id: 200',
          'uuid: aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          'title: Plan with trunk as baseBranch',
          'branch: feature/my-branch',
          'baseBranch: main',
          'tasks: []',
          '---',
          '',
        ].join('\n')
      );

      const fetchRemoteBranchSpy = vi.spyOn(git, 'fetchRemoteBranch').mockResolvedValue(true);

      await setupWorkspace({}, baseDir, planWithTrunkBase, config, 'tim generate');

      // When baseBranch === trunk, tracking is skipped entirely
      expect(fetchRemoteBranchSpy).not.toHaveBeenCalled();
      expect(vi.mocked(setPlanBaseTracking)).not.toHaveBeenCalled();

      await WorkspaceLock.releaseLock(baseDir, { force: true });
    });

    test('checkout-only checkoutBranch does not override tracking baseBranch from plan', async () => {
      const planWithTrackedBase = path.join(baseDir, 'checkout-only-base.plan.md');
      await fs.writeFile(
        planWithTrackedBase,
        [
          '---',
          'id: 201',
          'uuid: bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          'title: Plan with checkout-only branch override',
          'branch: feature/self-branch',
          'baseBranch: feature/parent-branch',
          'tasks: []',
          '---',
          '',
        ].join('\n')
      );

      const fakeCommitHash = '1111111111111111111111111111111111111111';
      vi.spyOn(git, 'fetchRemoteBranch').mockResolvedValue(true);
      vi.spyOn(git, 'remoteBranchExists').mockResolvedValue(true);
      const mergeBaseSpy = vi.spyOn(git, 'getMergeBase').mockResolvedValue(fakeCommitHash);
      vi.spyOn(git, 'getUsingJj').mockResolvedValue(false);

      await setupWorkspace(
        { checkoutBranch: 'feature/self-branch' },
        baseDir,
        planWithTrackedBase,
        config,
        'tim generate'
      );

      expect(mergeBaseSpy).toHaveBeenCalledWith(
        baseDir,
        'feature/parent-branch',
        'feature/self-branch'
      );
      expect(vi.mocked(setPlanBaseTracking)).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        expect.objectContaining({ baseCommit: fakeCommitHash })
      );

      await WorkspaceLock.releaseLock(baseDir, { force: true });
    });

    test('tracking failure does not block the command (warning only)', async () => {
      const planWithBase = path.join(baseDir, 'tracking-failure.plan.md');
      await fs.writeFile(
        planWithBase,
        [
          '---',
          'id: 202',
          'uuid: cccccccc-cccc-4ccc-8ccc-cccccccccccc',
          'title: Plan where tracking will fail',
          'branch: feature/child-branch',
          'baseBranch: feature/parent-branch',
          'tasks: []',
          '---',
          '',
        ].join('\n')
      );

      // Simulate a network failure during fetchRemoteBranch
      vi.spyOn(git, 'fetchRemoteBranch').mockRejectedValue(
        new Error('Network error: could not reach remote')
      );

      // setupWorkspace should succeed despite the tracking failure
      const result = await setupWorkspace({}, baseDir, planWithBase, config, 'tim generate');

      expect(result.baseDir).toBe(baseDir);
      // setPlanBaseTracking should NOT have been called because fetch failed
      expect(vi.mocked(setPlanBaseTracking)).not.toHaveBeenCalled();

      await WorkspaceLock.releaseLock(baseDir, { force: true });
    });

    test('successful tracking: calls setPlanBaseTracking with baseCommit when base branch exists', async () => {
      const planWithBase = path.join(baseDir, 'happy-path-tracking.plan.md');
      await fs.writeFile(
        planWithBase,
        [
          '---',
          'id: 203',
          'uuid: dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          'title: Plan with non-trunk baseBranch',
          'branch: feature/child-branch',
          'baseBranch: feature/parent-branch',
          'tasks: []',
          '---',
          '',
        ].join('\n')
      );

      const fakeCommitHash = 'abc123def456abc123def456abc123def456abc1';
      vi.spyOn(git, 'fetchRemoteBranch').mockResolvedValue(true);
      vi.spyOn(git, 'remoteBranchExists').mockResolvedValue(true);
      vi.spyOn(git, 'getMergeBase').mockResolvedValue(fakeCommitHash);
      vi.spyOn(git, 'getUsingJj').mockResolvedValue(false);

      const result = await setupWorkspace({}, baseDir, planWithBase, config, 'tim generate');

      expect(result.baseDir).toBe(baseDir);
      // setPlanBaseTracking should have been called with the computed merge-base commit
      expect(vi.mocked(setPlanBaseTracking)).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        expect.objectContaining({ baseCommit: fakeCommitHash })
      );
      // baseBranch was sourced from plan field (not parent), so baseBranch should NOT be in the update
      expect(vi.mocked(setPlanBaseTracking)).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ baseBranch: expect.any(String) })
      );

      await WorkspaceLock.releaseLock(baseDir, { force: true });
    });

    test('deleted remote base branch: setPlanBaseTracking is NOT called when remoteBranchExists returns false', async () => {
      const planWithBase = path.join(baseDir, 'deleted-remote.plan.md');
      await fs.writeFile(
        planWithBase,
        [
          '---',
          'id: 204',
          'uuid: eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
          'title: Plan with deleted remote base',
          'branch: feature/child-branch',
          'baseBranch: feature/parent-branch',
          'tasks: []',
          '---',
          '',
        ].join('\n')
      );

      vi.spyOn(git, 'fetchRemoteBranch').mockResolvedValue(true);
      vi.spyOn(git, 'remoteBranchExists').mockResolvedValue(false);

      const result = await setupWorkspace({}, baseDir, planWithBase, config, 'tim generate');

      expect(result.baseDir).toBe(baseDir);
      // Base branch doesn't exist on remote → no tracking update
      expect(vi.mocked(setPlanBaseTracking)).not.toHaveBeenCalled();

      await WorkspaceLock.releaseLock(baseDir, { force: true });
    });

    test('null merge-base does not call setPlanBaseTracking with baseCommit for plan-sourced baseBranch', async () => {
      const planWithBase = path.join(baseDir, 'null-merge-base.plan.md');
      await fs.writeFile(
        planWithBase,
        [
          '---',
          'id: 205',
          'uuid: ffffffff-ffff-4fff-8fff-ffffffffffff',
          'title: Plan where getMergeBase returns null',
          'branch: feature/child-branch',
          'baseBranch: feature/parent-branch',
          'tasks: []',
          '---',
          '',
        ].join('\n')
      );

      vi.spyOn(git, 'fetchRemoteBranch').mockResolvedValue(true);
      vi.spyOn(git, 'remoteBranchExists').mockResolvedValue(true);
      // getMergeBase returns null (transient failure)
      vi.spyOn(git, 'getMergeBase').mockResolvedValue(null);

      const result = await setupWorkspace({}, baseDir, planWithBase, config, 'tim generate');

      expect(result.baseDir).toBe(baseDir);
      // For plan-sourced baseBranch with null merge-base, no tracking call should be made
      expect(vi.mocked(setPlanBaseTracking)).not.toHaveBeenCalled();

      await WorkspaceLock.releaseLock(baseDir, { force: true });
    });

    test('parent-derived baseBranch: setPlanBaseTracking called with baseBranch and baseCommit when remote exists', async () => {
      // Initialize a git repo so resolvePlanByNumericId can locate the project
      await Bun.$`git init`.cwd(baseDir).quiet();
      await Bun.$`git remote add origin https://example.com/test/repo.git`.cwd(baseDir).quiet();

      // Create parent plan in DB with a branch
      await writePlanFile(
        null,
        {
          id: 206,
          uuid: '20620620-2062-4062-8062-206206206206',
          title: 'Parent plan with branch',
          branch: 'feature/parent-branch',
          status: 'pending',
          tasks: [],
        },
        { cwdForIdentity: baseDir }
      );

      // Child plan file that has parent set but no baseBranch
      const childPlanFile = path.join(baseDir, 'child-plan.plan.md');
      await fs.writeFile(
        childPlanFile,
        [
          '---',
          'id: 207',
          'uuid: 20720720-2072-4072-8072-207207207207',
          'title: Child plan with parent-derived baseBranch',
          'branch: feature/child-branch',
          'parent: 206',
          'tasks: []',
          '---',
          '',
        ].join('\n')
      );

      const fakeCommitHash = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
      vi.spyOn(git, 'fetchRemoteBranch').mockResolvedValue(true);
      vi.spyOn(git, 'remoteBranchExists').mockResolvedValue(true);
      vi.spyOn(git, 'getMergeBase').mockResolvedValue(fakeCommitHash);
      vi.spyOn(git, 'getUsingJj').mockResolvedValue(false);

      const result = await setupWorkspace({}, baseDir, childPlanFile, config, 'tim generate');

      expect(result.baseDir).toBe(baseDir);
      // For parent-derived baseBranch, both baseBranch and baseCommit should be persisted
      expect(vi.mocked(setPlanBaseTracking)).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        '20720720-2072-4072-8072-207207207207',
        expect.objectContaining({
          baseBranch: 'feature/parent-branch',
          baseCommit: fakeCommitHash,
        })
      );

      await WorkspaceLock.releaseLock(baseDir, { force: true });
    });

    test('parent-derived baseBranch with null merge-base: persists baseBranch only', async () => {
      // Initialize a git repo so resolvePlanByNumericId can locate the project
      await Bun.$`git init`.cwd(baseDir).quiet();
      await Bun.$`git remote add origin https://example.com/test/repo.git`.cwd(baseDir).quiet();

      // Create parent plan in DB with a branch
      await writePlanFile(
        null,
        {
          id: 208,
          uuid: '20820820-2082-4082-8082-208208208208',
          title: 'Parent plan for null merge-base test',
          branch: 'feature/parent-branch-2',
          status: 'pending',
          tasks: [],
        },
        { cwdForIdentity: baseDir }
      );

      // Child plan file with parent set but no baseBranch
      const childPlanFile = path.join(baseDir, 'child-plan-null-merge.plan.md');
      await fs.writeFile(
        childPlanFile,
        [
          '---',
          'id: 209',
          'uuid: 20920920-2092-4092-8092-209209209209',
          'title: Child plan with null merge-base',
          'branch: feature/child-branch-2',
          'parent: 208',
          'tasks: []',
          '---',
          '',
        ].join('\n')
      );

      vi.spyOn(git, 'fetchRemoteBranch').mockResolvedValue(true);
      vi.spyOn(git, 'remoteBranchExists').mockResolvedValue(true);
      // getMergeBase returns null
      vi.spyOn(git, 'getMergeBase').mockResolvedValue(null);

      const result = await setupWorkspace({}, baseDir, childPlanFile, config, 'tim generate');

      expect(result.baseDir).toBe(baseDir);
      // For parent-derived baseBranch with null merge-base, only baseBranch should be persisted
      expect(vi.mocked(setPlanBaseTracking)).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        '20920920-2092-4092-8092-209209209209',
        expect.objectContaining({ baseBranch: 'feature/parent-branch-2' })
      );
      // baseCommit should NOT be in the call (null merge-base means we can't compute it)
      const calls = vi.mocked(setPlanBaseTracking).mock.calls;
      const update = calls[0]?.[3] as Record<string, unknown>;
      expect(update).not.toHaveProperty('baseCommit');

      await WorkspaceLock.releaseLock(baseDir, { force: true });
    });

    test('parent-derived baseBranch uses generated branch name when parent has no explicit branch', async () => {
      // This tests the Task 11 fix: getParentPlanBranch() should return
      // parentPlan.plan.branch ?? generateBranchNameFromPlan(parentPlan.plan)
      // when the parent plan has no explicit branch field set.
      await Bun.$`git init`.cwd(baseDir).quiet();
      await Bun.$`git remote add origin https://example.com/test/repo.git`.cwd(baseDir).quiet();

      // Create parent plan in DB WITHOUT an explicit branch — only id and title
      // generateBranchNameFromPlan({ id: 214, title: 'Parent without explicit branch' })
      // => slugify('Parent without explicit branch') = 'parent-without-explicit-branch'
      // => '214-parent-without-explicit-branch'
      await writePlanFile(
        null,
        {
          id: 214,
          uuid: '21421421-2142-4142-8142-214214214214',
          title: 'Parent without explicit branch',
          status: 'pending',
          tasks: [],
          // NOTE: no 'branch' field — forces fallback to generateBranchNameFromPlan
        },
        { cwdForIdentity: baseDir }
      );

      // Child plan that references the parent but has no baseBranch itself
      const childPlanFile = path.join(baseDir, 'child-no-parent-branch.plan.md');
      await fs.writeFile(
        childPlanFile,
        [
          '---',
          'id: 215',
          'uuid: 21521521-2152-4152-8152-215215215215',
          'title: Child plan referencing branchless parent',
          'branch: feature/child-branchless-parent',
          'parent: 214',
          'tasks: []',
          '---',
          '',
        ].join('\n')
      );

      const fakeCommitHash = 'aabbccddaabbccddaabbccddaabbccddaabbccdd';
      vi.spyOn(git, 'fetchRemoteBranch').mockResolvedValue(true);
      vi.spyOn(git, 'remoteBranchExists').mockResolvedValue(true);
      vi.spyOn(git, 'getMergeBase').mockResolvedValue(fakeCommitHash);
      vi.spyOn(git, 'getUsingJj').mockResolvedValue(false);

      const result = await setupWorkspace({}, baseDir, childPlanFile, config, 'tim generate');

      expect(result.baseDir).toBe(baseDir);
      // The base branch should be the GENERATED name from the parent plan, not undefined
      expect(vi.mocked(setPlanBaseTracking)).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        '21521521-2152-4152-8152-215215215215',
        expect.objectContaining({
          baseBranch: '214-parent-without-explicit-branch',
          baseCommit: fakeCommitHash,
        })
      );

      await WorkspaceLock.releaseLock(baseDir, { force: true });
    });

    test('checkoutBranch alone (no plan baseBranch, no options.base) does not trigger tracking', async () => {
      // This verifies that checkoutBranch is checkout-only and never becomes the stacking base.
      const planNoBase = path.join(baseDir, 'checkout-only-no-base.plan.md');
      await fs.writeFile(
        planNoBase,
        [
          '---',
          'id: 211',
          'uuid: 21121121-2112-4112-8112-211211211211',
          'title: Plan without any baseBranch',
          'branch: feature/self-branch',
          'tasks: []',
          '---',
          '',
        ].join('\n')
      );

      const fetchRemoteBranchSpy = vi.spyOn(git, 'fetchRemoteBranch').mockResolvedValue(true);

      await setupWorkspace(
        { checkoutBranch: 'feature/self-branch' },
        baseDir,
        planNoBase,
        config,
        'tim generate'
      );

      // checkoutBranch must not become the stacking base — tracking should be skipped entirely
      expect(fetchRemoteBranchSpy).not.toHaveBeenCalled();
      expect(vi.mocked(setPlanBaseTracking)).not.toHaveBeenCalled();

      await WorkspaceLock.releaseLock(baseDir, { force: true });
    });

    test('JJ repos include baseChangeId in tracking update', async () => {
      const planWithBase = path.join(baseDir, 'jj-tracking.plan.md');
      await fs.writeFile(
        planWithBase,
        [
          '---',
          'id: 212',
          'uuid: 21221221-2122-4122-8122-212212212212',
          'title: Plan for JJ tracking',
          'branch: feature/child-jj',
          'baseBranch: feature/parent-jj',
          'tasks: []',
          '---',
          '',
        ].join('\n')
      );

      const fakeCommitHash = 'cafebabecafebabecafebabecafebabecafebabe';
      const fakeChangeId = 'kwrqmzxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
      vi.spyOn(git, 'fetchRemoteBranch').mockResolvedValue(true);
      vi.spyOn(git, 'remoteBranchExists').mockResolvedValue(true);
      vi.spyOn(git, 'getMergeBase').mockResolvedValue(fakeCommitHash);
      vi.spyOn(git, 'getUsingJj').mockResolvedValue(true);
      const getJjChangeIdSpy = vi.spyOn(git, 'getJjChangeId').mockResolvedValue(fakeChangeId);

      const result = await setupWorkspace({}, baseDir, planWithBase, config, 'tim generate');

      expect(result.baseDir).toBe(baseDir);
      // JJ path should call getJjChangeId with the computed merge-base commit
      expect(getJjChangeIdSpy).toHaveBeenCalledWith(baseDir, fakeCommitHash);
      // Tracking update should include both baseCommit and baseChangeId
      expect(vi.mocked(setPlanBaseTracking)).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        '21221221-2122-4122-8122-212212212212',
        expect.objectContaining({
          baseCommit: fakeCommitHash,
          baseChangeId: fakeChangeId,
        })
      );

      await WorkspaceLock.releaseLock(baseDir, { force: true });
    });

    test('basePlan-derived baseBranch: setPlanBaseTracking called with baseCommit only when remote exists', async () => {
      // Initialize a git repo so resolvePlanByNumericId can locate the project
      await Bun.$`git init`.cwd(baseDir).quiet();
      await Bun.$`git remote add origin https://example.com/test/repo.git`.cwd(baseDir).quiet();

      // Create the referenced basePlan in DB with an explicit branch
      await writePlanFile(
        null,
        {
          id: 220,
          uuid: '22022022-2202-4202-8202-220220220220',
          title: 'Base plan for stacking',
          branch: 'feature/base-plan-branch',
          status: 'pending',
          tasks: [],
        },
        { cwdForIdentity: baseDir }
      );

      // Child plan file referencing basePlan 220 but with no explicit baseBranch
      const childPlanFile = path.join(baseDir, 'child-base-plan.plan.md');
      await fs.writeFile(
        childPlanFile,
        [
          '---',
          'id: 221',
          'uuid: 22122122-2212-4212-8212-221221221221',
          'title: Child plan stacked on base plan',
          'branch: feature/child-stacked',
          'basePlan: 220',
          'tasks: []',
          '---',
          '',
        ].join('\n')
      );

      const fakeCommitHash = 'aabbccddeeff0011aabbccddeeff0011aabbccdd';
      vi.spyOn(git, 'fetchRemoteBranch').mockResolvedValue(true);
      vi.spyOn(git, 'remoteBranchExists').mockResolvedValue(true);
      vi.spyOn(git, 'getMergeBase').mockResolvedValue(fakeCommitHash);
      vi.spyOn(git, 'getUsingJj').mockResolvedValue(false);

      const result = await setupWorkspace({}, baseDir, childPlanFile, config, 'tim generate');

      expect(result.baseDir).toBe(baseDir);
      // For basePlan-derived baseBranch, baseCommit is tracked but baseBranch remains a soft reference
      expect(vi.mocked(setPlanBaseTracking)).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        '22122122-2212-4212-8212-221221221221',
        expect.objectContaining({
          baseCommit: fakeCommitHash,
        })
      );
      const calls = vi.mocked(setPlanBaseTracking).mock.calls;
      const update = calls[0]?.[3] as Record<string, unknown>;
      expect(update).not.toHaveProperty('baseBranch');

      await WorkspaceLock.releaseLock(baseDir, { force: true });
    });

    test('basePlan-derived baseBranch is not persisted across repeated setup runs', async () => {
      await Bun.$`git init`.cwd(baseDir).quiet();
      await Bun.$`git remote add origin https://example.com/test/repo.git`.cwd(baseDir).quiet();

      await writePlanFile(
        null,
        {
          id: 230,
          uuid: '23023023-2302-4302-8302-230230230230',
          title: 'Base plan for repeated setup',
          branch: 'feature/repeated-base-plan',
          status: 'pending',
          tasks: [],
        },
        { cwdForIdentity: baseDir }
      );

      const childPlanFile = path.join(baseDir, 'child-base-plan-repeat.plan.md');
      await fs.writeFile(
        childPlanFile,
        [
          '---',
          'id: 231',
          'uuid: 23123123-2312-4312-8312-231231231231',
          'title: Child plan repeatedly stacked on base plan',
          'branch: feature/repeated-child',
          'basePlan: 230',
          'tasks: []',
          '---',
          '',
        ].join('\n')
      );

      vi.spyOn(git, 'fetchRemoteBranch').mockResolvedValue(true);
      vi.spyOn(git, 'remoteBranchExists').mockResolvedValue(true);
      vi.spyOn(git, 'getMergeBase').mockResolvedValue('bbccddeeff001122bbccddeeff001122bbccddee');
      vi.spyOn(git, 'getUsingJj').mockResolvedValue(false);

      await setupWorkspace({}, baseDir, childPlanFile, config, 'tim generate');
      await WorkspaceLock.releaseLock(baseDir, { force: true });
      await setupWorkspace({}, baseDir, childPlanFile, config, 'tim generate');

      const updates = vi.mocked(setPlanBaseTracking).mock.calls.map((call) => call[3]);
      expect(updates).toHaveLength(2);
      expect(updates).toEqual([
        expect.objectContaining({ baseCommit: expect.any(String) }),
        expect.objectContaining({ baseCommit: expect.any(String) }),
      ]);
      for (const update of updates) {
        expect(update).not.toHaveProperty('baseBranch');
      }

      await WorkspaceLock.releaseLock(baseDir, { force: true });
    });

    test('basePlan-derived baseBranch: setPlanBaseTracking NOT called when remote branch is missing', async () => {
      // Initialize a git repo so resolvePlanByNumericId can locate the project
      await Bun.$`git init`.cwd(baseDir).quiet();
      await Bun.$`git remote add origin https://example.com/test/repo.git`.cwd(baseDir).quiet();

      // Create the referenced basePlan in DB
      await writePlanFile(
        null,
        {
          id: 220,
          uuid: '22022022-2202-4202-8202-220220220220',
          title: 'Base plan for stacking',
          branch: 'feature/merged-base-plan',
          status: 'pending',
          tasks: [],
        },
        { cwdForIdentity: baseDir }
      );

      // Child plan file referencing basePlan 220
      const childPlanFile = path.join(baseDir, 'child-base-plan-missing.plan.md');
      await fs.writeFile(
        childPlanFile,
        [
          '---',
          'id: 221',
          'uuid: 22122122-2212-4212-8212-221221221221',
          'title: Child plan stacked on merged base plan',
          'branch: feature/child-stacked-missing',
          'basePlan: 220',
          'tasks: []',
          '---',
          '',
        ].join('\n')
      );

      vi.spyOn(git, 'fetchRemoteBranch').mockResolvedValue(true);
      // Branch no longer exists on remote (predecessor merged)
      vi.spyOn(git, 'remoteBranchExists').mockResolvedValue(false);

      const result = await setupWorkspace({}, baseDir, childPlanFile, config, 'tim generate');

      expect(result.baseDir).toBe(baseDir);
      // Base branch doesn't exist on remote → no tracking update, no stale baseBranch persisted
      expect(vi.mocked(setPlanBaseTracking)).not.toHaveBeenCalled();

      await WorkspaceLock.releaseLock(baseDir, { force: true });
    });

    test('basePlan-derived branch generation applies configured branchPrefix', async () => {
      await Bun.$`git init`.cwd(baseDir).quiet();
      await Bun.$`git remote add origin https://example.com/test/repo.git`.cwd(baseDir).quiet();

      await writePlanFile(
        null,
        {
          id: 232,
          uuid: '23223223-2322-4322-8322-232232232232',
          title: 'Base plan without explicit branch',
          status: 'pending',
          tasks: [],
        },
        { cwdForIdentity: baseDir }
      );

      const childPlanFile = path.join(baseDir, 'child-base-plan-prefix.plan.md');
      await fs.writeFile(
        childPlanFile,
        [
          '---',
          'id: 233',
          'uuid: 23323323-2332-4332-8332-233233233233',
          'title: Child plan using generated base plan branch',
          'branch: feature/prefixed-child',
          'basePlan: 232',
          'tasks: []',
          '---',
          '',
        ].join('\n')
      );

      const fakeCommitHash = 'ccddeeff00112233ccddeeff00112233ccddeeff';
      vi.spyOn(git, 'fetchRemoteBranch').mockResolvedValue(true);
      vi.spyOn(git, 'remoteBranchExists').mockResolvedValue(true);
      const getMergeBaseSpy = vi.spyOn(git, 'getMergeBase').mockResolvedValue(fakeCommitHash);
      vi.spyOn(git, 'getUsingJj').mockResolvedValue(false);

      const prefixedConfig: TimConfig = {
        ...config,
        branchPrefix: 'di/',
      };

      await setupWorkspace({}, baseDir, childPlanFile, prefixedConfig, 'tim generate');

      expect(getMergeBaseSpy).toHaveBeenCalledWith(
        baseDir,
        'di/232-base-plan-without-explicit-branch',
        'feature/prefixed-child'
      );

      await WorkspaceLock.releaseLock(baseDir, { force: true });
    });

    test('explicit baseBranch takes precedence over basePlan: baseBranchSource is plan, no baseBranch in tracking', async () => {
      // Plan has both baseBranch and basePlan set; explicit baseBranch should win
      const planWithBoth = path.join(baseDir, 'explicit-beats-base-plan.plan.md');
      await fs.writeFile(
        planWithBoth,
        [
          '---',
          'id: 223',
          'uuid: 22322322-2232-4232-8232-223223223232',
          'title: Plan with explicit baseBranch and basePlan',
          'branch: feature/explicit-child',
          'baseBranch: feature/explicit-base',
          'basePlan: 220',
          'tasks: []',
          '---',
          '',
        ].join('\n')
      );

      const fakeCommitHash = '1122334455667788112233445566778811223344';
      vi.spyOn(git, 'fetchRemoteBranch').mockResolvedValue(true);
      vi.spyOn(git, 'remoteBranchExists').mockResolvedValue(true);
      const mergeBaseSpy = vi.spyOn(git, 'getMergeBase').mockResolvedValue(fakeCommitHash);
      vi.spyOn(git, 'getUsingJj').mockResolvedValue(false);

      const result = await setupWorkspace({}, baseDir, planWithBoth, config, 'tim generate');

      expect(result.baseDir).toBe(baseDir);
      // getMergeBase should be called with the explicit baseBranch, not the basePlan's branch
      expect(mergeBaseSpy).toHaveBeenCalledWith(
        baseDir,
        'feature/explicit-base',
        expect.any(String)
      );
      // For 'plan' source, baseBranch is NOT re-persisted (already in the plan file)
      expect(vi.mocked(setPlanBaseTracking)).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        '22322322-2232-4232-8232-223223223232',
        expect.objectContaining({ baseCommit: fakeCommitHash })
      );
      expect(vi.mocked(setPlanBaseTracking)).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ baseBranch: expect.any(String) })
      );

      await WorkspaceLock.releaseLock(baseDir, { force: true });
    });

    test('workspace checkout uses checkoutBranch while tracking still uses plan baseBranch', async () => {
      const existingWorkspacePath = path.join(tempDir, 'workspace-existing-checkout-vs-tracking');
      await fs.mkdir(existingWorkspacePath, { recursive: true });
      await seedWorkspace(existingWorkspacePath, 'task-existing-checkout-vs-tracking');

      const planWithTrackedBase = path.join(baseDir, 'checkout-vs-tracking.plan.md');
      await fs.writeFile(
        planWithTrackedBase,
        [
          '---',
          'id: 210',
          'uuid: 21021021-0210-4210-8210-210210210210',
          'title: Checkout branch separate from stacking base',
          'branch: feature/child-branch',
          'baseBranch: feature/stack-base',
          'tasks: []',
          '---',
          '',
        ].join('\n')
      );

      const prepareSpy = vi.spyOn(workspaceManager, 'prepareExistingWorkspace').mockResolvedValue({
        success: true,
      });
      vi.spyOn(git, 'getWorkingCopyStatus').mockResolvedValue({
        hasChanges: false,
        checkFailed: false,
      });
      vi.spyOn(workspaceManager, 'runWorkspaceUpdateCommands').mockResolvedValue(true);
      vi.spyOn(git, 'fetchRemoteBranch').mockResolvedValue(true);
      vi.spyOn(git, 'remoteBranchExists').mockResolvedValue(true);
      const mergeBaseSpy = vi
        .spyOn(git, 'getMergeBase')
        .mockResolvedValue('2222222222222222222222222222222222222222');
      vi.spyOn(git, 'getUsingJj').mockResolvedValue(false);

      await setupWorkspace(
        {
          workspace: 'task-existing-checkout-vs-tracking',
          checkoutBranch: 'feature/checkout-only',
        },
        baseDir,
        planWithTrackedBase,
        config,
        'tim generate'
      );

      expect(prepareSpy).toHaveBeenCalledWith(existingWorkspacePath, {
        baseBranch: 'feature/checkout-only',
        branchName: 'feature/child-branch',
        createBranch: true,
      });
      expect(mergeBaseSpy).toHaveBeenCalledWith(
        existingWorkspacePath,
        'feature/stack-base',
        'feature/child-branch'
      );
    });
  });
});
