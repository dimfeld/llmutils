import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { deriveRepositoryName, parseGitRemoteUrl } from '$common/git_url_parser.js';
import { createBareRepository, createCheckout } from '#lib/test-utils/git_remote.js';
import { RunnerTestServer, waitUntil, type TestRunner } from '#lib/test-utils/runner_connection.js';
import type { TimConfig } from '$tim/configSchema.js';
import { openDatabase } from '$tim/db/database.js';
import { deleteHost, revokeHost } from '$tim/db/host.js';
import { getPlansByProject, upsertPlanInTransaction } from '$tim/db/plan.js';
import { getOrCreateProject, listProjects, type Project } from '$tim/db/project.js';
import { getProjectHostLocation, setProjectHostLocation } from '$tim/db/project_host_location.js';
import { getProjectSetting, setProjectSetting } from '$tim/db/project_settings.js';
import { findWorkspacesByProjectId, recordWorkspace } from '$tim/db/workspace.js';
import type { SpawnDetachedTimProcess } from '$tim/launch/spawn_process.js';
import {
  ProjectCreateRefusedError,
  type ProjectDetection,
  type ProjectSourceInput,
} from '$tim/projects/create_project.js';
import type { HostPolicy } from '$tim/projects/host_policy.js';
import { RunnerLaunchHandler } from '$tim/runner/launch_handler.js';
import { RunnerSetupHandler } from '$tim/runner/setup_handler.js';
import { launchChat } from './chat_launch.js';
import { LaunchHostError, selectLaunchHost } from './launch_host.js';
import {
  createProjectOnHost,
  detectProjectOnHost,
  type CreatedProjectOnHost,
  type CreateProjectOnHostInput,
} from './project_host_create.js';
import type { ProjectHostSetupDeps } from './project_host_setup.js';

const ORIGIN = 'https://github.com/acme/app.git';
const REPOSITORY_ID = 'github.com__acme__app';
const REQUIRED: HostPolicy = { mode: 'required', hostId: 'laptop' };
const config = { nodeId: 'test-node' } as TimConfig;

describe('create a project on a runner host', () => {
  let tempDir: string;
  let db: Database;
  let runnerDb: Database;
  let server: RunnerTestServer;
  let deps: ProjectHostSetupDeps;
  let changedHosts: string[];

  beforeEach(async () => {
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-host-create-')));
    vi.stubEnv('XDG_DATA_HOME', path.join(tempDir, 'data'));
    vi.stubEnv('HOME', tempDir);
    db = openDatabase(':memory:');
    runnerDb = openDatabase(':memory:');
    server = new RunnerTestServer(db);
    server.addHost('laptop', 'Laptop');
    changedHosts = [];
    deps = {
      hub: server.hub,
      client: server.client,
      onLocationsChanged: (hostId) => changedHosts.push(hostId),
    };
  });

  afterEach(async () => {
    server.stop();
    db.close(false);
    runnerDb.close(false);
    vi.unstubAllEnvs();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  /** Connects the laptop with the real handlers of the runner. */
  function connectLaptop(spawn: SpawnDetachedTimProcess = vi.fn()): Promise<TestRunner> {
    return server.connect('laptop', (message, runner) => {
      const options = { db: runnerDb, send: runner.send };
      if (message.type === 'inspect_directory') {
        void new RunnerSetupHandler(options).handleInspectDirectory(message);
      } else if (message.type === 'clone_repository') {
        void new RunnerSetupHandler(options).handleCloneRepository(message);
      } else if (message.type === 'launch_request') {
        void new RunnerLaunchHandler({ ...options, spawn }).handleLaunchRequest(message);
      }
    });
  }

  function detect(source: ProjectSourceInput, hostId = 'laptop'): Promise<ProjectDetection> {
    return detectProjectOnHost(db, deps, { hostId, source });
  }

  function create(
    source: ProjectSourceInput,
    options: Partial<CreateProjectOnHostInput> = {}
  ): Promise<CreatedProjectOnHost> {
    return createProjectOnHost(db, config, deps, {
      hostId: 'laptop',
      source,
      hostPolicy: REQUIRED,
      ...options,
    });
  }

  function snapshot(): unknown[] {
    return ['project', 'workspace', 'project_host_location', 'project_setting'].map((table) =>
      db.prepare(`SELECT * FROM ${table}`).all()
    );
  }

  function countMessages(runner: TestRunner, type: string): number {
    return runner.messages.filter((message) => message.type === type).length;
  }

  function idOfPath(repositoryPath: string): string {
    return deriveRepositoryName(parseGitRemoteUrl(repositoryPath));
  }

  /** The project has a ready location on the laptop, and nothing on the server. */
  function expectOnlyOnLaptop(result: CreatedProjectOnHost, location: string): void {
    const { project } = result;
    expect(result.path).toBe(location);
    expect(getProjectHostLocation(db, project.id, 'laptop')).toMatchObject({
      path: location,
      state: 'ready',
      error: null,
    });
    expect(project).toMatchObject({ origin: 'created', last_git_root: null });
    expect(findWorkspacesByProjectId(db, project.id)).toEqual([]);
  }

  async function makeDirectory(name: string): Promise<string> {
    const directory = path.join(tempDir, name);
    await fs.mkdir(directory, { recursive: true });
    return directory;
  }

  describe('detection', () => {
    let before: unknown[];

    beforeEach(async () => {
      await connectLaptop();
      before = snapshot();
    });

    afterEach(() => {
      expect(snapshot()).toEqual(before);
      expect(changedHosts).toEqual([]);
    });

    test('local repository: with a remote, without a remote, and no repository', async () => {
      const checkout = await createCheckout(path.join(tempDir, 'app'), ORIGIN);
      await fs.mkdir(path.join(checkout, 'src'));
      expect(await detect({ source: 'local', path: '~/app/src' })).toEqual({
        source: 'local',
        kind: 'repository',
        repositoryId: REPOSITORY_ID,
        remoteUrl: ORIGIN,
        gitRoot: checkout,
        targetDirectory: checkout,
        pathExists: true,
        insideGitRepository: false,
        suggestedName: 'acme/app',
        existingProject: null,
        action: 'create',
        conflictingProject: null,
        problems: [],
      });

      const scratch = await createCheckout(path.join(tempDir, 'scratch'));
      // The ID of the runner database means nothing on the server.
      getOrCreateProject(runnerDb, 'local__runner', { origin: 'created' });
      recordWorkspace(runnerDb, { projectId: 1, workspacePath: scratch, workspaceType: 'primary' });
      expect(await detect({ source: 'local', path: scratch })).toMatchObject({
        repositoryId: null,
        gitRoot: scratch,
        suggestedName: 'scratch',
        action: 'create',
      });

      const plain = await makeDirectory('plain');
      expect(await detect({ source: 'local', path: plain })).toMatchObject({
        action: 'refuse',
        problems: [`${plain} is not inside a Git or jj repository.`],
      });
      const missing = path.join(checkout, 'missing');
      expect(await detect({ source: 'local', path: missing })).toMatchObject({
        action: 'refuse',
        problems: [`Path does not exist: ${missing}`],
      });
    });

    test('directory: existing, missing, and inside a repository', async () => {
      const notes = await makeDirectory('notes');
      expect(await detect({ source: 'directory', path: notes })).toMatchObject({
        kind: 'directory',
        repositoryId: null,
        gitRoot: null,
        targetDirectory: notes,
        suggestedName: 'notes',
        action: 'create',
      });

      const missing = path.join(tempDir, 'new', 'kb');
      expect(await detect({ source: 'directory', path: missing })).toMatchObject({
        action: 'refuse',
        problems: [`Path does not exist: ${missing}`],
      });
      expect(await detect({ source: 'directory', path: missing, create: true })).toMatchObject({
        kind: 'directory',
        targetDirectory: missing,
        pathExists: false,
        action: 'create',
      });
      await expect(fs.stat(missing)).rejects.toThrow('ENOENT');

      const checkout = await createCheckout(path.join(tempDir, 'app'), ORIGIN);
      const inside = path.join(checkout, 'notes');
      const repository = {
        kind: 'repository',
        insideGitRepository: true,
        repositoryId: REPOSITORY_ID,
        targetDirectory: checkout,
      };
      expect(await detect({ source: 'directory', path: inside })).toMatchObject({
        ...repository,
        action: 'refuse',
        problems: [`Path does not exist: ${inside}`],
      });
      expect(await detect({ source: 'directory', path: inside, create: true })).toMatchObject({
        ...repository,
        action: 'create',
      });
      await expect(fs.stat(inside)).rejects.toThrow('ENOENT');
    });

    test('Git URL: default target, given target, and problems', async () => {
      expect(await detect({ source: 'git-url', url: ORIGIN })).toMatchObject({
        repositoryId: REPOSITORY_ID,
        remoteUrl: ORIGIN,
        gitRoot: null,
        targetDirectory: '',
        suggestedName: 'acme/app',
        action: 'create',
      });
      expect(
        await detect({ source: 'git-url', url: ORIGIN, directory: '~/work/app' })
      ).toMatchObject({ targetDirectory: path.join(tempDir, 'work', 'app'), action: 'create' });

      const checkout = await createCheckout(path.join(tempDir, 'app'), ORIGIN);
      expect(await detect({ source: 'git-url', url: ORIGIN, directory: checkout })).toMatchObject({
        action: 'refuse',
        problems: [`The clone target exists and is not an empty directory: ${checkout}`],
      });
      expect(await detect({ source: 'git-url', url: 'https://github.com' })).toMatchObject({
        action: 'refuse',
        problems: ['Cannot parse the Git URL: https://github.com'],
      });
    });

    test('a path that the host cannot check is refused with the host error', async () => {
      const file = path.join(tempDir, 'file.txt');
      await fs.writeFile(file, '');
      for (const [target, message] of [
        [file, `Host Laptop: Path is not a directory: ${file}`],
        ['notes', 'Host Laptop: Enter an absolute path.'],
      ]) {
        const error = await detect({ source: 'directory', path: target }).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ProjectCreateRefusedError);
        expect((error as Error).message).toBe(message);
      }
    });
  });

  describe('existing projects', () => {
    test('a created project is refused, also before a clone', async () => {
      const runner = await connectLaptop();
      const existing = getOrCreateProject(db, REPOSITORY_ID, { origin: 'created', name: 'App' });
      const checkout = await createCheckout(path.join(tempDir, 'app'), ORIGIN);
      const before = snapshot();
      expect(await detect({ source: 'local', path: checkout })).toMatchObject({
        action: 'refuse',
        existingProject: { id: existing.id, origin: 'created' },
        problems: [expect.stringContaining('A project already exists for this location: "App"')],
      });
      await expect(create({ source: 'local', path: checkout })).rejects.toThrow('already exists');
      await expect(create({ source: 'git-url', url: ORIGIN })).rejects.toThrow('already exists');
      expect(countMessages(runner, 'clone_repository')).toBe(0);
      expect(snapshot()).toEqual(before);
    });

    test('a discovered project is adopted, and `any` removes its old policy', async () => {
      await connectLaptop();
      const discovered = getOrCreateProject(db, REPOSITORY_ID, { origin: 'discovered' });
      db.transaction(() =>
        upsertPlanInTransaction(db, discovered.id, {
          uuid: crypto.randomUUID(),
          planId: 1,
          title: 'First plan',
        })
      )();
      setProjectSetting(db, discovered.id, 'color', '#ff0000');
      setProjectSetting(db, discovered.id, 'hostPolicy', REQUIRED);
      const checkout = await createCheckout(path.join(tempDir, 'app'), ORIGIN);
      expect(await detect({ source: 'local', path: checkout })).toMatchObject({
        action: 'adopt',
        existingProject: { id: discovered.id },
      });

      const result = await create(
        { source: 'local', path: checkout },
        { hostPolicy: { mode: 'any' } }
      );
      expect(result.action).toBe('adopt');
      expect(result.project).toMatchObject({ id: discovered.id, uuid: discovered.uuid });
      expectOnlyOnLaptop(result, checkout);
      expect(getPlansByProject(db, discovered.id).map((plan) => plan.title)).toEqual([
        'First plan',
      ]);
      expect(getProjectSetting(db, discovered.id, 'color')).toBe('#ff0000');
      expect(getProjectSetting(db, discovered.id, 'hostPolicy')).toBeNull();
    });

    test('a project that has a location on the host must use the setup', async () => {
      await connectLaptop();
      const discovered = getOrCreateProject(db, REPOSITORY_ID, { origin: 'discovered' });
      setProjectHostLocation(db, {
        projectId: discovered.id,
        hostId: 'laptop',
        path: '',
        state: 'failed',
      });
      expect(await detect({ source: 'git-url', url: ORIGIN })).toMatchObject({
        action: 'refuse',
        problems: [expect.stringContaining('use the setup on this host')],
      });
    });

    test('a path that is the location of another project is refused', async () => {
      await connectLaptop();
      const notes = await makeDirectory('notes');
      const owner = getOrCreateProject(db, 'local__notes', {
        origin: 'created',
        kind: 'directory',
        name: 'My notes',
      });
      server.addHost('desk', 'Desk');
      setProjectHostLocation(db, {
        projectId: owner.id,
        hostId: 'desk',
        path: notes,
        state: 'ready',
      });
      // The same path on a different host is not a conflict.
      expect((await detect({ source: 'directory', path: notes })).action).toBe('create');

      setProjectHostLocation(db, {
        projectId: owner.id,
        hostId: 'laptop',
        path: notes,
        state: 'ready',
      });
      const before = snapshot();
      expect(await detect({ source: 'directory', path: notes })).toMatchObject({
        action: 'refuse',
        problems: [expect.stringContaining('is already the location of project "My notes"')],
      });
      await expect(create({ source: 'directory', path: notes })).rejects.toThrow('"My notes"');
      expect(snapshot()).toEqual(before);
    });
  });

  describe('create', () => {
    test('a directory project, and its chat and server-only launches', async () => {
      const spawn = vi.fn<SpawnDetachedTimProcess>(async () => ({ success: true }));
      await connectLaptop(spawn);
      const notes = await makeDirectory('notes');
      const result = await create(
        { source: 'directory', path: notes },
        { description: ' My notes ' }
      );
      const { project } = result;
      expectOnlyOnLaptop(result, notes);
      expect(project).toMatchObject({
        repository_id: `local__${project.uuid}`,
        kind: 'directory',
        name: 'notes',
        description: 'My notes',
      });
      expect(getProjectSetting(db, project.id, 'hostPolicy')).toEqual(REQUIRED);
      expect(changedHosts).toEqual(['laptop']);
      expect(listProjects(runnerDb)).toEqual([]);

      const serverSpawn = vi.fn<SpawnDetachedTimProcess>();
      await launchChat(
        { executor: 'claude', projectId: project.id },
        { db, hub: server.hub, remoteLaunchClient: server.client, spawn: serverSpawn }
      );
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(spawn.mock.calls[0][0].cwd).toBe(notes);
      expect(serverSpawn).not.toHaveBeenCalled();
      expect(() =>
        selectLaunchHost(db, server.hub, { projectId: project.id, serverOnly: true })
      ).toThrow('Project notes is not on the server.');
    });

    test('a missing directory is made on the host, but not inside a repository', async () => {
      await connectLaptop();
      const missing = path.join(tempDir, 'new', 'kb');
      await expect(create({ source: 'directory', path: missing })).rejects.toThrow(
        'Path does not exist'
      );
      expect(listProjects(db)).toEqual([]);
      const result = await create({ source: 'directory', path: missing, create: true });
      expectOnlyOnLaptop(result, missing);
      expect((await fs.stat(missing)).isDirectory()).toBe(true);

      const checkout = await createCheckout(path.join(tempDir, 'app'), ORIGIN);
      const inside = path.join(checkout, 'notes');
      const repository = await create({ source: 'directory', path: inside, create: true });
      expectOnlyOnLaptop(repository, checkout);
      expect(repository.project.repository_id).toBe(REPOSITORY_ID);
      await expect(fs.stat(inside)).rejects.toThrow('ENOENT');
    });

    test('local repositories with and without a remote, with the chosen policy', async () => {
      await connectLaptop();
      const checkout = await createCheckout(path.join(tempDir, 'app'), ORIGIN);
      const hostPolicy: HostPolicy = { mode: 'default', hostId: 'laptop' };
      const withRemote = await create({ source: 'local', path: checkout }, { hostPolicy });
      expectOnlyOnLaptop(withRemote, checkout);
      expect(withRemote.project).toMatchObject({
        repository_id: REPOSITORY_ID,
        remote_url: ORIGIN,
        name: 'acme/app',
      });
      expect(getProjectSetting(db, withRemote.project.id, 'hostPolicy')).toEqual(hostPolicy);

      const scratch = await createCheckout(path.join(tempDir, 'scratch'));
      const noRemote = await create(
        { source: 'local', path: scratch },
        { name: ' Scratch ', hostPolicy: { mode: 'any' } }
      );
      expectOnlyOnLaptop(noRemote, scratch);
      expect(noRemote.project).toMatchObject({
        repository_id: `local__${noRemote.project.uuid}`,
        kind: 'repository',
        remote_url: null,
        name: 'Scratch',
      });
      expect(getProjectSetting(db, noRemote.project.id, 'hostPolicy')).toBeNull();
    });

    test('a Git URL is cloned into the default directory or the given directory', async () => {
      await connectLaptop();
      const app = await createBareRepository(tempDir, 'app');
      const result = await create({ source: 'git-url', url: app });
      expectOnlyOnLaptop(result, path.join(tempDir, 'data', 'tim', 'projects', 'app'));
      expect(await fs.readdir(result.path)).toContain('README.md');
      expect(result.project).toMatchObject({ repository_id: idOfPath(app), remote_url: app });

      const tool = await createBareRepository(tempDir, 'tool');
      const given = await create({ source: 'git-url', url: tool, directory: '~/work/tool' });
      expectOnlyOnLaptop(given, path.join(tempDir, 'work', 'tool'));
    });

    test('a failed clone and a clone with a different identity write nothing', async () => {
      await connectLaptop();
      const missing = path.join(tempDir, 'remotes', 'missing.git');
      await expect(create({ source: 'git-url', url: missing })).rejects.toThrow(
        `Host Laptop: git clone of ${missing} failed`
      );

      // Git replaces the URL, so the origin of the clone is a different repository.
      const bare = await createBareRepository(tempDir, 'app');
      await fs.writeFile(
        path.join(tempDir, '.gitconfig'),
        `[url "${bare}"]\n\tinsteadOf = ${ORIGIN}\n`
      );
      await expect(create({ source: 'git-url', url: ORIGIN })).rejects.toThrow(
        `has the identity ${idOfPath(bare)}, not ${REPOSITORY_ID}.`
      );
      expect(snapshot()).toEqual([[], [], [], []]);
      expect(changedHosts).toEqual([]);
    });

    test('a bad name or policy is refused before any work on the host', async () => {
      const runner = await connectLaptop();
      getOrCreateProject(db, 'github.com__acme__notes', { origin: 'created', name: 'Notes' });
      const before = snapshot();
      const source: ProjectSourceInput = { source: 'git-url', url: ORIGIN };
      await expect(create(source, { name: 'notes' })).rejects.toThrow('"notes" is in use');
      await expect(create(source, { name: ' ' })).rejects.toThrow('must not be empty');
      await expect(
        create(source, { hostPolicy: { mode: 'required', hostId: 'server-node' } })
      ).rejects.toThrow('The host policy must name host Laptop.');
      expect(countMessages(runner, 'clone_repository')).toBe(0);
      expect(snapshot()).toEqual(before);
    });

    /** Starts a create from a Git URL, and runs `change` while the host clones. */
    async function createWithChange(change: () => void, name?: string): Promise<unknown> {
      const bare = await createBareRepository(tempDir, 'app');
      const runner = await server.connect('laptop', (message, connection) => {
        const handler = new RunnerSetupHandler({ db: runnerDb, send: connection.send });
        if (message.type === 'inspect_directory') void handler.handleInspectDirectory(message);
        if (message.type === 'clone_repository') {
          change();
          void handler.handleCloneRepository(message);
        }
      });
      const outcome = await create({ source: 'git-url', url: bare }, { name }).catch(
        (error: unknown) => error
      );
      await waitUntil(() => countMessages(runner, 'clone_repository') === 1);
      return outcome;
    }

    test('a project that appears during the clone is refused', async () => {
      const id = idOfPath(path.join(tempDir, 'remotes', 'app.git'));
      let existing: Project | undefined;
      const outcome = await createWithChange(() => {
        existing = getOrCreateProject(db, id, { origin: 'created', name: 'App' });
      });
      expect(outcome).toBeInstanceOf(ProjectCreateRefusedError);
      expect((outcome as Error).message).toContain('A project already exists');
      expect(listProjects(db).map((project) => project.id)).toEqual([existing!.id]);
      expect(getProjectHostLocation(db, existing!.id, 'laptop')).toBeNull();
    });

    test('a name that another project takes during the clone is refused', async () => {
      const outcome = await createWithChange(() => {
        getOrCreateProject(db, 'github.com__acme__other', { origin: 'created', name: 'Mine' });
      }, 'Mine');
      expect((outcome as Error).message).toContain('"Mine" is in use');
      expect(listProjects(db)).toHaveLength(1);
    });

    test('a host that is removed during the clone gets no project', async () => {
      const outcome = await createWithChange(() => {
        deleteHost(db, 'laptop');
      });
      expect(outcome).toBeInstanceOf(ProjectCreateRefusedError);
      expect((outcome as Error).message).toContain('Host Laptop was removed');
      expect(listProjects(db)).toEqual([]);
    });
  });

  test('unknown, offline, revoked, and server hosts are refused and nothing is written', async () => {
    const notes = await makeDirectory('notes');
    server.addHost('old', 'Old desktop');
    revokeHost(db, 'old');
    const source: ProjectSourceInput = { source: 'directory', path: notes };
    for (const [hostId, message] of [
      ['nope', 'Host nope does not exist.'],
      ['laptop', 'Host Laptop is offline.'],
      ['old', 'The token of host Old desktop was revoked.'],
    ]) {
      for (const promise of [
        detect(source, hostId),
        create(source, { hostId, hostPolicy: { mode: 'required', hostId } }),
      ]) {
        const error = await promise.catch((e: unknown) => e);
        expect(error).toBeInstanceOf(LaunchHostError);
        expect((error as Error).message).toBe(message);
      }
    }
    await expect(detect(source, 'server-node')).rejects.toThrow('is not a runner host');
    expect(snapshot()).toEqual([[], [], [], []]);
  });
});
