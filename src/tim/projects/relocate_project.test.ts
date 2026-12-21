import { $ } from 'bun';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { promptSelect } from '../../common/input.js';
import { log } from '../../logging.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { handleProjectRelocateCommand } from '../commands/project.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import {
  getOrCreateProject,
  getOrCreateProjectForIdentity,
  listProjects,
  type Project,
} from '../db/project.js';
import { getProjectSetting, setProjectSetting } from '../db/project_settings.js';
import { getPrimaryWorkspacePath, recordWorkspace } from '../db/workspace.js';
import { listProjectsWithMissingPrimaryWorkspace, relocateProject } from './relocate_project.js';
import type { TimConfig } from '../configSchema.js';

const config = { nodeId: 'test-node' } as TimConfig;

vi.mock('../../common/input.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../common/input.js')>();
  return { ...actual, promptSelect: vi.fn() };
});

vi.mock('../../logging.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logging.js')>();
  return { ...actual, log: vi.fn() };
});

function snapshot(): unknown[] {
  const db = getDatabase();
  return [
    db.prepare('SELECT * FROM project ORDER BY id').all(),
    db.prepare('SELECT * FROM workspace ORDER BY id').all(),
  ];
}

describe('relocateProject', () => {
  let tempRoot: string;
  let originalXdgConfigHome: string | undefined;
  let originalCwd: string;

  beforeEach(async () => {
    closeDatabaseForTesting();
    tempRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-relocate-')));
    originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(tempRoot, 'config');
    originalCwd = process.cwd();
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    vi.mocked(promptSelect).mockReset();
    vi.mocked(log).mockClear();
    closeDatabaseForTesting();
    if (originalXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    }
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  async function createProjectAt(dir: string, options: { git?: boolean; remote?: string } = {}) {
    await fs.mkdir(dir, { recursive: true });
    if (options.git || options.remote) {
      await $`git init -b main`.cwd(dir).quiet();
    }
    if (options.remote) {
      await $`git remote add origin ${options.remote}`.cwd(dir).quiet();
    }
    const identity = await getRepositoryIdentity({ cwd: dir });
    return getOrCreateProjectForIdentity(getDatabase(), identity, { origin: 'created' });
  }

  test('relocates a directory project after its directory moved', async () => {
    const oldDir = path.join(tempRoot, 'notes');
    const newDir = path.join(tempRoot, 'moved', 'notes');
    const project = await createProjectAt(oldDir);
    expect(project.kind).toBe('directory');
    await fs.mkdir(path.dirname(newDir), { recursive: true });
    await fs.rename(oldDir, newDir);

    // Before the remap, the new location does not find the project.
    expect((await getRepositoryIdentity({ cwd: newDir })).source).toBe('unregistered');

    const result = await relocateProject(getDatabase(), config, project, newDir);

    expect(result).toMatchObject({ oldPath: oldDir, newPath: newDir });
    expect(result.project).toMatchObject({
      id: project.id,
      uuid: project.uuid,
      repository_id: project.repository_id,
      name: project.name,
      last_git_root: newDir,
    });
    expect(getPrimaryWorkspacePath(getDatabase(), project.id)).toBe(newDir);
    expect((await getRepositoryIdentity({ cwd: newDir })).repositoryId).toBe(project.repository_id);
    await fs.mkdir(oldDir);
    expect((await getRepositoryIdentity({ cwd: oldDir })).source).toBe('unregistered');
    expect(listProjects(getDatabase())).toHaveLength(1);
  });

  test('relocates a repository project without a remote', async () => {
    const oldDir = path.join(tempRoot, 'repo');
    const newDir = path.join(tempRoot, 'repo-moved');
    const project = await createProjectAt(oldDir, { git: true });
    await fs.rename(oldDir, newDir);

    const result = await relocateProject(getDatabase(), config, project, path.join(newDir));
    expect(result.converted).toBe(false);
    expect(result.project.repository_id).toBe(project.repository_id);

    const identity = await getRepositoryIdentity({ cwd: newDir });
    expect(identity.source).toBe('local');
    expect(identity.repositoryId).toBe(project.repository_id);
    expect(listProjects(getDatabase())).toHaveLength(1);
  });

  describe('a repository without a remote that got a remote', () => {
    async function movedRepoWithRemote(): Promise<{ project: Project; newDir: string }> {
      const oldDir = path.join(tempRoot, 'tool');
      const newDir = path.join(tempRoot, 'tool-moved');
      const project = await createProjectAt(oldDir, { git: true });
      setProjectSetting(getDatabase(), project.id, 'color', '#123456');
      await fs.rename(oldDir, newDir);
      await $`git remote add origin git@github.com:acme/tool.git`.cwd(newDir).quiet();
      return { project, newDir };
    }

    test('relocate converts the project to the remote-based identity', async () => {
      const { project, newDir } = await movedRepoWithRemote();

      const result = await relocateProject(getDatabase(), config, project, newDir);

      expect(result.converted).toBe(true);
      expect(result.project).toMatchObject({
        id: project.id,
        uuid: project.uuid,
        name: project.name,
        repository_id: 'github.com__acme__tool',
        remote_url: 'git@github.com:acme/tool.git',
      });
      expect(getProjectSetting(getDatabase(), project.id, 'color')).toBe('#123456');
      expect(getPrimaryWorkspacePath(getDatabase(), project.id)).toBe(newDir);
      expect((await getRepositoryIdentity({ cwd: newDir })).repositoryId).toBe(
        'github.com__acme__tool'
      );
      expect(listProjects(getDatabase())).toHaveLength(1);
    });

    test('relocate refuses and names both projects when the remote project exists', async () => {
      const { project, newDir } = await movedRepoWithRemote();
      getOrCreateProject(getDatabase(), 'github.com__acme__tool', {
        origin: 'created',
        name: 'Remote Tool',
      });
      const before = snapshot();

      const error = await relocateProject(getDatabase(), config, project, newDir).catch(
        (e: Error) => e
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain(`"${project.name}"`);
      expect((error as Error).message).toContain('"Remote Tool"');
      expect(snapshot()).toEqual(before);
    });
  });

  test('relocates a remote project to another checkout of the same remote', async () => {
    const remote = 'https://github.com/acme/widgets.git';
    const project = await createProjectAt(path.join(tempRoot, 'a'), { remote });
    const otherCheckout = path.join(tempRoot, 'b');
    await fs.mkdir(path.join(otherCheckout, 'src'), { recursive: true });
    await $`git init -b main`.cwd(otherCheckout).quiet();
    await $`git remote add origin ${remote}`.cwd(otherCheckout).quiet();

    // A subdirectory resolves to the Git root.
    const result = await relocateProject(
      getDatabase(),
      config,
      project,
      path.join(otherCheckout, 'src')
    );
    expect(result.newPath).toBe(otherCheckout);
    expect(getPrimaryWorkspacePath(getDatabase(), project.id)).toBe(otherCheckout);
  });

  test('promotes an existing workspace row of the project at the new path', async () => {
    const oldDir = path.join(tempRoot, 'old');
    const newDir = path.join(tempRoot, 'new');
    const project = await createProjectAt(oldDir);
    await fs.mkdir(newDir);
    recordWorkspace(getDatabase(), { projectId: project.id, workspacePath: newDir });

    await relocateProject(getDatabase(), config, project, newDir);

    const rows = getDatabase()
      .prepare('SELECT workspace_path, workspace_type FROM workspace WHERE project_id = ?')
      .all(project.id);
    expect(rows).toEqual([{ workspace_path: newDir, workspace_type: 1 }]);
  });

  describe('refusals change nothing', () => {
    test('a path that does not exist', async () => {
      const project = await createProjectAt(path.join(tempRoot, 'notes'));
      const before = snapshot();
      await expect(
        relocateProject(getDatabase(), config, project, path.join(tempRoot, 'missing'))
      ).rejects.toThrow(/does not exist/);
      expect(snapshot()).toEqual(before);
    });

    test('a path that another project uses', async () => {
      const project = await createProjectAt(path.join(tempRoot, 'notes'));
      const otherDir = path.join(tempRoot, 'other');
      const other: Project = await createProjectAt(otherDir);
      const before = snapshot();
      await expect(relocateProject(getDatabase(), config, project, otherDir)).rejects.toThrow(
        new RegExp(`already a workspace of project ${other.name}`)
      );
      expect(snapshot()).toEqual(before);
    });

    test('a remote project and a repository with a different remote', async () => {
      const project = await createProjectAt(path.join(tempRoot, 'a'), {
        remote: 'https://github.com/acme/widgets.git',
      });
      const otherRepo = path.join(tempRoot, 'b');
      await fs.mkdir(otherRepo);
      await $`git init -b main`.cwd(otherRepo).quiet();
      await $`git remote add origin https://github.com/acme/gadgets.git`.cwd(otherRepo).quiet();
      const plainDir = path.join(tempRoot, 'plain');
      await fs.mkdir(plainDir);
      const before = snapshot();

      await expect(relocateProject(getDatabase(), config, project, otherRepo)).rejects.toThrow(
        /github.com__acme__gadgets, not github.com__acme__widgets/
      );
      await expect(relocateProject(getDatabase(), config, project, plainDir)).rejects.toThrow(
        /not inside a Git or jj repository/
      );
      expect(snapshot()).toEqual(before);
    });

    test('a directory project and a path inside a Git repository', async () => {
      const project = await createProjectAt(path.join(tempRoot, 'notes'));
      const repo = path.join(tempRoot, 'repo');
      await fs.mkdir(repo);
      await $`git init -b main`.cwd(repo).quiet();
      const before = snapshot();
      await expect(relocateProject(getDatabase(), config, project, repo)).rejects.toThrow(
        /cannot be inside a repository/
      );
      expect(snapshot()).toEqual(before);
    });
  });

  test('listProjectsWithMissingPrimaryWorkspace lists only projects with a missing directory', async () => {
    const goneA = await createProjectAt(path.join(tempRoot, 'gone-a'));
    const goneB = await createProjectAt(path.join(tempRoot, 'gone-b'), { git: true });
    await createProjectAt(path.join(tempRoot, 'still-here'));
    await fs.rm(path.join(tempRoot, 'gone-a'), { recursive: true });
    await fs.rm(path.join(tempRoot, 'gone-b'), { recursive: true });

    const missing = listProjectsWithMissingPrimaryWorkspace(getDatabase());
    expect(missing.map((entry) => entry.project.id)).toEqual([goneA.id, goneB.id]);
    expect(missing[0].primaryWorkspacePath).toBe(path.join(tempRoot, 'gone-a'));
  });

  describe('tim project relocate without a project argument', () => {
    test('offers the projects with a missing directory and relocates the chosen one', async () => {
      const goneA = await createProjectAt(path.join(tempRoot, 'gone-a'));
      await createProjectAt(path.join(tempRoot, 'gone-b'));
      await createProjectAt(path.join(tempRoot, 'still-here'));
      await fs.rm(path.join(tempRoot, 'gone-a'), { recursive: true });
      await fs.rm(path.join(tempRoot, 'gone-b'), { recursive: true });
      const newDir = path.join(tempRoot, 'new-home');
      await fs.mkdir(newDir);
      process.chdir(newDir);
      vi.mocked(promptSelect).mockResolvedValue(goneA.id);

      await handleProjectRelocateCommand(undefined, {});

      const choices = vi.mocked(promptSelect).mock.calls[0][0].choices;
      expect(choices).toHaveLength(2);
      expect(choices.map((choice) => choice.value)).toEqual([goneA.id, expect.any(Number)]);
      expect(getPrimaryWorkspacePath(getDatabase(), goneA.id)).toBe(newDir);
      expect(listProjects(getDatabase())).toHaveLength(3);
    });

    test('changes nothing when no project has a missing directory', async () => {
      await createProjectAt(path.join(tempRoot, 'still-here'));
      const newDir = path.join(tempRoot, 'new-home');
      await fs.mkdir(newDir);
      const before = snapshot();

      await handleProjectRelocateCommand(undefined, { path: newDir });

      expect(promptSelect).not.toHaveBeenCalled();
      expect(vi.mocked(log).mock.calls.flat().join('\n')).toContain('Nothing to do');
      expect(snapshot()).toEqual(before);
    });

    test('changes nothing when the directory already belongs to a project', async () => {
      const dir = path.join(tempRoot, 'notes');
      await createProjectAt(dir);
      await createProjectAt(path.join(tempRoot, 'gone'));
      await fs.rm(path.join(tempRoot, 'gone'), { recursive: true });
      const before = snapshot();

      await handleProjectRelocateCommand(undefined, { path: dir });

      expect(promptSelect).not.toHaveBeenCalled();
      expect(vi.mocked(log).mock.calls.flat().join('\n')).toContain('already belongs to project');
      expect(snapshot()).toEqual(before);
    });
  });

  test('tim project relocate accepts a project name and does not add a project', async () => {
    const oldDir = path.join(tempRoot, 'notes');
    const newDir = path.join(tempRoot, 'notes-2');
    const project = await createProjectAt(oldDir);
    await fs.rename(oldDir, newDir);

    await handleProjectRelocateCommand(project.name!, { path: newDir });

    expect(getPrimaryWorkspacePath(getDatabase(), project.id)).toBe(newDir);
    expect(listProjects(getDatabase())).toHaveLength(1);
  });
});
