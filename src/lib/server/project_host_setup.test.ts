import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createBareRepository, createCheckout } from '$lib/test-utils/git_remote.js';
import { RunnerTestServer, waitUntil, type TestRunner } from '$lib/test-utils/runner_connection.js';
import { openDatabase } from '$tim/db/database.js';
import { deleteHost, revokeHost } from '$tim/db/host.js';
import { getOrCreateProject, listProjects, type Project } from '$tim/db/project.js';
import { getProjectHostLocation, setProjectHostLocation } from '$tim/db/project_host_location.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import type { SpawnDetachedTimProcess } from '$tim/launch/spawn_process.js';
import { RunnerLaunchHandler } from '$tim/runner/launch_handler.js';
import { RunnerSetupHandler } from '$tim/runner/setup_handler.js';
import { launchChat } from './chat_launch.js';
import {
  cloneOnHost,
  ProjectHostSetupError,
  removeLocation,
  REPOSITORY_NOT_COMPARED_NOTE,
  useExistingDirectory,
  type ProjectHostSetupDeps,
} from './project_host_setup.js';

const ORIGIN = 'https://github.com/acme/app.git';
const REPOSITORY_ID = 'github.com__acme__app';

describe('project host setup', () => {
  let tempDir: string;
  let db: Database;
  let runnerDb: Database;
  let server: RunnerTestServer;
  let deps: ProjectHostSetupDeps;
  /** The state of the laptop location at each change event. */
  let changes: (string | null)[];

  beforeEach(async () => {
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-host-setup-')));
    vi.stubEnv('XDG_DATA_HOME', path.join(tempDir, 'data'));
    vi.stubEnv('HOME', tempDir);
    db = openDatabase(':memory:');
    runnerDb = openDatabase(':memory:');
    server = new RunnerTestServer(db);
    server.addHost('laptop', 'Laptop');
    changes = [];
    deps = {
      hub: server.hub,
      client: server.client,
      onLocationsChanged: (hostId) => {
        const row = db
          .prepare('SELECT state FROM project_host_location WHERE host_id = ?')
          .get(hostId) as { state: string } | null;
        changes.push(row?.state ?? null);
      },
    };
  });

  afterEach(async () => {
    server.stop();
    // The runner never writes a project for a setup.
    expect(listProjects(runnerDb)).toEqual([]);
    db.close(false);
    runnerDb.close(false);
    vi.unstubAllEnvs();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  /** Connects the laptop with the real setup and launch handlers of the runner. */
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

  function repositoryProject(remoteUrl: string | null = ORIGIN, id = REPOSITORY_ID): Project {
    return getOrCreateProject(db, id, { origin: 'created', kind: 'repository', remoteUrl });
  }

  function directoryProject(): Project {
    return getOrCreateProject(db, 'local__notes', { origin: 'created', kind: 'directory' });
  }

  function location(project: Project): ReturnType<typeof getProjectHostLocation> {
    return getProjectHostLocation(db, project.id, 'laptop');
  }

  function setupMessages(runner: TestRunner, type: string): unknown[] {
    return runner.messages.filter((message) => message.type === type);
  }

  async function expectRefused(promise: Promise<unknown>, message: string): Promise<void> {
    const err = await promise.then(
      () => null,
      (error: unknown) => error
    );
    expect(err).toBeInstanceOf(ProjectHostSetupError);
    expect((err as Error).message).toContain(message);
    expect((err as ProjectHostSetupError).status).toBe(400);
  }

  describe('clone', () => {
    test('stores setting_up, then ready, and a chat starts in the clone', async () => {
      const bare = await createBareRepository(tempDir, 'app');
      const project = repositoryProject(bare);
      const spawn = vi.fn<SpawnDetachedTimProcess>(async () => ({ success: true }));
      await connectLaptop(spawn);

      const target = path.join(tempDir, 'data', 'tim', 'projects', 'app');
      const result = await cloneOnHost(db, deps, { projectId: project.id, hostId: 'laptop' });
      expect(result).toEqual({
        location: { hostId: 'laptop', path: target, state: 'ready', error: null },
      });
      expect(location(project)).toMatchObject({ path: target, state: 'ready', error: null });
      expect(changes).toEqual(['setting_up', 'ready']);
      expect(await fs.readdir(target)).toContain('README.md');

      await launchChat(
        { executor: 'claude', hostId: 'laptop', projectId: project.id },
        { db, hub: server.hub, remoteLaunchClient: server.client }
      );
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(spawn.mock.calls[0][0].cwd).toBe(target);
    });

    test('returns a failed location with the host error, and the user can try again', async () => {
      const bare = await createBareRepository(tempDir, 'app');
      const project = repositoryProject(bare);
      await connectLaptop();
      const full = path.join(tempDir, 'full');
      await fs.mkdir(full);
      await fs.writeFile(path.join(full, 'keep.txt'), '');

      const input = { projectId: project.id, hostId: 'laptop' };
      const failed = await cloneOnHost(db, deps, { ...input, targetPath: full });
      expect(failed.location).toEqual({
        hostId: 'laptop',
        path: full,
        state: 'failed',
        error: `The clone target exists and is not an empty directory: ${full}`,
      });
      expect(changes).toEqual(['setting_up', 'failed']);

      // Only the host can expand `~`, so a failed row has no path.
      const failedHome = await cloneOnHost(db, deps, { ...input, targetPath: '~/full' });
      expect(failedHome.location).toMatchObject({ path: '', state: 'failed' });

      const retried = await cloneOnHost(db, deps, { ...input, targetPath: '~/other' });
      expect(retried.location).toEqual({
        hostId: 'laptop',
        path: path.join(tempDir, 'other'),
        state: 'ready',
        error: null,
      });
    });

    test('refuses other changes while a clone runs, and a disconnect gives failed', async () => {
      const project = repositoryProject();
      const input = { projectId: project.id, hostId: 'laptop' };
      const first = await server.connect('laptop');
      const clone = cloneOnHost(db, deps, input);
      // The second call comes before the first call got an answer or even a new event loop turn.
      await expectRefused(cloneOnHost(db, deps, input), 'on host Laptop is in progress');
      await expectRefused(useExistingDirectory(db, deps, { ...input, path: '/a' }), 'in progress');
      expect(() => removeLocation(db, deps, input)).toThrow('in progress');
      await waitUntil(() => setupMessages(first, 'clone_repository').length === 1);
      expect(location(project)).toMatchObject({ path: '', state: 'setting_up' });

      await first.close();
      expect((await clone).location).toMatchObject({
        state: 'failed',
        error: 'The host disconnected during the clone.',
      });
      expect(setupMessages(first, 'clone_repository')).toHaveLength(1);
      expect(setupMessages(first, 'inspect_directory')).toHaveLength(0);

      // The clone is not sent again, and a new setup is possible.
      const checkout = await createCheckout(path.join(tempDir, 'app'), ORIGIN);
      const second = await connectLaptop();
      const result = await useExistingDirectory(db, deps, { ...input, path: checkout });
      expect(result.location.state).toBe('ready');
      expect(setupMessages(second, 'clone_repository')).toHaveLength(0);
    });

    test('a setting_up row from before a restart does not block a clone', async () => {
      const project = repositoryProject(await createBareRepository(tempDir, 'app'));
      const input = { projectId: project.id, hostId: 'laptop' };
      setProjectHostLocation(db, { ...input, path: '', state: 'setting_up' });
      await connectLaptop();
      expect((await cloneOnHost(db, deps, input)).location.state).toBe('ready');
    });

    test('writes nothing when the host or the project is removed during the clone', async () => {
      const project = repositoryProject();
      const other = repositoryProject(ORIGIN, 'github.com__acme__other');
      const runner = await server.connect('laptop');
      const clone = cloneOnHost(db, deps, { projectId: project.id, hostId: 'laptop' });
      const otherClone = cloneOnHost(db, deps, { projectId: other.id, hostId: 'laptop' });
      const outcomes = Promise.all([
        expectRefused(clone, 'The project was deleted during the setup.'),
        expectRefused(otherClone, 'Host Laptop was removed during the setup.'),
      ]);
      await waitUntil(() => setupMessages(runner, 'clone_repository').length === 2);
      db.prepare('DELETE FROM project WHERE id = ?').run(project.id);
      deleteHost(db, 'laptop');
      server.hub.disconnectHost('laptop', 'removed');
      await outcomes;
      expect(location(other)).toBeNull();
    });

    test('refuses a directory project, a project without a remote, and a relative target', async () => {
      const runner = await connectLaptop();
      const hostId = 'laptop';
      await expectRefused(
        cloneOnHost(db, deps, { projectId: directoryProject().id, hostId }),
        'has no repository to clone'
      );
      await expectRefused(
        cloneOnHost(db, deps, { projectId: repositoryProject(null, 'local__repo').id, hostId }),
        'has no remote URL'
      );
      await expectRefused(
        cloneOnHost(db, deps, { projectId: repositoryProject().id, hostId, targetPath: 'app' }),
        'Enter an absolute path'
      );
      expect(setupMessages(runner, 'clone_repository')).toEqual([]);
      expect(changes).toEqual([]);
    });
  });

  describe('existing directory', () => {
    test('accepts a checkout of the same repository and stores its Git root', async () => {
      const project = repositoryProject();
      const checkout = await createCheckout(path.join(tempDir, 'app'), ORIGIN);
      await fs.mkdir(path.join(checkout, 'src'));
      await connectLaptop();
      expect(
        await useExistingDirectory(db, deps, {
          projectId: project.id,
          hostId: 'laptop',
          path: '~/app/src',
        })
      ).toEqual({ location: { hostId: 'laptop', path: checkout, state: 'ready', error: null } });
      expect(changes).toEqual(['ready']);
    });

    test('refuses other directories and does not change the location', async () => {
      const project = repositoryProject();
      const input = { projectId: project.id, hostId: 'laptop' };
      const other = await createCheckout(path.join(tempDir, 'other'), 'https://x.com/a/b.git');
      const noRemote = await createCheckout(path.join(tempDir, 'no-remote'));
      const plain = path.join(tempDir, 'plain');
      await fs.mkdir(plain);
      const missing = path.join(tempDir, 'missing');
      await connectLaptop();
      const use = (target: string, create?: boolean): Promise<unknown> =>
        useExistingDirectory(db, deps, { ...input, path: target, create });

      await expectRefused(use(other), 'is a different repository');
      expect(location(project)).toBeNull();

      setProjectHostLocation(db, { ...input, path: '/old', state: 'failed', error: 'old' });
      const before = location(project);
      await expectRefused(use(noRemote), 'has no remote to compare');
      await expectRefused(use(plain), 'is not a Git repository');
      await expectRefused(use('plain'), 'Enter an absolute path');
      // `create` has no effect for a repository project.
      await expectRefused(use(missing, true), 'does not exist on host Laptop');
      await expect(fs.stat(missing)).rejects.toThrow('ENOENT');
      expect(location(project)).toEqual(before);
      expect(changes).toEqual([]);
    });

    test('accepts each Git root for a project without a remote, with a note', async () => {
      const project = repositoryProject(null, 'local__repo');
      const checkout = await createCheckout(path.join(tempDir, 'repo'));
      await connectLaptop();
      expect(
        await useExistingDirectory(db, deps, {
          projectId: project.id,
          hostId: 'laptop',
          path: checkout,
        })
      ).toMatchObject({
        location: { path: checkout, state: 'ready' },
        note: REPOSITORY_NOT_COMPARED_NOTE,
      });
    });

    test('uses the exact directory for a directory project, and creates it on request', async () => {
      const project = directoryProject();
      const input = { projectId: project.id, hostId: 'laptop' };
      // The parent is a Git repository. Its root must not become the location.
      const checkout = await createCheckout(path.join(tempDir, 'repo'), ORIGIN);
      const notes = path.join(checkout, 'notes');
      await connectLaptop();

      await expectRefused(
        useExistingDirectory(db, deps, { ...input, path: notes }),
        `Directory ${notes} does not exist on host Laptop.`
      );
      expect(location(project)).toBeNull();

      const created = await useExistingDirectory(db, deps, { ...input, path: notes, create: true });
      expect(created.location).toMatchObject({ path: notes, state: 'ready' });
      expect((await fs.stat(notes)).isDirectory()).toBe(true);

      const existing = await useExistingDirectory(db, deps, { ...input, path: `${notes}/` });
      expect(existing.location).toMatchObject({ path: notes, state: 'ready' });
    });
  });

  test('refuses unknown, offline, revoked, and server hosts before any message or write', async () => {
    const project = repositoryProject();
    server.addHost('old', 'Old desktop');
    const old = await server.connect('old');
    revokeHost(db, 'old');
    for (const [hostId, message] of [
      ['nope', 'Host nope does not exist.'],
      ['laptop', 'Host Laptop is offline.'],
      ['old', 'The token of host Old desktop was revoked.'],
      ['server-node', 'Host server is the server.'],
    ]) {
      const input = { projectId: project.id, hostId };
      await expectRefused(cloneOnHost(db, deps, input), message);
      await expectRefused(useExistingDirectory(db, deps, { ...input, path: '/a' }), message);
    }
    await expectRefused(
      cloneOnHost(db, deps, { projectId: 999, hostId: 'laptop' }),
      'Project 999 does not exist.'
    );
    expect(old.messages.map((message) => message.type)).toEqual(['welcome']);
    expect(changes).toEqual([]);
    expect(db.prepare('SELECT * FROM project_host_location').all()).toEqual([]);
  });

  test('removes the location of an offline host, but not files or the server location', async () => {
    const project = repositoryProject();
    const checkout = await createCheckout(path.join(tempDir, 'app'), ORIGIN);
    recordWorkspace(db, {
      projectId: project.id,
      workspacePath: '/srv/app',
      workspaceType: 'primary',
    });
    const input = { projectId: project.id, hostId: 'laptop' };
    setProjectHostLocation(db, { ...input, path: checkout, state: 'ready' });

    removeLocation(db, deps, input);
    expect(location(project)).toBeNull();
    expect(changes).toEqual([null]);
    expect((await fs.stat(checkout)).isDirectory()).toBe(true);
    // A second removal has no effect.
    removeLocation(db, deps, input);
    expect(changes).toEqual([null]);

    expect(() => removeLocation(db, deps, { ...input, hostId: 'server-node' })).toThrow(
      'The server location cannot be removed'
    );
    expect(() => removeLocation(db, deps, { ...input, hostId: 'nope' })).toThrow('does not exist');
    expect(() => removeLocation(db, deps, { ...input, projectId: 999 })).toThrow('does not exist');
  });
});
