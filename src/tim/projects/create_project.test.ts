import { $ } from 'bun';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import type { TimConfig } from '../configSchema.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { getPermissions, addPermission } from '../db/permission.js';
import { getPlansByProject, upsertPlanInTransaction } from '../db/plan.js';
import {
  getOrCreateProject,
  getOrCreateProjectForIdentity,
  getProjectById,
  type Project,
} from '../db/project.js';
import { getProjectSetting, setProjectSetting } from '../db/project_settings.js';
import {
  findWorkspacesByProjectId,
  getPrimaryWorkspacePath,
  recordWorkspace,
} from '../db/workspace.js';
import {
  convertLocalProjectToRemote,
  createProject,
  detectProjectSource,
  writeCreatedProjectRecord,
} from './create_project.js';

const config = { nodeId: 'test-node' } as TimConfig;

function snapshotDb(): unknown[] {
  const db = getDatabase();
  return [
    db.prepare('SELECT * FROM project ORDER BY id').all(),
    db.prepare('SELECT * FROM workspace ORDER BY id').all(),
  ];
}

async function listTree(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { recursive: true });
  return entries.map(String).sort();
}

describe('create_project', () => {
  let tempRoot: string;
  let originalXdgConfigHome: string | undefined;
  let originalXdgDataHome: string | undefined;
  let bareRepo: string;

  beforeEach(async () => {
    closeDatabaseForTesting();
    tempRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-create-project-')));
    originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
    originalXdgDataHome = process.env.XDG_DATA_HOME;
    process.env.XDG_CONFIG_HOME = path.join(tempRoot, 'config');
    process.env.XDG_DATA_HOME = path.join(tempRoot, 'data');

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
    for (const [key, value] of [
      ['XDG_CONFIG_HOME', originalXdgConfigHome],
      ['XDG_DATA_HOME', originalXdgDataHome],
    ] as const) {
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

  async function projectForDir(dir: string, origin: 'created' | 'discovered'): Promise<Project> {
    const identity = await getRepositoryIdentity({ cwd: dir });
    return getOrCreateProjectForIdentity(getDatabase(), identity, { origin });
  }

  describe('local source', () => {
    test('repository with a remote: detection and create', async () => {
      const repo = await makeRepo('app', 'git@github.com:acme/app.git');
      const db = getDatabase();

      const detection = await detectProjectSource(db, { source: 'local', path: repo });
      expect(detection).toMatchObject({
        source: 'local',
        kind: 'repository',
        repositoryId: 'github.com__acme__app',
        remoteUrl: 'git@github.com:acme/app.git',
        gitRoot: repo,
        targetDirectory: repo,
        suggestedName: 'acme/app',
        existingProject: null,
        action: 'create',
        problems: [],
      });

      const result = await createProject(db, config, { source: 'local', path: repo });
      expect(result.action).toBe('create');
      expect(result.project).toMatchObject({
        repository_id: 'github.com__acme__app',
        remote_url: 'git@github.com:acme/app.git',
        origin: 'created',
        kind: 'repository',
        name: 'acme/app',
        last_git_root: repo,
      });
      expect(getPrimaryWorkspacePath(db, result.project.id)).toBe(repo);
    });

    test('repository without a remote gets a local__ ID, and a second detection refuses', async () => {
      const repo = await makeRepo('scratch');
      const db = getDatabase();

      const detection = await detectProjectSource(db, { source: 'local', path: repo });
      expect(detection.repositoryId).toBeNull();
      expect(detection.suggestedName).toBe('scratch');
      expect(detection.action).toBe('create');

      const result = await createProject(db, config, {
        source: 'local',
        path: repo,
        name: 'Scratch Pad',
        description: 'Experiments',
      });
      expect(result.project.repository_id).toBe(`local__${result.project.uuid}`);
      expect(result.project.repository_id).not.toContain('scratch');
      expect(result.project).toMatchObject({
        name: 'Scratch Pad',
        description: 'Experiments',
        origin: 'created',
        kind: 'repository',
      });
      expect(getPrimaryWorkspacePath(db, result.project.id)).toBe(repo);

      // A later command in the checkout finds the project.
      const identity = await getRepositoryIdentity({ cwd: repo });
      expect(identity.repositoryId).toBe(result.project.repository_id);

      const again = await detectProjectSource(db, { source: 'local', path: repo });
      expect(again.action).toBe('refuse');
      expect(again.existingProject?.id).toBe(result.project.id);
      expect(again.problems[0]).toContain('A project already exists');
      await expect(createProject(db, config, { source: 'local', path: repo })).rejects.toThrow(
        'A project already exists'
      );
    });

    test('a subdirectory path uses the Git root', async () => {
      const repo = await makeRepo('app', 'https://github.com/acme/app');
      const sub = path.join(repo, 'src', 'lib');
      await fs.mkdir(sub, { recursive: true });

      const result = await createProject(getDatabase(), config, { source: 'local', path: sub });
      expect(result.primaryWorkspacePath).toBe(repo);
      expect(getPrimaryWorkspacePath(getDatabase(), result.project.id)).toBe(repo);
    });

    test('refuses a missing path and a plain directory, and writes nothing', async () => {
      const db = getDatabase();
      const plain = path.join(tempRoot, 'plain');
      await fs.mkdir(plain);
      const missing = path.join(tempRoot, 'missing');
      const before = snapshotDb();

      const missingDetection = await detectProjectSource(db, { source: 'local', path: missing });
      expect(missingDetection.action).toBe('refuse');
      expect(missingDetection.problems[0]).toContain('does not exist');
      const plainDetection = await detectProjectSource(db, { source: 'local', path: plain });
      expect(plainDetection.problems[0]).toContain('not inside a Git or jj repository');

      await expect(createProject(db, config, { source: 'local', path: missing })).rejects.toThrow(
        'does not exist'
      );
      await expect(createProject(db, config, { source: 'local', path: plain })).rejects.toThrow(
        'not inside a Git'
      );
      expect(snapshotDb()).toEqual(before);
      expect(await fs.stat(missing).catch(() => null)).toBeNull();
    });
  });

  describe('git-url source', () => {
    test('clones into the default target and creates the project', async () => {
      const db = getDatabase();
      const defaultTarget = path.join(tempRoot, 'data', 'tim', 'projects', 'widget');

      const detection = await detectProjectSource(db, { source: 'git-url', url: bareRepo });
      expect(detection).toMatchObject({
        kind: 'repository',
        targetDirectory: defaultTarget,
        pathExists: false,
        // The usual owner/repo derivation, from the last two path segments.
        suggestedName: 'remotes/widget',
        action: 'create',
        problems: [],
      });
      // A filesystem path remote gives an ID from the path segments.
      expect(detection.repositoryId).toMatch(/__remotes__widget$/);

      const result = await createProject(db, config, { source: 'git-url', url: bareRepo });
      expect(result.primaryWorkspacePath).toBe(defaultTarget);
      expect(await fs.readFile(path.join(defaultTarget, 'README.md'), 'utf8')).toBe('hello\n');
      expect(result.project).toMatchObject({
        repository_id: detection.repositoryId,
        remote_url: bareRepo,
        origin: 'created',
        kind: 'repository',
        name: 'remotes/widget',
      });
      expect(getPrimaryWorkspacePath(db, result.project.id)).toBe(defaultTarget);
    });

    test('suggests a numeric suffix when the default target exists', async () => {
      const base = path.join(tempRoot, 'data', 'tim', 'projects', 'widget');
      await fs.mkdir(base, { recursive: true });
      await fs.mkdir(`${base}-2`);

      const detection = await detectProjectSource(getDatabase(), {
        source: 'git-url',
        url: bareRepo,
      });
      expect(detection.targetDirectory).toBe(`${base}-3`);
      expect(detection.problems).toEqual([]);
    });

    test('clones into a custom target', async () => {
      const target = path.join(tempRoot, 'checkouts', 'my-widget');
      const result = await createProject(getDatabase(), config, {
        source: 'git-url',
        url: bareRepo,
        directory: target,
      });
      expect(result.primaryWorkspacePath).toBe(target);
      expect(await fs.readFile(path.join(target, 'README.md'), 'utf8')).toBe('hello\n');
    });

    test('refuses a non-empty custom target before cloning', async () => {
      const db = getDatabase();
      const target = path.join(tempRoot, 'occupied');
      await fs.mkdir(target);
      await fs.writeFile(path.join(target, 'notes.txt'), 'x');
      const before = snapshotDb();

      await expect(
        createProject(db, config, { source: 'git-url', url: bareRepo, directory: target })
      ).rejects.toThrow('not an empty directory');
      expect(await listTree(target)).toEqual(['notes.txt']);
      expect(snapshotDb()).toEqual(before);
    });
  });

  describe('directory source', () => {
    test('existing directory gets a directory project with a path-free identity', async () => {
      const db = getDatabase();
      const notes = path.join(tempRoot, 'notes');
      await fs.mkdir(notes);

      const detection = await detectProjectSource(db, { source: 'directory', path: notes });
      expect(detection).toMatchObject({
        kind: 'directory',
        repositoryId: null,
        gitRoot: null,
        targetDirectory: notes,
        pathExists: true,
        insideGitRepository: false,
        suggestedName: 'notes',
        action: 'create',
      });

      const result = await createProject(db, config, { source: 'directory', path: notes });
      expect(result.project.kind).toBe('directory');
      expect(result.project.origin).toBe('created');
      expect(result.project.repository_id).toBe(`local__${result.project.uuid}`);
      expect(getPrimaryWorkspacePath(db, result.project.id)).toBe(notes);

      const again = await detectProjectSource(db, { source: 'directory', path: notes });
      expect(again.action).toBe('refuse');
      expect(again.existingProject?.id).toBe(result.project.id);
    });

    test('creates a missing directory only when asked', async () => {
      const db = getDatabase();
      const kb = path.join(tempRoot, 'kb', 'inner');
      const before = snapshotDb();

      await expect(createProject(db, config, { source: 'directory', path: kb })).rejects.toThrow(
        'does not exist'
      );
      expect(snapshotDb()).toEqual(before);
      expect(await fs.stat(kb).catch(() => null)).toBeNull();

      const detection = await detectProjectSource(db, {
        source: 'directory',
        path: kb,
        create: true,
      });
      expect(detection.action).toBe('create');
      expect(detection.pathExists).toBe(false);

      const result = await createProject(db, config, {
        source: 'directory',
        path: kb,
        create: true,
      });
      expect((await fs.stat(kb)).isDirectory()).toBe(true);
      expect(result.project.kind).toBe('directory');
      expect(getPrimaryWorkspacePath(db, result.project.id)).toBe(kb);
    });

    test('a path inside a repository creates the repository project', async () => {
      const db = getDatabase();
      const repo = await makeRepo('app', 'git@github.com:acme/app.git');
      const notes = path.join(repo, 'notes');
      await fs.mkdir(notes);

      const detection = await detectProjectSource(db, { source: 'directory', path: notes });
      expect(detection).toMatchObject({
        source: 'directory',
        kind: 'repository',
        insideGitRepository: true,
        gitRoot: repo,
        targetDirectory: repo,
        repositoryId: 'github.com__acme__app',
        action: 'create',
      });

      const result = await createProject(db, config, { source: 'directory', path: notes });
      expect(result.project.repository_id).toBe('github.com__acme__app');
      expect(getPrimaryWorkspacePath(db, result.project.id)).toBe(repo);
      expect(db.prepare('SELECT count(*) AS n FROM project').get()).toEqual({ n: 1 });
      expect(findWorkspacesByProjectId(db, result.project.id).map((w) => w.workspace_path)).toEqual(
        [repo]
      );
    });

    test('a path inside a repository adopts its discovered project', async () => {
      const db = getDatabase();
      const repo = await makeRepo('app', 'git@github.com:acme/app.git');
      const notes = path.join(repo, 'notes');
      await fs.mkdir(notes);
      const discovered = getOrCreateProject(db, 'github.com__acme__app', { origin: 'discovered' });

      const detection = await detectProjectSource(db, { source: 'directory', path: notes });
      expect(detection.action).toBe('adopt');
      expect(detection.existingProject?.id).toBe(discovered.id);

      const result = await createProject(db, config, { source: 'directory', path: notes });
      expect(result.action).toBe('adopt');
      expect(result.project.id).toBe(discovered.id);
      expect(result.project.origin).toBe('created');
      expect(db.prepare('SELECT count(*) AS n FROM project').get()).toEqual({ n: 1 });
    });
  });

  describe('existing projects', () => {
    test('adopts a discovered project and keeps its data', async () => {
      const db = getDatabase();
      const repo = await makeRepo('app', 'git@github.com:acme/app.git');
      const discovered = getOrCreateProject(db, 'github.com__acme__app', { origin: 'discovered' });
      addPermission(db, discovered.id, 'allow', 'Bash(ls:*)');
      setProjectSetting(db, discovered.id, 'color', '#ff0000');
      expect(discovered.name).toBeNull();

      const detection = await detectProjectSource(db, { source: 'local', path: repo });
      expect(detection.action).toBe('adopt');
      expect(detection.existingProject).toMatchObject({ id: discovered.id, origin: 'discovered' });

      const result = await createProject(db, config, { source: 'local', path: repo, name: 'App' });
      expect(result.action).toBe('adopt');
      expect(result.project).toMatchObject({
        id: discovered.id,
        uuid: discovered.uuid,
        origin: 'created',
        name: 'App',
      });
      expect(getPermissions(db, discovered.id).allow).toContain('Bash(ls:*)');
      expect(getProjectSetting(db, discovered.id, 'color')).toBe('#ff0000');
      expect(getPrimaryWorkspacePath(db, discovered.id)).toBe(repo);
    });

    test('promotes an existing standard workspace row to primary', async () => {
      const db = getDatabase();
      const repo = await makeRepo('app', 'git@github.com:acme/app.git');
      const discovered = getOrCreateProject(db, 'github.com__acme__app', { origin: 'discovered' });
      recordWorkspace(db, {
        projectId: discovered.id,
        workspacePath: repo,
        workspaceType: 'standard',
      });

      await createProject(db, config, { source: 'local', path: repo });
      const rows = findWorkspacesByProjectId(db, discovered.id);
      expect(rows).toHaveLength(1);
      expect(rows[0].workspace_type).toBe(1);
    });

    test('refuses a name in use (case-insensitive) without writing anything', async () => {
      const db = getDatabase();
      const notes = path.join(tempRoot, 'Notes');
      await fs.mkdir(notes);
      await createProject(db, config, { source: 'directory', path: notes });

      const repo = await makeRepo('app', 'git@github.com:acme/app.git');
      const before = snapshotDb();
      await expect(
        createProject(db, config, { source: 'local', path: repo, name: 'notes' })
      ).rejects.toThrow('"notes" is in use');

      const missing = path.join(tempRoot, 'other');
      await expect(
        createProject(db, config, {
          source: 'directory',
          path: missing,
          create: true,
          name: 'NOTES',
        })
      ).rejects.toThrow('is in use');
      const cloneTarget = path.join(tempRoot, 'clone');
      await expect(
        createProject(db, config, {
          source: 'git-url',
          url: bareRepo,
          directory: cloneTarget,
          name: 'Notes',
        })
      ).rejects.toThrow('is in use');
      expect(snapshotDb()).toEqual(before);
      expect(await fs.stat(missing).catch(() => null)).toBeNull();
      expect(await fs.stat(cloneTarget).catch(() => null)).toBeNull();

      // Without a name, the suggestion avoids the used name.
      const notes2 = path.join(tempRoot, 'sub', 'notes');
      await fs.mkdir(notes2, { recursive: true });
      const detection = await detectProjectSource(db, { source: 'directory', path: notes2 });
      expect(detection.suggestedName).toBe('notes 2');
    });
  });

  describe('conversion when a remote is added', () => {
    async function localProjectWithPlan(): Promise<{ repo: string; project: Project }> {
      const db = getDatabase();
      const repo = await makeRepo('tool');
      const project = await projectForDir(repo, 'created');
      db.transaction(() =>
        upsertPlanInTransaction(db, project.id, {
          uuid: crypto.randomUUID(),
          planId: 1,
          title: 'First plan',
        })
      )();
      setProjectSetting(db, project.id, 'color', '#00ff00');
      await $`git remote add origin git@github.com:acme/tool.git`.cwd(repo).quiet();
      return { repo, project };
    }

    test('converts the local__ project and keeps its data', async () => {
      const db = getDatabase();
      const { repo, project } = await localProjectWithPlan();

      const detection = await detectProjectSource(db, { source: 'local', path: repo });
      expect(detection).toMatchObject({
        action: 'convert',
        repositoryId: 'github.com__acme__tool',
        remoteUrl: 'git@github.com:acme/tool.git',
        suggestedName: 'tool',
        problems: [],
      });
      expect(detection.existingProject?.id).toBe(project.id);

      const result = await createProject(db, config, { source: 'local', path: repo });
      expect(result.action).toBe('convert');
      expect(result.project).toMatchObject({
        id: project.id,
        uuid: project.uuid,
        repository_id: 'github.com__acme__tool',
        remote_url: 'git@github.com:acme/tool.git',
        name: 'tool',
        origin: 'created',
      });
      expect(getPlansByProject(db, project.id).map((plan) => plan.title)).toEqual(['First plan']);
      expect(getProjectSetting(db, project.id, 'color')).toBe('#00ff00');
      expect(getPrimaryWorkspacePath(db, project.id)).toBe(repo);
      expect((await getRepositoryIdentity({ cwd: repo })).repositoryId).toBe(
        'github.com__acme__tool'
      );
    });

    test('refuses and names both projects when the remote project exists too', async () => {
      const db = getDatabase();
      const { repo, project } = await localProjectWithPlan();
      const remoteProject = getOrCreateProject(db, 'github.com__acme__tool', {
        origin: 'created',
        name: 'Remote Tool',
      });
      const before = snapshotDb();

      const detection = await detectProjectSource(db, { source: 'local', path: repo });
      expect(detection.action).toBe('refuse');
      expect(detection.existingProject?.id).toBe(project.id);
      expect(detection.conflictingProject?.id).toBe(remoteProject.id);

      const error = await createProject(db, config, { source: 'local', path: repo }).catch(
        (e: Error) => e
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('"tool"');
      expect((error as Error).message).toContain('"Remote Tool"');
      expect(snapshotDb()).toEqual(before);

      await expect(
        convertLocalProjectToRemote(db, config, project, {
          repositoryId: 'github.com__acme__tool',
          remoteUrl: 'git@github.com:acme/tool.git',
        })
      ).rejects.toThrow('already has that identity');
      expect(getProjectById(db, project.id)?.repository_id).toBe(project.repository_id);
    });
  });

  describe('writeCreatedProjectRecord', () => {
    const input = {
      remoteUrl: 'git@github.com:acme/app.git',
      kind: 'repository',
      name: 'App',
      description: ' The app ',
    } as const;

    function expectNoServerLocation(project: Project): void {
      expect(project.last_git_root).toBeNull();
      expect(findWorkspacesByProjectId(getDatabase(), project.id)).toEqual([]);
    }

    test('creates a project with a remote-based ID and no location', async () => {
      const project = await writeCreatedProjectRecord(getDatabase(), config, {
        ...input,
        repositoryId: 'github.com__acme__app',
      });
      expect(project).toMatchObject({
        repository_id: 'github.com__acme__app',
        remote_url: 'git@github.com:acme/app.git',
        origin: 'created',
        kind: 'repository',
        name: 'App',
        description: 'The app',
      });
      expectNoServerLocation(project);
    });

    test('gives a project without an ID the local__ ID of its own UUID', async () => {
      const project = await writeCreatedProjectRecord(getDatabase(), config, {
        repositoryId: null,
        remoteUrl: null,
        kind: 'directory',
        name: 'Notes',
      });
      expect(project).toMatchObject({
        repository_id: `local__${project.uuid}`,
        remote_url: null,
        origin: 'created',
        kind: 'directory',
        name: 'Notes',
      });
      expectNoServerLocation(project);
    });

    test('adopts a discovered project and keeps its description', async () => {
      const db = getDatabase();
      const discovered = getOrCreateProject(db, 'github.com__acme__app', { origin: 'discovered' });
      db.prepare("UPDATE project SET description = 'Old' WHERE id = ?").run(discovered.id);
      const project = await writeCreatedProjectRecord(db, config, {
        ...input,
        existingProjectId: discovered.id,
        repositoryId: discovered.repository_id,
        description: undefined,
      });
      expect(project).toMatchObject({
        id: discovered.id,
        uuid: discovered.uuid,
        origin: 'created',
        name: 'App',
        description: 'Old',
      });
      expectNoServerLocation(project);
    });
  });

  test('detection writes nothing', async () => {
    const db = getDatabase();
    const repo = await makeRepo('app', 'git@github.com:acme/app.git');
    const noRemote = await makeRepo('scratch');
    getOrCreateProject(db, 'github.com__acme__app', { origin: 'discovered' });
    const before = snapshotDb();
    const treeBefore = await listTree(tempRoot);

    await detectProjectSource(db, { source: 'local', path: repo });
    await detectProjectSource(db, { source: 'local', path: noRemote });
    await detectProjectSource(db, { source: 'git-url', url: bareRepo });
    await detectProjectSource(db, {
      source: 'directory',
      path: path.join(tempRoot, 'new-dir'),
      create: true,
    });

    expect(snapshotDb()).toEqual(before);
    expect(await listTree(tempRoot)).toEqual(treeBefore);
  });
});
