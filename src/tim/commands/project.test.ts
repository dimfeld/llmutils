import { $ } from 'bun';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { clearAllTimCaches } from '../../testing.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { getOrCreateProject, listProjects } from '../db/project.js';
import { getPrimaryWorkspacePath, listAllWorkspaces } from '../db/workspace.js';
import { promptConfirm } from '../../common/input.js';
import { log } from '../../logging.js';
import {
  handleProjectCreateCommand,
  handleProjectDeleteCommand,
  handleProjectListCommand,
} from './project.js';

vi.mock('../../logging.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logging.js')>();
  return { ...actual, log: vi.fn() };
});

vi.mock('../../common/input.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../common/input.js')>();
  return { ...actual, promptConfirm: vi.fn() };
});

const command = { opts: () => ({}) };

function loggedText(): string {
  return vi
    .mocked(log)
    .mock.calls.map((call) => call.join(' '))
    .join('\n');
}

describe('tim project commands in a directory with no project', () => {
  let tempRoot: string;
  let cwdDir: string;
  let originalCwd: string;
  let originalXdgConfigHome: string | undefined;

  beforeEach(async () => {
    clearAllTimCaches();
    closeDatabaseForTesting();
    tempRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-project-cmd-')));
    originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(tempRoot, 'config');
    cwdDir = path.join(tempRoot, 'unrelated');
    await fs.mkdir(cwdDir, { recursive: true });
    originalCwd = process.cwd();
    process.chdir(cwdDir);
  });

  afterEach(async () => {
    vi.mocked(promptConfirm).mockReset();
    vi.mocked(log).mockClear();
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

  test('list adds no project', async () => {
    getOrCreateProject(getDatabase(), 'example.com__owner__one', { origin: 'created' });

    await handleProjectListCommand({ format: 'json' });

    expect(listProjects(getDatabase()).map((project) => project.repository_id)).toEqual([
      'example.com__owner__one',
    ]);
  });

  test('delete removes only the chosen project and adds none for the cwd', async () => {
    const db = getDatabase();
    const doomed = getOrCreateProject(db, 'example.com__owner__one', { origin: 'created' });
    getOrCreateProject(db, 'example.com__owner__two', { origin: 'created' });

    await handleProjectDeleteCommand(String(doomed.id), { yes: true }, { opts: () => ({}) });

    expect(listProjects(getDatabase()).map((project) => project.repository_id)).toEqual([
      'example.com__owner__two',
    ]);
  });

  describe('create', () => {
    async function makeRepo(name: string, remote?: string): Promise<string> {
      const dir = path.join(tempRoot, name);
      await fs.mkdir(dir, { recursive: true });
      await $`git init -b main`.cwd(dir).quiet();
      if (remote) {
        await $`git remote add origin ${remote}`.cwd(dir).quiet();
      }
      return dir;
    }

    test('--yes creates a project for a local repository in the cwd', async () => {
      const repo = await makeRepo('app', 'git@github.com:acme/app.git');
      process.chdir(repo);

      await handleProjectCreateCommand(undefined, { yes: true, name: 'App' }, command);

      const projects = listProjects(getDatabase());
      expect(projects).toHaveLength(1);
      expect(projects[0]).toMatchObject({
        repository_id: 'github.com__acme__app',
        name: 'App',
        origin: 'created',
        kind: 'repository',
      });
      expect(getPrimaryWorkspacePath(getDatabase(), projects[0].id)).toBe(repo);
      expect(promptConfirm).not.toHaveBeenCalled();
      const text = loggedText();
      expect(text).toContain('github.com__acme__app');
      expect(text).toContain('create a new project');
      expect(text).toContain(`Primary workspace: ${repo}`);
    });

    test('--yes creates a directory project and makes the directory', async () => {
      const notes = path.join(tempRoot, 'notes');

      await handleProjectCreateCommand(
        notes,
        { directory: true, createDir: true, yes: true, description: 'My notes' },
        command
      );

      expect((await fs.stat(notes)).isDirectory()).toBe(true);
      const projects = listProjects(getDatabase());
      expect(projects).toHaveLength(1);
      expect(projects[0]).toMatchObject({
        kind: 'directory',
        name: 'notes',
        description: 'My notes',
        repository_id: `local__${projects[0].uuid}`,
      });
      expect(loggedText()).toContain('assigned at create');
      // The cwd (an unrelated directory) did not become a project or a workspace.
      expect(listAllWorkspaces(getDatabase()).map((row) => row.workspace_path)).toEqual([notes]);
    });

    test('refuses a duplicate project and writes nothing', async () => {
      const repo = await makeRepo('app', 'git@github.com:acme/app.git');
      await handleProjectCreateCommand(repo, { yes: true }, command);
      const before = listProjects(getDatabase());

      await expect(handleProjectCreateCommand(repo, { yes: true }, command)).rejects.toThrow(
        'Cannot create the project.'
      );
      expect(loggedText()).toContain('A project already exists');
      expect(listProjects(getDatabase())).toEqual(before);
    });

    test('refuses a used name before the confirmation', async () => {
      const notes = path.join(tempRoot, 'Notes');
      await fs.mkdir(notes);
      await handleProjectCreateCommand(notes, { directory: true, yes: true }, command);
      const repo = await makeRepo('app', 'git@github.com:acme/app.git');

      await expect(handleProjectCreateCommand(repo, { name: 'notes' }, command)).rejects.toThrow(
        'is in use'
      );
      expect(promptConfirm).not.toHaveBeenCalled();
      expect(listProjects(getDatabase())).toHaveLength(1);
    });

    test('declining the confirmation writes nothing', async () => {
      const repo = await makeRepo('app');
      vi.mocked(promptConfirm).mockResolvedValue(false);

      await handleProjectCreateCommand(repo, {}, command);

      expect(promptConfirm).toHaveBeenCalledTimes(1);
      expect(listProjects(getDatabase())).toEqual([]);
      expect(listAllWorkspaces(getDatabase())).toEqual([]);
    });

    test('refuses --url together with --directory, and a non-repository local path', async () => {
      await expect(
        handleProjectCreateCommand(
          undefined,
          { url: 'https://github.com/a/b', directory: true },
          command
        )
      ).rejects.toThrow('only one of --url and --directory');

      // The cwd is a plain directory: the local source refuses it and adds no project.
      await expect(handleProjectCreateCommand(undefined, { yes: true }, command)).rejects.toThrow(
        'Cannot create the project.'
      );
      expect(loggedText()).toContain('not inside a Git or jj repository');
      expect(listProjects(getDatabase())).toEqual([]);
    });
  });
});
