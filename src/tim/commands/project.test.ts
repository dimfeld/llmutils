import { $ } from 'bun';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { clearAllTimCaches } from '../../testing.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { createRunnerHost, deleteHost, ensureServerHost } from '../db/host.js';
import { setProjectHostLocation } from '../db/project_host_location.js';
import { getProjectSetting } from '../db/project_settings.js';
import { upsertPlanInTransaction } from '../db/plan.js';
import { getOrCreateProject, getProjectById, listProjects, type Project } from '../db/project.js';
import { getPrimaryWorkspacePath, listAllWorkspaces, recordWorkspace } from '../db/workspace.js';
import { attachStoppedPlanServer } from '../../lib/test-utils/plan_copy.js';
import { promptConfirm } from '../../common/input.js';
import { log } from '../../logging.js';
import {
  handleProjectAdoptCommand,
  handleProjectArchiveCommand,
  handleProjectCreateCommand,
  handleProjectDeleteCommand,
  handleProjectEditCommand,
  handleProjectHostPolicyCommand,
  handleProjectListCommand,
  handleProjectShowCommand,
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

    test('--no-project-agent stores a disabled agent', async () => {
      const notes = path.join(tempRoot, 'notes');

      await handleProjectCreateCommand(
        notes,
        { directory: true, createDir: true, yes: true, projectAgent: false },
        command
      );

      const [project] = listProjects(getDatabase());
      expect(getProjectSetting(getDatabase(), project.id, 'projectAgent')).toEqual({
        enabled: false,
      });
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

    test('--host-policy stores the policy and shows it in the summary', async () => {
      createRunnerHost(getDatabase(), { hostId: 'laptop-1', name: 'laptop' });
      const repo = await makeRepo('app');

      await handleProjectCreateCommand(
        repo,
        { yes: true, hostPolicy: 'required', host: 'laptop' },
        command
      );

      const [project] = listProjects(getDatabase());
      expect(getProjectSetting(getDatabase(), project.id, 'hostPolicy')).toEqual({
        mode: 'required',
        hostId: 'laptop-1',
      });
      expect(getPrimaryWorkspacePath(getDatabase(), project.id)).toBe(repo);
      const text = loggedText();
      expect(text).toMatch(/Host policy: +required: laptop \(laptop-1\)[\s\S]*Created project/);
    });

    test('--provider stores a provider policy', async () => {
      const repo = await makeRepo('app');

      await handleProjectCreateCommand(
        repo,
        { yes: true, hostPolicy: 'default', provider: 'sprites' },
        command
      );

      const [project] = listProjects(getDatabase());
      expect(getProjectSetting(getDatabase(), project.id, 'hostPolicy')).toEqual({
        mode: 'default',
        provider: 'sprites',
      });
      expect(loggedText()).toContain('default: Sprites 2 (provider sprites)');

      await handleProjectHostPolicyCommand(
        String(project.id),
        'required',
        undefined,
        command,
        'sprites'
      );
      expect(getProjectSetting(getDatabase(), project.id, 'hostPolicy')).toEqual({
        mode: 'required',
        provider: 'sprites',
      });
    });

    test('refuses bad host policy options before it creates anything', async () => {
      createRunnerHost(getDatabase(), { hostId: 'laptop-1', name: 'laptop' });
      const target = path.join(tempRoot, 'new-dir');
      const cases: Array<[{ hostPolicy?: string; host?: string; provider?: string }, string]> = [
        [{ hostPolicy: 'default', host: 'laptop', provider: 'sprites' }, 'not both'],
        [{ hostPolicy: 'any', provider: 'sprites' }, 'does not take a host or a provider'],
        [{ hostPolicy: 'default', provider: 'other' }, 'Unknown provider'],
        [{ provider: 'sprites' }, '--provider needs --host-policy.'],
        [{ hostPolicy: 'default', host: 'missing' }, 'Host not found: missing'],
        [{ hostPolicy: 'default' }, 'needs a host'],
        [{ hostPolicy: 'any', host: 'laptop' }, 'does not take a host'],
        [{ hostPolicy: 'sometimes', host: 'laptop' }, 'Unknown host policy "sometimes"'],
        [{ host: 'laptop' }, '--host needs --host-policy.'],
      ];
      for (const [options, message] of cases) {
        await expect(
          handleProjectCreateCommand(
            target,
            { directory: true, createDir: true, yes: true, ...options },
            command
          )
        ).rejects.toThrow(message);
      }
      // No detection ran, so nothing was printed, and no directory or row was made.
      expect(log).not.toHaveBeenCalled();
      await expect(fs.stat(target)).rejects.toThrow('ENOENT');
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

  describe('management commands', () => {
    let notes: Project;
    let work: Project;

    beforeEach(() => {
      const db = getDatabase();
      notes = getOrCreateProject(db, 'example.com__owner__notes', {
        origin: 'created',
        name: 'Notes',
      });
      work = getOrCreateProject(db, 'example.com__owner__work', {
        origin: 'created',
        name: 'Work',
      });
      upsertPlanInTransaction(db, work.id, {
        uuid: crypto.randomUUID(),
        planId: 1,
        title: 'A plan',
      });
    });

    function projectRows(): unknown[] {
      return getDatabase().prepare('SELECT * FROM project ORDER BY id').all();
    }

    function listedJson(): Array<Record<string, unknown>> {
      const calls = vi.mocked(log).mock.calls;
      return JSON.parse(String(calls.at(-1)?.[0]));
    }

    test('show prints the details by name in another letter case, also as JSON', async () => {
      await handleProjectShowCommand('WORK');
      const text = loggedText();
      expect(text).toContain('Work');
      expect(text).toContain('repository');
      expect(text).toContain('example.com__owner__work');

      vi.mocked(log).mockClear();
      await handleProjectShowCommand(String(work.id), { format: 'json' });
      expect(listedJson()).toMatchObject({
        id: work.id,
        name: 'Work',
        kind: 'repository',
        origin: 'created',
        archivedAt: null,
        uuid: work.uuid,
        planCount: 1,
      });
    });

    describe('host policy', () => {
      beforeEach(() => {
        ensureServerHost(getDatabase(), {
          hostId: 'server-node',
          name: 'main',
          platform: 'linux',
          version: 'test',
        });
        createRunnerHost(getDatabase(), { hostId: 'laptop-1', name: 'laptop' });
      });

      const storedPolicy = (): unknown => getProjectSetting(getDatabase(), work.id, 'hostPolicy');

      async function printedPolicy(): Promise<string> {
        vi.mocked(log).mockClear();
        await handleProjectHostPolicyCommand('Work', undefined, undefined, command);
        return loggedText();
      }

      test('sets each mode by host name and host ID, prints it, and any clears it', async () => {
        expect(await printedPolicy()).toBe('any');
        // Any with no stored setting is not an error.
        await handleProjectHostPolicyCommand('Work', 'any', undefined, command);
        expect(storedPolicy()).toBeNull();

        await handleProjectHostPolicyCommand('Work', 'required', 'laptop', command);
        expect(storedPolicy()).toEqual({ mode: 'required', hostId: 'laptop-1' });
        expect(await printedPolicy()).toBe('required: laptop (laptop-1)');

        await handleProjectHostPolicyCommand('Work', 'default', 'server-node', command);
        expect(storedPolicy()).toEqual({ mode: 'default', hostId: 'server-node' });
        expect(await printedPolicy()).toBe('default: main (server-node)');

        await handleProjectHostPolicyCommand('Work', 'any', undefined, command);
        expect(storedPolicy()).toBeNull();
        expect(await printedPolicy()).toBe('any');
      });

      test('refuses bad input and keeps the stored policy', async () => {
        createRunnerHost(getDatabase(), { hostId: 'twin-1', name: 'twin' });
        createRunnerHost(getDatabase(), { hostId: 'twin-2', name: 'twin' });
        await handleProjectHostPolicyCommand('Work', 'default', 'laptop', command);
        const cases: Array<[string, string | undefined, string]> = [
          ['required', 'missing', 'Host not found: missing'],
          ['required', 'twin', 'Use a host ID: twin-1, twin-2'],
          ['required', undefined, 'needs a host'],
          ['any', 'laptop', 'does not take a host'],
          ['sometimes', 'laptop', 'Unknown host policy "sometimes"'],
        ];
        for (const [mode, host, message] of cases) {
          await expect(handleProjectHostPolicyCommand('Work', mode, host, command)).rejects.toThrow(
            message
          );
        }
        expect(storedPolicy()).toEqual({ mode: 'default', hostId: 'laptop-1' });
      });

      test('show prints the policy and the locations, also as JSON', async () => {
        const db = getDatabase();
        await handleProjectHostPolicyCommand('Work', 'required', 'laptop', command);
        recordWorkspace(db, {
          projectId: work.id,
          workspacePath: '/srv/work',
          workspaceType: 'primary',
        });
        setProjectHostLocation(db, {
          projectId: work.id,
          hostId: 'laptop-1',
          path: '/Users/me/work',
          state: 'failed',
          error: 'Clone failed',
        });

        vi.mocked(log).mockClear();
        await handleProjectShowCommand('Work');
        const text = loggedText();
        expect(text).toContain('required: laptop (laptop-1)');
        expect(text).toContain('main (server): /srv/work [ready]');
        expect(text).toContain('laptop (laptop-1): /Users/me/work [failed: Clone failed]');

        await handleProjectShowCommand('Work', { format: 'json' });
        expect(listedJson()).toMatchObject({
          hostPolicy: { mode: 'required', hostId: 'laptop-1', hostName: 'laptop' },
          locations: [
            {
              hostId: 'server-node',
              hostName: 'main',
              kind: 'server',
              path: '/srv/work',
              state: 'ready',
              error: null,
            },
            {
              hostId: 'laptop-1',
              hostName: 'laptop',
              kind: 'runner',
              path: '/Users/me/work',
              state: 'failed',
              error: 'Clone failed',
            },
          ],
        });
      });

      test('prints a warning when the policy host was removed', async () => {
        await handleProjectHostPolicyCommand('Work', 'required', 'laptop', command);
        deleteHost(getDatabase(), 'laptop-1');
        expect(await printedPolicy()).toBe(
          'required: laptop-1 (warning: this host does not exist)'
        );
      });
    });

    test('an unknown reference fails and writes nothing', async () => {
      const before = projectRows();
      await expect(handleProjectShowCommand('missing')).rejects.toThrow(
        'Project not found: missing'
      );
      await expect(handleProjectEditCommand('missing', { name: 'X' }, command)).rejects.toThrow(
        'Project not found: missing'
      );
      await expect(handleProjectArchiveCommand('missing', true, command)).rejects.toThrow(
        'Project not found'
      );
      await expect(handleProjectAdoptCommand('missing', {}, command)).rejects.toThrow(
        'Project not found'
      );
      await expect(handleProjectDeleteCommand('missing', { yes: true }, command)).rejects.toThrow(
        'Project not found'
      );
      expect(projectRows()).toEqual(before);
    });

    test('edit renames and describes a project, and the new name works as a reference', async () => {
      await handleProjectEditCommand(
        'work',
        { name: 'Day Job', description: 'Work things' },
        command
      );
      expect(getProjectById(getDatabase(), work.id)).toMatchObject({
        name: 'Day Job',
        description: 'Work things',
        repository_id: 'example.com__owner__work',
        uuid: work.uuid,
      });

      await handleProjectEditCommand('day job', { description: '' }, command);
      expect(getProjectById(getDatabase(), work.id)?.description).toBeNull();

      vi.mocked(log).mockClear();
      await handleProjectListCommand({ format: 'json' });
      expect(listedJson().map((row) => row.displayName)).toEqual(['Day Job', 'Notes']);
    });

    test('edit refuses a name in use and changes nothing, also with --path', async () => {
      const newDir = path.join(tempRoot, 'moved');
      await fs.mkdir(newDir);
      const before = projectRows();
      const workspacesBefore = listAllWorkspaces(getDatabase());

      await expect(handleProjectEditCommand('Work', { name: 'notes' }, command)).rejects.toThrow(
        'already in use'
      );
      await expect(
        handleProjectEditCommand('Work', { name: 'notes', path: newDir }, command)
      ).rejects.toThrow('already in use');
      expect(projectRows()).toEqual(before);
      expect(listAllWorkspaces(getDatabase())).toEqual(workspacesBefore);
    });

    test('edit needs at least one option', async () => {
      await expect(handleProjectEditCommand('Work', {}, command)).rejects.toThrow(
        'At least one of --name, --description, or --path is required.'
      );
    });

    test('edit --path moves a directory project', async () => {
      const db = getDatabase();
      const oldDir = path.join(tempRoot, 'old-notes');
      const newDir = path.join(tempRoot, 'new-notes');
      await fs.mkdir(newDir);
      const dirProject = getOrCreateProject(db, `local__${crypto.randomUUID()}`, {
        origin: 'created',
        kind: 'directory',
        name: 'Journal',
      });
      recordWorkspace(db, {
        projectId: dirProject.id,
        workspacePath: oldDir,
        workspaceType: 'primary',
      });

      await handleProjectEditCommand('journal', { path: newDir }, command);

      expect(getPrimaryWorkspacePath(db, dirProject.id)).toBe(newDir);
      expect(getProjectById(db, dirProject.id)?.repository_id).toBe(dirProject.repository_id);
    });

    test('archive hides a project from the default list and unarchive shows it again', async () => {
      await handleProjectArchiveCommand('Work', true, command);
      const archivedAt = getProjectById(getDatabase(), work.id)?.archived_at;
      expect(archivedAt).toEqual(expect.any(String));

      vi.mocked(log).mockClear();
      await handleProjectListCommand({ format: 'json' });
      expect(listedJson().map((row) => row.name)).toEqual(['Notes']);

      vi.mocked(log).mockClear();
      await handleProjectListCommand({ format: 'json', all: true });
      expect(listedJson()).toEqual([
        expect.objectContaining({ name: 'Notes', archivedAt: null }),
        expect.objectContaining({ name: 'Work', archivedAt }),
      ]);

      await handleProjectArchiveCommand('Work', false, command);
      expect(getProjectById(getDatabase(), work.id)?.archived_at).toBeNull();
      vi.mocked(log).mockClear();
      await handleProjectListCommand({ format: 'json' });
      expect(listedJson().map((row) => row.name)).toEqual(['Notes', 'Work']);
    });

    test('list hides discovered projects unless --all, and the table shows the new columns', async () => {
      const discovered = getOrCreateProject(getDatabase(), 'example.com__owner__downloads', {
        origin: 'discovered',
      });

      await handleProjectListCommand({ format: 'tsv' });
      const lines = loggedText().split('\n');
      expect(lines[0]).toBe('ID\tName\tKind\tOrigin\tArchived\tRepository\tPath\tMax Plan');
      expect(lines.slice(1).map((line) => line.split('\t')[1])).toEqual(['Notes', 'Work']);

      vi.mocked(log).mockClear();
      await handleProjectListCommand({ format: 'tsv', all: true, header: false });
      const rows = loggedText()
        .split('\n')
        .map((line) => line.split('\t'));
      expect(rows.map((row) => row[1])).toEqual(['Notes', 'owner/downloads', 'Work']);
      expect(rows[1]).toEqual([
        String(discovered.id),
        'owner/downloads',
        'repository',
        'discovered',
        '',
        'example.com__owner__downloads',
        '',
        '0',
      ]);
    });

    test('adopt makes a discovered project user-created, and refuses a used name', async () => {
      const discovered = getOrCreateProject(getDatabase(), 'example.com__owner__downloads', {
        origin: 'discovered',
      });

      await expect(
        handleProjectAdoptCommand(String(discovered.id), { name: 'NOTES' }, command)
      ).rejects.toThrow('already in use');
      expect(getProjectById(getDatabase(), discovered.id)?.origin).toBe('discovered');

      await handleProjectAdoptCommand('example.com__owner__downloads', {}, command);
      expect(getProjectById(getDatabase(), discovered.id)).toMatchObject({
        origin: 'created',
        name: 'owner/downloads',
      });

      vi.mocked(log).mockClear();
      await handleProjectAdoptCommand('Work', {}, command);
      expect(loggedText()).toContain('already a user-created project');
    });

    test('delete prints the summary, keeps files, and a cancel changes nothing', async () => {
      const projectDir = path.join(tempRoot, 'work-checkout');
      await fs.mkdir(projectDir);
      const keptFile = path.join(projectDir, 'README.md');
      await fs.writeFile(keptFile, 'keep me\n');
      recordWorkspace(getDatabase(), {
        projectId: work.id,
        workspacePath: projectDir,
        workspaceType: 'primary',
      });
      const before = projectRows();

      vi.mocked(promptConfirm).mockResolvedValue(false);
      await handleProjectDeleteCommand('WORK', {}, command);
      expect(promptConfirm).toHaveBeenCalledTimes(1);
      expect(projectRows()).toEqual(before);
      const text = loggedText();
      expect(text).toContain(`Project ${work.id}: Work (example.com__owner__work)`);
      expect(text).toContain('Plans: 1');
      expect(text).toContain('Workspace records: 1');
      expect(text).toContain('are not removed');
      expect(text).toContain('Cancelled.');

      await handleProjectDeleteCommand('work', { yes: true }, command);
      expect(getProjectById(getDatabase(), work.id)).toBeNull();
      expect(await fs.readFile(keptFile, 'utf8')).toBe('keep me\n');
    });

    test('delete stops on a remote host without a question and changes no row', async () => {
      const db = getDatabase();
      attachStoppedPlanServer(db);
      const rows = (): unknown[] =>
        ['project', 'plan', 'plan_task'].map((table) => db.prepare(`SELECT * FROM ${table}`).all());
      const before = rows();

      await expect(handleProjectDeleteCommand('Work', {}, command)).rejects.toThrow(
        /`tim project delete`.*Run it on the server/
      );

      expect(promptConfirm).not.toHaveBeenCalled();
      expect(rows()).toEqual(before);
    });

    test('the commands add no project for the cwd', async () => {
      const discovered = getOrCreateProject(getDatabase(), 'example.com__owner__downloads', {
        origin: 'discovered',
      });
      await handleProjectShowCommand('Work');
      await handleProjectEditCommand('Work', { description: 'x' }, command);
      await handleProjectArchiveCommand('Work', true, command);
      await handleProjectAdoptCommand(String(discovered.id), {}, command);
      await handleProjectDeleteCommand('Notes', { yes: true }, command);

      expect(listProjects(getDatabase()).map((project) => project.repository_id)).toEqual([
        'example.com__owner__downloads',
        'example.com__owner__work',
      ]);
    });
  });
});
