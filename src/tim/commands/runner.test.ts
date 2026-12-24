import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { RunnerTestServer } from '#lib/test-utils/runner_connection.js';
import { hashToken } from '../../common/token_hash.js';
import { clearConfigCache } from '../configLoader.js';
import { openDatabase } from '../db/database.js';
import { checkRunner, handleRunnerConfigureCommand, writeRunnerConfig } from './runner.js';

describe('tim runner configure', () => {
  let tempDir: string;
  let originalXdg: string | undefined;
  let configPath: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-runner-config-'));
    originalXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = tempDir;
    configPath = path.join(tempDir, 'tim', 'config.yml');
  });

  afterEach(async () => {
    if (originalXdg === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdg;
    }
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('writes the runner section, keeps other keys, and sets mode 0600', async () => {
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(
      configPath,
      yaml.dump({
        nodeId: 'node-1',
        headless: { url: 'ws://localhost:8123' },
        runner: { serverUrl: 'ws://old:1', hostId: 'old', token: 'old', name: 'Old' },
      }),
      { mode: 0o644 }
    );

    const result = await writeRunnerConfig({
      server: 'ws://server.tailnet:8123',
      hostId: 'laptop',
      token: 'timh_abc',
      name: 'Laptop',
    });

    expect(result.configPath).toBe(configPath);
    expect(yaml.load(await fs.readFile(configPath, 'utf-8'))).toEqual({
      nodeId: 'node-1',
      headless: { url: 'ws://localhost:8123' },
      runner: {
        serverUrl: 'ws://server.tailnet:8123',
        hostId: 'laptop',
        token: 'timh_abc',
        name: 'Laptop',
      },
    });
    expect((await fs.stat(configPath)).mode & 0o777).toBe(0o600);
  });

  test('creates the file and uses the hostname as the default name', async () => {
    await writeRunnerConfig({ server: 'wss://server', hostId: 'box', token: 'timh_x' });

    const written = yaml.load(await fs.readFile(configPath, 'utf-8')) as {
      runner: { name: string };
    };
    expect(written.runner.name).toBe(os.hostname());
    expect((await fs.stat(configPath)).mode & 0o777).toBe(0o600);
  });

  test('takes the token from TIM_RUNNER_TOKEN, and needs one of the two', async () => {
    const original = process.env.TIM_RUNNER_TOKEN;
    try {
      delete process.env.TIM_RUNNER_TOKEN;
      await expect(
        handleRunnerConfigureCommand({ server: 'ws://server', hostId: 'box' })
      ).rejects.toThrow('--token or in TIM_RUNNER_TOKEN');

      process.env.TIM_RUNNER_TOKEN = 'timh_from_env';
      await handleRunnerConfigureCommand({ server: 'ws://server', hostId: 'box' });
      expect(await fs.readFile(configPath, 'utf-8')).toContain('timh_from_env');
    } finally {
      if (original === undefined) delete process.env.TIM_RUNNER_TOKEN;
      else process.env.TIM_RUNNER_TOKEN = original;
    }
  });

  test('check tells whether the server accepts the settings', async () => {
    const db = openDatabase(':memory:');
    const server = new RunnerTestServer(db);
    const savedEnv = { ...process.env };
    delete process.env.TIM_RUNNER_TOKEN;
    delete process.env.TIM_RUNNER_SERVER_URL;
    process.env.TIM_LOAD_GLOBAL_CONFIG = '1';
    try {
      expect(await checkRunner({})).toMatchObject({
        status: 'not_configured',
        hostId: null,
        tokenHash: null,
      });

      const token = server.addHost('box');
      clearConfigCache();
      await writeRunnerConfig({ server: server.url, hostId: 'box', token });
      const result = await checkRunner({});
      expect(result).toMatchObject({
        status: 'ok',
        hostId: 'box',
        serverUrl: server.url,
        tokenHash: hashToken(token),
      });
      expect(JSON.stringify(result)).not.toContain(token);

      await writeRunnerConfig({ server: server.url, hostId: 'box', token: 'timh_wrong' });
      clearConfigCache();
      const refused = await checkRunner({});
      expect(refused.status).toBe('refused');
      expect(JSON.stringify(refused)).not.toContain('timh_wrong');

      await writeRunnerConfig({ server: 'ws://127.0.0.1:1', hostId: 'box', token });
      clearConfigCache();
      expect((await checkRunner({})).status).toBe('unreachable');
    } finally {
      process.env = savedEnv;
      server.stop();
      db.close(false);
    }
  });

  test('rejects invalid values and does not write the file', async () => {
    await expect(
      writeRunnerConfig({ server: 'http://server', hostId: 'box', token: 'timh_x' })
    ).rejects.toThrow('serverUrl');
    await expect(
      writeRunnerConfig({ server: 'ws://server', hostId: 'Bad Id', token: 'timh_x' })
    ).rejects.toThrow('hostId');
    await expect(fs.stat(configPath)).rejects.toThrow();
  });
});
