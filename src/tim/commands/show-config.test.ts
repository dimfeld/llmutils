import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import yaml from 'yaml';
import { $ } from 'bun';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../logging.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../logging.js')>()),
  writeStdout: vi.fn(),
}));

vi.mock('../configLoader.js', () => ({
  loadEffectiveConfig: vi.fn(),
}));

import { writeStdout } from '../../logging.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { closeDatabaseForTesting } from '../db/database.js';
import { handleConfigPathCommand, handleShowConfigCommand } from './show-config.js';

describe('handleShowConfigCommand', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  test('prints the effective config as YAML', async () => {
    vi.mocked(loadEffectiveConfig).mockResolvedValue({
      githubUsername: 'global-user',
      paths: {
        tasks: '/repo/tasks',
      },
      postApplyCommands: [
        {
          title: 'Format',
          command: 'bun run format',
        },
      ],
      isUsingExternalStorage: true,
      externalRepositoryConfigDir: '/tmp/repo-config',
      resolvedConfigPath: '/repo/.tim/config/tim.yml',
      repositoryConfigName: 'repo',
      repositoryRemoteUrl: 'https://example.com/repo.git',
    } as any);

    const command = {
      parent: {
        opts: () => ({ config: '/tmp/config.yml' }),
      },
    };

    await handleShowConfigCommand({}, command);

    expect(loadEffectiveConfig).toHaveBeenCalledWith('/tmp/config.yml', {
      cwd: process.cwd(),
      quiet: true,
    });

    expect(writeStdout).toHaveBeenCalledTimes(1);
    const output = vi.mocked(writeStdout).mock.calls[0][0];
    expect(yaml.parse(output)).toEqual({
      githubUsername: 'global-user',
      paths: {
        tasks: '/repo/tasks',
      },
      postApplyCommands: [
        {
          title: 'Format',
          command: 'bun run format',
        },
      ],
      isUsingExternalStorage: true,
      externalRepositoryConfigDir: '/tmp/repo-config',
      resolvedConfigPath: '/repo/.tim/config/tim.yml',
      repositoryConfigName: 'repo',
      repositoryRemoteUrl: 'https://example.com/repo.git',
    });
  });
});

describe('handleConfigPathCommand', () => {
  let gitRoot: string;
  let fakeHomeDir: string;
  let originalXdgConfigHome: string | undefined;
  let originalCwd: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    closeDatabaseForTesting();
    originalCwd = process.cwd();
    gitRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'config-path-repo-')));
    fakeHomeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'config-path-home-'));
    originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(fakeHomeDir, '.config');
    await $`git init -q`.cwd(gitRoot).quiet();
    await $`git remote add origin https://github.com/example/config-path-test.git`
      .cwd(gitRoot)
      .quiet();
    process.chdir(gitRoot);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    closeDatabaseForTesting();
    if (originalXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    }
    await fs.rm(gitRoot, { recursive: true, force: true });
    await fs.rm(fakeHomeDir, { recursive: true, force: true });
  });

  const command = { parent: { opts: () => ({}) } };

  test('prints the repository config path when one exists', async () => {
    const configDir = path.join(gitRoot, '.tim', 'config');
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(path.join(configDir, 'tim.yml'), 'defaultExecutor: direct-call\n');

    await handleConfigPathCommand({}, command);

    expect(writeStdout).toHaveBeenCalledWith(`${path.join(configDir, 'tim.yml')}\n`);
  });

  test('prints the external storage config path when the repository has no config', async () => {
    await handleConfigPathCommand({}, command);

    expect(writeStdout).toHaveBeenCalledTimes(1);
    const output = vi.mocked(writeStdout).mock.calls[0][0] as string;
    const repositoriesDir = path.join(fakeHomeDir, '.config', 'tim', 'repositories');
    expect(output.startsWith(repositoriesDir)).toBe(true);
    expect(output.endsWith(`${path.join('.rmfilter', 'config', 'tim.yml')}\n`)).toBe(true);
  });

  test('prints the --config override path', async () => {
    const overridePath = path.join(gitRoot, 'custom.yml');
    await fs.writeFile(overridePath, 'defaultExecutor: direct-call\n');

    await handleConfigPathCommand({}, { parent: { opts: () => ({ config: overridePath }) } });

    expect(writeStdout).toHaveBeenCalledWith(`${overridePath}\n`);
  });
});
