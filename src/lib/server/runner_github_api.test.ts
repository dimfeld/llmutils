import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { upsertAppInstallation } from '$common/github/app_auth.js';
import type { TimConfig } from '$tim/configSchema.js';
import { openDatabase } from '$tim/db/database.js';
import { createRunnerHost, revokeHost } from '$tim/db/host.js';
import {
  createManagedMachine,
  linkManagedMachineHost,
  setManagedMachinePhase,
  type ManagedMachinePhase,
} from '$tim/db/managed_machine.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { handleRunnerApiRequest } from './runner_api.js';
import type { MintRepositoryToken } from './runner_github_api.js';
import { RunnerHub } from './runner_hub.js';

const PERSONAL_TOKEN = 'ghp_personal_server_token';
const ENV = {
  TIM_GITHUB_APP_PRIVATE_KEY: 'FAKE-PRIVATE-KEY',
  TIM_GITHUB_APP_PRIVATE_KEY_PATH: undefined,
  TIM_GITHUB_APP_INSTALLATION_ID: undefined,
  GITHUB_TOKEN: PERSONAL_TOKEN,
};

let appNumber = 0;

describe('runner API: github-token', () => {
  let db: Database;
  let hub: RunnerHub;
  let token: string;
  let machineId: string;
  let projectId: number;
  let mints: string[];
  let mint: MintRepositoryToken;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    // A new App for each test, because repository tokens stay in memory.
    const appId = `api-app-${++appNumber}`;
    for (const [name, value] of Object.entries({ ...ENV, TIM_GITHUB_APP_ID: appId })) {
      savedEnv[name] = process.env[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    db = openDatabase(':memory:');
    hub = new RunnerHub(db, {
      serverHost: { hostId: 'server-node', name: 'server', platform: 'linux', version: 'v1' },
    });
    projectId = getOrCreateProject(db, 'github.com__acme__app', { origin: 'created' }).id;
    getOrCreateProject(db, 'github.com__acme__secret', { origin: 'created' });
    upsertAppInstallation({ appId, installationId: 5, account: 'acme' }, db);
    token = createRunnerHost(db, { name: 'machine', hostId: 'machine' }).token;
    machineId = createManagedMachine(db, {
      provider: 'sprites',
      resourceName: 'machine',
      ownerId: 'server',
      projectId,
    }).id;
    linkManagedMachineHost(db, machineId, 'machine');
    mints = [];
    mint = async (_credentials, repositoryName) => {
      mints.push(repositoryName);
      return {
        token: `ghs_app_${repositoryName}`,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      };
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close(false);
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  async function request(
    body: unknown = {},
    bearer: string = token
  ): Promise<{ status: number; body: any; headers: Headers }> {
    const response = await handleRunnerApiRequest(
      new Request('http://server:8123/tim-runner/api/github-token', {
        method: 'POST',
        headers: { Authorization: `Bearer ${bearer}` },
        body: JSON.stringify(body),
      }),
      { db, config: {} as TimConfig, hub, mintRepositoryToken: mint }
    );
    return { status: response.status, body: await response.json(), headers: response.headers };
  }

  async function expectRefused(message: string, bearer: string = token): Promise<void> {
    const response = await request({}, bearer);
    expect(response.status).toBe(403);
    expect(response.body.error).toContain(message);
    expect(JSON.stringify(response.body)).not.toContain(PERSONAL_TOKEN);
    expect(mints).toEqual([]);
  }

  test('gives the assigned host a token for its repository', async () => {
    const response = await request();

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.body).toEqual({
      ok: true,
      token: 'ghs_app_app',
      expiresAt: expect.any(String),
      repository: 'acme/app',
    });
    expect(mints).toEqual(['app']);
  });

  test.each([{ project: 'github.com__acme__secret' }, { repository: 'acme/secret' }])(
    'does not accept a request that names something: %o',
    async (body) => {
      expect((await request(body)).status).toBe(400);
      expect(mints).toEqual([]);
    }
  );

  test('refuses a host that is not a managed machine', async () => {
    const other = createRunnerHost(db, { name: 'laptop', hostId: 'laptop' }).token;
    await expectRefused('not a managed machine', other);
  });

  test('refuses a machine without a project', async () => {
    db.prepare('UPDATE managed_machine SET project_id = NULL').run();
    await expectRefused('has no project');
  });

  test.each([
    ['destroying', 'being destroyed'],
    ['destroyed', 'not a managed machine'],
  ] satisfies Array<[ManagedMachinePhase, string]>)('refuses a %s machine', async (phase, text) => {
    setManagedMachinePhase(db, machineId, phase);
    await expectRefused(text);
  });

  test('refuses a revoked host', async () => {
    revokeHost(db, 'machine');
    await expectRefused('revoked');
  });

  test.each([
    ['revoked', () => revokeHost(db, 'machine')],
    ['destroyed', () => setManagedMachinePhase(db, machineId, 'destroying')],
  ])('does not answer with a token when the host is %s during the mint', async (_name, change) => {
    const fakeMint = mint;
    mint = async (credentials, repositoryName) => {
      change();
      return fakeMint(credentials, repositoryName);
    };
    const response = await request();
    expect(response.status).toBe(403);
    expect(JSON.stringify(response.body)).not.toContain('ghs_app');
  });

  test('refuses a project without an installation with a message that says what to do', async () => {
    db.prepare('DELETE FROM github_app_installation').run();
    await expectRefused('Install the App on acme');
  });

  test('hides the details of a failed mint in the answer and in the log', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    mint = async () => {
      throw Object.assign(new Error('bad FAKE-PRIVATE-KEY eyJhbGciOi.fake.jwt'), {
        status: 422,
        request: { headers: { authorization: 'bearer eyJhbGciOi.fake.jwt' } },
      });
    };

    const response = await request();

    expect(response.status).toBe(502);
    expect(response.body.error).toContain('GitHub HTTP status 422');
    const output = JSON.stringify([response.body, logged.mock.calls]);
    expect(output).not.toMatch(/FAKE-PRIVATE-KEY|eyJ|ghp_/);
    expect(logged).toHaveBeenCalledTimes(1);
  });
});
