import { $ } from 'bun';
import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  setRemoteLaunchClient,
  setRunnerHub,
  setSessionManager,
} from '#lib/server/session_context.js';
import { SessionManager } from '#lib/server/session_manager.js';
import { invokeCommand, invokeQuery } from '#lib/test-utils/invoke_command.js';
import { RunnerTestServer } from '#lib/test-utils/runner_connection.js';
import { getRepositoryIdentity } from '$tim/assignments/workspace_identifier.js';
import type { TimConfig } from '$tim/configSchema.js';
import { closeDatabaseForTesting, getDatabase } from '$tim/db/database.js';
import { addPermission, getPermissions } from '$tim/db/permission.js';
import {
  getOrCreateProject,
  getOrCreateProjectForIdentity,
  getProjectById,
} from '$tim/db/project.js';
import { getProjectHostLocation } from '$tim/db/project_host_location.js';
import { getPlansByProject, upsertPlanInTransaction } from '$tim/db/plan.js';
import { getProjectSetting, setProjectSetting } from '$tim/db/project_settings.js';
import { getPrimaryWorkspacePath, recordWorkspace } from '$tim/db/workspace.js';
import { RunnerSetupHandler } from '$tim/runner/setup_handler.js';

let currentDb: Database;
const currentConfig = { nodeId: 'test-node' } as TimConfig;

vi.mock('#lib/server/init.js', () => ({
  getServerContext: async () => ({ config: currentConfig, db: currentDb }),
}));

import {
  adoptProject,
  archiveProject,
  createProject,
  deleteProject,
  detectNewProject,
  getProjectDeleteSummary,
  unarchiveProject,
  updateProjectMetadata,
} from './projects.remote.js';

function snapshotDb(): unknown[] {
  return [
    currentDb.prepare('SELECT * FROM project ORDER BY id').all(),
    currentDb.prepare('SELECT * FROM workspace ORDER BY id').all(),
  ];
}

describe('projects remote functions', () => {
  let tempRoot: string;
  let bareRepo: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    closeDatabaseForTesting();
    tempRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-projects-remote-')));
    for (const key of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME']) {
      savedEnv[key] = process.env[key];
    }
    process.env.XDG_CONFIG_HOME = path.join(tempRoot, 'config');
    process.env.XDG_DATA_HOME = path.join(tempRoot, 'data');
    currentDb = getDatabase();

    // A bare repository with one commit, used as the clone URL.
    bareRepo = path.join(tempRoot, 'remotes', 'widget.git');
    await fs.mkdir(bareRepo, { recursive: true });
    await $`git init --bare -b main`.cwd(bareRepo).quiet();
    const seed = path.join(tempRoot, 'seed');
    await fs.mkdir(seed);
    await $`git init -b main`.cwd(seed).quiet();
    await fs.writeFile(path.join(seed, 'README.md'), 'hello\n');
    await $`git add README.md`.cwd(seed).quiet();
    await $`git -c user.name=t -c user.email=t@example.com commit -m init`.cwd(seed).quiet();
    await $`git push ${bareRepo} main`.cwd(seed).quiet();
    await fs.rm(seed, { recursive: true, force: true });
  });

  afterEach(async () => {
    closeDatabaseForTesting();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  async function makeRepo(name: string, remote?: string): Promise<string> {
    const dir = path.join(tempRoot, name);
    await fs.mkdir(dir, { recursive: true });
    await $`git init -b main`.cwd(dir).quiet();
    if (remote) {
      await $`git remote add origin ${remote}`.cwd(dir).quiet();
    }
    return dir;
  }

  test('detect reports the repository values and writes nothing', async () => {
    const repo = await makeRepo('app', 'git@github.com:acme/app.git');
    const before = snapshotDb();

    const detection = await invokeCommand(detectNewProject, { source: 'local', path: repo });

    expect(detection).toMatchObject({
      kind: 'repository',
      repositoryId: 'github.com__acme__app',
      remoteUrl: 'git@github.com:acme/app.git',
      targetDirectory: repo,
      suggestedName: 'acme/app',
      existingProject: null,
      action: 'create',
      problems: [],
    });
    expect(snapshotDb()).toEqual(before);
  });

  test('create from a local repository with a remote', async () => {
    const repo = await makeRepo('app', 'git@github.com:acme/app.git');

    const result = await invokeCommand(createProject, {
      source: 'local',
      path: repo,
      name: 'App',
      description: '  The app  ',
    });

    expect(result).toEqual({ projectId: expect.any(Number), displayName: 'App', action: 'create' });
    const project = getProjectById(currentDb, result.projectId)!;
    expect(project).toMatchObject({
      repository_id: 'github.com__acme__app',
      origin: 'created',
      kind: 'repository',
      name: 'App',
      description: 'The app',
    });
    expect(getPrimaryWorkspacePath(currentDb, project.id)).toBe(repo);
  });

  test('create from a local repository without a remote', async () => {
    const repo = await makeRepo('notes-repo');

    const detection = await invokeCommand(detectNewProject, { source: 'local', path: repo });
    expect(detection.repositoryId).toBeNull();

    const result = await invokeCommand(createProject, {
      source: 'local',
      path: repo,
      description: '   ',
    });
    const project = getProjectById(currentDb, result.projectId)!;
    expect(project.origin).toBe('created');
    expect(project.repository_id).toBe(`local__${project.uuid}`);
    expect(project.repository_id).not.toContain('notes-repo');
    expect(project.description).toBeNull();
    expect(getPrimaryWorkspacePath(currentDb, project.id)).toBe(repo);
  });

  test('create passes the project agent opt-out', async () => {
    const result = await invokeCommand(createProject, {
      source: 'directory',
      path: path.join(tempRoot, 'quiet'),
      create: true,
      projectAgent: false,
    });

    expect(getProjectSetting(currentDb, result.projectId, 'projectAgent')).toEqual({
      enabled: false,
    });
  });

  test('directory source with create makes the directory', async () => {
    const target = path.join(tempRoot, 'plain', 'kb');

    const detection = await invokeCommand(detectNewProject, {
      source: 'directory',
      path: target,
    });
    expect(detection.kind).toBe('directory');
    expect(detection.problems).toEqual([`Path does not exist: ${target}`]);
    await expect(fs.stat(target)).rejects.toThrow();

    const result = await invokeCommand(createProject, {
      source: 'directory',
      path: target,
      create: true,
    });
    expect((await fs.stat(target)).isDirectory()).toBe(true);
    const project = getProjectById(currentDb, result.projectId)!;
    expect(project).toMatchObject({ kind: 'directory', origin: 'created', name: 'kb' });
    expect(getPrimaryWorkspacePath(currentDb, project.id)).toBe(target);
  });

  test('git URL source clones into the target directory', async () => {
    const target = path.join(tempRoot, 'clones', 'widget');

    const detection = await invokeCommand(detectNewProject, {
      source: 'git-url',
      url: bareRepo,
      directory: target,
    });
    expect(detection).toMatchObject({ targetDirectory: target, action: 'create', problems: [] });

    const result = await invokeCommand(createProject, {
      source: 'git-url',
      url: bareRepo,
      directory: target,
    });
    expect(await fs.readFile(path.join(target, 'README.md'), 'utf8')).toBe('hello\n');
    const project = getProjectById(currentDb, result.projectId)!;
    expect(project.origin).toBe('created');
    expect(getPrimaryWorkspacePath(currentDb, project.id)).toBe(target);
  });

  test('git URL source with a non-empty target is refused before the clone', async () => {
    const target = path.join(tempRoot, 'busy');
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, 'keep.txt'), 'x');
    const before = snapshotDb();

    const detection = await invokeCommand(detectNewProject, {
      source: 'git-url',
      url: bareRepo,
      directory: target,
    });
    expect(detection.action).toBe('refuse');
    expect(detection.problems[0]).toContain('not an empty directory');

    await expect(
      invokeCommand(createProject, { source: 'git-url', url: bareRepo, directory: target })
    ).rejects.toMatchObject({ status: 400 });
    expect(await fs.readdir(target)).toEqual(['keep.txt']);
    expect(snapshotDb()).toEqual(before);
  });

  test('an existing created project is refused', async () => {
    const repo = await makeRepo('app', 'git@github.com:acme/app.git');
    const existing = getOrCreateProject(currentDb, 'github.com__acme__app', { origin: 'created' });
    const before = snapshotDb();

    const detection = await invokeCommand(detectNewProject, { source: 'local', path: repo });
    expect(detection.action).toBe('refuse');
    expect(detection.existingProject).toMatchObject({
      id: existing.id,
      origin: 'created',
      displayName: 'acme/app',
    });

    await expect(
      invokeCommand(createProject, { source: 'local', path: repo })
    ).rejects.toMatchObject({
      status: 400,
      body: { message: expect.stringContaining('A project already exists') },
    });
    expect(snapshotDb()).toEqual(before);
  });

  test('a discovered project is adopted and keeps its data', async () => {
    const repo = await makeRepo('app', 'git@github.com:acme/app.git');
    const identity = await getRepositoryIdentity({ cwd: repo, db: currentDb });
    const discovered = getOrCreateProjectForIdentity(currentDb, identity, {
      origin: 'discovered',
    });
    addPermission(currentDb, discovered.id, 'allow', 'Bash(ls:*)');

    const detection = await invokeCommand(detectNewProject, { source: 'local', path: repo });
    expect(detection.action).toBe('adopt');
    expect(detection.existingProject).toMatchObject({ id: discovered.id, origin: 'discovered' });

    const result = await invokeCommand(createProject, { source: 'local', path: repo });
    expect(result).toMatchObject({ projectId: discovered.id, action: 'adopt' });
    expect(getProjectById(currentDb, discovered.id)?.origin).toBe('created');
    expect(getPermissions(currentDb, discovered.id).allow).toEqual(['Bash(ls:*)']);
    expect(currentDb.prepare('SELECT COUNT(*) AS count FROM project').get()).toEqual({ count: 1 });
  });

  test('a name in use with a different case is refused', async () => {
    const other = getOrCreateProject(currentDb, 'github.com__acme__notes', {
      origin: 'created',
      name: 'Notes',
    });
    const target = path.join(tempRoot, 'new-notes');
    await fs.mkdir(target);
    const before = snapshotDb();

    await expect(
      invokeCommand(createProject, { source: 'directory', path: target, name: 'notes' })
    ).rejects.toMatchObject({
      status: 400,
      body: { message: expect.stringContaining('is in use') },
    });
    expect(snapshotDb()).toEqual(before);
    expect(getProjectById(currentDb, other.id)?.name).toBe('Notes');

    const result = await invokeCommand(createProject, {
      source: 'directory',
      path: target,
      name: 'Other notes',
    });
    expect(result.displayName).toBe('Other notes');
  });

  describe('with a host', () => {
    let server: RunnerTestServer;
    let manager: SessionManager;
    let notes: string;

    beforeEach(async () => {
      server = new RunnerTestServer(currentDb);
      server.addHost('laptop', 'Laptop');
      manager = new SessionManager(currentDb, { autoPruneIntervalMs: 0 });
      setRunnerHub(server.hub);
      setRemoteLaunchClient(server.client);
      setSessionManager(manager);
      notes = path.join(tempRoot, 'notes');
      await fs.mkdir(notes);
    });

    afterEach(() => {
      setRunnerHub(null);
      setRemoteLaunchClient(null);
      setSessionManager(null);
      server.stop();
      manager.stop();
    });

    test('the server host ID and an empty ID use the server', async () => {
      for (const [hostId, name] of [
        ['server-node', 'a'],
        ['', 'b'],
      ]) {
        const target = path.join(tempRoot, name);
        await fs.mkdir(target);
        const request = { source: 'directory' as const, path: target, hostId };
        expect(await invokeCommand(detectNewProject, request)).toMatchObject({
          action: 'create',
          targetDirectory: target,
        });
        const { projectId } = await invokeCommand(createProject, request);
        expect(getPrimaryWorkspacePath(currentDb, projectId)).toBe(target);
        expect(getProjectSetting(currentDb, projectId, 'hostPolicy')).toBeNull();
      }
      expect(currentDb.prepare('SELECT * FROM project_host_location').all()).toEqual([]);
    });

    test('unknown and offline hosts, and a policy for the server, are refused', async () => {
      const before = snapshotDb();
      const source = { source: 'directory' as const, path: notes };
      for (const [hostId, message] of [
        ['nope', 'Host nope does not exist.'],
        ['laptop', 'Host Laptop is offline.'],
      ]) {
        const refusal = { status: 400, body: { message } };
        await expect(invokeCommand(detectNewProject, { ...source, hostId })).rejects.toMatchObject(
          refusal
        );
        await expect(invokeCommand(createProject, { ...source, hostId })).rejects.toMatchObject(
          refusal
        );
      }
      await expect(
        invokeCommand(createProject, { ...source, hostPolicy: { mode: 'any' } })
      ).rejects.toMatchObject({ status: 400 });
      expect(snapshotDb()).toEqual(before);
    });

    test('a runner host gets the project, with the required policy by default', async () => {
      await server.connect('laptop', (message, runner) => {
        if (message.type !== 'inspect_directory') return;
        void new RunnerSetupHandler({ db: currentDb, send: runner.send }).handleInspectDirectory(
          message
        );
      });
      const request = { source: 'directory' as const, path: notes, hostId: 'laptop' };
      expect(await invokeCommand(detectNewProject, request)).toMatchObject({
        action: 'create',
        targetDirectory: notes,
        existingProject: null,
      });
      const result = await invokeCommand(createProject, request);
      expect(result).toMatchObject({ displayName: 'notes', action: 'create' });
      expect(getProjectHostLocation(currentDb, result.projectId, 'laptop')).toMatchObject({
        path: notes,
        state: 'ready',
      });
      expect(getPrimaryWorkspacePath(currentDb, result.projectId)).toBeNull();
      expect(getProjectSetting(currentDb, result.projectId, 'hostPolicy')).toEqual({
        mode: 'required',
        hostId: 'laptop',
      });

      await expect(invokeCommand(createProject, request)).rejects.toMatchObject({
        status: 400,
        body: { message: expect.stringContaining('is already the location of project') },
      });
    });
  });

  describe('project management', () => {
    function makeProjectWithPlan(repositoryId: string, name: string | null) {
      const project = getOrCreateProject(currentDb, repositoryId, {
        origin: 'created',
        projectAgent: null,
        ...(name ? { name } : {}),
      });
      upsertPlanInTransaction(currentDb, project.id, {
        uuid: crypto.randomUUID(),
        planId: 1,
        title: 'A plan',
        status: 'pending',
        forceOverwrite: true,
        tasks: [
          { title: 'Task 1', description: 'one' },
          { title: 'Task 2', description: 'two' },
        ],
      });
      return getProjectById(currentDb, project.id)!;
    }

    test('rename and description change keep the repository ID and plans', async () => {
      const project = makeProjectWithPlan('github.com__acme__app', 'App');

      const result = await invokeCommand(updateProjectMetadata, {
        projectId: project.id,
        name: '  Renamed  ',
        description: ' A description ',
      });

      expect(result).toMatchObject({
        projectId: project.id,
        displayName: 'Renamed',
        name: 'Renamed',
        description: 'A description',
      });
      const updated = getProjectById(currentDb, project.id)!;
      expect(updated).toMatchObject({
        repository_id: 'github.com__acme__app',
        uuid: project.uuid,
        name: 'Renamed',
        description: 'A description',
      });
      expect(getPlansByProject(currentDb, project.id)).toHaveLength(1);

      await invokeCommand(updateProjectMetadata, { projectId: project.id, description: '  ' });
      expect(getProjectById(currentDb, project.id)).toMatchObject({
        name: 'Renamed',
        description: null,
      });
    });

    test('an empty name is refused', async () => {
      const project = makeProjectWithPlan('github.com__acme__app', 'App');
      await expect(
        invokeCommand(updateProjectMetadata, { projectId: project.id, name: '   ' })
      ).rejects.toMatchObject({ status: 400 });
      expect(getProjectById(currentDb, project.id)?.name).toBe('App');
    });

    test('a duplicate name with a different case is refused and nothing changes', async () => {
      makeProjectWithPlan('github.com__acme__notes', 'Notes');
      const second = makeProjectWithPlan('github.com__acme__other', 'Other');
      const before = snapshotDb();

      await expect(
        invokeCommand(updateProjectMetadata, {
          projectId: second.id,
          name: 'notes',
          description: 'new description',
        })
      ).rejects.toMatchObject({
        status: 400,
        body: { message: expect.stringContaining('is already in use') },
      });
      expect(snapshotDb()).toEqual(before);
    });

    test('archive then unarchive', async () => {
      const project = makeProjectWithPlan('github.com__acme__app', 'App');

      const archived = await invokeCommand(archiveProject, { projectId: project.id });
      expect(archived.archivedAt).toEqual(expect.any(String));
      expect(getProjectById(currentDb, project.id)?.archived_at).toEqual(expect.any(String));
      expect(getPlansByProject(currentDb, project.id)).toHaveLength(1);

      const unarchived = await invokeCommand(unarchiveProject, { projectId: project.id });
      expect(unarchived.archivedAt).toBeNull();
      expect(getProjectById(currentDb, project.id)?.archived_at).toBeNull();
    });

    test('adopt makes a discovered project created, and refuses a created project', async () => {
      const discovered = getOrCreateProject(currentDb, 'github.com__acme__found', {
        origin: 'discovered',
      });
      addPermission(currentDb, discovered.id, 'allow', 'Bash(ls:*)');

      const result = await invokeCommand(adoptProject, {
        projectId: discovered.id,
        name: ' Found ',
      });
      expect(result).toMatchObject({ origin: 'created', name: 'Found', displayName: 'Found' });
      expect(getProjectById(currentDb, discovered.id)?.origin).toBe('created');
      expect(getPermissions(currentDb, discovered.id).allow).toEqual(['Bash(ls:*)']);

      await expect(invokeCommand(adoptProject, { projectId: discovered.id })).rejects.toMatchObject(
        { status: 409 }
      );
    });

    test('delete summary counts and delete keeps the files on disk', async () => {
      const project = makeProjectWithPlan('github.com__acme__app', 'App');
      const other = makeProjectWithPlan('github.com__acme__other', 'Other');
      const checkout = path.join(tempRoot, 'app-checkout');
      await fs.mkdir(checkout);
      await fs.writeFile(path.join(checkout, 'file.txt'), 'keep');
      recordWorkspace(currentDb, {
        projectId: project.id,
        workspacePath: checkout,
        workspaceType: 'primary',
      });
      setProjectSetting(currentDb, project.id, 'color', 'blue');
      addPermission(currentDb, project.id, 'allow', 'Bash(ls:*)');

      const summary = await invokeQuery(getProjectDeleteSummary, { projectId: project.id });
      expect(summary).toMatchObject({
        projectId: project.id,
        displayName: 'App',
        repositoryId: 'github.com__acme__app',
        plans: 1,
        tasks: 2,
        workspaces: 1,
        permissions: 1,
        settings: 1,
        filesKept: true,
      });
      expect(summary).not.toHaveProperty('project');

      await invokeCommand(deleteProject, { projectId: project.id });

      expect(getProjectById(currentDb, project.id)).toBeNull();
      expect(getPlansByProject(currentDb, project.id)).toHaveLength(0);
      expect(await fs.readFile(path.join(checkout, 'file.txt'), 'utf8')).toBe('keep');
      expect(getProjectById(currentDb, other.id)).not.toBeNull();
      expect(getPlansByProject(currentDb, other.id)).toHaveLength(1);
    });

    test('actions on an unknown project return 404', async () => {
      const projectId = 9999;
      await expect(
        invokeCommand(updateProjectMetadata, { projectId, name: 'X' })
      ).rejects.toMatchObject({ status: 404 });
      await expect(invokeCommand(archiveProject, { projectId })).rejects.toMatchObject({
        status: 404,
      });
      await expect(invokeCommand(unarchiveProject, { projectId })).rejects.toMatchObject({
        status: 404,
      });
      await expect(invokeCommand(adoptProject, { projectId })).rejects.toMatchObject({
        status: 404,
      });
      await expect(invokeCommand(deleteProject, { projectId })).rejects.toMatchObject({
        status: 404,
      });
      await expect(invokeQuery(getProjectDeleteSummary, { projectId })).rejects.toMatchObject({
        status: 404,
      });
    });
  });
});
