// A tim server and runner hosts with real process boundaries:
//
// - the server (database, hub, WebSocket server, runner HTTP API, web launch functions) runs in the
//   test process, with its own database and config directory;
// - each host runs `tim runner` in a child process, with its own HOME, database, and checkout;
// - the runner starts the real `tim` CLI through its daemon launcher;
// - a bare repository on disk is the origin of all checkouts.
//
// Only the executor (`claude`), the `gh` command, and the GitHub HTTP API of the hosts are fake.
// A TCP proxy between each runner and the server can cut the connection.

import { $ } from 'bun';
import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { vi } from 'vitest';

import {
  setRemoteLaunchClient,
  setRunnerHub,
  setSessionManager,
} from '#lib/server/session_context.js';
import { resetLaunchLockState, watchLaunchSessions } from '#lib/server/launch_lock.js';
import { clearConfigCache } from '$tim/configLoader.js';
import { openDatabase } from '$tim/db/database.js';
import { getOrCreateProject, type Project } from '$tim/db/project.js';
import { setProjectHostLocation } from '$tim/db/project_host_location.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import { createBareRepository } from '../git_remote.js';
import { RunnerTestServer, waitUntil } from '../runner_connection.js';

export const REPOSITORY_ID = 'github.com__acme__app';
const ORIGIN_URL = 'git@github.com:acme/app.git';
const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');

/** Connects a runner to the server, and can cut the connection. */
class CuttableProxy {
  private readonly pairs = new Set<{ close: () => void }>();
  private readonly server: ReturnType<typeof Bun.serve>;
  /** The session relay and the launches use the WebSocket. */
  private websocketDown = false;
  /** Plan and result writes use HTTP. */
  private httpDown = false;

  constructor(targetUrl: string) {
    const target = targetUrl.replace(/^ws:/, 'http:');
    const sockets = this.pairs;
    this.server = Bun.serve<{ upstream: WebSocket; queue: string[] }>({
      port: 0,
      hostname: '127.0.0.1',
      idleTimeout: 0,
      fetch: async (request, server) => {
        const websocket = request.headers.get('Upgrade') === 'websocket';
        if (websocket ? this.websocketDown : this.httpDown) {
          return new Response('Down', { status: 502 });
        }
        const { pathname, search } = new URL(request.url);
        const authorization = request.headers.get('Authorization');
        if (websocket) {
          const upstream = new (WebSocket as unknown as new (
            url: string,
            init: { headers: Record<string, string> }
          ) => WebSocket)(`${target.replace(/^http:/, 'ws:')}${pathname}${search}`, {
            headers: authorization ? { Authorization: authorization } : {},
          });
          return server.upgrade(request, { data: { upstream, queue: [] } })
            ? undefined
            : new Response('Upgrade failed', { status: 500 });
        }
        const answer = await fetch(`${target}${pathname}${search}`, {
          method: request.method,
          headers: request.headers,
          body: await request.arrayBuffer(),
        });
        return new Response(await answer.arrayBuffer(), {
          status: answer.status,
          headers: { 'Content-Type': answer.headers.get('Content-Type') ?? 'text/plain' },
        });
      },
      websocket: {
        maxPayloadLength: 64 * 1024 * 1024,
        open(socket) {
          const { upstream, queue } = socket.data;
          const pair = {
            close: (): void => {
              sockets.delete(pair);
              upstream.close();
              socket.terminate();
            },
          };
          sockets.add(pair);
          upstream.addEventListener('open', () => {
            for (const message of queue.splice(0)) upstream.send(message);
          });
          upstream.addEventListener('message', (event) => void socket.send(String(event.data)));
          upstream.addEventListener('close', () => pair.close());
        },
        message(socket, message) {
          const { upstream, queue } = socket.data;
          if (upstream.readyState === WebSocket.OPEN) upstream.send(String(message));
          else queue.push(String(message));
        },
        close(socket) {
          socket.data.upstream.close();
        },
      },
    });
  }

  get url(): string {
    return `ws://127.0.0.1:${this.server.port}`;
  }

  /** Closes and refuses the connections of one kind, or of both. */
  cut(only?: 'websocket' | 'http'): void {
    if (only !== 'http') {
      this.websocketDown = true;
      for (const pair of this.pairs) pair.close();
    }
    if (only !== 'websocket') this.httpDown = true;
  }

  restore(): void {
    this.websocketDown = false;
    this.httpDown = false;
  }

  stop(): void {
    this.cut();
    void this.server.stop(true);
  }
}

export class TestHost {
  readonly home: string;
  readonly checkout: string;
  readonly fakeDir: string;
  readonly proxy: CuttableProxy;
  private runner: ReturnType<typeof Bun.spawn> | null = null;
  private output = '';

  constructor(
    private readonly fixture: RemoteExecutionFixture,
    readonly hostId: string
  ) {
    this.home = path.join(fixture.root, hostId);
    this.checkout = path.join(this.home, 'app');
    this.fakeDir = path.join(this.home, 'fake');
    this.proxy = new CuttableProxy(fixture.server.url);
  }

  /** The environment of each process of this host. */
  env(): Record<string, string> {
    const inherited = Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && !/^(TIM_|VITEST|NODE_ENV|XDG_|CLAUDE|GIT_)/.test(entry[0])
    );
    return {
      ...Object.fromEntries(inherited),
      HOME: this.home,
      XDG_CONFIG_HOME: path.join(this.home, 'config'),
      XDG_DATA_HOME: path.join(this.home, 'data'),
      XDG_CACHE_HOME: path.join(this.home, 'cache'),
      XDG_STATE_HOME: path.join(this.home, 'state'),
      PATH: `${path.join(this.home, 'bin')}:${process.env.PATH}`,
      GITHUB_TOKEN: 'fake-token',
      // Git reaches the origin through a fake ssh, so the remote URL names GitHub.
      GIT_SSH_COMMAND: path.join(this.home, 'bin', 'fake-ssh'),
      TIM_FAKE_DIR: this.fakeDir,
      TIM_LOAD_GLOBAL_CONFIG: '1',
      TIM_NOTIFY_SUPPRESS: '1',
    };
  }

  async setUp(origin: string, behavior: string): Promise<void> {
    const bin = path.join(this.home, 'bin');
    const config = path.join(this.home, 'config', 'tim');
    await Promise.all([
      fs.mkdir(bin, { recursive: true }),
      fs.mkdir(config, { recursive: true }),
      fs.mkdir(this.fakeDir, { recursive: true }),
    ]);
    await fs.writeFile(
      path.join(this.home, '.gitconfig'),
      '[user]\n\tname = Test\n\temail = test@example.com\n'
    );
    const fakes = path.join(REPO_ROOT, 'src/lib/test-utils/remote_execution');
    const script = async (name: string, command: string): Promise<void> => {
      await fs.writeFile(path.join(bin, name), `#!/bin/sh\nexec ${command} "$@"\n`, {
        mode: 0o755,
      });
    };
    // The last argument is the git command, for example `git-upload-pack 'acme/app.git'`.
    await fs.writeFile(
      path.join(bin, 'fake-ssh'),
      `#!/bin/sh\nfor command; do :; done\nexec "\${command%% *}" ${origin}\n`,
      { mode: 0o755 }
    );
    const bun = process.execPath;
    await script(
      'tim',
      `${bun} --preload ${fakes}/fake_github_fetch.ts ${REPO_ROOT}/src/tim/tim.ts`
    );
    await script('claude', `${bun} ${fakes}/fake_claude.ts`);
    await script('gh', `${bun} ${fakes}/fake_gh.ts`);
    await fs.writeFile(path.join(this.fakeDir, 'behavior.ts'), behavior);

    const token = this.fixture.server.addHost(this.hostId, this.hostId);
    await fs.writeFile(
      path.join(config, 'config.yml'),
      JSON.stringify({
        runner: { serverUrl: this.proxy.url, hostId: this.hostId, token, name: this.hostId },
        // A project config cannot set this.
        githubWebhooks: { reviewGuideComments: true },
        workspaceCreation: {
          cloneMethod: 'git',
          cloneLocation: path.join(this.home, 'workspaces'),
        },
      })
    );
    await $`git clone ${ORIGIN_URL} ${this.checkout}`.env(this.env()).quiet();
    setProjectHostLocation(this.fixture.db, {
      projectId: this.fixture.project.id,
      hostId: this.hostId,
      path: this.checkout,
      state: 'ready',
    });
  }

  async startRunner(): Promise<void> {
    const runner = Bun.spawn([path.join(this.home, 'bin', 'tim'), 'runner'], {
      cwd: this.home,
      env: this.env(),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    this.runner = runner;
    const collect = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
      for await (const chunk of stream) this.output += new TextDecoder().decode(chunk);
    };
    void collect(runner.stdout);
    void collect(runner.stderr);
    await waitUntil(() => this.fixture.server.hub.isOnline(this.hostId), 20_000);
  }

  /** The output of `tim runner`. */
  get runnerOutput(): string {
    return this.output;
  }

  /** What the fake executor got and did. */
  async executorLog(): Promise<
    Array<{ prompt?: string; head?: string; command?: string[]; exitCode?: number }>
  > {
    const text = await fs
      .readFile(path.join(this.fakeDir, 'claude.jsonl'), 'utf-8')
      .catch(() => '');
    return text
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }

  /** The output of the runner and of each `tim` process that it started, for a failed test. */
  async logs(): Promise<string> {
    const logDir = path.join(this.home, 'cache');
    const files = await Array.fromAsync(
      new Bun.Glob('**/*.log').scan({ cwd: logDir, absolute: true })
    ).catch(() => [] as string[]);
    const contents = await Promise.all(
      files.map(async (file) => `--- ${file}\n${await fs.readFile(file, 'utf-8')}`)
    );
    return `--- runner ${this.hostId}\n${this.output}\n${contents.join('\n')}\n--- executor\n${JSON.stringify(await this.executorLog(), null, 1)}`;
  }

  async hold(step: string): Promise<void> {
    await fs.writeFile(path.join(this.fakeDir, `hold-${step}`), '');
  }

  async release(step: string): Promise<void> {
    await fs.rm(path.join(this.fakeDir, `hold-${step}`), { force: true });
  }

  async hasReached(step: string): Promise<boolean> {
    return await Bun.file(path.join(this.fakeDir, `reached-${step}`)).exists();
  }

  async stop(): Promise<void> {
    // Let each held fake process end, so that no process stays after the test.
    for (const name of await fs.readdir(this.fakeDir).catch(() => [])) {
      if (name.startsWith('hold-')) await fs.rm(path.join(this.fakeDir, name), { force: true });
    }
    this.runner?.kill('SIGTERM');
    await this.runner?.exited;
    this.proxy.stop();
  }
}

export class RemoteExecutionFixture {
  root!: string;
  origin!: string;
  db!: Database;
  server!: RunnerTestServer;
  project!: Project;
  readonly hosts: TestHost[] = [];

  /** `behavior` is the module text that the fake executor runs for each step. */
  async setUp(
    hostIds: string[],
    behavior: string,
    /** The committed `.tim/config/tim.yml` of the project. */
    projectConfig: string = '{}\n'
  ): Promise<void> {
    this.root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-remote-exec-')));
    vi.stubEnv('XDG_CONFIG_HOME', path.join(this.root, 'server', 'config'));
    vi.stubEnv('XDG_DATA_HOME', path.join(this.root, 'server', 'data'));
    vi.stubEnv('XDG_CACHE_HOME', path.join(this.root, 'server', 'cache'));
    vi.stubEnv('TIM_LOAD_GLOBAL_CONFIG', undefined);
    clearConfigCache();
    resetLaunchLockState();
    this.origin = await createBareRepository(this.root, 'app');
    await this.addFileToOrigin('.tim/config/tim.yml', projectConfig);
    await this.addFileToOrigin('.gitignore', '.tim/plans/\n.tim/tmp/\n');

    await fs.mkdir(path.join(this.root, 'server'), { recursive: true });
    this.db = openDatabase(path.join(this.root, 'server', 'tim.db'));
    this.project = getOrCreateProject(this.db, REPOSITORY_ID, { origin: 'created', name: 'App' });
    this.server = new RunnerTestServer(this.db, { launchTimeoutMs: 5000 });
    setRunnerHub(this.server.hub);
    setSessionManager(this.server.manager);
    setRemoteLaunchClient(this.server.client);
    watchLaunchSessions(this.server.manager);
    for (const hostId of hostIds) {
      const host = new TestHost(this, hostId);
      this.hosts.push(host);
      await host.setUp(this.origin, behavior);
    }
    setProjectSetting(this.db, this.project.id, 'hostPolicy', {
      mode: 'default',
      hostId: hostIds[0],
    });
  }

  private async addFileToOrigin(file: string, content: string): Promise<void> {
    const seed = path.join(this.root, 'seed-app');
    await fs.mkdir(path.dirname(path.join(seed, file)), { recursive: true });
    await fs.writeFile(path.join(seed, file), content);
    await $`git add -f ${file}`.cwd(seed).quiet();
    await $`git -c user.name=Test -c user.email=test@example.com commit -m ${`add ${file}`}`
      .cwd(seed)
      .quiet();
    await $`git push ${this.origin} main`.cwd(seed).quiet();
  }

  async tearDown(): Promise<void> {
    for (const host of this.hosts.splice(0)) await host.stop();
    setRunnerHub(null);
    setSessionManager(null);
    setRemoteLaunchClient(null);
    this.server.stop();
    resetLaunchLockState();
    this.db.close(false);
    vi.unstubAllEnvs();
    clearConfigCache();
    await fs.rm(this.root, { recursive: true, force: true });
  }
}
