/**
 * The managed launch service with the fake provider, a fake machine, and real preparation steps,
 * `tim runner`, `tim` commands, and session relay.
 */
import { cpSync, mkdirSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { vi } from 'vitest';

import { RunnerTestServer } from '#lib/test-utils/runner_connection.js';
import type { TimConfig } from '$tim/configSchema.js';
import { setManagedMachinePhase } from '$tim/db/managed_machine.js';
import {
  createFakeOrigin,
  createManagedGuest,
  FAKE_TAILNET_TAG,
  FAKE_TAILSCALE,
  FAKE_TAILSCALED,
  writeExecutable,
  type FakeOrigin,
  type ManagedGuest,
} from './managed_guest.test-helpers.js';
import { ManagedLaunchService } from './managed_launch_service.js';

const REVISION = 'a'.repeat(40);
const TIM_SOURCE = path.resolve('src/tim/tim.ts');

export interface ManagedServiceFixture {
  guest: ManagedGuest;
  server: RunnerTestServer;
  origin: FakeOrigin;
  service: ManagedLaunchService;
  config: TimConfig;
  /** `refuse-up` in this directory makes the tailnet join fail. */
  tailscaleDir: string;
  /** Moves the clock of the deadlines ahead. */
  clock: { offset: number };
  /** Stops the service, and starts a new one on the same database, as a server restart does. */
  restart: () => ManagedLaunchService;
  stop: () => Promise<void>;
}

export interface ManagedServiceFixtureOptions {
  /** The shell command of the fake `claude`, which gets the arguments of tim. */
  claude: string;
  /** More variables of the sessions. */
  environment?: Record<string, string>;
  /** Each machine gets its own files, so that several machines can run at the same time. */
  separateMachines?: boolean;
  /** Set no limit of the provider, so that the documented defaults apply. Default: one machine. */
  defaultLimits?: boolean;
}

/** The processes of the fake machine: those with its home directory and all given entries. */
export async function listGuestPids(
  guest: Pick<ManagedGuest, 'home'>,
  ...entries: string[]
): Promise<number[]> {
  const pids: number[] = [];
  const wanted = [`HOME=${guest.home}`, ...entries];
  for (const entry of await fs.readdir('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    const environ = await fs.readFile(`/proc/${entry}/environ`, 'utf8').catch(() => '');
    const values = environ.split('\0');
    if (wanted.every((value) => values.includes(value))) pids.push(Number(entry));
  }
  return pids;
}

export async function createManagedServiceFixture(
  options: ManagedServiceFixtureOptions
): Promise<ManagedServiceFixture> {
  vi.stubEnv('TEST_CLAUDE_TOKEN', 'claude-oauth-secret');
  vi.stubEnv('TEST_NPM_TOKEN', 'npm-secret-value');
  const environment: Record<string, { env: string }> = { NPM_TOKEN: { env: 'TEST_NPM_TOKEN' } };
  for (const [name, value] of Object.entries(options.environment ?? {})) {
    vi.stubEnv(`TEST_SESSION_${name}`, value);
    environment[name] = { env: `TEST_SESSION_${name}` };
  }
  const guest = await createManagedGuest(
    'example.test__owner__repo',
    'git@example.test:owner/repo.git'
  );
  // The queue makes its own machines.
  setManagedMachinePhase(guest.db, guest.machineId, 'destroyed');
  await guest.installFakeTools();
  await guest.link('mknod');

  const tailscaleDir = path.join(guest.directory, 'tailscale');
  await fs.mkdir(tailscaleDir);
  guest.sprites.defaultEnv = { ...guest.env, FAKE_TS_DIR: tailscaleDir };
  await writeExecutable(path.join(guest.binDir, 'tailscale'), FAKE_TAILSCALE);
  await writeExecutable(path.join(guest.binDir, 'tailscaled'), FAKE_TAILSCALED);
  await writeExecutable(
    guest.executable,
    `#!/bin/sh\nexec '${Bun.which('bun')}' --define '__TIM_BUILD_REVISION__="${REVISION}"' run '${TIM_SOURCE}' "$@"\n`
  );
  await writeExecutable(
    path.join(guest.home, '.local/bin/claude'),
    `#!/bin/sh\nif [ "$1 $2" = "auth status" ]; then exit 0; fi\nexec ${options.claude} "$@"\n`
  );
  const origin = await createFakeOrigin(guest);
  const homes = [guest.home];
  if (options.separateMachines) {
    guest.sprites.newSpriteEnv = (name) => {
      const root = path.join(guest.directory, 'machines', name);
      const home = path.join(root, 'home');
      const tmp = path.join(root, 'tmp');
      const tailscale = path.join(root, 'tailscale');
      for (const directory of [tmp, tailscale]) mkdirSync(directory, { recursive: true });
      cpSync(guest.home, home, { recursive: true, verbatimSymlinks: true });
      homes.push(home);
      return {
        ...guest.sprites.defaultEnv,
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, '.config'),
        XDG_DATA_HOME: path.join(home, '.local/share'),
        XDG_CACHE_HOME: path.join(home, '.cache'),
        XDG_STATE_HOME: path.join(home, '.local/state'),
        TMPDIR: tmp,
        FAKE_TS_DIR: tailscale,
      };
    };
  }

  const tailscaleApi = Bun.serve({
    port: 0,
    fetch: (request) =>
      Response.json(
        new URL(request.url).pathname.endsWith('/oauth/token')
          ? { access_token: 'ts-access-token' }
          : { id: 'key', key: 'tskey-auth-test-secret' }
      ),
  });
  const server = new RunnerTestServer(guest.db, {
    onSessionSync: () => service.handleSessionSync(),
    onDeliveryReport: (hostId, report) => service.applyDeliveryReport(hostId, report),
    onUnclaimedResult: (hostId, requestId, result) =>
      service.applyRemoteResult(hostId, requestId, result),
  });
  const clientSecret = path.join(guest.directory, 'client-secret');
  await fs.writeFile(clientSecret, 'ts-client-secret\n');
  const config = {
    managedMachines: {
      provider: 'sprites',
      providers: { sprites: options.defaultLimits ? {} : { maxActiveMachines: 1 } },
      runnerUrl: server.url,
      tailscale: {
        clientId: 'client-id',
        clientSecret: { file: clientSecret },
        tag: FAKE_TAILNET_TAG,
      },
      agents: { claudeCode: { oauthToken: { env: 'TEST_CLAUDE_TOKEN' } } },
      environment,
    },
  } as TimConfig;
  const clock = { offset: 0 };
  const createService = (): ManagedLaunchService => {
    const created = new ManagedLaunchService(
      {
        db: guest.db,
        config,
        hub: server.hub,
        client: server.client,
        manager: server.manager,
        preparation: {
          installRunner: async () => ({
            revision: REVISION,
            platform: { os: 'linux', cpu: 'x64' },
            executablePath: guest.executable,
            built: false,
          }),
          enrollment: {
            tailscaleApi: { baseUrl: `http://localhost:${tailscaleApi.port}` },
            tailnet: {
              binDir: guest.binDir,
              stateDir: path.join(guest.directory, 'ts-state'),
              socketPath: path.join(guest.directory, 'tailscaled.sock'),
              tunPath: '/dev/null',
              onlineTimeoutMs: 200,
              pollIntervalMs: 20,
            },
            connectTimeoutMs: 30_000,
            probeTimeoutMs: 2_000,
          },
          tools: { binDir: guest.binDir },
        },
        // The tests call `tick()` themselves.
        tickIntervalMs: 60 * 60_000,
        now: () => Date.now() + clock.offset,
        exitCheckDelayMs: 100,
      },
      guest.adapter,
      'server'
    );
    created.start();
    return created;
  };
  let service = createService();

  return {
    guest,
    server,
    origin,
    service,
    config,
    tailscaleDir,
    clock,
    restart: () => {
      service.stop();
      service = createService();
      return service;
    },
    stop: async () => {
      vi.unstubAllEnvs();
      service.stop();
      for (const home of homes) {
        for (const pid of await listGuestPids({ home })) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // It already ended.
          }
        }
      }
      server.stop();
      await tailscaleApi.stop(true);
      await guest.stop();
    },
  };
}
