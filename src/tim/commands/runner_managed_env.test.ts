import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { RunnerTestServer, waitUntil } from '#lib/test-utils/runner_connection.js';
import { clearAllTimCaches } from '../../testing.js';
import { closeDatabaseForTesting, openDatabase } from '../db/database.js';
import type { SpawnDetachedTimProcessOptions } from '../launch/spawn_process.js';
import type { RunnerClient } from '../runner/client.js';
import { MANAGED_SESSION_ENV_FILE } from '../runner/managed_session_env.js';
import { handleRunnerCommand } from './runner.js';

describe('the launch environment of tim runner', () => {
  let directory: string;
  let server: RunnerTestServer;
  let serverDb: ReturnType<typeof openDatabase>;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-runner-env-'));
    vi.stubEnv('HOME', directory);
    // The runner settings come only from the global config.
    vi.stubEnv('TIM_LOAD_GLOBAL_CONFIG', undefined);
    vi.stubEnv('TIM_RUNNER_SERVER_URL', undefined);
    vi.stubEnv('TIM_RUNNER_TOKEN', undefined);
    vi.stubEnv('XDG_CONFIG_HOME', path.join(directory, '.config'));
    vi.stubEnv('XDG_DATA_HOME', path.join(directory, '.local/share'));
    vi.stubEnv('XDG_CACHE_HOME', path.join(directory, '.cache'));
    closeDatabaseForTesting();
    clearAllTimCaches();
    serverDb = openDatabase(':memory:');
    server = new RunnerTestServer(serverDb);
    await fs.mkdir(path.join(directory, '.config/tim'), { recursive: true });
    await fs.writeFile(
      path.join(directory, MANAGED_SESSION_ENV_FILE),
      JSON.stringify({
        agent: { CLAUDE_CODE_OAUTH_TOKEN: 'oauth-token' },
        environment: { NPM_TOKEN: 'npm-token', TIM_LAUNCH_REQUEST_ID: 'not-this' },
      })
    );
  });

  afterEach(async () => {
    server.stop();
    serverDb.close(false);
    closeDatabaseForTesting();
    clearAllTimCaches();
    vi.unstubAllEnvs();
    await fs.rm(directory, { recursive: true, force: true });
  });

  async function launchEnvironment(
    managed: boolean
  ): Promise<SpawnDetachedTimProcessOptions['envOverrides']> {
    const token = server.addHost('box');
    await fs.writeFile(
      path.join(directory, '.config/tim/config.yml'),
      JSON.stringify({ runner: { serverUrl: server.url, hostId: 'box', token, managed } })
    );
    const spawned: SpawnDetachedTimProcessOptions[] = [];
    let client: RunnerClient | undefined;
    const running = handleRunnerCommand(
      {},
      {
        onClient: (created) => (client = created),
        launchOptions: {
          spawn: async (options) => {
            spawned.push(options);
            return { success: true };
          },
        },
      }
    );
    try {
      await waitUntil(() => server.hub.isOnline('box'));
      const chatId = randomUUID();
      const result = await server.client.requestLaunch('box', {
        kind: 'chat',
        target: { type: 'directory', path: directory },
        chatId,
        prompt: 'hello',
        executor: 'claude',
      });
      expect(result).toMatchObject({ ok: true });
      expect(spawned[0].envOverrides?.TIM_LAUNCH_REQUEST_ID).toBe(chatId);
      return spawned[0].envOverrides;
    } finally {
      client?.stop();
      await running;
    }
  }

  test('a managed machine gets its variables and all permissions', async () => {
    expect(await launchEnvironment(true)).toMatchObject({
      CLAUDE_CODE_OAUTH_TOKEN: 'oauth-token',
      NPM_TOKEN: 'npm-token',
      ALLOW_ALL_TOOLS: 'true',
    });
  });

  test('an ordinary runner gets neither, also with the file', async () => {
    const env = await launchEnvironment(false);
    expect(env).not.toHaveProperty('ALLOW_ALL_TOOLS');
    expect(env).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
    expect(env).not.toHaveProperty('NPM_TOKEN');
  });
});
