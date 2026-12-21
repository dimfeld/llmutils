import { $ } from 'bun';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { log } from '../../logging.js';
import { clearAllTimCaches } from '../../testing.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { getOrCreateProject, listProjects } from '../db/project.js';
import { resolvePlanByBranch, resolvePlanByUuid } from '../plans.js';
import { handleAddCommand } from './add.js';
import { handleListCommand } from './list.js';
import { handleProjectListCommand } from './project.js';
import { handleReadyCommand } from './ready.js';
import { handleShowConfigCommand } from './show-config.js';
import { handleShowCommand } from './show.js';

vi.mock('../../logging.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logging.js')>();
  return { ...actual, log: vi.fn(), warn: vi.fn(), writeStdout: vi.fn() };
});

const command = { parent: { opts: () => ({}) } };

/** Runs a read-only handler. It may complete or report that a plan was not found. */
async function runReadOnly(fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (error) {
    expect((error as Error).message).toMatch(/not found|No plan/i);
  }
}

/** Runs every read-only command from the current directory. */
async function runReadOnlyCommands(cwd: string): Promise<void> {
  await runReadOnly(() => handleListCommand({}, command));
  await runReadOnly(() => handleShowCommand(1, {}, command));
  await runReadOnly(() => handleReadyCommand({}, command));
  await runReadOnly(() => handleShowConfigCommand({}, command));
  await runReadOnly(() => loadEffectiveConfig(undefined, { cwd }));
  await runReadOnly(() => handleProjectListCommand({ format: 'json' }));
}

describe('read-only commands add no project', () => {
  let tempRoot: string;
  let plainDir: string;
  let repoDir: string;
  let originalCwd: string;
  let originalXdgConfigHome: string | undefined;

  beforeEach(async () => {
    clearAllTimCaches();
    closeDatabaseForTesting();
    tempRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-readonly-')));
    originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(tempRoot, 'config');

    plainDir = path.join(tempRoot, 'Downloads');
    repoDir = path.join(tempRoot, 'repo');
    await fs.mkdir(plainDir);
    await fs.mkdir(repoDir);
    await $`git init -b main`.cwd(repoDir).quiet();
    await $`git remote add origin https://github.com/example/readonly-repo.git`
      .cwd(repoDir)
      .quiet();

    const db = getDatabase();
    getOrCreateProject(db, 'github.com__example__unrelated-one', { origin: 'created' });
    getOrCreateProject(db, 'github.com__example__unrelated-two', { origin: 'discovered' });

    originalCwd = process.cwd();
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    vi.mocked(log).mockClear();
    clearAllTimCaches();
    closeDatabaseForTesting();
    if (originalXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    }
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  test('in a plain directory', async () => {
    process.chdir(plainDir);
    await runReadOnlyCommands(plainDir);
    expect(listProjects(getDatabase())).toHaveLength(2);
  });

  test('in a Git repository, then tim add creates one created project', async () => {
    process.chdir(repoDir);
    await runReadOnlyCommands(repoDir);
    await expect(resolvePlanByBranch('feature', repoDir)).rejects.toThrow(/No plan found/);
    await expect(
      resolvePlanByUuid('11111111-1111-4111-8111-111111111111', repoDir)
    ).rejects.toThrow(/No plan found/);
    expect(listProjects(getDatabase())).toHaveLength(2);

    await handleAddCommand(['Readonly', 'Check'], {}, command);

    const projects = listProjects(getDatabase());
    expect(projects).toHaveLength(3);
    const created = projects.find(
      (project) => project.repository_id === 'github.com__example__readonly-repo'
    );
    expect(created?.origin).toBe('created');

    vi.mocked(log).mockClear();
    await handleListCommand({}, command);
    const output = vi
      .mocked(log)
      .mock.calls.map((args) => args.join(' '))
      .join('\n');
    expect(output).toContain('Readonly Check');
  });
});
