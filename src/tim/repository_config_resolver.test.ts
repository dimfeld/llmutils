import { $ } from 'bun';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  deriveRepositoryName,
  fallbackRepositoryNameFromGitRoot,
  parseGitRemoteUrl,
} from '../common/git_url_parser.js';
import { RepositoryConfigResolver } from './repository_config_resolver.ts';
import {
  describeRemoteForLogging,
  readRepositoryStorageMetadata,
} from './external_storage_utils.js';
import { closeDatabaseForTesting, getDatabase } from './db/database.js';
import { getOrCreateProject, getProject, listProjects } from './db/project.js';
import { clearConfigCache, loadEffectiveConfig } from './configLoader.js';

vi.mock('../common/git.js', () => ({
  getGitRoot: vi.fn(),
}));

import { getGitRoot } from '../common/git.js';

describe('RepositoryConfigResolver', () => {
  let gitRoot: string;
  let fakeHomeDir: string;
  let originalXdgConfigHome: string | undefined;

  beforeEach(async () => {
    closeDatabaseForTesting();
    gitRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'repo-config-resolver-'));
    fakeHomeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'resolver-home-'));
    originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(fakeHomeDir, '.config');
    vi.mocked(getGitRoot).mockResolvedValue(gitRoot);
  });

  afterEach(async () => {
    closeDatabaseForTesting();
    if (originalXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    }
    clearConfigCache();
    vi.clearAllMocks();
    await fs.rm(gitRoot, { recursive: true, force: true });
    await fs.rm(fakeHomeDir, { recursive: true, force: true });
  });

  test('returns .tim config path when repository config exists', async () => {
    const legacyConfigDir = path.join(gitRoot, '.rmfilter', 'config');
    const newConfigDir = path.join(gitRoot, '.tim', 'config');
    await fs.mkdir(legacyConfigDir, { recursive: true });
    await fs.mkdir(newConfigDir, { recursive: true });
    const legacyConfigPath = path.join(legacyConfigDir, 'tim.yml');
    const newConfigPath = path.join(newConfigDir, 'tim.yml');
    await fs.writeFile(legacyConfigPath, 'defaultExecutor: copy-only');
    await fs.writeFile(newConfigPath, 'defaultExecutor: direct-call');

    const resolver = await RepositoryConfigResolver.create();
    const resolution = await resolver.resolve();

    expect(resolution.usingExternalStorage).toBe(false);
    expect(resolution.configPath).toBe(newConfigPath);
    expect(resolution.gitRoot).toBe(gitRoot);
  });

  test('falls back to .rmfilter config path for legacy repositories', async () => {
    const localConfigDir = path.join(gitRoot, '.rmfilter', 'config');
    await fs.mkdir(localConfigDir, { recursive: true });
    const localConfigPath = path.join(localConfigDir, 'tim.yml');
    await fs.writeFile(localConfigPath, 'defaultExecutor: direct-call');

    const resolver = await RepositoryConfigResolver.create();
    const resolution = await resolver.resolve();

    expect(resolution.usingExternalStorage).toBe(false);
    expect(resolution.configPath).toBe(localConfigPath);
    expect(resolution.gitRoot).toBe(gitRoot);
  });

  test('falls back to external configuration directory when local config is missing', async () => {
    const resolver = await RepositoryConfigResolver.create();
    const resolution = await resolver.resolve();

    const repositoryName = fallbackRepositoryNameFromGitRoot(gitRoot);
    const expectedRepositoryDir = path.join(
      fakeHomeDir,
      '.config',
      'tim',
      'repositories',
      repositoryName
    );
    const expectedConfigDir = path.join(expectedRepositoryDir, '.rmfilter', 'config');

    expect(resolution.usingExternalStorage).toBe(true);
    expect(resolution.repositoryConfigDir).toBe(expectedRepositoryDir);
    expect(resolution.externalConfigPath).toBe(path.join(expectedConfigDir, 'tim.yml'));
    expect(resolution.externalTasksDir).toBe(path.join(expectedRepositoryDir, 'tasks'));

    const configDirStats = await fs.stat(expectedConfigDir);
    expect(configDirStats.isDirectory()).toBe(true);
    const tasksDirStats = await fs.stat(path.join(expectedRepositoryDir, 'tasks'));
    expect(tasksDirStats.isDirectory()).toBe(true);

    // Resolving config only reads; it must not create a project row.
    expect(listProjects(getDatabase())).toEqual([]);
  });

  test('loadEffectiveConfig with no project resolves external storage without creating a project', async () => {
    const config = await loadEffectiveConfig(undefined, { cwd: gitRoot });

    const repositoryName = fallbackRepositoryNameFromGitRoot(gitRoot);
    const expectedRepositoryDir = path.join(
      fakeHomeDir,
      '.config',
      'tim',
      'repositories',
      repositoryName
    );
    expect(config.isUsingExternalStorage).toBe(true);
    expect(config.externalRepositoryConfigDir).toBe(expectedRepositoryDir);
    expect(listProjects(getDatabase())).toEqual([]);
  });

  test('refreshes the stored git root of an existing project', async () => {
    const repositoryName = fallbackRepositoryNameFromGitRoot(gitRoot);
    const db = getDatabase();
    const existing = getOrCreateProject(db, repositoryName, {
      origin: 'created',
      lastGitRoot: '/old/path/to/repo',
    });

    const resolver = await RepositoryConfigResolver.create();
    const resolution = await resolver.resolve();

    const projects = listProjects(db);
    expect(projects).toHaveLength(1);
    const refreshed = getProject(db, repositoryName);
    expect(refreshed?.id).toBe(existing.id);
    expect(refreshed?.last_git_root).toBe(gitRoot);
    expect(refreshed?.external_config_path).toBe(resolution.externalConfigPath);
    expect(refreshed?.external_tasks_dir).toBe(resolution.externalTasksDir);
  });

  test('derives repository metadata from remote origin when available', async () => {
    await $`git init`.cwd(gitRoot).quiet();
    const remote = 'example.com:Owner Space/Client Repo.git';
    await $`git remote add origin ${remote}`.cwd(gitRoot).quiet();

    const resolver = await RepositoryConfigResolver.create();
    const resolution = await resolver.resolve();

    const parsedRemote = parseGitRemoteUrl(remote);
    const fallbackName = fallbackRepositoryNameFromGitRoot(gitRoot);
    const expectedRepositoryName = deriveRepositoryName(parsedRemote, {
      fallbackName,
      uniqueSalt: gitRoot,
    });

    const expectedRepositoryDir = path.join(
      fakeHomeDir,
      '.config',
      'tim',
      'repositories',
      expectedRepositoryName
    );

    expect(resolution.remoteUrl).toBe(remote);
    expect(resolution.repositoryName).toBe(expectedRepositoryName);
    expect(resolution.repositoryConfigDir).toBe(expectedRepositoryDir);

    const configDirStats = await fs.stat(path.join(expectedRepositoryDir, '.rmfilter', 'config'));
    expect(configDirStats.isDirectory()).toBe(true);
    const tasksDirStats = await fs.stat(path.join(expectedRepositoryDir, 'tasks'));
    expect(tasksDirStats.isDirectory()).toBe(true);
    expect(listProjects(getDatabase())).toEqual([]);

    // With an existing project, the resolver refreshes its metadata.
    getOrCreateProject(getDatabase(), expectedRepositoryName, { origin: 'discovered' });
    await resolver.resolve();

    const metadata = await readRepositoryStorageMetadata(expectedRepositoryDir);
    expect(metadata?.repositoryName).toBe(expectedRepositoryName);
    expect(metadata?.remoteLabel).toBe(describeRemoteForLogging(remote));
    expect(metadata?.externalConfigPath).toBe(
      path.join(expectedRepositoryDir, '.rmfilter', 'config', 'tim.yml')
    );
    expect(metadata?.externalTasksDir).toBe(path.join(expectedRepositoryDir, 'tasks'));
  });

  test('does not update project metadata when resolved values are unchanged', async () => {
    getOrCreateProject(getDatabase(), fallbackRepositoryNameFromGitRoot(gitRoot), {
      origin: 'discovered',
    });
    const resolver = await RepositoryConfigResolver.create();
    const firstResolution = await resolver.resolve();
    const repositoryConfigDir = firstResolution.repositoryConfigDir;
    if (!repositoryConfigDir) {
      throw new Error('Expected repositoryConfigDir for external storage resolution');
    }

    const firstMetadata = await readRepositoryStorageMetadata(repositoryConfigDir);
    expect(firstMetadata).not.toBeNull();

    await Bun.sleep(20);
    const secondResolution = await resolver.resolve();
    expect(secondResolution.repositoryConfigDir).toBe(repositoryConfigDir);

    const secondMetadata = await readRepositoryStorageMetadata(repositoryConfigDir);
    expect(secondMetadata).not.toBeNull();
    expect(secondMetadata?.updatedAt).toBe(firstMetadata?.updatedAt);
  });

  test('sanitizes credentials and query fragments when constructing repository directories', async () => {
    await $`git init`.cwd(gitRoot).quiet();
    const remote =
      'https://user:super-secret-token@github.example.com/Owner/Repo.git?token=abc#frag';
    await $`git remote add origin ${remote}`.cwd(gitRoot).quiet();
    getOrCreateProject(getDatabase(), 'github.example.com__Owner__Repo', { origin: 'discovered' });

    const resolver = await RepositoryConfigResolver.create();
    const resolution = await resolver.resolve();

    expect(resolution.repositoryName).toBe('github.example.com__Owner__Repo');
    expect(resolution.repositoryConfigDir).toContain('github.example.com__Owner__Repo');
    expect(resolution.repositoryName?.includes('token')).toBe(false);
    expect(resolution.repositoryName?.includes('super-secret-token')).toBe(false);

    const metadata = await readRepositoryStorageMetadata(
      path.join(fakeHomeDir, '.config', 'tim', 'repositories', 'github.example.com__Owner__Repo')
    );
    expect(metadata?.remoteLabel).toBe(describeRemoteForLogging(remote));
  });
});
