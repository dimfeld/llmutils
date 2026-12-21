import { $ } from 'bun';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  deriveRepositoryName,
  fallbackRepositoryNameFromGitRoot,
  parseGitRemoteUrl,
} from '../../common/git_url_parser.js';
import type { Database } from 'bun:sqlite';
import { getDatabase } from '../db/database.js';
import { getOrCreateProject, getProject } from '../db/project.js';
import { recordWorkspace } from '../db/workspace.js';
import {
  getCurrentWorkspacePath,
  getRepositoryIdentity,
  getUserIdentity,
  provisionalRepositoryId,
} from './workspace_identifier.js';

function countRows(db: Database, table: 'project' | 'workspace'): number {
  return (db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;
}

describe('workspace_identifier', () => {
  let tempDir: string;
  const originalEnv: Partial<Record<string, string>> = {};

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-identifier-'));
    originalEnv.TIM_USER = process.env.TIM_USER;
    originalEnv.USER = process.env.USER;
    originalEnv.USERNAME = process.env.USERNAME;
    originalEnv.LOGNAME = process.env.LOGNAME;
    delete process.env.TIM_USER;
    delete process.env.USER;
    delete process.env.USERNAME;
    delete process.env.LOGNAME;
  });

  afterEach(async () => {
    if (originalEnv.TIM_USER === undefined) {
      delete process.env.TIM_USER;
    } else {
      process.env.TIM_USER = originalEnv.TIM_USER;
    }
    if (originalEnv.USER === undefined) {
      delete process.env.USER;
    } else {
      process.env.USER = originalEnv.USER;
    }
    if (originalEnv.USERNAME === undefined) {
      delete process.env.USERNAME;
    } else {
      process.env.USERNAME = originalEnv.USERNAME;
    }
    if (originalEnv.LOGNAME === undefined) {
      delete process.env.LOGNAME;
    } else {
      process.env.LOGNAME = originalEnv.LOGNAME;
    }
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('getCurrentWorkspacePath resolves symlinks and normalizes paths', async () => {
    const repoDir = path.join(tempDir, 'RepoSource');
    await fs.mkdir(repoDir, { recursive: true });
    await $`git init`.cwd(repoDir).quiet();

    const linkDir = path.join(tempDir, 'linked');
    await fs.symlink(repoDir, linkDir);

    const workspace = await getCurrentWorkspacePath({ cwd: linkDir });
    expect(workspace).toBe(realpathSync(repoDir));
  });

  test('getCurrentWorkspacePath returns git root when invoked from subdirectories', async () => {
    const repoDir = path.join(tempDir, 'CaseSensitiveRepo');
    await fs.mkdir(path.join(repoDir, 'nested', 'level'), { recursive: true });
    await $`git init`.cwd(repoDir).quiet();

    const workspace = await getCurrentWorkspacePath({ cwd: path.join(repoDir, 'nested', 'level') });
    expect(workspace).toBe(realpathSync(repoDir));
  });

  test('getRepositoryIdentity derives ID from remote url', async () => {
    const repoDir = path.join(tempDir, 'RemoteRepo');
    await fs.mkdir(repoDir, { recursive: true });
    await $`git init`.cwd(repoDir).quiet();

    const remote = 'git@github.com:Owner Space/Client Repo.git';
    await $`git remote add origin ${remote}`.cwd(repoDir).quiet();

    const identity = await getRepositoryIdentity({ cwd: repoDir });
    const workspacePath = realpathSync(repoDir);
    const parsed = parseGitRemoteUrl(remote);
    const fallback = fallbackRepositoryNameFromGitRoot(workspacePath);
    const expectedId = deriveRepositoryName(parsed, {
      fallbackName: fallback,
      uniqueSalt: workspacePath,
    });

    expect(identity.remoteUrl).toBe(remote);
    expect(identity.repositoryId).toBe(expectedId);
    expect(identity.gitRoot).toBe(workspacePath);
  });

  test('getRepositoryIdentity returns an unregistered identity for a repository without a remote', async () => {
    const repoDir = path.join(tempDir, 'NoRemoteRepo');
    await fs.mkdir(repoDir, { recursive: true });
    await $`git init`.cwd(repoDir).quiet();
    const db = getDatabase();
    const projectCountBefore = countRows(db, 'project');
    const workspaceCountBefore = countRows(db, 'workspace');

    const identity = await getRepositoryIdentity({ cwd: repoDir });
    const workspacePath = realpathSync(repoDir);

    expect(identity.source).toBe('unregistered');
    expect(identity.isGitRepository).toBe(true);
    expect(identity.remoteUrl).toBeNull();
    expect(identity.gitRoot).toBe(workspacePath);
    expect(identity.repositoryId).toBe(provisionalRepositoryId(workspacePath));
    expect(identity.repositoryId).not.toContain('NoRemoteRepo');
    expect(getProject(db, identity.repositoryId)).toBeNull();
    expect(countRows(db, 'project')).toBe(projectCountBefore);
    expect(countRows(db, 'workspace')).toBe(workspaceCountBefore);
  });

  test('getRepositoryIdentity returns an unregistered identity for a jj repository without a project', async () => {
    const repoDir = path.join(tempDir, 'JjOnlyRepo');
    await fs.mkdir(path.join(repoDir, '.jj'), { recursive: true });

    const identity = await getRepositoryIdentity({ cwd: repoDir });
    const workspacePath = realpathSync(repoDir);

    expect(identity.source).toBe('unregistered');
    expect(identity.isGitRepository).toBe(true);
    expect(identity.remoteUrl).toBeNull();
    expect(identity.gitRoot).toBe(workspacePath);
  });

  test('getRepositoryIdentity finds the local__ project of a repository without a remote by workspace path', async () => {
    const repoDir = path.join(tempDir, 'RegisteredRepo');
    await fs.mkdir(path.join(repoDir, 'nested'), { recursive: true });
    await $`git init`.cwd(repoDir).quiet();
    const db = getDatabase();
    const project = getOrCreateProject(db, 'local__registered-uuid', { origin: 'created' });
    recordWorkspace(db, {
      projectId: project.id,
      workspacePath: realpathSync(repoDir),
      workspaceType: 'standard',
    });

    const identity = await getRepositoryIdentity({ cwd: path.join(repoDir, 'nested') });

    expect(identity).toMatchObject({
      source: 'local',
      projectId: project.id,
      repositoryId: 'local__registered-uuid',
      gitRoot: realpathSync(repoDir),
      isGitRepository: true,
    });
  });

  test('getRepositoryIdentity uses the workspace row for a clone with a filesystem-path remote', async () => {
    const sourceDir = path.join(tempDir, 'SourceRepo');
    const cloneDir = path.join(tempDir, 'CloneRepo');
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.mkdir(cloneDir, { recursive: true });
    await $`git init`.cwd(sourceDir).quiet();
    await $`git init`.cwd(cloneDir).quiet();
    await $`git remote add origin ${sourceDir}`.cwd(cloneDir).quiet();
    const db = getDatabase();
    const project = getOrCreateProject(db, 'local__source-uuid', { origin: 'created' });
    recordWorkspace(db, { projectId: project.id, workspacePath: realpathSync(cloneDir) });

    const identity = await getRepositoryIdentity({ cwd: cloneDir });

    expect(identity.source).toBe('local');
    expect(identity.repositoryId).toBe('local__source-uuid');
  });

  test('getRepositoryIdentity does not match a project of another kind by workspace path', async () => {
    const repoDir = path.join(tempDir, 'RemoteOwnedRepo');
    await fs.mkdir(repoDir, { recursive: true });
    await $`git init`.cwd(repoDir).quiet();
    const db = getDatabase();
    const project = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' });
    recordWorkspace(db, { projectId: project.id, workspacePath: realpathSync(repoDir) });

    const identity = await getRepositoryIdentity({ cwd: repoDir });

    expect(identity.source).toBe('unregistered');
  });

  describe('plain directories', () => {
    function insertDirectoryProject(repositoryId: string, workspacePath: string): number {
      const db = getDatabase();
      const project = getOrCreateProject(db, repositoryId, {
        origin: 'created',
        kind: 'directory',
      });
      recordWorkspace(db, { projectId: project.id, workspacePath, workspaceType: 'primary' });
      return project.id;
    }

    test('finds the directory project at cwd and from a subdirectory', async () => {
      const notesDir = realpathSync(tempDir);
      await fs.mkdir(path.join(notesDir, 'sub', 'deeper'), { recursive: true });
      const projectId = insertDirectoryProject('local__notes', notesDir);

      for (const cwd of [notesDir, path.join(notesDir, 'sub', 'deeper')]) {
        const identity = await getRepositoryIdentity({ cwd });
        expect(identity).toMatchObject({
          source: 'local',
          projectId,
          repositoryId: 'local__notes',
          gitRoot: notesDir,
          isGitRepository: false,
          remoteUrl: null,
        });
      }
    });

    test('picks the deepest of nested directory projects', async () => {
      const outerDir = realpathSync(tempDir);
      const innerDir = path.join(outerDir, 'inner');
      await fs.mkdir(path.join(innerDir, 'leaf'), { recursive: true });
      insertDirectoryProject('local__outer', outerDir);
      const innerId = insertDirectoryProject('local__inner', innerDir);

      const identity = await getRepositoryIdentity({ cwd: path.join(innerDir, 'leaf') });
      expect(identity.source).toBe('local');
      expect(identity.repositoryId).toBe('local__inner');
      expect(identity.source === 'local' ? identity.projectId : null).toBe(innerId);

      const outerIdentity = await getRepositoryIdentity({ cwd: outerDir });
      expect(outerIdentity.repositoryId).toBe('local__outer');
    });

    test('a directory inside a Git repository uses the repository identity', async () => {
      const repoDir = path.join(realpathSync(tempDir), 'repo');
      const notesDir = path.join(repoDir, 'notes');
      await fs.mkdir(notesDir, { recursive: true });
      await $`git init`.cwd(repoDir).quiet();
      await $`git remote add origin https://github.com/owner/repo.git`.cwd(repoDir).quiet();
      insertDirectoryProject('local__notes-in-repo', notesDir);

      const identity = await getRepositoryIdentity({ cwd: notesDir });
      expect(identity.source).toBe('remote');
      expect(identity.repositoryId).toBe('github.com__owner__repo');
      expect(identity.gitRoot).toBe(repoDir);
    });

    test('an unrelated directory is unregistered and writes nothing', async () => {
      const unrelatedDir = path.join(realpathSync(tempDir), 'Downloads');
      await fs.mkdir(unrelatedDir);
      const db = getDatabase();
      const projectsBefore = db.prepare('SELECT * FROM project ORDER BY id').all();
      const workspacesBefore = db.prepare('SELECT * FROM workspace ORDER BY id').all();

      const identity = await getRepositoryIdentity({ cwd: unrelatedDir });

      expect(identity.source).toBe('unregistered');
      expect(identity.isGitRepository).toBe(false);
      expect(identity.gitRoot).toBe(unrelatedDir);
      expect(identity.repositoryId).not.toContain('Downloads');
      expect(getProject(db, identity.repositoryId)).toBeNull();
      expect(db.prepare('SELECT * FROM project ORDER BY id').all()).toEqual(projectsBefore);
      expect(db.prepare('SELECT * FROM workspace ORDER BY id').all()).toEqual(workspacesBefore);
    });
  });

  test('getUserIdentity prefers TIM_USER over other environment variables', () => {
    process.env.USER = 'bob';
    process.env.USERNAME = 'charlie';
    process.env.TIM_USER = ' alice ';

    expect(getUserIdentity()).toBe('alice');
  });

  test('getUserIdentity falls back through USERNAME and LOGNAME', () => {
    process.env.USER = '';
    process.env.USERNAME = 'dora';

    expect(getUserIdentity()).toBe('dora');

    delete process.env.USERNAME;
    process.env.LOGNAME = 'eve';
    expect(getUserIdentity()).toBe('eve');
  });

  test('getUserIdentity returns null when no identifiers available', () => {
    expect(getUserIdentity()).toBeNull();
  });
});
