import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  repoRoot: '',
  config: {} as Record<string, unknown>,
  warn: vi.fn(),
}));

vi.mock('../../logging.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../logging.js')>()),
  log: vi.fn(),
  warn: mocks.warn,
}));
vi.mock('../../common/git.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../common/git.js')>();
  return {
    ...actual,
    getGitRoot: vi.fn(async (cwd?: string) => (cwd ? actual.getGitRoot(cwd) : mocks.repoRoot)),
  };
});
vi.mock('../configLoader.js', () => ({ loadEffectiveConfig: vi.fn(async () => mocks.config) }));

import {
  diffPlanFields,
  getMaterializedPlanPath,
  getShadowPlanPath,
  materializePlan,
  syncMaterializedPlan,
} from '../plan_materialize.js';
import { PlanRunFixture, replaceInFile } from '../plan_run_test_helpers.js';
import { readPlanFile } from '../plans.js';
import { WorkspaceLock } from '../workspace/workspace_lock.js';
import { handleWorkspaceAddCommand } from './workspace.js';

const PLAN_ID = 8;

describe('plan save of tim workspace add', () => {
  let fixture: PlanRunFixture;
  let planFile: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    fixture = await PlanRunFixture.create();
    mocks.repoRoot = fixture.repoRoot;
    // The command finds the workspaces of the project of the current directory.
    vi.spyOn(process, 'cwd').mockReturnValue(fixture.repoRoot);
    mocks.config = {
      workspaceCreation: {
        cloneMethod: 'git',
        repositoryUrl: path.join(fixture.tempDir, 'remote.git'),
        cloneLocation: path.join(fixture.tempDir, 'clones'),
      },
    };
    await fixture.createPlan({
      id: PLAN_ID,
      title: 'Workspace plan',
      goal: 'goal',
      status: 'pending',
    });
    planFile = await materializePlan(PLAN_ID, fixture.workspaceDir);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await WorkspaceLock.releaseLock(fixture.workspaceDir, { force: true });
    await fixture.destroy();
  });

  function add(options: { reuse?: boolean; id?: string }): Promise<void> {
    const command = { parent: { parent: { opts: () => ({}) } } } as unknown as Command;
    return handleWorkspaceAddCommand(PLAN_ID, options, command);
  }

  async function expectFileAgreesWithShadow(workspacePath: string): Promise<void> {
    const file = await readPlanFile(getMaterializedPlanPath(workspacePath, PLAN_ID));
    const shadow = await readPlanFile(getShadowPlanPath(workspacePath, PLAN_ID));
    expect([...diffPlanFields(shadow, file).changedFields]).toEqual([]);
    expect(file.status).toBe('in_progress');
  }

  async function expectDoneIsKept(workspacePath: string): Promise<void> {
    await fixture.changePlanElsewhere(PLAN_ID, (plan) => {
      plan.status = 'done';
    });
    await syncMaterializedPlan(PLAN_ID, workspacePath);
    expect((await fixture.readPlan(PLAN_ID)).status).toBe('done');
  }

  test('reuse keeps the edits of the old file and the changes in the database', async () => {
    await replaceInFile(planFile, 'Third paragraph', 'Third paragraph (agent)');
    await fixture.changePlanElsewhere(PLAN_ID, (plan) => {
      plan.note = 'User note';
    });

    await add({ reuse: true });

    for (const plan of [await fixture.readPlan(PLAN_ID), await readPlanFile(planFile)]) {
      expect(plan.note).toBe('User note');
      expect(plan.details).toContain('Third paragraph (agent)');
    }
    await expectFileAgreesWithShadow(fixture.workspaceDir);
    await expectDoneIsKept(fixture.workspaceDir);
  });

  test('the update commands get the merged plan file and shadow file', async () => {
    const copyDir = path.join(fixture.tempDir, 'copy');
    mocks.config.workspaceCreation = {
      ...(mocks.config.workspaceCreation as object),
      workspaceUpdateCommands: [{ title: 'Copy', command: `cp -R .tim/plans ${copyDir}` }],
    };
    await replaceInFile(planFile, 'Third paragraph', 'Third paragraph (agent)');

    await add({ reuse: true });

    const file = await readPlanFile(path.join(copyDir, path.basename(planFile)));
    const shadow = await readPlanFile(
      path.join(copyDir, path.basename(getShadowPlanPath(fixture.workspaceDir, PLAN_ID)))
    );
    expect(file.details).toContain('Third paragraph (agent)');
    expect([...diffPlanFields(shadow, file).changedFields]).toEqual([]);
  });

  test('reuse does not revert the database to an old file without edits', async () => {
    await fixture.changePlanElsewhere(PLAN_ID, (plan) => {
      plan.title = 'New title';
      plan.details = plan.details?.replace('First paragraph', 'First paragraph (user)');
    });

    await add({ reuse: true });

    for (const plan of [await fixture.readPlan(PLAN_ID), await readPlanFile(planFile)]) {
      expect(plan.title).toBe('New title');
      expect(plan.details).toContain('First paragraph (user)');
    }
  });

  test('reuse does not overwrite the old file when the merge fails', async () => {
    await replaceInFile(planFile, 'Second paragraph', 'Agent paragraph');
    await fixture.changePlanElsewhere(PLAN_ID, (plan) => {
      plan.details = plan.details?.replace('Second paragraph', 'User paragraph');
    });
    const before = await fs.readFile(planFile, 'utf8');

    await add({ reuse: true });

    expect(await fs.readFile(planFile, 'utf8')).toBe(before);
    expect((await fixture.readPlan(PLAN_ID)).details).toContain('User paragraph');
    expect(mocks.warn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to sync existing workspace plan before overwrite')
    );
  });

  test('a new workspace has a plan file that agrees with its shadow file', async () => {
    await add({ id: 'new-workspace' });

    const [name] = await fs.readdir(path.join(fixture.tempDir, 'clones'));
    const workspacePath = path.join(fixture.tempDir, 'clones', name);
    await expectFileAgreesWithShadow(workspacePath);
    await expectDoneIsKept(workspacePath);
  });
});
