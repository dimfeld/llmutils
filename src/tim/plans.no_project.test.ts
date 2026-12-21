import { $ } from 'bun';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { getRepositoryIdentity } from './assignments/workspace_identifier.js';
import { clearAllTimCaches } from '../testing.js';
import { handleAddCommand } from './commands/add.js';
import { closeDatabaseForTesting, getDatabase } from './db/database.js';
import { addPermission, getPermissions } from './db/permission.js';
import { clearPlanSyncContext } from './db/plan_sync.js';
import { getOrCreateProject, getProject, listProjects } from './db/project.js';
import { resolveProjectContext } from './plan_materialize.js';
import {
  getMaxNumericPlanId,
  PlanNotFoundError,
  resolvePlanByBranch,
  resolvePlanByNumericId,
  resolvePlanByUuid,
} from './plans.js';

vi.mock('../logging.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../logging.js')>();
  return { ...actual, log: vi.fn(), warn: vi.fn() };
});

describe('plan reads without a project', () => {
  let repoDir: string;
  let fakeHomeDir: string;
  let originalCwd: string;
  let originalXdgConfigHome: string | undefined;

  beforeEach(async () => {
    clearAllTimCaches();
    closeDatabaseForTesting();
    clearPlanSyncContext();
    fakeHomeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-no-project-home-'));
    originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(fakeHomeDir, '.config');

    repoDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-no-project-repo-')));
    await $`git init -b main`.cwd(repoDir).quiet();
    await $`git config user.email test@example.com`.cwd(repoDir).quiet();
    await $`git config user.name "Test User"`.cwd(repoDir).quiet();
    await $`git remote add origin https://github.com/example/no-project-repo.git`
      .cwd(repoDir)
      .quiet();

    originalCwd = process.cwd();
    process.chdir(repoDir);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    clearAllTimCaches();
    closeDatabaseForTesting();
    clearPlanSyncContext();
    if (originalXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    }
    await fs.rm(repoDir, { recursive: true, force: true });
    await fs.rm(fakeHomeDir, { recursive: true, force: true });
  });

  test('resolvers report not found and add no project', async () => {
    await expect(resolvePlanByNumericId(1, repoDir)).rejects.toThrow(PlanNotFoundError);
    await expect(resolvePlanByNumericId(1, repoDir)).rejects.toThrow(
      'No plan found in the database for identifier: 1'
    );
    await expect(resolvePlanByBranch('feature', repoDir)).rejects.toThrow(PlanNotFoundError);
    await expect(
      resolvePlanByUuid('11111111-1111-4111-8111-111111111111', repoDir)
    ).rejects.toThrow(PlanNotFoundError);
    expect(await getMaxNumericPlanId(repoDir)).toBe(0);

    const context = await resolveProjectContext(repoDir);
    expect(context.projectId).toBeNull();
    expect(context.rows).toEqual([]);
    expect(context.maxNumericId).toBe(0);

    expect(listProjects(getDatabase())).toEqual([]);
  });

  test('tim add in a repository with no project creates a created project', async () => {
    await handleAddCommand(['First', 'Plan'], {}, { parent: { opts: () => ({}) } });

    const projects = listProjects(getDatabase());
    expect(projects).toHaveLength(1);
    expect(projects[0].repository_id).toBe('github.com__example__no-project-repo');
    expect(projects[0].origin).toBe('created');

    const { plan } = await resolvePlanByNumericId(1, repoDir);
    expect(plan.title).toBe('First Plan');
  });

  test('tim add promotes a discovered project and keeps its data', async () => {
    const db = getDatabase();
    const { repositoryId } = await getRepositoryIdentity({ cwd: repoDir });
    const discovered = getOrCreateProject(db, repositoryId, { origin: 'discovered' });
    addPermission(db, discovered.id, 'allow', 'Bash(ls:*)');

    await handleAddCommand(['Another', 'Plan'], {}, { parent: { opts: () => ({}) } });

    const projects = listProjects(db);
    expect(projects).toHaveLength(1);
    const project = getProject(db, repositoryId);
    expect(project?.id).toBe(discovered.id);
    expect(project?.origin).toBe('created');
    expect(getPermissions(db, discovered.id).allow).toEqual(['Bash(ls:*)']);
  });
});
