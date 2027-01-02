import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { deriveRepositoryName, parseGitRemoteUrl } from '../../common/git_url_parser.js';
import { promptConfirm, promptSelect } from '../../common/input.js';
import { createBareRepository, createCheckout } from '../../lib/test-utils/git_remote.js';
import { RunnerTestServer } from '../../lib/test-utils/runner_connection.js';
import { log, warn } from '../../logging.js';
import { clearAllTimCaches } from '../../testing.js';
import { closeDatabaseForTesting, getDatabase, openDatabase } from '../db/database.js';
import { getHost, revokeHost } from '../db/host.js';
import { getProjectHostLocation, listProjectHostLocations } from '../db/project_host_location.js';
import { getOrCreateProject, listProjects, type Project } from '../db/project.js';
import { getPlansByProject } from '../db/plan.js';
import { getProjectSetting } from '../db/project_settings.js';
import { findWorkspacesByProjectId, listAllWorkspaces } from '../db/workspace.js';
import { attachPlanServer } from '../plan_server/mode.js';
import { resolvePlanByNumericId } from '../plans.js';
import { writePlanCreate } from '../sync/write_router.js';
import { getDefaultConfig } from '../configSchema.js';
import { handleAddCommand } from './add.js';
import { handleInitCommand } from './init.js';
import { handleProjectCreateCommand } from './project.js';
import type { ProjectCreateOptions } from './project_create_shared.js';
import { handleProjectLocationAddCommand } from './project_runner.js';
import { writeRunnerConfig } from './runner.js';

vi.mock('../../logging.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logging.js')>();
  return { ...actual, log: vi.fn(), warn: vi.fn() };
});

vi.mock('../../common/input.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../common/input.js')>();
  return { ...actual, promptConfirm: vi.fn(), promptSelect: vi.fn() };
});

const ORIGIN = 'https://github.com/acme/app.git';
const APP_ID = 'github.com__acme__app';
const command = { opts: () => ({}) };

function loggedText(): string {
  return vi
    .mocked(log)
    .mock.calls.map((call) => call.join(' '))
    .join('\n');
}

describe('tim project commands on a runner machine', () => {
  let tempDir: string;
  let serverDb: Database;
  let server: RunnerTestServer;
  let originalCwd: string;

  beforeEach(async () => {
    clearAllTimCaches();
    closeDatabaseForTesting();
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-project-runner-')));
    vi.stubEnv('HOME', tempDir);
    // The config, the clones, and the local database of the runner machine.
    vi.stubEnv('XDG_CONFIG_HOME', path.join(tempDir, 'config'));
    vi.stubEnv('XDG_DATA_HOME', path.join(tempDir, 'data'));
    vi.stubEnv('TIM_LOAD_GLOBAL_CONFIG', '1');
    vi.stubEnv('TIM_RUNNER_SERVER_URL', '');
    vi.stubEnv('TIM_RUNNER_TOKEN', '');
    serverDb = openDatabase(':memory:');
    server = new RunnerTestServer(serverDb);
    await configureRunner(server.addHost('laptop', 'Laptop'));
    originalCwd = process.cwd();
    process.chdir(tempDir);
  });

  afterEach(async () => {
    // No command may write a project to the database of the runner machine.
    expect(listProjects(getDatabase())).toEqual([]);
    expect(listAllWorkspaces(getDatabase())).toEqual([]);
    process.chdir(originalCwd);
    vi.mocked(promptConfirm).mockReset();
    vi.mocked(promptSelect).mockReset();
    vi.mocked(log).mockClear();
    server.stop();
    serverDb.close(false);
    clearAllTimCaches();
    closeDatabaseForTesting();
    vi.unstubAllEnvs();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function configureRunner(token: string): Promise<void> {
    await writeRunnerConfig({ server: server.url, hostId: 'laptop', token, name: 'Laptop' });
    clearAllTimCaches();
  }

  function snapshot(): unknown[] {
    return ['project', 'workspace', 'project_host_location', 'project_setting'].map((table) =>
      serverDb.prepare(`SELECT * FROM ${table}`).all()
    );
  }

  function addServerProject(
    repositoryId: string,
    name: string,
    kind: 'repository' | 'directory' = 'repository'
  ): Project {
    return getOrCreateProject(serverDb, repositoryId, { origin: 'created', name, kind });
  }

  function locationOf(project: Project): string | undefined {
    return getProjectHostLocation(serverDb, project.id, 'laptop')?.path;
  }

  async function exists(target: string): Promise<boolean> {
    return fs.stat(target).then(
      () => true,
      () => false
    );
  }

  function addLocation(project?: string, directory?: string, yes = true): Promise<void> {
    return handleProjectLocationAddCommand(project, directory, { yes }, command);
  }

  function create(directory: string | undefined, options: ProjectCreateOptions): Promise<void> {
    return handleProjectCreateCommand(directory, { server: true, yes: true, ...options }, command);
  }

  describe('without a usable host token', () => {
    let before: unknown[];

    beforeEach(async () => {
      addServerProject(APP_ID, 'App');
      await fs.mkdir(path.join(tempDir, 'notes'));
      before = snapshot();
    });

    async function expectBothRefused(message: string): Promise<void> {
      await expect(addLocation('App', 'notes')).rejects.toThrow(message);
      await expect(create('new', { directory: true, createDir: true })).rejects.toThrow(message);
      expect(await exists(path.join(tempDir, 'new'))).toBe(false);
      expect(snapshot()).toEqual(before);
    }

    test('a missing runner config shows the configure command', async () => {
      await fs.rm(path.join(tempDir, 'config', 'tim', 'config.yml'));
      clearAllTimCaches();
      await expectBothRefused('tim runner configure --server <url>');
    });

    test('an unknown token is refused', async () => {
      await configureRunner('timh_wrong');
      await expectBothRefused('The host token is not valid. Register this host again.');
    });

    test('a revoked token is refused and recorded', async () => {
      revokeHost(serverDb, 'laptop');
      await expectBothRefused('The token of host Laptop was revoked.');
      expect(getHost(serverDb, 'laptop')?.last_error).toBe('A revoked token was used');
    });
  });

  test('create --server passes --no-project-agent to the server', async () => {
    vi.mocked(promptConfirm).mockResolvedValue(true);

    await create('notes', { directory: true, createDir: true, projectAgent: false });

    const [project] = listProjects(serverDb);
    expect(getProjectSetting(serverDb, project.id, 'projectAgent')).toEqual({ enabled: false });
  });

  describe('location add', () => {
    test('records the Git root of the current directory after a confirmation', async () => {
      const app = addServerProject(APP_ID, 'App');
      const checkout = await createCheckout(path.join(tempDir, 'app'), ORIGIN);
      await fs.mkdir(path.join(checkout, 'src'));
      process.chdir(path.join(checkout, 'src'));

      vi.mocked(promptConfirm).mockResolvedValueOnce(false);
      await addLocation('app', undefined, false);
      expect(locationOf(app)).toBeUndefined();
      expect(loggedText()).toContain('Cancelled.');
      for (const text of [`App (${APP_ID})`, 'laptop', checkout]) {
        expect(loggedText()).toContain(text);
      }

      vi.mocked(promptConfirm).mockResolvedValueOnce(true);
      await addLocation('app', undefined, false);
      expect(locationOf(app)).toBe(checkout);

      const second = await createCheckout(path.join(tempDir, 'app2'), ORIGIN);
      await addLocation(String(app.id), '~/app2');
      expect(locationOf(app)).toBe(second);
      expect(loggedText()).toContain(`This replaced the location ${checkout}.`);
    });

    test('shows the refusal of a different repository, and refuses a missing directory', async () => {
      addServerProject(APP_ID, 'App');
      const other = await createCheckout(
        path.join(tempDir, 'other'),
        'https://github.com/acme/other.git'
      );
      const before = snapshot();
      await expect(addLocation('App', other)).rejects.toThrow(
        `is a different repository: github.com__acme__other, not ${APP_ID}.`
      );
      await expect(addLocation('unknown', other)).rejects.toThrow('Project not found: unknown');
      await expect(addLocation('App', 'missing')).rejects.toThrow(
        `Directory does not exist: ${path.join(tempDir, 'missing')}`
      );
      expect(snapshot()).toEqual(before);
    });

    test('offers the server projects and preselects the same repository', async () => {
      const notes = addServerProject('local__notes', 'Notes', 'directory');
      const app = addServerProject(APP_ID, 'App');
      const checkout = await createCheckout(path.join(tempDir, 'app'), ORIGIN);
      vi.mocked(promptSelect).mockResolvedValueOnce(app.uuid);
      vi.mocked(promptConfirm).mockResolvedValueOnce(true);

      await addLocation(undefined, checkout, false);

      const prompt = vi.mocked(promptSelect).mock.calls[0][0];
      expect(prompt.default).toBe(app.uuid);
      expect(prompt.choices.map((choice) => choice.value).sort()).toEqual(
        [app.uuid, notes.uuid].sort()
      );
      expect(locationOf(app)).toBe(checkout);
      expect(locationOf(notes)).toBeUndefined();
    });

    test('--yes without a project uses only the project with the same repository', async () => {
      const app = addServerProject(APP_ID, 'App');
      const checkout = await createCheckout(path.join(tempDir, 'app'), ORIGIN);
      await fs.mkdir(path.join(tempDir, 'plain'));

      await expect(addLocation(undefined, 'plain')).rejects.toThrow('Name the project');
      await addLocation(undefined, checkout);
      expect(locationOf(app)).toBe(checkout);
      expect(promptSelect).not.toHaveBeenCalled();
    });

    test('a directory project in a repository uses the directory, not the Git root', async () => {
      const notes = addServerProject('local__notes', 'Notes', 'directory');
      const checkout = await createCheckout(path.join(tempDir, 'app'), ORIGIN);
      const directory = path.join(checkout, 'notes');
      await fs.mkdir(directory);

      await addLocation('Notes', directory);
      expect(locationOf(notes)).toBe(directory);
      expect(loggedText()).toMatch(new RegExp(`Path:.*${directory}$`, 'm'));
    });
  });

  describe('create --server', () => {
    /** The one server project. It has a ready location on the laptop, and nothing on the server. */
    function expectOnlyProjectAt(location: string): Project {
      const projects = listProjects(serverDb);
      expect(projects).toHaveLength(1);
      const [project] = projects;
      expect(listProjectHostLocations(serverDb, project.id)).toMatchObject([
        { host_id: 'laptop', path: location, state: 'ready' },
      ]);
      expect(findWorkspacesByProjectId(serverDb, project.id)).toEqual([]);
      expect(project).toMatchObject({ origin: 'created', last_git_root: null });
      return project;
    }

    test('directory: makes it, and requires this host', async () => {
      const notes = path.join(tempDir, 'work', 'notes');
      vi.mocked(promptConfirm).mockResolvedValueOnce(false);
      await create(notes, { directory: true, createDir: true, yes: false });
      expect(await exists(notes)).toBe(false);
      expect(listProjects(serverDb)).toEqual([]);
      expect(loggedText()).toContain('create a new project');

      await create(notes, { directory: true, createDir: true, description: 'Meeting notes' });
      expect((await fs.stat(notes)).isDirectory()).toBe(true);
      const project = expectOnlyProjectAt(notes);
      expect(project).toMatchObject({
        kind: 'directory',
        name: 'notes',
        description: 'Meeting notes',
        repository_id: `local__${project.uuid}`,
      });
      expect(getProjectSetting(serverDb, project.id, 'hostPolicy')).toEqual({
        mode: 'required',
        hostId: 'laptop',
      });
    });

    test('local repository: uses the Git root, the remote, and the given policy', async () => {
      const checkout = await createCheckout(path.join(tempDir, 'app'), ORIGIN);
      await fs.mkdir(path.join(checkout, 'src'));
      await create(path.join(checkout, 'src'), { hostPolicy: 'any', name: 'My App' });
      const project = expectOnlyProjectAt(checkout);
      expect(project).toMatchObject({
        kind: 'repository',
        repository_id: APP_ID,
        remote_url: ORIGIN,
        name: 'My App',
      });
      expect(getProjectSetting(serverDb, project.id, 'hostPolicy')).toBeNull();
    });

    test('a missing directory in a repository uses the repository project', async () => {
      const checkout = await createCheckout(path.join(tempDir, 'app'), ORIGIN);
      const inside = path.join(checkout, 'notes');
      await create(inside, { directory: true, createDir: true });
      expect(expectOnlyProjectAt(checkout).repository_id).toBe(APP_ID);
      expect(await exists(inside)).toBe(false);
    });

    test('Git URL: clones on this machine into the default directory', async () => {
      const bare = await createBareRepository(tempDir, 'tool');
      await create(undefined, { url: bare });
      const clone = path.join(tempDir, 'data', 'tim', 'projects', 'tool');
      expect(await fs.readdir(clone)).toContain('README.md');
      expect(expectOnlyProjectAt(clone)).toMatchObject({
        kind: 'repository',
        repository_id: deriveRepositoryName(parseGitRemoteUrl(bare)!),
        remote_url: bare,
      });
    });

    test('a refusal of the server stops before a clone or a new directory', async () => {
      const bare = await createBareRepository(tempDir, 'tool');
      addServerProject(deriveRepositoryName(parseGitRemoteUrl(bare)!), 'Tool');
      const before = snapshot();

      await expect(create('clone', { url: bare })).rejects.toThrow('A project already exists');
      await expect(
        create('notes', { directory: true, createDir: true, name: 'tool' })
      ).rejects.toThrow('The project name "tool" is in use');

      expect(await exists(path.join(tempDir, 'clone'))).toBe(false);
      expect(await exists(path.join(tempDir, 'notes'))).toBe(false);
      expect(snapshot()).toEqual(before);
    });

    test('a failure after the clone tells where the clone is', async () => {
      // Git replaces the URL, so the origin of the clone is a different repository.
      const bare = await createBareRepository(tempDir, 'app');
      await fs.writeFile(
        path.join(tempDir, '.gitconfig'),
        `[url "${bare}"]\n\tinsteadOf = ${ORIGIN}\n`
      );
      await expect(create('clone', { url: ORIGIN })).rejects.toThrow('has the identity');
      expect(loggedText()).toContain(`The clone stays at ${path.join(tempDir, 'clone')}.`);
      expect(listProjects(serverDb)).toEqual([]);
    });

    test('a failure of the last request tells where the new directory is', async () => {
      const notes = path.join(tempDir, 'notes');
      vi.mocked(promptConfirm).mockImplementationOnce(async () => {
        addServerProject(APP_ID, 'notes');
        return true;
      });
      await expect(create(notes, { directory: true, createDir: true, yes: false })).rejects.toThrow(
        'The project name "notes" is in use'
      );
      expect(loggedText()).toContain(`The new directory stays at ${notes}.`);
      expect(listProjects(serverDb)).toHaveLength(1);
    });

    test('refuses wrong options and a clone target that is not empty', async () => {
      await fs.mkdir(path.join(tempDir, 'full'));
      await fs.writeFile(path.join(tempDir, 'full', 'file'), '');
      await expect(create('full', { hostPolicy: 'required', host: 'laptop' })).rejects.toThrow(
        'Do not use --host with --server'
      );
      await expect(create('full', { provider: 'sprites' })).rejects.toThrow(
        'Do not use --provider with --server'
      );
      await expect(create('full', { hostPolicy: 'always' })).rejects.toThrow(
        'Unknown host policy "always"'
      );
      await expect(create('full', { url: ORIGIN })).rejects.toThrow(
        'The clone target exists and is not an empty directory'
      );
      await expect(create('full', {})).rejects.toThrow('is not inside a Git or jj repository');
      expect(listProjects(serverDb)).toEqual([]);
    });
  });
});

describe('tim project commands with a copy of the server data', () => {
  let tempDir: string;
  let serverDb: Database;
  let server: RunnerTestServer;
  let originalCwd: string;
  /** Makes the plan actions of the server fail. */
  let failPlanActions: boolean;

  beforeEach(async () => {
    clearAllTimCaches();
    closeDatabaseForTesting();
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-project-copy-')));
    vi.stubEnv('HOME', tempDir);
    vi.stubEnv('XDG_CONFIG_HOME', path.join(tempDir, 'config'));
    vi.stubEnv('XDG_DATA_HOME', path.join(tempDir, 'data'));
    vi.stubEnv('TIM_LOAD_GLOBAL_CONFIG', '1');
    vi.stubEnv('TIM_RUNNER_SERVER_URL', '');
    vi.stubEnv('TIM_RUNNER_TOKEN', '');
    serverDb = openDatabase(':memory:');
    server = new RunnerTestServer(serverDb);
    const token = server.addHost('laptop', 'Laptop');
    await writeRunnerConfig({ server: server.url, hostId: 'laptop', token, name: 'Laptop' });
    clearAllTimCaches();
    failPlanActions = false;
    const client = server.createPlanClient('laptop', {
      fetchImpl: async (url, init) => {
        if (failPlanActions) throw new Error('Connection lost');
        return fetch(url, init);
      },
    });
    attachPlanServer(getDatabase(), client);
    originalCwd = process.cwd();
    process.chdir(tempDir);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    vi.mocked(log).mockClear();
    vi.mocked(warn).mockClear();
    server.stop();
    serverDb.close(false);
    clearAllTimCaches();
    closeDatabaseForTesting();
    vi.unstubAllEnvs();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function create(directory: string | undefined, options: ProjectCreateOptions): Promise<void> {
    return handleProjectCreateCommand(directory, { yes: true, ...options }, command);
  }

  /** Adds a plan in a directory. The plan must be in the one project of the two machines. */
  async function expectAddWorksIn(directory: string): Promise<void> {
    process.chdir(directory);
    await handleAddCommand(['First plan'], {}, { parent: command });
    const [project, ...others] = listProjects(serverDb);
    expect(others).toEqual([]);
    expect(getPlansByProject(serverDb, project.id)).toMatchObject([
      { plan_id: 1, title: 'First plan' },
    ]);
    const [copy, ...otherCopies] = listProjects(getDatabase());
    expect(otherCopies).toEqual([]);
    expect(copy.uuid).toBe(project.uuid);
    expect(findWorkspacesByProjectId(getDatabase(), copy.id)).toMatchObject([
      { workspace_path: directory },
    ]);
  }

  test('create without --server is refused and makes nothing', async () => {
    const bare = await createBareRepository(tempDir, 'tool');
    const message = 'Use `tim project create --server`.';
    await expect(create('clone', { url: bare })).rejects.toThrow(message);
    await expect(create('notes', { directory: true, createDir: true })).rejects.toThrow(message);
    for (const name of ['clone', 'notes']) {
      await expect(fs.stat(path.join(tempDir, name))).rejects.toThrow('ENOENT');
    }
    expect(listProjects(serverDb)).toEqual([]);
    expect(listProjects(getDatabase())).toEqual([]);
  });

  test('create --server in a repository after tim init: plans can be added at once', async () => {
    const checkout = await createCheckout(path.join(tempDir, 'app'), ORIGIN);
    process.chdir(checkout);
    await handleInitCommand({ yes: true }, command);
    expect(listProjects(serverDb)).toEqual([]);
    expect(listAllWorkspaces(getDatabase())).toHaveLength(1);

    await create(checkout, { server: true });
    await expectAddWorksIn(checkout);
  });

  test('create --server for a plain directory: plans can be added at once', async () => {
    const notes = path.join(tempDir, 'notes');
    await create(notes, { server: true, directory: true, createDir: true });
    await expectAddWorksIn(notes);
  });

  test('location add: the plans of a project without a remote are found', async () => {
    const uuid = crypto.randomUUID();
    getOrCreateProject(serverDb, `local__${uuid}`, {
      origin: 'created',
      name: 'Notes',
      kind: 'directory',
      uuid,
    });
    await writePlanCreate(serverDb, getDefaultConfig(), {
      projectUuid: uuid,
      planUuid: crypto.randomUUID(),
      numericPlanId: 1,
      title: 'Plan of the server',
      tasks: [],
      issue: [],
      pullRequest: [],
      docs: [],
      changedFiles: [],
      reviewIssues: [],
      tags: [],
      dependencies: [],
    });
    const notes = path.join(tempDir, 'notes');
    await fs.mkdir(notes);
    await handleProjectLocationAddCommand('Notes', notes, { yes: true }, command);
    expect((await resolvePlanByNumericId(1, notes)).plan.title).toBe('Plan of the server');
  });

  test('a failed refresh after a create gives one warning and no error', async () => {
    failPlanActions = true;
    const notes = path.join(tempDir, 'notes');
    await create(notes, { server: true, directory: true, createDir: true });
    expect(listProjects(serverDb)).toHaveLength(1);
    expect(vi.mocked(warn).mock.calls).toEqual([
      [expect.stringMatching(/^The server saved the change, but .*Connection lost/)],
    ]);
  });
});
