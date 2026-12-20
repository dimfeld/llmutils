import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as yaml from 'js-yaml';
import { runWithLogger } from '../../logging.js';
import { createRecordingAdapter } from '../../logging/test_helpers.js';
import {
  clearConfigCache,
  loadConfig,
  loadEffectiveConfig,
  loadGlobalConfigForNotifications,
} from '../configLoader.js';
import type { TimConfig } from '../configSchema.js';
import { ensureNodeId, getLocalNodeId } from './config.js';

describe('node ID config', () => {
  let tempDir: string;
  let globalConfigPath: string;
  let originalXdgConfigHome: string | undefined;
  let originalLoadGlobalConfig: string | undefined;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-node-id-config-test-'));
    originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
    originalLoadGlobalConfig = process.env.TIM_LOAD_GLOBAL_CONFIG;
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'xdg');
    delete process.env.TIM_LOAD_GLOBAL_CONFIG;
    globalConfigPath = path.join(process.env.XDG_CONFIG_HOME, 'tim', 'config.yml');
    await fs.mkdir(path.dirname(globalConfigPath), { recursive: true });
    clearConfigCache();
  });

  afterEach(async () => {
    if (originalXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    }
    if (originalLoadGlobalConfig === undefined) {
      delete process.env.TIM_LOAD_GLOBAL_CONFIG;
    } else {
      process.env.TIM_LOAD_GLOBAL_CONFIG = originalLoadGlobalConfig;
    }
    clearConfigCache();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function writeRepoConfig(content: Record<string, unknown>): Promise<string> {
    const repoConfigPath = path.join(tempDir, 'repo-tim.yml');
    await fs.writeFile(repoConfigPath, yaml.dump(content), 'utf-8');
    return repoConfigPath;
  }

  async function collectWarnings(run: () => Promise<void>): Promise<string[]> {
    const { adapter, calls } = createRecordingAdapter();
    await runWithLogger(adapter, run);
    return calls.filter((call) => call.method === 'warn').map((call) => call.args.join(' '));
  }

  describe('ensureNodeId', () => {
    test('generates a top-level nodeId, saves it, and keeps the other settings', async () => {
      await fs.writeFile(globalConfigPath, yaml.dump({ githubUsername: 'someone' }), 'utf-8');
      const config: TimConfig = {};
      const nodeId = await ensureNodeId(config);
      expect(nodeId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      );
      expect(config.nodeId).toBe(nodeId);
      expect(yaml.load(await fs.readFile(globalConfigPath, 'utf-8'))).toEqual({
        githubUsername: 'someone',
        nodeId,
      });
      await expect(getLocalNodeId(await loadConfig(globalConfigPath))).resolves.toBe(nodeId);
    });

    test('creates the global config file when it does not exist', async () => {
      await fs.rm(path.dirname(globalConfigPath), { recursive: true });
      const nodeId = await ensureNodeId({});
      expect((await loadConfig(globalConfigPath)).nodeId).toBe(nodeId);
    });

    test('returns the nodeId of the loaded config without a file write', async () => {
      await expect(ensureNodeId({ nodeId: 'preset-node-id' })).resolves.toBe('preset-node-id');
      await expect(fs.access(globalConfigPath)).rejects.toThrow();
    });

    test.each([
      ['nodeId', 'nodeId: file-node # comment\n'],
      ['sync.nodeId', 'sync:\n    role: main # comment\n    nodeId: file-node\n'],
    ])('uses %s of the config file and does not change the file', async (_name, content) => {
      await fs.writeFile(globalConfigPath, content, 'utf-8');
      await expect(ensureNodeId({})).resolves.toBe('file-node');
      expect(await fs.readFile(globalConfigPath, 'utf-8')).toBe(content);
    });
  });

  describe('old sync section', () => {
    test('nodeId has priority over sync.nodeId', async () => {
      await fs.writeFile(globalConfigPath, 'nodeId: new\nsync:\n  nodeId: old\n', 'utf-8');
      const config = await loadEffectiveConfig(await writeRepoConfig({}));
      expect(config.nodeId).toBe('new');
    });

    test.each([
      ['old main config', 'sync:\n  role: main\n  nodeId: didev\n  allowedNodes: []\n', 'didev'],
      [
        'invalid values',
        'sync:\n  role: 7\n  nodeId: didev\n  nodeToken: a\n  nodeTokenEnv: B\n',
        'didev',
      ],
      ['nodeId that is not a string', 'sync:\n  nodeId: 12\n', undefined],
      ['empty nodeId', "sync:\n  role: main\n  nodeId: ''\n", undefined],
      ['string', 'sync: enabled\n', undefined],
      ['list', 'sync: [a, b]\n', undefined],
    ])(
      'loads many times with one warning and no file change: %s',
      async (_name, content, nodeId) => {
        await fs.writeFile(globalConfigPath, content, 'utf-8');
        const repoConfigPath = await writeRepoConfig({ githubUsername: 'octocat' });
        const otherDir = path.join(tempDir, 'other');
        await fs.mkdir(otherDir);
        const otherConfigPath = path.join(otherDir, 'tim.yml');
        await fs.writeFile(otherConfigPath, '{}', 'utf-8');

        const warnings = await collectWarnings(async () => {
          const config = await loadEffectiveConfig(repoConfigPath);
          expect(config.nodeId).toBe(nodeId);
          expect(config.githubUsername).toBe('octocat');
          expect(config).not.toHaveProperty('sync');
          await loadEffectiveConfig(otherConfigPath);
          expect((await loadGlobalConfigForNotifications()).nodeId).toBe(nodeId);
          if (nodeId) {
            await expect(getLocalNodeId(config)).resolves.toBe(nodeId);
          }
        });

        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain('Node sync was removed');
        expect(warnings[0]).toContain('delete the `sync` section');
        expect(warnings[0]).toContain('top-level `nodeId`');
        expect(await fs.readFile(globalConfigPath, 'utf-8')).toBe(content);
      }
    );

    test.each([
      ['only nodeId', 'sync:\n  nodeId: didev\n', 'didev'],
      ['empty section', 'sync:\n', undefined],
      ['no section', 'nodeId: didev\n', 'didev'],
    ])('gives no warning: %s', async (_name, content, nodeId) => {
      await fs.writeFile(globalConfigPath, content, 'utf-8');
      const repoConfigPath = await writeRepoConfig({});
      const warnings = await collectWarnings(async () => {
        expect((await loadEffectiveConfig(repoConfigPath)).nodeId).toBe(nodeId);
      });
      expect(warnings).toEqual([]);
    });
  });

  describe('global config only', () => {
    test.each([
      ['with a global ID', 'nodeId: global-node\n', 'global-node'],
      ['without a global ID', 'githubUsername: someone\n', undefined],
    ])(
      'repository and local configs cannot set the node ID %s',
      async (_name, content, expectedNodeId) => {
        await fs.writeFile(globalConfigPath, content, 'utf-8');
        const repoConfigPath = await writeRepoConfig({
          nodeId: 'attacker-node',
          sync: { role: 'main', nodeId: 'attacker-node' },
          branchPrefix: 'repo/',
        });
        await fs.writeFile(
          path.join(tempDir, 'tim.local.yml'),
          yaml.dump({ nodeId: 'local-node', sync: { nodeId: 'local-node' } }),
          'utf-8'
        );

        const warnings = await collectWarnings(async () => {
          const config = await loadEffectiveConfig(repoConfigPath);
          expect(config.nodeId).toBe(expectedNodeId);
          expect(config.branchPrefix).toBe('repo/');
        });
        expect(warnings).toEqual([]);
      }
    );

    test('an invalid nodeId in a repository config does not stop the load', async () => {
      const config = await loadEffectiveConfig(
        await writeRepoConfig({ nodeId: 7, githubUsername: 'octocat' })
      );
      expect(config.githubUsername).toBe('octocat');
      expect(config.nodeId).toBeUndefined();
    });

    test('--config with the path of the global config keeps the node ID', async () => {
      await fs.writeFile(globalConfigPath, 'nodeId: laptop\n', 'utf-8');
      expect((await loadEffectiveConfig(globalConfigPath)).nodeId).toBe('laptop');
    });
  });
});
