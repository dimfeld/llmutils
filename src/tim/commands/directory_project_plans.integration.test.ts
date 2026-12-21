import { $ } from 'bun';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { clearAllTimCaches } from '../../testing.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { getOrCreateProject, listProjects, type Project } from '../db/project.js';
import { recordWorkspace } from '../db/workspace.js';
import { getExternalStorageBaseDir } from '../external_storage_utils.js';
import { getPlanStorageDir } from '../path_resolver.js';
import { materializePlan, resolveProjectContext } from '../plan_materialize.js';
import { resolvePlanByNumericId } from '../plans.js';
import { handleAddCommand } from './add.js';

vi.mock('../../logging.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logging.js')>();
  return { ...actual, log: vi.fn(), warn: vi.fn(), writeStdout: vi.fn() };
});

const command = { parent: { opts: () => ({}) } };

async function listTree(dir: string): Promise<string[]> {
  return (await fs.readdir(dir, { recursive: true })).toSorted();
}

describe('plan files of directory projects', () => {
  let tempRoot: string;
  let originalCwd: string;
  let originalXdgConfigHome: string | undefined;

  beforeEach(async () => {
    clearAllTimCaches();
    closeDatabaseForTesting();
    tempRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-dir-plans-')));
    originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(tempRoot, 'config');
    originalCwd = process.cwd();
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    clearAllTimCaches();
    closeDatabaseForTesting();
    if (originalXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    }
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  async function addAndMaterialize(cwd: string, title: string): Promise<string> {
    process.chdir(cwd);
    await handleAddCommand(title.split(' '), {}, command);
    const context = await resolveProjectContext(cwd);
    const row = context.rows.find((candidate) => candidate.title === title);
    expect(row).toBeDefined();
    return materializePlan(row!.plan_id, cwd, { context });
  }

  test('an existing directory project keeps plan files in external storage', async () => {
    const notesDir = path.join(tempRoot, 'notes');
    const subDir = path.join(notesDir, 'sub');
    await fs.mkdir(subDir, { recursive: true });
    await fs.writeFile(path.join(notesDir, 'readme.md'), 'notes\n');
    const db = getDatabase();
    const project = getOrCreateProject(db, 'local__notes-uuid', {
      origin: 'created',
      kind: 'directory',
    });
    recordWorkspace(db, {
      projectId: project.id,
      workspacePath: notesDir,
      workspaceType: 'primary',
    });

    const expectedDir = path.join(
      getExternalStorageBaseDir(),
      'local__notes-uuid',
      '.tim',
      'plans'
    );
    expect(getPlanStorageDir(notesDir)).toBe(expectedDir);
    expect(getPlanStorageDir(subDir)).toBe(expectedDir);

    const planPath = await addAndMaterialize(subDir, 'Notes Plan');

    expect(path.dirname(planPath)).toBe(expectedDir);
    expect(await Bun.file(planPath).exists()).toBe(true);
    expect(await listTree(notesDir)).toEqual(['readme.md', 'sub']);
    expect(listProjects(db)).toHaveLength(1);
    expect((await resolvePlanByNumericId(1, notesDir)).plan.title).toBe('Notes Plan');
  });

  test('the first plan in an unknown directory creates a directory project with external plan files', async () => {
    const plainDir = path.join(tempRoot, 'plain');
    await fs.mkdir(plainDir);

    const planPath = await addAndMaterialize(plainDir, 'First Plan');

    const projects = listProjects(getDatabase());
    expect(projects).toHaveLength(1);
    const project: Project = projects[0];
    expect(project.kind).toBe('directory');
    expect(project.origin).toBe('created');
    expect(path.dirname(planPath)).toBe(
      path.join(getExternalStorageBaseDir(), project.repository_id, '.tim', 'plans')
    );
    expect(await listTree(plainDir)).toEqual([]);
  });

  test('repository projects keep plan files in the repository', async () => {
    const repoDir = path.join(tempRoot, 'repo');
    await fs.mkdir(repoDir);
    await $`git init -b main`.cwd(repoDir).quiet();

    const planPath = await addAndMaterialize(repoDir, 'Repo Plan');

    expect(listProjects(getDatabase())[0].kind).toBe('repository');
    expect(planPath).toBe(path.join(repoDir, '.tim', 'plans', '1.plan.md'));
  });
});
