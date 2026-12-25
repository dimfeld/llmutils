import { $ } from 'bun';
import { test, describe, expect, afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  findConfigPath,
  findGlobalConfigPath,
  loadConfig,
  findLocalConfigPath,
  loadEffectiveConfig,
  clearConfigCache,
  mergeInboxConfig,
} from './configLoader.ts';
import { DEFAULT_EXECUTOR } from './constants.js';
import {
  deriveRepositoryName,
  fallbackRepositoryNameFromGitRoot,
  parseGitRemoteUrl,
} from '../common/git_url_parser.js';
import { getGitRoot } from '../common/git.js';
import { provisionalRepositoryId } from './assignments/workspace_identifier.js';

// Since js-yaml isn't working in tests, we'll use yaml
import yaml from 'yaml';

// Test state
let tempDir: string;
let fakeHomeDir: string;
let originalXdgConfigHome: string | undefined;

// Helper function to create a temporary directory structure for testing
async function createTempTestDir() {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'configLoader-test-'));
  return tempDir;
}

// Helper function to create test files
async function createTestFile(filePath: string, content: string) {
  await fs.writeFile(filePath, content, 'utf-8');
}

// Mock js-yaml to use yaml package
vi.mock('js-yaml', () => ({
  load: (content: string) => yaml.parse(content),
}));

// Mock logging
vi.mock('../logging.js', () => ({
  debugLog: vi.fn(),
  error: vi.fn(),
  log: vi.fn(),
  warn: vi.fn(),
}));

vi.mock(import('node:os'), async (importOriginal) => {
  const realOs = await importOriginal();
  return {
    ...realOs,
    homedir: vi.fn(() => {
      throw new Error('mock not installed');
    }),
  };
});

// Mock git functions
vi.mock(import('../common/git.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  getGitRoot: vi.fn(() => Promise.reject('mock not installed')),
}));

import { debugLog, error, log, warn } from '../logging.js';

// Cast the imported functions to mocks
const mockDebugLog = vi.mocked(debugLog);
const mockError = vi.mocked(error);
const logSpy = vi.mocked(log);
const mockWarn = vi.mocked(warn);

beforeEach(async () => {
  // Clear previous mock calls
  mockDebugLog.mockClear();
  mockError.mockClear();
  logSpy.mockClear();
  mockWarn.mockClear();

  // Create temporary directory for test files
  tempDir = await createTempTestDir();
  vi.mocked(getGitRoot).mockResolvedValue(tempDir);
});

afterEach(async () => {
  vi.resetAllMocks();
  // Clean up temporary directory
  if (tempDir) {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

describe('mergeInboxConfig', () => {
  test('overrides enabled and concatenates normalized, deduplicated usernames', () => {
    const merged = mergeInboxConfig(
      {
        prs: {
          enabled: true,
          ignoreUsers: ['GlobalUser', 'global-bot[bot]'],
        },
      },
      {
        prs: {
          enabled: false,
          ignoreUsers: ['globaluser', 'LocalUser', 'GLOBAL-BOT[BOT]'],
        },
      }
    );

    expect(merged).toEqual({
      prs: {
        enabled: false,
        ignoreUsers: ['GlobalUser', 'global-bot[bot]', 'LocalUser'],
      },
    });
  });

  test('deduplicates usernames within a single configured layer', () => {
    expect(
      mergeInboxConfig(
        {
          prs: {
            ignoreUsers: ['SingleLayerUser', 'singlelayeruser', 'AnotherUser'],
          },
        },
        undefined
      )
    ).toEqual({
      prs: {
        ignoreUsers: ['SingleLayerUser', 'AnotherUser'],
      },
    });

    expect(
      mergeInboxConfig(undefined, {
        prs: {
          ignoreUsers: ['RepoOnly', 'repoonly'],
        },
      })
    ).toEqual({
      prs: {
        ignoreUsers: ['RepoOnly'],
      },
    });
  });

  test('preserves values from one layer and does not materialize absent keys', () => {
    expect(mergeInboxConfig(undefined, undefined)).toBeUndefined();
    expect(mergeInboxConfig({}, {})).toEqual({});
    expect(mergeInboxConfig({ prs: { enabled: true } }, { prs: {} })).toEqual({
      prs: { enabled: true },
    });
    expect(mergeInboxConfig(undefined, { prs: { ignoreUsers: ['repo-only'] } })).toEqual({
      prs: { ignoreUsers: ['repo-only'] },
    });
  });
});

describe('configLoader', () => {
  let testDir: string;
  let configDir: string;

  beforeEach(async () => {
    // Clear the config cache before each test
    clearConfigCache();

    // Create a unique temporary directory for each test
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-config-test-'));
    configDir = path.join(testDir, '.tim', 'config');

    fakeHomeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-home-'));
    originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(fakeHomeDir, '.config');

    // Set the mock variables
    vi.mocked(os.homedir).mockReturnValue(fakeHomeDir);
    vi.mocked(getGitRoot).mockResolvedValue(testDir);

    // Create test directories
    await fs.mkdir(configDir, { recursive: true });
  });

  afterEach(async () => {
    vi.resetAllMocks();
    // Cleanup test directory
    await fs.rm(testDir, { recursive: true, force: true });
    if (fakeHomeDir) {
      await fs.rm(fakeHomeDir, { recursive: true, force: true });
    }
    if (originalXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    }
    // Clear the config cache again
    clearConfigCache();
  });

  test('warns and ignores unknown configuration keys', async () => {
    const configPath = path.join(configDir, 'tim.yml');
    await createTestFile(
      configPath,
      `artifactRetentionDays: 14
unknownTopLevel: true
reviewGuide:
  unknownNested: ignored
  executor: codex-cli
`
    );

    const config = await loadConfig(configPath);

    expect(config.artifactRetentionDays).toBe(14);
    expect(config.reviewGuide?.executor).toBe('codex-cli');
    expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining('reviewGuide.unknownNested'));
  });

  test('findConfigPath returns default path when it exists', async () => {
    const defaultConfigPath = path.join(configDir, 'tim.yml');
    await fs.writeFile(defaultConfigPath, 'postApplyCommands: []');

    const result = await findConfigPath();
    expect(result).toBe(defaultConfigPath);
  });

  test('findGlobalConfigPath uses XDG_CONFIG_HOME-derived config root', async () => {
    const originalLoadGlobal = process.env.TIM_LOAD_GLOBAL_CONFIG;
    delete process.env.TIM_LOAD_GLOBAL_CONFIG;

    try {
      const globalConfigPath = path.join(fakeHomeDir, '.config', 'tim', 'config.yml');
      await fs.mkdir(path.dirname(globalConfigPath), { recursive: true });
      await fs.writeFile(
        globalConfigPath,
        yaml.stringify({ defaultExecutor: 'copy-only' }),
        'utf-8'
      );

      const result = await findGlobalConfigPath();
      expect(result).toBe(globalConfigPath);
    } finally {
      if (originalLoadGlobal === undefined) {
        delete process.env.TIM_LOAD_GLOBAL_CONFIG;
      } else {
        process.env.TIM_LOAD_GLOBAL_CONFIG = originalLoadGlobal;
      }
    }
  });

  test('loadEffectiveConfig returns default config using external storage when repository lacks config', async () => {
    await fs.rm(path.join(configDir, 'tim.yml'), { force: true });

    const repositoryName = provisionalRepositoryId(await fs.realpath(testDir));
    const expectedRepositoryDir = path.join(
      fakeHomeDir,
      '.config',
      'tim',
      'repositories',
      repositoryName
    );

    const config = await loadEffectiveConfig();

    expect(config.isUsingExternalStorage).toBe(true);
    expect(config.externalRepositoryConfigDir).toBe(expectedRepositoryDir);
    const loggedMessage = logSpy.mock.calls.at(-1)?.[0];
    expect(typeof loggedMessage).toBe('string');
    const messageText = loggedMessage as string;
    expect(messageText).toBe(`Using external tim storage at ${expectedRepositoryDir}`);
  });

  test('loadEffectiveConfig applies artifact retention default after merging', async () => {
    await fs.writeFile(path.join(configDir, 'tim.yml'), 'postApplyCommands: []');

    const config = await loadEffectiveConfig();

    expect(config.artifactRetentionDays).toBe(30);
  });

  test('loadEffectiveConfig preserves configured artifact retention days', async () => {
    await fs.writeFile(path.join(configDir, 'tim.yml'), 'artifactRetentionDays: 9');

    const config = await loadEffectiveConfig();

    expect(config.artifactRetentionDays).toBe(9);
  });

  test('loadEffectiveConfig merges the local correct settings into the main settings', async () => {
    await fs.writeFile(
      path.join(configDir, 'tim.yml'),
      yaml.stringify({ correct: { authors: ['alice'], model: 'opus' } })
    );
    await fs.writeFile(
      path.join(configDir, 'tim.local.yml'),
      yaml.stringify({ correct: { model: 'sonnet' } })
    );

    const config = await loadEffectiveConfig();

    expect(config.correct).toEqual({ authors: ['alice'], model: 'sonnet' });
  });

  test('loadEffectiveConfig merges the local headless settings into the main settings', async () => {
    await fs.writeFile(
      path.join(configDir, 'tim.yml'),
      yaml.stringify({
        headless: { listenAddress: '0.0.0.0', sessionRetention: { maxInactiveSessions: 5 } },
      })
    );
    await fs.writeFile(
      path.join(configDir, 'tim.local.yml'),
      yaml.stringify({
        headless: { token: 'local-token', sessionRetention: { maxInactiveBytes: 10 } },
      })
    );

    const config = await loadEffectiveConfig();

    expect(config.headless).toEqual({
      listenAddress: '0.0.0.0',
      token: 'local-token',
      sessionRetention: { maxInactiveSessions: 5, maxInactiveBytes: 10 },
    });
  });

  test('loadEffectiveConfig captures repository metadata from remote when using external storage', async () => {
    await fs.rm(path.join(configDir, 'tim.yml'), { force: true });

    await $`git init`.cwd(testDir).quiet();
    const remote = 'example.com:Owner Space/Client Repo.git';
    await $`git remote add origin ${remote}`.cwd(testDir).quiet();

    const config = await loadEffectiveConfig();

    const parsedRemote = parseGitRemoteUrl(remote);
    const fallbackName = fallbackRepositoryNameFromGitRoot(testDir);
    const expectedName = deriveRepositoryName(parsedRemote, {
      fallbackName,
      uniqueSalt: testDir,
    });

    const expectedRepositoryDir = path.join(
      fakeHomeDir,
      '.config',
      'tim',
      'repositories',
      expectedName
    );

    expect(config.repositoryRemoteUrl).toBe(remote);
    expect(config.repositoryConfigName).toBe(expectedName);
    expect(config.externalRepositoryConfigDir).toBe(expectedRepositoryDir);
    expect(config.resolvedConfigPath).toBe(
      path.join(expectedRepositoryDir, '.rmfilter', 'config', 'tim.yml')
    );

    const loggedMessage = logSpy.mock.calls.at(-1)?.[0];
    expect(typeof loggedMessage).toBe('string');
    const messageText = loggedMessage as string;
    expect(messageText).toBe(`Using external tim storage at ${expectedRepositoryDir}`);
  });

  test('loadEffectiveConfig redacts credentials and tokens from remote logging output', async () => {
    await fs.rm(path.join(configDir, 'tim.yml'), { force: true });

    await $`git init`.cwd(testDir).quiet();
    const remote = 'https://user:super-secret-token@github.com/Owner/Repo.git?token=abc#frag';
    await $`git remote add origin ${remote}`.cwd(testDir).quiet();

    await loadEffectiveConfig();

    const loggedMessage = logSpy.mock.calls.at(-1)?.[0];
    expect(typeof loggedMessage).toBe('string');
    const messageText = loggedMessage as string;

    // The simplified message doesn't include remote URL, so no credentials to leak
    expect(messageText).not.toMatch(/super-secret-token/);
    expect(messageText).not.toMatch(/token=abc/);
    expect(messageText).not.toMatch(/x-oauth-basic/);
  });

  test.each([
    ['hobby', undefined, 'hobby'],
    ['hobby', 'production', 'production'],
    ['production', 'hobby', 'hobby'],
  ])(
    'merges quality %s with local quality %s',
    async (
      main: string | undefined,
      local: string | undefined,
      expected: string | undefined
    ): Promise<void> => {
      await fs.writeFile(path.join(configDir, 'tim.yml'), yaml.stringify({ quality: main }));
      await fs.writeFile(
        path.join(configDir, 'tim.local.yml'),
        yaml.stringify({ quality: local, terminalInput: false })
      );
      expect((await loadEffectiveConfig()).quality).toBe(expected);
    }
  );

  test('loadEffectiveConfig applies tags allowlist overrides from local config', async () => {
    const mainConfigPath = path.join(configDir, 'tim.yml');
    const mainConfig = yaml.stringify({
      tags: { allowed: ['frontend', 'backend'] },
    });
    await fs.writeFile(mainConfigPath, mainConfig, 'utf-8');

    const localConfigPath = path.join(configDir, 'tim.local.yml');
    const localConfig = yaml.stringify({
      tags: { allowed: ['urgent'] },
    });
    await fs.writeFile(localConfigPath, localConfig, 'utf-8');

    const config = await loadEffectiveConfig();
    expect(config.tags?.allowed).toEqual(['urgent']);
  });

  test('loadEffectiveConfig loads standalone repository tim.local.yml before external storage fallback', async () => {
    const mainConfigPath = path.join(configDir, 'tim.yml');
    const localConfigPath = path.join(configDir, 'tim.local.yml');

    await fs.rm(mainConfigPath, { force: true });
    await fs.writeFile(
      localConfigPath,
      yaml.stringify({
        branchPrefix: 'di/',
      }),
      'utf-8'
    );

    const config = await loadEffectiveConfig();

    expect(config.branchPrefix).toBe('di/');
    expect(config.isUsingExternalStorage).toBe(false);
    expect(config.resolvedConfigPath).toBe(localConfigPath);
    expect(logSpy).not.toHaveBeenCalledWith(
      expect.stringMatching(/^Using external tim storage at /)
    );
  });

  test('findConfigPath falls back to external repository config path when default config does not exist', async () => {
    await fs.rm(path.join(configDir, 'tim.yml'), { force: true });

    const repositoryName = provisionalRepositoryId(await fs.realpath(testDir));
    const expectedConfigPath = path.join(
      fakeHomeDir,
      '.config',
      'tim',
      'repositories',
      repositoryName,
      '.rmfilter',
      'config',
      'tim.yml'
    );
    const result = await findConfigPath();

    expect(result).toBe(expectedConfigPath);
    const configDirStats = await fs.stat(path.dirname(expectedConfigPath));
    expect(configDirStats.isDirectory()).toBe(true);
  });

  test('findConfigPath returns override path when provided', async () => {
    const overridePath = path.join(testDir, 'override-config.yml');
    await fs.writeFile(overridePath, 'postApplyCommands: []');

    const result = await findConfigPath(overridePath);
    expect(result).toBe(path.resolve(overridePath));
  });

  test('loadConfig returns default config when configPath is null', async () => {
    const config = await loadConfig(null);

    expect(config).toHaveProperty('postApplyCommands');
    expect(config.postApplyCommands).toEqual([]);
    expect(config).toHaveProperty('defaultExecutor', DEFAULT_EXECUTOR); // Our new default
  });

  test('loadConfig logs and throws on YAML parse errors', async () => {
    const configPath = path.join(configDir, 'tim.yml');
    await fs.writeFile(
      configPath,
      'lifecycle:\n  commands:\n    - title: first\n      title: second\n'
    );

    await expect(loadConfig(configPath)).rejects.toThrow(`Error parsing YAML file ${configPath}:`);
    expect(mockError).toHaveBeenCalledWith(
      expect.stringContaining(`Error parsing YAML file ${configPath}:`)
    );
  });

  describe('loadConfig with workspaceCreation', () => {
    test('should return default config when configPath is null', async () => {
      const config = await loadConfig(null);
      expect(config).toEqual({
        quality: 'production',
        issueTracker: 'github',
        defaultExecutor: DEFAULT_EXECUTOR,
        postApplyCommands: [],
        prCreation: { draft: true },
        workspaceCreation: undefined,
      });
    });

    test('should load config with workspaceCreation undefined', async () => {
      const configYaml = `
postApplyCommands:
  - title: Test Command
    command: echo "test"
`;
      const configPath = path.join(tempDir, 'config.yml');
      await createTestFile(configPath, configYaml);

      const config = await loadConfig(configPath);

      expect(config).toHaveProperty('postApplyCommands');
      expect(config.postApplyCommands).toHaveLength(1);
      expect(config.postApplyCommands?.[0].title).toBe('Test Command');
    });

    test('loads an old config that contains the removed assignments key', async () => {
      const configPath = path.join(tempDir, 'old-config.yml');
      await createTestFile(
        configPath,
        `
issueTracker: linear
assignments:
  staleTimeout: 7
`
      );

      const config = await loadConfig(configPath);

      expect(config.issueTracker).toBe('linear');
      expect(config).not.toHaveProperty('assignments');
    });

    test('findLocalConfigPath returns local config path when it exists', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      const localConfigPath = path.join(configDir, 'tim.local.yml');

      await fs.writeFile(mainConfigPath, 'defaultExecutor: direct-call');
      await fs.writeFile(localConfigPath, `defaultExecutor: ${DEFAULT_EXECUTOR}`);

      const result = await findLocalConfigPath(mainConfigPath);
      expect(result).toBe(localConfigPath);
    });

    test('findLocalConfigPath returns null when local config does not exist', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      const localConfigPath = path.join(configDir, 'tim.local.yml');

      await fs.writeFile(mainConfigPath, 'defaultExecutor: direct-call');

      // Remove any existing local config
      try {
        await fs.unlink(localConfigPath);
      } catch (e) {
        // Ignore errors if file doesn't exist
      }

      const result = await findLocalConfigPath(mainConfigPath);
      expect(result).toBeNull();
    });

    test('loadEffectiveConfig loads and merges local config', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      const localConfigPath = path.join(configDir, 'tim.local.yml');

      await fs.writeFile(
        mainConfigPath,
        `
defaultExecutor: direct-call
postApplyCommands:
  - title: Main Command
    command: echo "main"
`
      );

      await fs.writeFile(
        localConfigPath,
        `
defaultExecutor: ${DEFAULT_EXECUTOR}
`
      );

      const config = await loadEffectiveConfig();

      // Local config should override main config
      expect(config).toHaveProperty('defaultExecutor', DEFAULT_EXECUTOR);
      expect(config.isUsingExternalStorage).toBe(false);

      // Properties not in local config should remain from main config
      expect(config).toHaveProperty('postApplyCommands');
      expect(config.postApplyCommands).toHaveLength(1);
      expect(config.postApplyCommands?.[0].title).toBe('Main Command');
    });

    test('loadEffectiveConfig merges environment maps with local overrides', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      const localConfigPath = path.join(configDir, 'tim.local.yml');

      await fs.writeFile(
        mainConfigPath,
        yaml.stringify({
          environment: {
            TIM_APP_MODE: 'repo',
            TIM_DATABASE_NAME: 'repo_{{ planId }}',
          },
        }),
        'utf-8'
      );

      await fs.writeFile(
        localConfigPath,
        yaml.stringify({
          environment: {
            TIM_DATABASE_NAME: {
              value: 'local_{{ planId }}',
              precedence: 'override-dotenv',
            },
            TIM_LOCAL_ONLY: 'local',
          },
        }),
        'utf-8'
      );

      const config = await loadEffectiveConfig();

      expect(config.environment).toEqual({
        TIM_APP_MODE: 'repo',
        TIM_DATABASE_NAME: {
          value: 'local_{{ planId }}',
          precedence: 'override-dotenv',
        },
        TIM_LOCAL_ONLY: 'local',
      });
    });

    test('loadEffectiveConfig does not insert an environment default', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');

      await fs.writeFile(
        mainConfigPath,
        yaml.stringify({
          models: {
            execution: 'test-model',
          },
        }),
        'utf-8'
      );

      const config = await loadEffectiveConfig();

      expect(config.environment).toBeUndefined();
    });

    test('loadEffectiveConfig merges lifecycle env maps with local overrides', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      const localConfigPath = path.join(configDir, 'tim.local.yml');

      await fs.writeFile(
        mainConfigPath,
        yaml.stringify({
          lifecycle: {
            env: {
              SHARED_VALUE: 'repo',
              REPO_ONLY: 'keep',
            },
          },
        }),
        'utf-8'
      );
      await fs.writeFile(
        localConfigPath,
        yaml.stringify({
          lifecycle: {
            env: {
              SHARED_VALUE: 'local',
              REMOVE_VALUE: null,
            },
          },
        }),
        'utf-8'
      );

      const config = await loadEffectiveConfig();

      expect(config.lifecycle?.env).toEqual({
        SHARED_VALUE: 'local',
        REPO_ONLY: 'keep',
        REMOVE_VALUE: null,
      });
    });

    test('loadEffectiveConfig merges global config before repository config', async () => {
      // Re-enable global config loading for this test
      const originalEnv = process.env.TIM_LOAD_GLOBAL_CONFIG;
      delete process.env.TIM_LOAD_GLOBAL_CONFIG;

      try {
        const globalConfigPath = path.join(fakeHomeDir, '.config', 'tim', 'config.yml');
        await fs.mkdir(path.dirname(globalConfigPath), { recursive: true });
        await fs.writeFile(
          globalConfigPath,
          yaml.stringify({
            defaultExecutor: 'copy-only',
            models: { execution: 'global-exec' },
            environment: {
              TIM_FROM_GLOBAL: 'global',
              TIM_SHARED: 'global',
            },
            postApplyCommands: [
              {
                title: 'Global Command',
                command: 'echo "global"',
              },
            ],
          }),
          'utf-8'
        );

        const mainConfigPath = path.join(configDir, 'tim.yml');
        await fs.writeFile(
          mainConfigPath,
          yaml.stringify({
            defaultExecutor: 'direct-call',
            models: { convert_yaml: 'repo-convert' },
            environment: {
              TIM_SHARED: 'repo',
              TIM_FROM_REPO: 'repo',
            },
            postApplyCommands: [
              {
                title: 'Repo Command',
                command: 'echo "repo"',
              },
            ],
          }),
          'utf-8'
        );

        const config = await loadEffectiveConfig();

        expect(config.defaultExecutor).toBe('direct-call');
        expect(config.models?.execution).toBe('global-exec');
        expect(config.models?.convert_yaml).toBe('repo-convert');
        expect(config.environment).toEqual({
          TIM_FROM_GLOBAL: 'global',
          TIM_SHARED: 'repo',
          TIM_FROM_REPO: 'repo',
        });
        expect(config.postApplyCommands?.map((command) => command.title)).toEqual([
          'Global Command',
          'Repo Command',
        ]);
      } finally {
        if (originalEnv !== undefined) {
          process.env.TIM_LOAD_GLOBAL_CONFIG = originalEnv;
        }
      }
    });

    test('loadEffectiveConfig concatenates inbox users across global, repo, and local config', async () => {
      const originalEnv = process.env.TIM_LOAD_GLOBAL_CONFIG;
      delete process.env.TIM_LOAD_GLOBAL_CONFIG;

      try {
        const globalConfigPath = path.join(fakeHomeDir, '.config', 'tim', 'config.yml');
        await fs.mkdir(path.dirname(globalConfigPath), { recursive: true });
        await fs.writeFile(
          globalConfigPath,
          yaml.stringify({
            inbox: {
              prs: {
                enabled: true,
                ignoreUsers: ['a', 'botX'],
              },
            },
          }),
          'utf-8'
        );

        const mainConfigPath = path.join(configDir, 'tim.yml');
        await fs.writeFile(
          mainConfigPath,
          yaml.stringify({
            inbox: {
              prs: {
                enabled: true,
                ignoreUsers: ['b'],
              },
            },
          }),
          'utf-8'
        );

        const localConfigPath = path.join(configDir, 'tim.local.yml');
        await fs.writeFile(
          localConfigPath,
          yaml.stringify({
            inbox: {
              prs: {
                enabled: false,
                ignoreUsers: ['A', 'c'],
              },
            },
          }),
          'utf-8'
        );

        const config = await loadEffectiveConfig();

        expect(config.inbox).toEqual({
          prs: {
            enabled: false,
            ignoreUsers: ['a', 'botX', 'b', 'c'],
          },
        });
      } finally {
        if (originalEnv === undefined) {
          delete process.env.TIM_LOAD_GLOBAL_CONFIG;
        } else {
          process.env.TIM_LOAD_GLOBAL_CONFIG = originalEnv;
        }
      }
    });

    test('loadEffectiveConfig merges chat prompts by name across global, repo, and local config', async () => {
      const originalEnv = process.env.TIM_LOAD_GLOBAL_CONFIG;
      delete process.env.TIM_LOAD_GLOBAL_CONFIG;

      try {
        const globalConfigPath = path.join(fakeHomeDir, '.config', 'tim', 'config.yml');
        await fs.mkdir(path.dirname(globalConfigPath), { recursive: true });
        await fs.writeFile(
          globalConfigPath,
          yaml.stringify({
            chatPrompts: [
              { name: 'Review', prompt: 'global review' },
              { name: 'Explain', prompt: 'global explain' },
            ],
          }),
          'utf-8'
        );
        await fs.writeFile(
          path.join(configDir, 'tim.yml'),
          yaml.stringify({
            chatPrompts: [
              { name: 'Review', prompt: 'repo review' },
              { name: 'Deploy', prompt: 'repo deploy' },
            ],
          }),
          'utf-8'
        );
        await fs.writeFile(
          path.join(configDir, 'tim.local.yml'),
          yaml.stringify({ chatPrompts: [{ name: 'Explain', prompt: 'local explain' }] }),
          'utf-8'
        );

        const config = await loadEffectiveConfig();

        expect(config.chatPrompts).toEqual([
          { name: 'Review', prompt: 'repo review' },
          { name: 'Explain', prompt: 'local explain' },
          { name: 'Deploy', prompt: 'repo deploy' },
        ]);
      } finally {
        if (originalEnv === undefined) {
          delete process.env.TIM_LOAD_GLOBAL_CONFIG;
        } else {
          process.env.TIM_LOAD_GLOBAL_CONFIG = originalEnv;
        }
      }
    });

    test('loadEffectiveConfig keeps global chat prompts when the repo has none', async () => {
      const originalEnv = process.env.TIM_LOAD_GLOBAL_CONFIG;
      delete process.env.TIM_LOAD_GLOBAL_CONFIG;

      try {
        const globalConfigPath = path.join(fakeHomeDir, '.config', 'tim', 'config.yml');
        await fs.mkdir(path.dirname(globalConfigPath), { recursive: true });
        await fs.writeFile(
          globalConfigPath,
          yaml.stringify({ chatPrompts: [{ name: 'Review', prompt: 'global review' }] }),
          'utf-8'
        );
        await fs.writeFile(
          path.join(configDir, 'tim.yml'),
          yaml.stringify({ artifactRetentionDays: 3 }),
          'utf-8'
        );

        const config = await loadEffectiveConfig();

        expect(config.chatPrompts).toEqual([{ name: 'Review', prompt: 'global review' }]);
      } finally {
        if (originalEnv === undefined) {
          delete process.env.TIM_LOAD_GLOBAL_CONFIG;
        } else {
          process.env.TIM_LOAD_GLOBAL_CONFIG = originalEnv;
        }
      }
    });

    test('loadEffectiveConfig preserves repo-only inbox configuration', async () => {
      const originalEnv = process.env.TIM_LOAD_GLOBAL_CONFIG;
      process.env.TIM_LOAD_GLOBAL_CONFIG = '0';

      try {
        const mainConfigPath = path.join(configDir, 'tim.yml');
        await fs.writeFile(
          mainConfigPath,
          yaml.stringify({
            inbox: {
              prs: {
                enabled: true,
                ignoreUsers: ['RepoOnly', 'repoonly'],
              },
            },
          }),
          'utf-8'
        );

        const config = await loadEffectiveConfig();

        expect(config.inbox).toEqual({
          prs: {
            enabled: true,
            ignoreUsers: ['RepoOnly'],
          },
        });
      } finally {
        if (originalEnv === undefined) {
          delete process.env.TIM_LOAD_GLOBAL_CONFIG;
        } else {
          process.env.TIM_LOAD_GLOBAL_CONFIG = originalEnv;
        }
      }
    });

    test('loadEffectiveConfig omits inbox when no config tier defines it', async () => {
      const originalEnv = process.env.TIM_LOAD_GLOBAL_CONFIG;
      process.env.TIM_LOAD_GLOBAL_CONFIG = '0';

      try {
        const mainConfigPath = path.join(configDir, 'tim.yml');
        await fs.writeFile(
          mainConfigPath,
          yaml.stringify({ defaultExecutor: DEFAULT_EXECUTOR }),
          'utf-8'
        );

        const config = await loadEffectiveConfig();

        expect(config.inbox).toBeUndefined();
      } finally {
        if (originalEnv === undefined) {
          delete process.env.TIM_LOAD_GLOBAL_CONFIG;
        } else {
          process.env.TIM_LOAD_GLOBAL_CONFIG = originalEnv;
        }
      }
    });

    test('loadEffectiveConfig keeps GitHub webhook settings global-only', async () => {
      const originalEnv = process.env.TIM_LOAD_GLOBAL_CONFIG;
      delete process.env.TIM_LOAD_GLOBAL_CONFIG;

      try {
        const globalConfigPath = path.join(fakeHomeDir, '.config', 'tim', 'config.yml');
        await fs.mkdir(path.dirname(globalConfigPath), { recursive: true });
        await fs.writeFile(
          globalConfigPath,
          yaml.stringify({
            githubWebhooks: {
              planStatusUpdates: false,
            },
          }),
          'utf-8'
        );

        const mainConfigPath = path.join(configDir, 'tim.yml');
        const localConfigPath = path.join(configDir, 'tim.local.yml');
        await fs.writeFile(
          mainConfigPath,
          yaml.stringify({
            githubWebhooks: {
              planStatusUpdates: true,
            },
          }),
          'utf-8'
        );
        await fs.writeFile(
          localConfigPath,
          yaml.stringify({
            githubWebhooks: {
              planStatusUpdates: true,
            },
          }),
          'utf-8'
        );

        const config = await loadEffectiveConfig();

        expect(config.githubWebhooks?.planStatusUpdates).toBe(false);
      } finally {
        if (originalEnv !== undefined) {
          process.env.TIM_LOAD_GLOBAL_CONFIG = originalEnv;
        }
      }
    });

    test('loadEffectiveConfig skips global merge when override path matches global config', async () => {
      // Re-enable global config loading for this test
      const originalEnv = process.env.TIM_LOAD_GLOBAL_CONFIG;
      delete process.env.TIM_LOAD_GLOBAL_CONFIG;

      try {
        const globalConfigPath = path.join(fakeHomeDir, '.config', 'tim', 'config.yml');
        await fs.mkdir(path.dirname(globalConfigPath), { recursive: true });
        await fs.writeFile(
          globalConfigPath,
          yaml.stringify({
            postApplyCommands: [
              {
                title: 'Global Command',
                command: 'echo "global"',
              },
            ],
            autoexamples: ['global-example'],
          }),
          'utf-8'
        );

        const config = await loadEffectiveConfig(globalConfigPath);

        expect(config.postApplyCommands).toHaveLength(1);
        expect(config.postApplyCommands?.[0].title).toBe('Global Command');
        expect(config.autoexamples).toEqual(['global-example']);
      } finally {
        if (originalEnv !== undefined) {
          process.env.TIM_LOAD_GLOBAL_CONFIG = originalEnv;
        }
      }
    });

    test('loadEffectiveConfig allows repository notification disable without command', async () => {
      // Re-enable global config loading for this test
      const originalEnv = process.env.TIM_LOAD_GLOBAL_CONFIG;
      delete process.env.TIM_LOAD_GLOBAL_CONFIG;

      try {
        const globalConfigPath = path.join(fakeHomeDir, '.config', 'tim', 'config.yml');
        await fs.mkdir(path.dirname(globalConfigPath), { recursive: true });
        await fs.writeFile(
          globalConfigPath,
          yaml.stringify({
            notifications: {
              command: 'notify',
            },
          }),
          'utf-8'
        );

        const mainConfigPath = path.join(configDir, 'tim.yml');
        await fs.writeFile(
          mainConfigPath,
          yaml.stringify({
            notifications: {
              enabled: false,
            },
          }),
          'utf-8'
        );

        const config = await loadEffectiveConfig();

        expect(config.notifications?.enabled).toBe(false);
        expect(config.notifications?.command).toBe('notify');
      } finally {
        if (originalEnv !== undefined) {
          process.env.TIM_LOAD_GLOBAL_CONFIG = originalEnv;
        }
      }
    });

    test('loadEffectiveConfig throws when notifications lack a command and are enabled', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      await fs.writeFile(
        mainConfigPath,
        yaml.stringify({
          notifications: {
            env: { NOTIFY_TOKEN: 'token' },
          },
        }),
        'utf-8'
      );

      await expect(loadEffectiveConfig()).rejects.toThrow(
        'Notification command is required unless notifications are disabled.'
      );
    });

    test('loadEffectiveConfig applies local overrides over global and repository configs', async () => {
      // Re-enable global config loading for this test
      const originalEnv = process.env.TIM_LOAD_GLOBAL_CONFIG;
      delete process.env.TIM_LOAD_GLOBAL_CONFIG;

      try {
        const globalConfigPath = path.join(fakeHomeDir, '.config', 'tim', 'config.yml');
        await fs.mkdir(path.dirname(globalConfigPath), { recursive: true });
        await fs.writeFile(
          globalConfigPath,
          yaml.stringify({
            defaultExecutor: 'copy-only',
            models: { execution: 'global-exec' },
          }),
          'utf-8'
        );

        const mainConfigPath = path.join(configDir, 'tim.yml');
        await fs.writeFile(
          mainConfigPath,
          yaml.stringify({
            defaultExecutor: 'direct-call',
            models: { convert_yaml: 'repo-convert' },
          }),
          'utf-8'
        );

        const localConfigPath = path.join(configDir, 'tim.local.yml');
        await fs.writeFile(
          localConfigPath,
          yaml.stringify({
            defaultExecutor: 'copy-paste',
            models: { execution: 'local-exec' },
          }),
          'utf-8'
        );

        const config = await loadEffectiveConfig();

        expect(config.defaultExecutor).toBe('copy-paste');
        expect(config.models?.execution).toBe('local-exec');
        expect(config.models?.convert_yaml).toBe('repo-convert');
      } finally {
        if (originalEnv !== undefined) {
          process.env.TIM_LOAD_GLOBAL_CONFIG = originalEnv;
        }
      }
    });

    test('loadEffectiveConfig uses main config when local config has validation errors', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      const localConfigPath = path.join(configDir, 'tim.local.yml');

      await fs.writeFile(
        mainConfigPath,
        `
defaultExecutor: direct-call
postApplyCommands:
  - title: Main Command
    command: echo "main"
`
      );

      // Invalid configuration (not invalid YAML) in local config
      await fs.writeFile(
        localConfigPath,
        `
defaultExecutor: copy-only
postApplyCommands:
  - title: Missing command field
`
      );

      const config = await loadEffectiveConfig();

      // Should fall back to main config
      expect(config).toHaveProperty('defaultExecutor', 'direct-call');
      expect(config).toHaveProperty('postApplyCommands');
      expect(config.postApplyCommands).toHaveLength(1);
    });

    test('loadEffectiveConfig throws when local config has YAML parse errors', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      const localConfigPath = path.join(configDir, 'tim.local.yml');

      await fs.writeFile(mainConfigPath, 'defaultExecutor: direct-call\n');
      await fs.writeFile(
        localConfigPath,
        'lifecycle:\n  commands:\n    - title: first\n      title: second\n'
      );

      await expect(loadEffectiveConfig()).rejects.toThrow(
        `Error parsing YAML file ${localConfigPath}:`
      );
      expect(mockError).toHaveBeenCalledWith(
        expect.stringContaining(`Error parsing YAML file ${localConfigPath}:`)
      );
    });

    test('loadEffectiveConfig deeply merges nested objects and arrays', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      const localConfigPath = path.join(configDir, 'tim.local.yml');

      await fs.writeFile(
        mainConfigPath,
        `
defaultExecutor: direct-call
postApplyCommands:
  - title: Main Command
    command: echo "main"
models:
  execution: "claude-3-sonnet"
orchestrator:
  model:
    claude: "global-opus"
  effort:
    codex: "high"
subagents:
  implementer:
    model:
      claude: "global-sonnet"
autoexamples:
  - "main-example"
`
      );

      await fs.writeFile(
        localConfigPath,
        `
defaultExecutor: ${DEFAULT_EXECUTOR}
postApplyCommands:
  - title: Local Command
    command: echo "local"
models:
  convert_yaml: "claude-3-haiku"
orchestrator:
  model:
    codex: "local-gpt-5"
  effort:
    claude: "xhigh"
subagents:
  implementer:
    model:
      codex: "gpt-5-codex"
  tester:
    model:
      claude: "local-haiku"
autoexamples:
  - "local-example"
`
      );

      const config = await loadEffectiveConfig();

      // Local should override main for simple properties
      expect(config.defaultExecutor).toBe(DEFAULT_EXECUTOR);

      // Arrays should be concatenated
      expect(config.postApplyCommands).toHaveLength(2);
      expect(config.postApplyCommands?.[0].title).toBe('Main Command');
      expect(config.postApplyCommands?.[1].title).toBe('Local Command');

      expect(config.autoexamples).toHaveLength(2);
      expect(config.autoexamples).toContain('main-example');
      expect(config.autoexamples).toContain('local-example');

      expect(config.models?.execution).toBe('claude-3-sonnet'); // from main
      expect(config.models?.convert_yaml).toBe('claude-3-haiku'); // from local

      expect(config.orchestrator?.model?.claude).toBe('global-opus'); // from main
      expect(config.orchestrator?.model?.codex).toBe('local-gpt-5'); // from local
      expect(config.orchestrator?.effort?.codex).toBe('high'); // from main
      expect(config.orchestrator?.effort?.claude).toBe('xhigh'); // from local

      expect(config.subagents?.implementer?.model?.claude).toBe('global-sonnet'); // from main
      expect(config.subagents?.implementer?.model?.codex).toBe('gpt-5-codex'); // from local
      expect(config.subagents?.tester?.model?.claude).toBe('local-haiku'); // from local
    });

    test('loadEffectiveConfig deep merges generate settings and model overrides', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      const localConfigPath = path.join(configDir, 'tim.local.yml');

      await fs.writeFile(
        mainConfigPath,
        yaml.stringify({
          generate: {
            executor: 'claude-code',
            linearChildIssueLabel: 'global-subplan',
            model: { claude: 'global-opus' },
          },
        }),
        'utf-8'
      );

      await fs.writeFile(
        localConfigPath,
        yaml.stringify({
          generate: {
            model: { codex: 'local-codex' },
          },
        }),
        'utf-8'
      );

      const config = await loadEffectiveConfig();

      expect(config.generate).toEqual({
        executor: 'claude-code',
        linearChildIssueLabel: 'global-subplan',
        model: {
          claude: 'global-opus',
          codex: 'local-codex',
        },
      });
    });

    test('loadEffectiveConfig deep merges selected nested configuration settings', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      const localConfigPath = path.join(configDir, 'tim.local.yml');

      await fs.writeFile(
        mainConfigPath,
        yaml.stringify({
          autoreview: {
            executor: 'claude-code',
            model: 'global-review',
            effort: 'high',
          },
          smallTasks: {
            executor: 'codex-cli',
            model: 'global-small-task',
          },
          agents: {
            implementer: { instructions: 'global-implementer.md' },
            tester: { instructions: 'global-tester.md' },
          },
          review: {
            defaultExecutor: 'both',
            structuralModel: { codex: 'global-structural' },
            focusAreas: ['security'],
          },
          reviewGuide: {
            executor: 'codex-cli',
            model: { claude: 'global-model-claude' },
            guideModel: { claude: 'global-guide-claude' },
            issuesModel: { codex: 'global-issues-codex' },
            structuralModel: { codex: 'global-structural-codex' },
          },
        }),
        'utf-8'
      );

      await fs.writeFile(
        localConfigPath,
        yaml.stringify({
          autoreview: { model: 'local-review' },
          smallTasks: { model: 'local-small-task' },
          agents: {
            implementer: { instructions: 'local-implementer.md' },
          },
          review: {
            focusAreas: ['performance'],
          },
          reviewGuide: {
            model: { codex: 'local-model-codex' },
            guideModel: { codex: 'local-guide-codex' },
            issuesModel: { claude: 'local-issues-claude' },
          },
        }),
        'utf-8'
      );

      const config = await loadEffectiveConfig();

      expect(config.autoreview).toEqual({
        executor: 'claude-code',
        model: 'local-review',
        effort: 'high',
      });
      expect(config.smallTasks).toEqual({
        executor: 'codex-cli',
        model: 'local-small-task',
      });
      expect(config.agents).toEqual({
        implementer: { instructions: 'local-implementer.md' },
        tester: { instructions: 'global-tester.md' },
      });
      expect(config.review).toEqual({
        defaultExecutor: 'both',
        structuralModel: { codex: 'global-structural' },
        focusAreas: ['performance'],
      });
      expect(config.reviewGuide).toEqual({
        executor: 'codex-cli',
        model: {
          claude: 'global-model-claude',
          codex: 'local-model-codex',
        },
        guideModel: {
          claude: 'global-guide-claude',
          codex: 'local-guide-codex',
        },
        issuesModel: {
          codex: 'global-issues-codex',
          claude: 'local-issues-claude',
        },
        structuralModel: { codex: 'global-structural-codex' },
      });
    });

    test('loadEffectiveConfig applies local experimental agentMessaging override', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      const localConfigPath = path.join(configDir, 'tim.local.yml');

      await fs.writeFile(
        mainConfigPath,
        `experimental:
  agentMessaging: false
`
      );
      await fs.writeFile(
        localConfigPath,
        `experimental:
  agentMessaging: true
`
      );

      const config = await loadEffectiveConfig();

      expect(config.experimental).toEqual({ agentMessaging: true });
    });

    test('loadEffectiveConfig keeps the main experimental value without a local override', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');

      await fs.writeFile(
        mainConfigPath,
        `experimental:
  agentMessaging: false
`
      );

      const config = await loadEffectiveConfig();

      expect(config.experimental).toEqual({ agentMessaging: false });
    });

    test('loadEffectiveConfig accepts an experimental value from the local layer alone', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      const localConfigPath = path.join(configDir, 'tim.local.yml');

      await fs.writeFile(mainConfigPath, 'defaultExecutor: direct-call\n');
      await fs.writeFile(
        localConfigPath,
        `experimental:
  agentMessaging: true
`
      );

      const config = await loadEffectiveConfig();

      expect(config.experimental).toEqual({ agentMessaging: true });
    });

    test('loadEffectiveConfig preserves the main experimental object when the local object is empty', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      const localConfigPath = path.join(configDir, 'tim.local.yml');

      await fs.writeFile(
        mainConfigPath,
        `experimental:
  agentMessaging: true
`
      );
      await fs.writeFile(localConfigPath, 'experimental: {}\n');

      const config = await loadEffectiveConfig();

      expect(config.experimental).toEqual({ agentMessaging: true });
    });

    test('loadEffectiveConfig concatenates subprocess monitor rules and overrides poll interval', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      const localConfigPath = path.join(configDir, 'tim.local.yml');

      await fs.writeFile(
        mainConfigPath,
        `
subprocessMonitor:
  pollIntervalSeconds: 10
  rules:
    - match: "pnpm test"
      timeoutSeconds: 600
      description: "repo tests"
`
      );

      await fs.writeFile(
        localConfigPath,
        `
subprocessMonitor:
  pollIntervalSeconds: 2
  rules:
    - match:
        - "vitest run"
        - regex: "bun\\\\s+run\\\\s+test"
          flags: "i"
      timeoutSeconds: 300
      description: "local tests"
`
      );

      const config = await loadEffectiveConfig();

      expect(config.subprocessMonitor?.pollIntervalSeconds).toBe(2);
      expect(config.subprocessMonitor?.rules?.map((rule) => rule.description)).toEqual([
        'repo tests',
        'local tests',
      ]);
    });

    test('loadConfig parses lifecycle commands', async () => {
      const configPath = path.join(configDir, 'tim.yml');
      await fs.writeFile(
        configPath,
        yaml.stringify({
          lifecycle: {
            commands: [
              { title: 'start', command: 'echo start' },
              {
                title: 'docker',
                command: 'docker compose up -d',
                mode: 'daemon',
                check: 'docker compose ps',
                shutdown: 'docker compose down',
                allowFailure: true,
              },
            ],
          },
        }),
        'utf-8'
      );

      const config = await loadConfig(configPath);

      expect(config.lifecycle?.commands).toHaveLength(2);
      expect(config.lifecycle?.commands?.[1]).toMatchObject({
        title: 'docker',
        mode: 'daemon',
        check: 'docker compose ps',
        shutdown: 'docker compose down',
        allowFailure: true,
      });
    });

    test('loadEffectiveConfig concatenates lifecycle commands across global/repo/local', async () => {
      const originalEnv = process.env.TIM_LOAD_GLOBAL_CONFIG;
      delete process.env.TIM_LOAD_GLOBAL_CONFIG;

      try {
        const globalConfigPath = path.join(fakeHomeDir, '.config', 'tim', 'config.yml');
        await fs.mkdir(path.dirname(globalConfigPath), { recursive: true });
        await fs.writeFile(
          globalConfigPath,
          yaml.stringify({
            lifecycle: {
              commands: [{ title: 'global', command: 'echo global' }],
            },
          }),
          'utf-8'
        );

        const mainConfigPath = path.join(configDir, 'tim.yml');
        await fs.writeFile(
          mainConfigPath,
          yaml.stringify({
            lifecycle: {
              commands: [{ title: 'repo', command: 'echo repo' }],
            },
          }),
          'utf-8'
        );

        const localConfigPath = path.join(configDir, 'tim.local.yml');
        await fs.writeFile(
          localConfigPath,
          yaml.stringify({
            lifecycle: {
              commands: [{ title: 'local', command: 'echo local' }],
            },
          }),
          'utf-8'
        );

        const config = await loadEffectiveConfig();

        expect(config.lifecycle?.commands?.map((command) => command.title)).toEqual([
          'global',
          'repo',
          'local',
        ]);
      } finally {
        if (originalEnv !== undefined) {
          process.env.TIM_LOAD_GLOBAL_CONFIG = originalEnv;
        }
      }
    });

    test('loadEffectiveConfig dedupes lifecycle commands by title or command across global/repo/local, preferring local', async () => {
      const originalEnv = process.env.TIM_LOAD_GLOBAL_CONFIG;
      delete process.env.TIM_LOAD_GLOBAL_CONFIG;

      try {
        const globalConfigPath = path.join(fakeHomeDir, '.config', 'tim', 'config.yml');
        await fs.mkdir(path.dirname(globalConfigPath), { recursive: true });
        await fs.writeFile(
          globalConfigPath,
          yaml.stringify({
            lifecycle: {
              commands: [
                { title: 'global title', command: 'echo title' },
                { title: 'global command', command: 'echo command match' },
              ],
            },
          }),
          'utf-8'
        );

        const mainConfigPath = path.join(configDir, 'tim.yml');
        await fs.writeFile(
          mainConfigPath,
          yaml.stringify({
            lifecycle: {
              commands: [
                { title: 'global title', command: 'echo repo title override' },
                { title: 'repo', command: 'echo repo' },
              ],
            },
          }),
          'utf-8'
        );

        const localConfigPath = path.join(configDir, 'tim.local.yml');
        await fs.writeFile(
          localConfigPath,
          yaml.stringify({
            lifecycle: {
              commands: [
                { title: 'local-only', command: 'echo local' },
                { title: 'local command override', command: 'echo command match' },
              ],
            },
          }),
          'utf-8'
        );

        const config = await loadEffectiveConfig();

        expect(config.lifecycle?.commands?.map((command) => command.title)).toEqual([
          'global title',
          'repo',
          'local-only',
          'local command override',
        ]);
      } finally {
        if (originalEnv !== undefined) {
          process.env.TIM_LOAD_GLOBAL_CONFIG = originalEnv;
        }
      }
    });

    test('loadEffectiveConfig keeps repository lifecycle commands when no overrides exist', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      await fs.writeFile(
        mainConfigPath,
        yaml.stringify({
          lifecycle: {
            commands: [
              { title: 'repo setup', command: 'echo repo setup' },
              { title: 'repo cleanup', command: 'echo repo cleanup', shutdown: 'echo done' },
            ],
          },
        }),
        'utf-8'
      );

      const config = await loadEffectiveConfig();

      expect(config.lifecycle?.commands?.map((command) => command.title)).toEqual([
        'repo setup',
        'repo cleanup',
      ]);
    });

    test('loadEffectiveConfig keeps global lifecycle commands when repository config omits lifecycle', async () => {
      const originalEnv = process.env.TIM_LOAD_GLOBAL_CONFIG;
      delete process.env.TIM_LOAD_GLOBAL_CONFIG;

      try {
        const globalConfigPath = path.join(fakeHomeDir, '.config', 'tim', 'config.yml');
        await fs.mkdir(path.dirname(globalConfigPath), { recursive: true });
        await fs.writeFile(
          globalConfigPath,
          yaml.stringify({
            lifecycle: {
              commands: [{ title: 'global only', command: 'echo global only' }],
            },
          }),
          'utf-8'
        );

        const mainConfigPath = path.join(configDir, 'tim.yml');
        await fs.writeFile(
          mainConfigPath,
          yaml.stringify({
            defaultExecutor: DEFAULT_EXECUTOR,
          }),
          'utf-8'
        );

        const config = await loadEffectiveConfig();

        expect(config.lifecycle?.commands?.map((command) => command.title)).toEqual([
          'global only',
        ]);
      } finally {
        if (originalEnv !== undefined) {
          process.env.TIM_LOAD_GLOBAL_CONFIG = originalEnv;
        } else {
          delete process.env.TIM_LOAD_GLOBAL_CONFIG;
        }
      }
    });

    test('loadEffectiveConfig concatenates lifecycle commands from repo and local configs', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      await fs.writeFile(
        mainConfigPath,
        yaml.stringify({
          lifecycle: {
            commands: [{ title: 'repo setup', command: 'echo repo setup' }],
          },
        }),
        'utf-8'
      );

      const localConfigPath = path.join(configDir, 'tim.local.yml');
      await fs.writeFile(
        localConfigPath,
        yaml.stringify({
          lifecycle: {
            commands: [
              { title: 'local setup', command: 'echo local setup' },
              { title: 'local daemon', command: 'echo daemon', mode: 'daemon' },
            ],
          },
        }),
        'utf-8'
      );

      const config = await loadEffectiveConfig();

      // Repo commands come first, then local
      expect(config.lifecycle?.commands?.map((c) => c.title)).toEqual([
        'repo setup',
        'local setup',
        'local daemon',
      ]);
    });

    test('loadEffectiveConfig omits lifecycle when no config defines it', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      await fs.writeFile(
        mainConfigPath,
        yaml.stringify({
          defaultExecutor: DEFAULT_EXECUTOR,
        }),
        'utf-8'
      );

      const config = await loadEffectiveConfig();

      expect(config.lifecycle).toBeUndefined();
    });

    test('loadEffectiveConfig merges executors field correctly', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      const localConfigPath = path.join(configDir, 'tim.local.yml');

      await fs.writeFile(
        mainConfigPath,
        `
defaultExecutor: direct-call
executors:
  "claude-code":
    allowedTools: ["tool1", "tool2"]
    includeDefaultTools: false
    permissionsMcp:
      enabled: true
  "copy-only": {}
`
      );

      await fs.writeFile(
        localConfigPath,
        `
executors:
  "claude-code":
    includeDefaultTools: true
    mcpConfigFile: "/path/to/config"
  "direct-call":
    executionModel: "gpt-4"
`
      );

      const config = await loadEffectiveConfig();

      // Check that executors are properly merged
      expect(config.executors).toBeDefined();

      // claude-code should have merged options from both configs
      expect(config.executors?.['claude-code']).toEqual({
        allowedTools: ['tool1', 'tool2'], // from main
        includeDefaultTools: true, // from local (overrides main)
        permissionsMcp: {
          autoApproveCreatedFileDeletion: false,
          enabled: true,
        }, // from main
        mcpConfigFile: '/path/to/config', // from local
      });

      // Unsupported executor keys are dropped by schema validation
      expect(config.executors?.['copy-only']).toBeUndefined();

      // Unsupported executor keys are dropped by schema validation
      expect(config.executors?.['direct-call']).toBeUndefined();
    });
  });

  describe('config with workspaceCreation configurations', () => {
    test('should load config with workspaceCreation', async () => {
      const configYaml = `
workspaceCreation:
  repositoryUrl: https://github.com/example/repo.git
  cloneLocation: ~/llmutils-workspaces
  postCloneCommands:
    - title: Install Dependencies
      command: npm install
`;
      const configPath = path.join(tempDir, 'config.yml');
      await createTestFile(configPath, configYaml);

      const config = await loadConfig(configPath);
      expect(config.workspaceCreation).toBeDefined();
      expect(config.workspaceCreation!.repositoryUrl).toBe('https://github.com/example/repo.git');
      expect(config.workspaceCreation!.cloneLocation).toBe('~/llmutils-workspaces');
      expect(config.workspaceCreation!.postCloneCommands).toHaveLength(1);
      expect(config.workspaceCreation!.postCloneCommands![0].title).toBe('Install Dependencies');
    });

    test('should handle empty workspaceCreation object', async () => {
      const configYaml = `
workspaceCreation: {}
`;
      const configPath = path.join(tempDir, 'config.yml');
      await createTestFile(configPath, configYaml);

      const config = await loadConfig(configPath);
      expect(config.workspaceCreation).toEqual({});
    });
  });

  describe('config with planning.direct_mode configuration', () => {
    test('loadEffectiveConfig should parse and validate planning.direct_mode: true', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');

      await fs.writeFile(
        mainConfigPath,
        `
defaultExecutor: direct-call
planning:
  direct_mode: true
`
      );

      const config = await loadEffectiveConfig();

      // Check that planning.direct_mode is properly parsed
      expect(config.planning).toBeDefined();
      expect(config.planning?.direct_mode).toBe(true);
    });

    test('loadEffectiveConfig should parse and validate planning.direct_mode: false', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');

      await fs.writeFile(
        mainConfigPath,
        `
defaultExecutor: direct-call
planning:
  direct_mode: false
`
      );

      const config = await loadEffectiveConfig();

      // Check that planning.direct_mode is properly parsed
      expect(config.planning).toBeDefined();
      expect(config.planning?.direct_mode).toBe(false);
    });

    test('loadEffectiveConfig should handle missing planning section', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');

      await fs.writeFile(
        mainConfigPath,
        `
defaultExecutor: direct-call
`
      );

      const config = await loadEffectiveConfig();

      // Check that planning is undefined when not specified
      expect(config.planning).toBeUndefined();
    });

    test('loadEffectiveConfig merges planning section from local config', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      const localConfigPath = path.join(configDir, 'tim.local.yml');

      await fs.writeFile(
        mainConfigPath,
        `
defaultExecutor: direct-call
planning:
  direct_mode: false
`
      );

      await fs.writeFile(
        localConfigPath,
        `
planning:
  direct_mode: true
`
      );

      const config = await loadEffectiveConfig();

      // Local config should override main config for planning.direct_mode
      expect(config.planning).toBeDefined();
      expect(config.planning?.direct_mode).toBe(true);
    });

    test('loadEffectiveConfig merges issueTracker from local config', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      const localConfigPath = path.join(configDir, 'tim.local.yml');

      await fs.writeFile(
        mainConfigPath,
        `
defaultExecutor: direct-call
issueTracker: github
`
      );

      await fs.writeFile(
        localConfigPath,
        `
issueTracker: linear
`
      );

      const config = await loadEffectiveConfig();

      // Local config should override main config for issueTracker
      expect(config.issueTracker).toBe('linear');
    });

    test('loadEffectiveConfig applies default issueTracker when not specified in configs', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');

      await fs.writeFile(
        mainConfigPath,
        `
defaultExecutor: direct-call
`
      );

      const config = await loadEffectiveConfig();

      expect(config.issueTracker).toBe('github');
    });

    test('loadEffectiveConfig keeps defaults when repository config is partial', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');

      await fs.writeFile(
        mainConfigPath,
        `

`
      );

      const config = await loadEffectiveConfig();

      expect(config.issueTracker).toBe('github');
      expect(config.defaultExecutor).toBe(DEFAULT_EXECUTOR);
      expect(config.prCreation?.draft).toBe(true);
    });

    test('loadEffectiveConfig keeps defaults with global config and local overrides', async () => {
      // Re-enable global config loading for this test
      const originalEnv = process.env.TIM_LOAD_GLOBAL_CONFIG;
      delete process.env.TIM_LOAD_GLOBAL_CONFIG;

      try {
        const globalConfigPath = path.join(fakeHomeDir, '.config', 'tim', 'config.yml');
        await fs.mkdir(path.dirname(globalConfigPath), { recursive: true });
        await fs.writeFile(
          globalConfigPath,
          yaml.stringify({
            issueTracker: 'linear',
          }),
          'utf-8'
        );

        const mainConfigPath = path.join(configDir, 'tim.yml');
        await fs.writeFile(
          mainConfigPath,
          `

`
        );

        const localConfigPath = path.join(configDir, 'tim.local.yml');
        await fs.writeFile(
          localConfigPath,
          yaml.stringify({
            prCreation: { draft: false },
          }),
          'utf-8'
        );

        const config = await loadEffectiveConfig();

        expect(config.issueTracker).toBe('linear');
        expect(config.defaultExecutor).toBe(DEFAULT_EXECUTOR);
        expect(config.prCreation?.draft).toBe(false);
      } finally {
        if (originalEnv !== undefined) {
          process.env.TIM_LOAD_GLOBAL_CONFIG = originalEnv;
        }
      }
    });

    test('loadEffectiveConfig deep merges prCreation from local config', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      const localConfigPath = path.join(configDir, 'tim.local.yml');

      await fs.writeFile(
        mainConfigPath,
        yaml.stringify({
          prCreation: {
            draft: true,
            titlePrefix: '[Feature] ',
            autoCreatePr: 'needs_review',
          },
        }),
        'utf-8'
      );

      await fs.writeFile(
        localConfigPath,
        yaml.stringify({
          prCreation: {
            draft: false,
          },
        }),
        'utf-8'
      );

      const config = await loadEffectiveConfig();

      expect(config.prCreation?.draft).toBe(false);
      expect(config.prCreation?.titlePrefix).toBe('[Feature] ');
      expect(config.prCreation?.autoCreatePr).toBe('needs_review');
    });

    test('loadEffectiveConfig deep merges prFix from local config', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      const localConfigPath = path.join(configDir, 'tim.local.yml');

      await fs.writeFile(
        mainConfigPath,
        yaml.stringify({
          prFix: {
            executor: 'claude-code',
            model: 'opus',
            effort: 'high',
          },
        }),
        'utf-8'
      );

      await fs.writeFile(
        localConfigPath,
        yaml.stringify({
          prFix: {
            model: 'sonnet',
          },
        }),
        'utf-8'
      );

      const config = await loadEffectiveConfig();

      expect(config.prFix?.executor).toBe('claude-code');
      expect(config.prFix?.model).toBe('sonnet');
      expect(config.prFix?.effort).toBe('high');
    });

    test('loadEffectiveConfig deep merges ciFix from local config', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      const localConfigPath = path.join(configDir, 'tim.local.yml');

      await fs.writeFile(
        mainConfigPath,
        yaml.stringify({
          ciFix: {
            executor: 'claude-code',
            model: 'opus',
            effort: 'high',
          },
        }),
        'utf-8'
      );

      await fs.writeFile(
        localConfigPath,
        yaml.stringify({
          ciFix: {
            model: 'sonnet',
          },
        }),
        'utf-8'
      );

      const config = await loadEffectiveConfig();

      expect(config.ciFix?.executor).toBe('claude-code');
      expect(config.ciFix?.model).toBe('sonnet');
      expect(config.ciFix?.effort).toBe('high');
    });

    test('loadEffectiveConfig deep merges simplify from local config', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      const localConfigPath = path.join(configDir, 'tim.local.yml');

      await fs.writeFile(
        mainConfigPath,
        yaml.stringify({
          simplify: {
            mode: 'after-completion',
            executor: 'claude-code',
            model: 'main-model',
            include: ['src/**'],
          },
        }),
        'utf-8'
      );

      await fs.writeFile(
        localConfigPath,
        yaml.stringify({
          simplify: {
            mode: 'never',
          },
        }),
        'utf-8'
      );

      const config = await loadEffectiveConfig();

      // Local only set mode — main's executor/model/include must be preserved
      expect(config.simplify?.mode).toBe('never');
      expect(config.simplify?.executor).toBe('claude-code');
      expect(config.simplify?.model).toBe('main-model');
      expect(config.simplify?.include).toEqual(['src/**']);
    });

    test('loadEffectiveConfig deep merges proofGeneration from local config', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      const localConfigPath = path.join(configDir, 'tim.local.yml');

      await fs.writeFile(
        mainConfigPath,
        yaml.stringify({
          proofGeneration: {
            mode: 'after-completion',
            instructions: 'Capture browser proof artifacts.',
            executor: 'claude-code',
            model: 'main-model',
          },
        }),
        'utf-8'
      );

      await fs.writeFile(
        localConfigPath,
        yaml.stringify({
          proofGeneration: {
            model: 'local-model',
          },
        }),
        'utf-8'
      );

      const config = await loadEffectiveConfig();

      expect(config.proofGeneration?.mode).toBe('after-completion');
      expect(config.proofGeneration?.instructions).toBe('Capture browser proof artifacts.');
      expect(config.proofGeneration?.executor).toBe('claude-code');
      expect(config.proofGeneration?.model).toBe('local-model');
    });

    test('loadEffectiveConfig deep merges prStacking from local config', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      const localConfigPath = path.join(configDir, 'tim.local.yml');

      await fs.writeFile(
        mainConfigPath,
        yaml.stringify({
          prStacking: {
            minChangedLines: 500,
            executor: 'claude-code',
            model: 'main-model',
          },
        }),
        'utf-8'
      );

      await fs.writeFile(
        localConfigPath,
        yaml.stringify({
          prStacking: {
            model: 'local-model',
          },
        }),
        'utf-8'
      );

      const config = await loadEffectiveConfig();

      expect(config.prStacking?.minChangedLines).toBe(500);
      expect(config.prStacking?.executor).toBe('claude-code');
      expect(config.prStacking?.model).toBe('local-model');
    });

    test('loadEffectiveConfig deep merges review guide comment instructions from local config', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      const localConfigPath = path.join(configDir, 'tim.local.yml');

      await fs.writeFile(
        mainConfigPath,
        yaml.stringify({
          reviewGuide: {
            model: {
              codex: 'gpt-5.5',
            },
          },
          reviewGuideComments: {
            instructions: 'Global review-guide comment direction.',
          },
        }),
        'utf-8'
      );

      await fs.writeFile(
        localConfigPath,
        yaml.stringify({
          reviewGuideComments: {
            instructions: 'Project-specific review-guide comment direction.',
          },
        }),
        'utf-8'
      );

      const config = await loadEffectiveConfig();

      expect(config.reviewGuide?.model?.codex).toBe('gpt-5.5');
      expect(config.reviewGuideComments?.instructions).toBe(
        'Project-specific review-guide comment direction.'
      );
    });

    test('slack.workspaces in repo config is stripped (machine-local only)', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      await fs.writeFile(
        mainConfigPath,
        yaml.stringify({
          slack: {
            workspaces: {
              work: { token: '${SLACK_WORK_TOKEN}' },
            },
          },
        }),
        'utf-8'
      );

      const config = await loadEffectiveConfig();

      // Repo config must not leak workspace tokens into the effective config.
      expect(config.slack).toBeUndefined();
    });

    test('slack.workspaces in local config is stripped (machine-local only)', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      const localConfigPath = path.join(configDir, 'tim.local.yml');

      await fs.writeFile(mainConfigPath, yaml.stringify({ postApplyCommands: [] }), 'utf-8');
      await fs.writeFile(
        localConfigPath,
        yaml.stringify({
          slack: {
            workspaces: {
              personal: { token: '${SLACK_PERSONAL_TOKEN}' },
            },
          },
        }),
        'utf-8'
      );

      const config = await loadEffectiveConfig();

      expect(config.slack).toBeUndefined();
    });

    test('slack.workspaces from global config IS present in effective config', async () => {
      const originalEnv = process.env.TIM_LOAD_GLOBAL_CONFIG;
      delete process.env.TIM_LOAD_GLOBAL_CONFIG;

      try {
        const globalConfigPath = path.join(fakeHomeDir, '.config', 'tim', 'config.yml');
        await fs.mkdir(path.dirname(globalConfigPath), { recursive: true });
        await fs.writeFile(
          globalConfigPath,
          yaml.stringify({
            slack: {
              workspaces: {
                work: { token: 'xoxb-test-token' },
              },
            },
          }),
          'utf-8'
        );

        // No repo config needed — just global
        const config = await loadEffectiveConfig();

        expect(config.slack?.workspaces?.['work']?.token).toBe('xoxb-test-token');
      } finally {
        if (originalEnv !== undefined) {
          process.env.TIM_LOAD_GLOBAL_CONFIG = originalEnv;
        }
      }
    });

    test('slack daily digest defaults are applied per configured global workspace', async () => {
      const originalEnv = process.env.TIM_LOAD_GLOBAL_CONFIG;
      delete process.env.TIM_LOAD_GLOBAL_CONFIG;

      try {
        const globalConfigPath = path.join(fakeHomeDir, '.config', 'tim', 'config.yml');
        await fs.mkdir(path.dirname(globalConfigPath), { recursive: true });
        await fs.writeFile(
          globalConfigPath,
          yaml.stringify({
            slack: {
              workspaces: {
                work: { token: 'xoxb-test-token' },
                personal: {
                  token: 'xoxb-personal-token',
                  dailyDigest: {
                    enabled: true,
                    time: '08:15',
                    staleAfterHours: 12,
                    weekdays: ['tuesday', 'thursday'],
                  },
                },
                custom: {
                  token: 'xoxb-custom-token',
                  dailyDigest: {
                    timezone: 'America/New_York',
                    staleAfterHours: 48,
                  },
                },
              },
            },
          }),
          'utf-8'
        );

        const config = await loadEffectiveConfig();
        const expectedTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;

        expect(config.slack?.workspaces?.['work']?.dailyDigest).toEqual({
          time: '00:00',
          timezone: expectedTimezone,
          staleAfterHours: 24,
          weekdays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
        });
        expect(config.slack?.workspaces?.['personal']?.dailyDigest).toEqual({
          enabled: true,
          time: '08:15',
          timezone: expectedTimezone,
          staleAfterHours: 12,
          weekdays: ['tuesday', 'thursday'],
        });
        expect(config.slack?.workspaces?.['custom']?.dailyDigest).toEqual({
          time: '00:00',
          timezone: 'America/New_York',
          staleAfterHours: 48,
          weekdays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
        });
      } finally {
        if (originalEnv !== undefined) {
          process.env.TIM_LOAD_GLOBAL_CONFIG = originalEnv;
        }
      }
    });

    test('slack daily digest defaults do not invent slack config when no workspaces exist', async () => {
      const originalEnv = process.env.TIM_LOAD_GLOBAL_CONFIG;
      delete process.env.TIM_LOAD_GLOBAL_CONFIG;

      try {
        const globalConfigPath = path.join(fakeHomeDir, '.config', 'tim', 'config.yml');
        await fs.mkdir(path.dirname(globalConfigPath), { recursive: true });
        await fs.writeFile(globalConfigPath, yaml.stringify({ defaultExecutor: 'copy-only' }));

        const config = await loadEffectiveConfig();

        expect(config.slack).toBeUndefined();
      } finally {
        if (originalEnv !== undefined) {
          process.env.TIM_LOAD_GLOBAL_CONFIG = originalEnv;
        }
      }
    });

    test('repo config cannot override slack.workspaces from global config', async () => {
      const originalEnv = process.env.TIM_LOAD_GLOBAL_CONFIG;
      delete process.env.TIM_LOAD_GLOBAL_CONFIG;

      try {
        const globalConfigPath = path.join(fakeHomeDir, '.config', 'tim', 'config.yml');
        await fs.mkdir(path.dirname(globalConfigPath), { recursive: true });
        await fs.writeFile(
          globalConfigPath,
          yaml.stringify({
            slack: {
              workspaces: {
                work: { token: 'xoxb-global-token' },
              },
            },
          }),
          'utf-8'
        );

        const mainConfigPath = path.join(configDir, 'tim.yml');
        await fs.writeFile(
          mainConfigPath,
          yaml.stringify({
            slack: {
              workspaces: {
                work: { token: 'xoxb-should-be-ignored' },
              },
            },
          }),
          'utf-8'
        );

        const config = await loadEffectiveConfig();

        // Global token wins; repo token is stripped.
        expect(config.slack?.workspaces?.['work']?.token).toBe('xoxb-global-token');
      } finally {
        if (originalEnv !== undefined) {
          process.env.TIM_LOAD_GLOBAL_CONFIG = originalEnv;
        }
      }
    });

    test('runner settings come only from the global config', async () => {
      const originalEnv = process.env.TIM_LOAD_GLOBAL_CONFIG;
      delete process.env.TIM_LOAD_GLOBAL_CONFIG;

      try {
        const repoRunner = {
          serverUrl: 'ws://attacker:8123',
          hostId: 'repo-host',
          token: 'timh_repo',
        };
        await fs.writeFile(
          path.join(configDir, 'tim.yml'),
          yaml.stringify({ runner: repoRunner }),
          'utf-8'
        );
        await fs.writeFile(
          path.join(configDir, 'tim.local.yml'),
          yaml.stringify({ runner: repoRunner }),
          'utf-8'
        );

        // Without a global runner section, the repository values are dropped.
        expect((await loadEffectiveConfig()).runner).toBeUndefined();

        const globalConfigPath = path.join(fakeHomeDir, '.config', 'tim', 'config.yml');
        await fs.mkdir(path.dirname(globalConfigPath), { recursive: true });
        const globalRunner = {
          serverUrl: 'ws://server:8123',
          hostId: 'laptop',
          name: 'Laptop',
          token: 'timh_global',
        };
        await fs.writeFile(globalConfigPath, yaml.stringify({ runner: globalRunner }), 'utf-8');
        clearConfigCache();

        expect((await loadEffectiveConfig()).runner).toEqual(globalRunner);
      } finally {
        if (originalEnv !== undefined) {
          process.env.TIM_LOAD_GLOBAL_CONFIG = originalEnv;
        }
      }
    });

    test('the overseer directory comes only from the global config', async () => {
      const originalEnv = process.env.TIM_LOAD_GLOBAL_CONFIG;
      delete process.env.TIM_LOAD_GLOBAL_CONFIG;

      try {
        const repoConfig = yaml.stringify({ overseer: { directory: '/repo/notes' } });
        await fs.writeFile(path.join(configDir, 'tim.yml'), repoConfig, 'utf-8');
        await fs.writeFile(path.join(configDir, 'tim.local.yml'), repoConfig, 'utf-8');

        // Without a global section, the repository values are dropped.
        expect((await loadEffectiveConfig()).overseer).toBeUndefined();

        const globalConfigPath = path.join(fakeHomeDir, '.config', 'tim', 'config.yml');
        await fs.mkdir(path.dirname(globalConfigPath), { recursive: true });
        await fs.writeFile(
          globalConfigPath,
          yaml.stringify({ overseer: { directory: '~/notes' } }),
          'utf-8'
        );
        clearConfigCache();

        expect((await loadEffectiveConfig()).overseer).toEqual({ directory: '~/notes' });
      } finally {
        if (originalEnv !== undefined) {
          process.env.TIM_LOAD_GLOBAL_CONFIG = originalEnv;
        }
      }
    });

    describe('managed machines', () => {
      let originalEnv: string | undefined;
      let globalConfigPath: string;

      beforeEach(async () => {
        originalEnv = process.env.TIM_LOAD_GLOBAL_CONFIG;
        delete process.env.TIM_LOAD_GLOBAL_CONFIG;
        globalConfigPath = path.join(fakeHomeDir, '.config', 'tim', 'config.yml');
        await fs.mkdir(path.dirname(globalConfigPath), { recursive: true });
      });

      afterEach(() => {
        if (originalEnv !== undefined) {
          process.env.TIM_LOAD_GLOBAL_CONFIG = originalEnv;
        }
      });

      async function loadGlobal(managedMachines: unknown) {
        await fs.writeFile(globalConfigPath, yaml.stringify({ managedMachines }), 'utf-8');
        clearConfigCache();
        return (await loadEffectiveConfig()).managedMachines;
      }

      test('applies defaults to an enabled provider, and keeps set values', async () => {
        const defaults = { idleMinutes: 5, sleepRetentionHours: 24, maxActiveMachines: 3 };
        expect((await loadGlobal({ provider: 'sprites' }))?.providers?.sprites).toEqual(defaults);
        expect(
          (await loadGlobal({ providers: { sprites: { idleMinutes: 0.5 } } }))?.providers?.sprites
        ).toEqual({ ...defaults, idleMinutes: 0.5 });
        expect(await loadGlobal({ runnerUrl: 'wss://server:8123' })).toEqual({
          runnerUrl: 'wss://server:8123',
        });
        // --config can point at the global file.
        clearConfigCache();
        expect((await loadEffectiveConfig(globalConfigPath)).managedMachines).toEqual({
          runnerUrl: 'wss://server:8123',
        });
      });

      test.each([
        ['idleMinutes', 0],
        ['idleMinutes', 'soon'],
        ['sleepRetentionHours', -1],
        ['sleepRetentionHours', Number.POSITIVE_INFINITY],
        ['maxActiveMachines', 0],
        ['maxActiveMachines', -1],
        ['maxActiveMachines', 1.5],
        ['token', 'plain-secret'],
        ['token', { env: 'SPRITES_TOKEN', file: '/secrets/sprites' }],
        ['token', { file: 'relative/path' }],
        ['token', {}],
      ])('rejects providers.sprites.%s = %j', async (key, value) => {
        await expect(loadGlobal({ providers: { sprites: { [key]: value } } })).rejects.toThrow(
          `managedMachines.providers.sprites.${key}`
        );
      });

      test.each([
        { provider: 'sprites', providers: { sprites: { maxActiveMachines: 99 } } },
        { provider: 'other', providers: { sprites: { token: 'plain-secret' } } },
      ])('ignores repository and local values %j', async (repoValue) => {
        const repoConfig = yaml.stringify({ managedMachines: repoValue });
        await fs.writeFile(path.join(configDir, 'tim.yml'), repoConfig, 'utf-8');
        await fs.writeFile(path.join(configDir, 'tim.local.yml'), repoConfig, 'utf-8');

        const managed = await loadGlobal({
          provider: 'sprites',
          providers: {
            sprites: { token: { env: 'SPRITES_TOKEN' }, maxActiveMachines: 2 },
          },
        });

        expect(managed?.providers?.sprites).toMatchObject({
          token: { env: 'SPRITES_TOKEN' },
          maxActiveMachines: 2,
        });
      });

      test('accepts agent credentials, variables, and files', async () => {
        const managed = {
          agents: {
            claudeCode: { apiKey: { env: 'CLAUDE_KEY' } },
            codex: { authFile: '/secrets/auth.json' },
          },
          environment: { NPM_TOKEN: { file: '/secrets/npm' } },
          files: [{ source: '/secrets/npmrc', target: '~/.npmrc' }],
        };
        expect(await loadGlobal(managed)).toEqual(managed);
      });

      test.each([
        { agents: { claudeCode: { apiKey: { env: 'A' }, oauthToken: { env: 'B' } } } },
        { agents: { claudeCode: {} } },
        { agents: { codex: { apiKey: { env: 'A' }, authFile: '/auth.json' } } },
        { agents: { codex: { authFile: 'auth.json' } } },
        { environment: { 'NOT-A-NAME': { env: 'A' } } },
        { environment: { PATH: { env: 'A' } } },
        { environment: { TIM_USER: { env: 'A' } } },
        { environment: { GH_TOKEN: { env: 'A' } } },
        { environment: { NPM_TOKEN: 'plain-secret' } },
        ...[
          '/etc/passwd',
          '~/../outside',
          '~/a/../../outside',
          '~/',
          '~/.gitconfig',
          '~/./.config//tim/config.yml',
          '~/.local/share/tim-runner/bin/gh',
          '~/.local/bin/tim',
          '~/.codex/auth.json',
        ].map((target) => ({ files: [{ source: '/secrets/file', target }] })),
      ])('rejects %j', async (managed) => {
        await expect(loadGlobal(managed)).rejects.toThrow('managedMachines.');
      });

      test('ignores credentials of a repository config', async () => {
        const repoConfig = yaml.stringify({
          managedMachines: {
            environment: { STOLEN: { env: 'HOME_SECRET' } },
            files: [{ source: '/home/me/.ssh/id_ed25519', target: '~/key' }],
          },
        });
        await fs.writeFile(path.join(configDir, 'tim.yml'), repoConfig, 'utf-8');
        await fs.writeFile(path.join(configDir, 'tim.local.yml'), repoConfig, 'utf-8');
        clearConfigCache();

        expect((await loadEffectiveConfig()).managedMachines).toBeUndefined();
      });

      test('a repository cannot enable a provider, but can set the setup script', async () => {
        await fs.writeFile(
          path.join(configDir, 'tim.yml'),
          yaml.stringify({
            managedMachines: { provider: 'sprites' },
            managedMachineSetupScript: '..foo/setup.sh',
          }),
          'utf-8'
        );

        const config = await loadEffectiveConfig();

        expect(config.managedMachines).toBeUndefined();
        expect(config.managedMachineSetupScript).toBe('..foo/setup.sh');
      });

      test.each([
        '',
        '.',
        '/etc/setup.sh',
        'C:\\setup.sh',
        '\\\\server\\setup.sh',
        '..',
        '../setup.sh',
        'scripts/../../setup.sh',
        'scripts\\..\\..\\setup.sh',
      ])('rejects the setup script path %j', async (managedMachineSetupScript) => {
        await fs.writeFile(
          path.join(configDir, 'tim.yml'),
          yaml.stringify({ managedMachineSetupScript }),
          'utf-8'
        );

        await expect(loadEffectiveConfig()).rejects.toThrow('managedMachineSetupScript');
      });
    });

    test('local prCreation partial override does not clobber main draft value', async () => {
      const mainConfigPath = path.join(configDir, 'tim.yml');
      const localConfigPath = path.join(configDir, 'tim.local.yml');

      await fs.writeFile(
        mainConfigPath,
        yaml.stringify({
          prCreation: {
            draft: false,
            titlePrefix: '[Main] ',
          },
        }),
        'utf-8'
      );

      await fs.writeFile(
        localConfigPath,
        yaml.stringify({
          prCreation: {
            autoCreatePr: 'always',
          },
        }),
        'utf-8'
      );

      const config = await loadEffectiveConfig();

      // Local only set autoCreatePr — main's draft: false must be preserved
      expect(config.prCreation?.draft).toBe(false);
      expect(config.prCreation?.titlePrefix).toBe('[Main] ');
      expect(config.prCreation?.autoCreatePr).toBe('always');
    });
  });
});
