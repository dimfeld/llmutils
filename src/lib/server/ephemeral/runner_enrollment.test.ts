import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { RunnerTestServer, waitUntil } from '#lib/test-utils/runner_connection.js';
import type { TimConfig } from '$tim/configSchema.js';
import { openDatabase } from '$tim/db/database.js';
import { getHost, listHosts } from '$tim/db/host.js';
import { getManagedMachine } from '$tim/db/managed_machine.js';
import { getOrCreateProject } from '$tim/db/project.js';
import {
  FAKE_ORGANIZATION,
  FAKE_TOKEN,
  FakeSprites,
  type FakeSprite,
} from './fake_sprites.test-helpers.js';
import { enrollRunner, retireRunner, type EnrollRunnerInput } from './runner_enrollment.js';
import { SpritesAdapter } from './sprites_adapter.js';
import { SpritesClient } from './sprites_client.js';
import { ensureTailnetMembership, type TailnetOptions } from './tailnet_join.js';

const TAG = 'tag:tim-runner';
const CLIENT_SECRET = 'ts-client-secret';
const ACCESS_TOKEN = 'ts-access-token';
const REVISION = 'a'.repeat(40);
const TIM_SOURCE = path.resolve('src/tim/tim.ts');

/** The guest commands see only these programs, so they cannot reach the real tailscale. */
const GUEST_TOOLS = [
  'bash',
  'cat',
  'curl',
  'dirname',
  'git',
  'grep',
  'gzip',
  'head',
  'install',
  'mkdir',
  'mknod',
  'mktemp',
  'mv',
  'rm',
  'sed',
  'setsid',
  'sh',
  'sha256sum',
  'sleep',
  'tail',
  'tar',
  'tr',
  'uname',
];

const FAKE_TAILSCALED = `#!/bin/sh
env >"$FAKE_TS_DIR/daemon-env"
echo $$ >"$FAKE_TS_DIR/daemon.pid"
exec sleep 600
`;

const FAKE_TAILSCALE = `#!/bin/sh
shift
command=$1
shift
kill -0 "$(cat "$FAKE_TS_DIR/daemon.pid" 2>/dev/null)" 2>/dev/null || exit 1
case $command in
  status)
    cat "$FAKE_TS_DIR/status.json" 2>/dev/null || echo '{"BackendState":"NeedsLogin"}' ;;
  up)
    echo "$*" >>"$FAKE_TS_DIR/up-args"
    for argument; do
      case $argument in --auth-key=file:*) key=$(cat "\${argument#--auth-key=file:}") ;; esac
    done
    echo "$key" >>"$FAKE_TS_DIR/keys"
    if [ -e "$FAKE_TS_DIR/refuse-up" ]; then echo "invalid key: $key" >&2; exit 1; fi
    echo '{"BackendState":"Running","Self":{"Online":true,"Tags":["${TAG}"]}}' >"$FAKE_TS_DIR/status.json" ;;
esac
`;

interface Machine {
  id: string;
  sprite: FakeSprite;
  resourceName: string;
}

let directory: string;
let home: string;
let fakeBin: string;
let toolsDir: string;
let tailscaleDir: string;
let tmpDir: string;
let executable: string;
let db: Database;
let sprites: FakeSprites;
let adapter: SpritesAdapter;
let server: RunnerTestServer;
let apiDown: boolean;
let tailscaleApi: ReturnType<typeof Bun.serve>;
let apiRequests: Array<{ path: string; authorization: string | null; body: string }>;
let rejectAt: 'token' | 'keys' | null;
let issuedKeys: string[];
let machine: Machine;
const startedPids = new Set<number>();

async function writeExecutable(file: string, content: string): Promise<void> {
  await fs.writeFile(file, content, { mode: 0o755 });
}

/** The installed tim of the guest: the real CLI from source, with a build revision. */
async function writeTim(revision: string | null): Promise<void> {
  const define = revision ? `--define '__TIM_BUILD_REVISION__="${revision}"'` : '';
  await writeExecutable(
    executable,
    `#!/bin/sh\ncd "$HOME" || exit 1\nexec '${Bun.which('bun')}' ${define} run '${TIM_SOURCE}' "$@"\n`
  );
}

function startTailscaleApi(): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    port: 0,
    fetch: async (request) => {
      const { pathname } = new URL(request.url);
      apiRequests.push({
        path: pathname,
        authorization: request.headers.get('Authorization'),
        body: await request.text(),
      });
      const kind = pathname.endsWith('/oauth/token') ? 'token' : 'keys';
      if (rejectAt === kind) {
        return new Response(`rejected ${CLIENT_SECRET} ${ACCESS_TOKEN}`, { status: 401 });
      }
      if (kind === 'token') return Response.json({ access_token: ACCESS_TOKEN });
      issuedKeys.push(`tskey-auth-k${issuedKeys.length + 1}-secret`);
      return Response.json({ id: 'key', key: issuedKeys.at(-1) });
    },
  });
}

function config(changes: Record<string, unknown> = {}): TimConfig {
  return {
    managedMachines: {
      runnerUrl: server.url,
      tailscale: {
        clientId: 'client-id',
        clientSecret: { file: path.join(directory, 'client-secret') },
        tag: TAG,
      },
      ...changes,
    },
  } as TimConfig;
}

function tailnetOptions(): TailnetOptions {
  return {
    binDir: fakeBin,
    stateDir: path.join(directory, 'ts-state'),
    socketPath: path.join(directory, 'tailscaled.sock'),
    tunPath: '/dev/null',
    onlineTimeoutMs: 200,
    pollIntervalMs: 20,
  };
}

async function enroll(changes: Partial<EnrollRunnerInput> = {}): ReturnType<typeof enrollRunner> {
  try {
    return await enrollRunner({
      db,
      config: config(),
      adapter,
      hub: server.hub,
      machineId: machine.id,
      installation: { executablePath: executable, revision: REVISION },
      tailscaleApi: { baseUrl: `http://localhost:${tailscaleApi.port}` },
      tailnet: tailnetOptions(),
      connectTimeoutMs: 30_000,
      probeTimeoutMs: 2_000,
      ...changes,
    });
  } finally {
    for (const pid of await runnerPids()) startedPids.add(pid);
  }
}

/** The runner processes of this test: those with its config directory. */
async function runnerPids(): Promise<number[]> {
  const pids: number[] = [];
  for (const entry of await fs.readdir('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    const read = (file: string): Promise<string[]> =>
      fs.readFile(`/proc/${entry}/${file}`, 'utf8').then(
        (text) => text.split('\0').filter(Boolean),
        () => []
      );
    if ((await read('cmdline')).at(-1) !== 'runner') continue;
    if ((await read('environ')).includes(`XDG_CONFIG_HOME=${path.join(home, '.config')}`)) {
      pids.push(Number(entry));
    }
  }
  return pids;
}

const lines = async (name: string): Promise<string[]> =>
  (await fs.readFile(path.join(tailscaleDir, name), 'utf8').catch(() => ''))
    .split('\n')
    .filter(Boolean);
const guestConfigPath = (): string => path.join(home, '.config/tim/config.yml');
const guestConfig = async (): Promise<Record<string, any>> =>
  yaml.load(await fs.readFile(guestConfigPath(), 'utf8')) as Record<string, any>;
const hostOfMachine = () => getHost(db, getManagedMachine(db, machine.id)!.host_id!)!;
const runnerHosts = () => listHosts(db).filter((host) => host.kind === 'runner');

async function failure(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => {
      throw new Error('Expected a failure');
    },
    (error: Error) => error
  );
  expect(error.cause).toBeUndefined();
  return error.message;
}

// The fake provider runs the guest commands on this machine.
describe.skipIf(process.platform !== 'linux')('runner enrollment', { timeout: 90_000 }, () => {
  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-enroll-'));
    [home, fakeBin, toolsDir, tailscaleDir, tmpDir] = await Promise.all(
      ['home', 'fake-bin', 'tools', 'tailscale', 'tmp'].map(async (name) => {
        const created = path.join(directory, name);
        await fs.mkdir(created);
        return created;
      })
    );
    for (const tool of GUEST_TOOLS) {
      await fs.symlink(Bun.which(tool)!, path.join(toolsDir, tool));
    }
    await writeExecutable(path.join(fakeBin, 'tailscale'), FAKE_TAILSCALE);
    await writeExecutable(path.join(fakeBin, 'tailscaled'), FAKE_TAILSCALED);
    await fs.writeFile(path.join(directory, 'client-secret'), `${CLIENT_SECRET}\n`);
    executable = path.join(directory, 'tim');
    await writeTim(REVISION);

    apiDown = false;
    apiRequests = [];
    rejectAt = null;
    issuedKeys = [];
    tailscaleApi = startTailscaleApi();
    db = openDatabase(':memory:');
    const projectId = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' }).id;
    server = new RunnerTestServer(db, { isApiDown: () => apiDown });
    sprites = new FakeSprites();
    adapter = new SpritesAdapter({
      db,
      ownerId: 'server',
      organization: FAKE_ORGANIZATION,
      client: new SpritesClient({ token: FAKE_TOKEN, baseUrl: sprites.url }),
    });
    const { id, resource_name } = adapter.registerMachine(projectId);
    await adapter.createMachine(id);
    const sprite = sprites.sprites.get(resource_name)!;
    sprite.env = {
      HOME: home,
      PATH: `${fakeBin}:${toolsDir}`,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_DATA_HOME: path.join(home, '.local/share'),
      XDG_CACHE_HOME: path.join(home, '.cache'),
      XDG_STATE_HOME: path.join(home, '.local/state'),
      TMPDIR: tmpDir,
      FAKE_TS_DIR: tailscaleDir,
    };
    machine = { id, sprite, resourceName: resource_name };
  });

  afterEach(async () => {
    for (const pid of await runnerPids()) startedPids.add(pid);
    const current = new Set(await runnerPids());
    for (const pid of startedPids) {
      if (current.has(pid)) process.kill(pid, 'SIGKILL');
    }
    startedPids.clear();
    const [daemon] = await lines('daemon.pid');
    if (daemon) process.kill(Number(daemon), 'SIGKILL');
    server.stop();
    await sprites.stop();
    await tailscaleApi.stop(true);
    db.close(false);
    await fs.rm(directory, { recursive: true, force: true });
  });

  test('joins the tailnet, registers one host, and starts one runner', async () => {
    await fs.mkdir(path.dirname(guestConfigPath()), { recursive: true });
    await fs.writeFile(guestConfigPath(), 'terminalApp: kept\n');

    const first = enroll();
    const second = enroll();
    const readiness = await first;
    expect(await second).toEqual(readiness);
    expect(readiness).toEqual({
      machineId: machine.id,
      hostId: machine.resourceName,
      revision: REVISION,
    });
    expect(runnerHosts().map((host) => host.host_id)).toEqual([machine.resourceName]);
    expect(getManagedMachine(db, machine.id)).toMatchObject({ phase: 'setup', last_error: null });

    expect(apiRequests.map(({ path }) => path)).toEqual([
      '/api/v2/oauth/token',
      '/api/v2/tailnet/-/keys',
    ]);
    expect(Object.fromEntries(new URLSearchParams(apiRequests[0].body))).toEqual({
      client_id: 'client-id',
      client_secret: CLIENT_SECRET,
      grant_type: 'client_credentials',
      scope: 'auth_keys',
      tags: TAG,
    });
    expect(apiRequests[1].authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(JSON.parse(apiRequests[1].body)).toEqual({
      capabilities: {
        devices: {
          create: { reusable: false, ephemeral: true, preauthorized: true, tags: [TAG] },
        },
      },
      expirySeconds: 600,
      description: `tim ${machine.resourceName}`,
    });

    // The daemon never has the key, and the key file is gone.
    expect(await lines('keys')).toEqual(issuedKeys);
    expect((await lines('up-args'))[0]).toContain(`--hostname=${machine.resourceName}`);
    expect((await lines('daemon-env')).join('\n')).not.toContain('tskey-');
    expect(await fs.readdir(tmpDir)).toEqual([]);

    const written = await guestConfig();
    expect(written.terminalApp).toBe('kept');
    expect(written.runner).toMatchObject({
      hostId: machine.resourceName,
      serverUrl: server.url,
      managed: true,
    });
    // Enrollment also sets up git, gh and the login shell.
    expect(await fs.readFile(path.join(home, '.gitconfig'), 'utf8')).toContain(
      'runner git-credential'
    );
    expect(await fs.readFile(path.join(home, '.profile'), 'utf8')).toContain('tim-runner/bin');
    expect((await fs.stat(path.join(home, '.local/share/tim-runner/bin/gh'))).mode & 0o777).toBe(
      0o755
    );
    expect((await fs.stat(guestConfigPath())).mode & 0o777).toBe(0o600);
    const token = written.runner.token as string;
    expect(hostOfMachine().token_hash).toBe(createHash('sha256').update(token).digest('hex'));

    const provider = JSON.stringify(
      sprites.requests.map((request) => ({ ...request, headers: [...request.headers] }))
    );
    expect(provider).not.toContain(CLIENT_SECRET);
    expect(provider).not.toContain(ACCESS_TOKEN);
    for (const request of sprites.requests) {
      expect(`${request.url} ${JSON.stringify(request.body.argv)}`).not.toMatch(/tskey-|timh_/);
    }
    const commands = sprites.requests.filter(({ body }) => body.argv);
    const rootSteps = commands.filter(({ body }) => JSON.stringify(body).includes('tim-tailnet'));
    expect(rootSteps.length).toBeGreaterThan(0);
    expect(rootSteps.every(({ body }) => body.user === 'root')).toBe(true);

    const pids = await runnerPids();
    expect(pids).toHaveLength(1);
    const runnerEnv = await fs.readFile(`/proc/${pids[0]}/environ`, 'utf8');
    expect(runnerEnv).toContain(`PATH=${home}/.local/share/tim-runner/bin:${home}/.local/bin:`);
    expect(runnerEnv).toContain('GIT_TERMINAL_PROMPT=0');
    // The runner uses only the config and database of the test.
    const open = await Promise.all(
      (await fs.readdir(`/proc/${pids[0]}/fd`)).map((fd) =>
        fs.readlink(`/proc/${pids[0]}/fd/${fd}`).catch(() => '')
      )
    );
    const databases = open.filter((file) => file.endsWith('tim.db'));
    expect(databases.length).toBeGreaterThan(0);
    expect(databases.every((file) => file.startsWith(home))).toBe(true);

    // A repeated enrollment changes nothing.
    const { last_connected_at, token_hash } = hostOfMachine();
    expect(await enroll()).toEqual(readiness);
    expect(await runnerPids()).toEqual(pids);
    expect(issuedKeys).toHaveLength(1);
    expect(runnerHosts()).toHaveLength(1);
    expect(hostOfMachine()).toMatchObject({ last_connected_at, token_hash });
  });

  test('starts again only what is missing', async () => {
    await enroll();
    const [firstPid] = await runnerPids();

    // The ephemeral node expired during sleep.
    await fs.writeFile(path.join(tailscaleDir, 'status.json'), '{"BackendState":"NeedsLogin"}');
    await enroll();
    expect(issuedKeys).toHaveLength(2);
    expect(await runnerPids()).toEqual([firstPid]);

    // The server drops the connection, and the runner connects again.
    server.hub.stop();
    server.hub.start();
    await enroll();
    expect(await runnerPids()).toEqual([firstPid]);

    process.kill(firstPid, 'SIGKILL');
    await waitUntil(() => !server.hub.isOnline(machine.resourceName));
    await enroll();
    const [restartedPid] = await runnerPids();
    expect(restartedPid).not.toBe(firstPid);

    const oldHash = hostOfMachine().token_hash;
    await fs.rm(guestConfigPath());
    await enroll();
    expect(hostOfMachine().token_hash).not.toBe(oldHash);
    expect(runnerHosts()).toHaveLength(1);
    const [rotatedPid, ...others] = await runnerPids();
    expect(others).toEqual([]);
    expect(rotatedPid).not.toBe(restartedPid);

    const revision = 'b'.repeat(40);
    await writeTim(revision);
    await enroll({ installation: { executablePath: executable, revision } });
    const [updatedPid, ...rest] = await runnerPids();
    expect(rest).toEqual([]);
    expect(updatedPid).not.toBe(rotatedPid);
    expect(issuedKeys).toHaveLength(2);
  });

  test.each(['token', 'keys'] as const)(
    'is not ready when Tailscale rejects the %s request',
    async (endpoint) => {
      rejectAt = endpoint;
      const message = await failure(enroll());
      expect(message).toContain('HTTP status 401');
      expect(message).not.toContain(CLIENT_SECRET);
      expect(message).not.toContain(ACCESS_TOKEN);
      expect(getManagedMachine(db, machine.id)).toMatchObject({
        phase: 'setup',
        host_id: null,
        last_error: message,
      });
      expect(await runnerPids()).toEqual([]);

      rejectAt = null;
      await enroll();
      expect(getManagedMachine(db, machine.id)!.last_error).toBeNull();
    }
  );

  test('removes the key from errors and from the machine when the join fails', async () => {
    await fs.writeFile(path.join(tailscaleDir, 'refuse-up'), '');
    const message = await failure(enroll());
    expect(message).toContain('could not join the tailnet');
    expect(message).toContain('invalid key: [redacted]');
    expect(getManagedMachine(db, machine.id)!.last_error).toBe(message);
    expect(await fs.readdir(tmpDir)).toEqual([]);
    expect(runnerHosts()).toEqual([]);
  });

  test('names a missing setting before any side effect', async () => {
    const message = await failure(enroll({ config: config({ tailscale: { clientId: 'a' } }) }));
    expect(message).toBe('managedMachines.tailscale.clientSecret is not set');
    expect(sprites.writes).not.toContain('POST /*/exec');
    expect(getManagedMachine(db, machine.id)!.phase).toBe('creating');
  });

  test('refuses settings on the machine that replace the assigned ones', async () => {
    machine.sprite.env!.TIM_RUNNER_TOKEN = server.addHost('other');
    const message = await failure(enroll());
    expect(message).toContain('do not match the assigned host');
    expect(await runnerPids()).toEqual([]);
  });

  test.each([
    ['b'.repeat(40), `it has revision ${'b'.repeat(40)}`],
    [null, 'it has revision unknown'],
  ])('refuses a runner with revision %s', async (revision, expected) => {
    await writeTim(revision);
    const message = await failure(enroll());
    expect(message).toContain('incompatible build');
    expect(message).toContain(expected);
    expect(message).toContain(`installed revision ${REVISION}`);
  });

  test('is not ready when only the WebSocket works', async () => {
    apiDown = true;
    const message = await failure(enroll());
    expect(message).toContain('plan API (HTTP)');
    expect(message).toContain('HTTP 503');
    expect(server.hub.isOnline(machine.resourceName)).toBe(true);
    expect(getManagedMachine(db, machine.id)!.last_error).toBe(message);
  });

  test('is not ready when the runner cannot connect', async () => {
    const message = await failure(
      enroll({ config: config({ runnerUrl: 'ws://127.0.0.1:1' }), connectTimeoutMs: 1_000 })
    );
    expect(message).toContain('runner WebSocket');
    expect(message).toContain('did not connect in time');
  });

  test('retirement ends both transports, and the machine cannot enroll again', async () => {
    await enroll();
    const { token } = (await guestConfig()).runner as { token: string };
    const httpStatus = async (): Promise<number> =>
      (
        await fetch(`${server.url.replace('ws', 'http')}/tim-runner/api/projects`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: '{}',
        })
      ).status;
    expect(await httpStatus()).toBe(200);
    expect(server.hub.authenticateToken(token).status).toBe('valid');

    retireRunner({ db, hub: server.hub, machineId: machine.id });
    retireRunner({ db, hub: server.hub, machineId: machine.id });

    expect(server.hub.isOnline(machine.resourceName)).toBe(false);
    expect(await httpStatus()).toBe(403);
    expect(server.hub.authenticateToken(token).status).toBe('revoked');
    // The runner stops by itself, because the revocation is fatal.
    const deadline = Date.now() + 10_000;
    while ((await runnerPids()).length > 0 && Date.now() < deadline) await Bun.sleep(50);
    expect(await runnerPids()).toEqual([]);
    expect(await failure(enroll())).toContain('revoked');
    expect(await runnerPids()).toEqual([]);
  });

  test('retires a machine without a host', () => {
    expect(() => retireRunner({ db, hub: server.hub, machineId: machine.id })).not.toThrow();
  });

  test('fails with the name of a missing TUN device', async () => {
    const tunPath = path.join(directory, 'client-secret', 'tun');
    const message = await failure(enroll({ tailnet: { ...tailnetOptions(), tunPath } }));
    expect(message).toContain(`no usable TUN device (${tunPath})`);
    expect(await lines('daemon.pid')).toEqual([]);
    expect(issuedKeys).toEqual([]);
  });

  test('installs the pinned tarball, and refuses a wrong checksum', async () => {
    const version = '9.9.9';
    const release = path.join(directory, 'release');
    const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
    const name = `tailscale_${version}_${arch}`;
    await fs.mkdir(path.join(release, name), { recursive: true });
    await writeExecutable(path.join(release, name, 'tailscale'), FAKE_TAILSCALE);
    await writeExecutable(path.join(release, name, 'tailscaled'), FAKE_TAILSCALED);
    const archive = path.join(release, `${name}.tgz`);
    expect(Bun.spawnSync(['tar', '-czf', archive, '-C', release, name]).exitCode).toBe(0);
    const sha = createHash('sha256')
      .update(await fs.readFile(archive))
      .digest('hex');
    const downloads = Bun.serve({
      port: 0,
      fetch: (request) =>
        new Response(Bun.file(path.join(release, path.basename(new URL(request.url).pathname)))),
    });
    machine.sprite.env!.PATH = toolsDir;
    const binDir = path.join(directory, 'installed');
    const join = (sha256: string): Promise<void> =>
      ensureTailnetMembership(adapter, machine.id, {
        ...tailnetOptions(),
        binDir,
        download: {
          baseUrl: `http://localhost:${downloads.port}`,
          version,
          sha256: { amd64: sha256, arm64: sha256 },
        },
        hostname: machine.resourceName,
        tag: TAG,
        issueKey: async () => 'tskey-auth-test',
      });

    try {
      await expect(join('0'.repeat(64))).rejects.toThrow('wrong checksum');
      await expect(fs.stat(binDir)).rejects.toThrow();
      await join(sha);
      expect((await fs.readdir(binDir)).sort()).toEqual(['tailscale', 'tailscaled']);
      expect(await lines('keys')).toEqual(['tskey-auth-test']);
    } finally {
      await downloads.stop(true);
    }
  });
});
