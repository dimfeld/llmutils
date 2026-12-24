import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { TimConfig } from '$tim/configSchema.js';
import { MANAGED_SESSION_ENV_FILE } from '$tim/runner/managed_session_env.js';
import {
  readAgentSupply,
  supplyAgentCredentials,
  type ManagedExecutor,
} from './agent_credentials.js';
import { createManagedGuest, type ManagedGuest } from './managed_guest.test-helpers.js';

const CLAUDE_TOKEN = 'claude-oauth-secret';
const CODEX_AUTH = '{"tokens":"codex-refresh-secret"}';

let guest: ManagedGuest;

const serverFile = (name: string): string => path.join(guest.directory, name);
const guestFile = (name: string): Promise<string> =>
  fs.readFile(path.join(guest.home, name), 'utf8');
const mode = async (name: string): Promise<number> =>
  (await fs.stat(path.join(guest.home, name))).mode & 0o777;

function config(managedMachines: Record<string, unknown> = {}): TimConfig {
  return {
    managedMachines: {
      agents: {
        claudeCode: { oauthToken: { env: 'TEST_CLAUDE_TOKEN' } },
        codex: { authFile: serverFile('auth.json') },
      },
      ...managedMachines,
    },
  } as TimConfig;
}

async function supply(executors: ManagedExecutor[], settings: TimConfig = config()): Promise<void> {
  await supplyAgentCredentials(
    guest.adapter,
    guest.machineId,
    await readAgentSupply(settings, executors)
  );
}

describe.skipIf(process.platform !== 'linux')('agent credentials', { timeout: 60_000 }, () => {
  beforeEach(async () => {
    guest = await createManagedGuest();
    await guest.installFakeTools();
    await fs.writeFile(serverFile('auth.json'), CODEX_AUTH);
    await fs.writeFile(serverFile('npmrc'), 'registry=example');
    await fs.writeFile(serverFile('unrelated'), 'not-for-the-machine');
    vi.stubEnv('TEST_CLAUDE_TOKEN', CLAUDE_TOKEN);
    vi.stubEnv('TEST_NPM_TOKEN', 'npm-secret-value');
    vi.stubEnv('TEST_UNRELATED', 'not-for-the-machine');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await guest.stop();
  });

  test('supplies only the listed executor, and only the configured variables and files', async () => {
    await supply(
      ['claude-code'],
      config({
        environment: { NPM_TOKEN: { env: 'TEST_NPM_TOKEN' } },
        files: [{ source: serverFile('npmrc'), target: '~/.config/npm/npmrc' }],
      })
    );

    expect(JSON.parse(await guestFile(MANAGED_SESSION_ENV_FILE))).toEqual({
      agent: { CLAUDE_CODE_OAUTH_TOKEN: CLAUDE_TOKEN },
      environment: { NPM_TOKEN: 'npm-secret-value' },
    });
    expect(await mode(MANAGED_SESSION_ENV_FILE)).toBe(0o600);
    expect(await guestFile('.config/npm/npmrc')).toBe('registry=example');
    expect(await mode('.config/npm/npmrc')).toBe(0o600);
    await expect(guestFile('.codex/auth.json')).rejects.toThrow('ENOENT');
    const commands = JSON.stringify(
      guest.sprites.requests.map(({ url, body }) => ({ url, argv: body.argv, env: body.env }))
    );
    expect(commands).not.toContain('not-for-the-machine');
    // The secret is only in `env`, never in a command or a URL.
    const argv = JSON.stringify(guest.sprites.requests.map(({ url, body }) => [url, body.argv]));
    expect(argv).not.toContain(CLAUDE_TOKEN);
  });

  test('an Anthropic API key also sets CLAUDE_API, and removed settings disappear', async () => {
    await supply(['claude-code'], config({ environment: { A: { env: 'TEST_NPM_TOKEN' } } }));
    await supply(
      ['claude-code'],
      config({ agents: { claudeCode: { apiKey: { env: 'TEST_CLAUDE_TOKEN' } } } })
    );

    expect(JSON.parse(await guestFile(MANAGED_SESSION_ENV_FILE))).toEqual({
      agent: { ANTHROPIC_API_KEY: CLAUDE_TOKEN, CLAUDE_API: 'true' },
      environment: {},
    });
  });

  test('keeps the auth.json that Codex changed, until the server file changes', async () => {
    await supply(['codex-cli']);
    expect(await guestFile('.codex/auth.json')).toBe(CODEX_AUTH);
    expect(await mode('.codex/auth.json')).toBe(0o600);
    expect(JSON.parse(await guestFile(MANAGED_SESSION_ENV_FILE)).agent).toEqual({});

    await fs.writeFile(path.join(guest.home, '.codex/auth.json'), 'rotated');
    await supply(['codex-cli']);
    expect(await guestFile('.codex/auth.json')).toBe('rotated');

    await fs.writeFile(serverFile('auth.json'), '{"tokens":"new-login"}');
    await supply(['codex-cli']);
    expect(await guestFile('.codex/auth.json')).toBe('{"tokens":"new-login"}');
  });

  test('logs Codex in with an API key on stdin, and later uploads the auth file again', async () => {
    await supply(['codex-cli']);
    await supply(
      ['codex-cli'],
      config({ agents: { codex: { apiKey: { env: 'TEST_NPM_TOKEN' } } } })
    );
    expect(await guestFile('.codex/auth.json')).toBe('key:npm-secret-value');
    expect(JSON.stringify(guest.sprites.requests.map(({ url }) => url))).not.toContain(
      'npm-secret-value'
    );

    await supply(['codex-cli']);
    expect(await guestFile('.codex/auth.json')).toBe(CODEX_AUTH);
  });

  test.each<[ManagedExecutor, Record<string, unknown>, string]>([
    ['claude-code', { agents: {} }, 'managedMachines.agents.claudeCode is not set'],
    ['codex-cli', { agents: {} }, 'managedMachines.agents.codex is not set'],
    [
      'claude-code',
      { agents: { claudeCode: { oauthToken: { env: 'TEST_NOT_SET' } } } },
      'managedMachines.agents.claudeCode.oauthToken: The environment variable TEST_NOT_SET is not set',
    ],
    [
      'codex-cli',
      { agents: { codex: { authFile: '/nonexistent/auth.json' } } },
      'managedMachines.agents.codex.authFile: Could not read the file /nonexistent/auth.json: ENOENT',
    ],
  ])(
    'a missing credential of %s fails before anything is sent',
    async (executor, settings, text) => {
      const before = guest.sprites.requests.length;

      await expect(supply([executor], config(settings))).rejects.toThrow(text);

      expect(guest.sprites.requests).toHaveLength(before);
    }
  );

  test('a failed login check names the executor, without the secret', async () => {
    await fs.writeFile(path.join(guest.fakeDir, 'refuse-login'), '');

    const error = await supply(
      ['codex-cli'],
      config({ agents: { codex: { apiKey: { env: 'TEST_NPM_TOKEN' } } } })
    ).catch((error: Error) => error.message);

    expect(error).toContain('The login check of codex-cli failed');
    expect(error).toContain('[redacted]');
    expect(error).not.toContain('npm-secret-value');
  });
});
