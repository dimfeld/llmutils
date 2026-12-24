import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { RunnerHub } from '../../lib/server/runner_hub.js';
import { SessionManager } from '../../lib/server/session_manager.js';
import { PlanServerFixture } from '../../lib/test-utils/plan_server_fixture.js';
import { RunnerTestServer } from '../../lib/test-utils/runner_connection.js';
import { startWebSocketServer, type WebSocketServerHandle } from '../../lib/server/ws_server.js';
import { clearAllTimCaches } from '../../testing.js';
import { closeDatabaseForTesting, getDatabase, openDatabase } from '../db/database.js';
import { createRunnerHost, getHost } from '../db/host.js';
import { getJobById, getJobByUuid, listRecentJobs, recordJobStart } from '../db/job.js';
import { isProcessAlive } from '../db/workspace_lock.js';
import { listPendingResults } from '../results/pending.js';
import { handleRunnerCommand } from '../commands/runner.js';
import {
  RunnerClient,
  runnerConnectUrl,
  type RunnerClientOptions,
  type RunnerClientResult,
  type RunnerClientState,
} from './client.js';
import { RUNNER_CLOSE_CODES, RUNNER_PROTOCOL_VERSION, type RunnerReport } from './protocol.js';

const REPORT: RunnerReport = {
  projects: [{ repositoryId: 'github.com__a__b', remoteUrl: null, gitRoot: '/src/b' }],
  workspaces: [],
};

async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('timed out');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('RunnerClient against a real server', () => {
  let db: Database;
  let hub: RunnerHub;
  let server: WebSocketServerHandle;
  let serverUrl: string;
  const clients: RunnerClient[] = [];

  beforeEach(() => {
    db = openDatabase(':memory:');
    process.env.TIM_WS_PORT = '0';
    hub = new RunnerHub(db, { heartbeatIntervalMs: 50 });
    hub.start();
    server = startWebSocketServer(new SessionManager(db), {}, { getRunnerHub: () => hub });
    serverUrl = `ws://127.0.0.1:${server.port}`;
  });

  afterEach(() => {
    for (const client of clients.splice(0)) {
      client.stop();
    }
    hub.stop();
    server.stop();
    db.close(false);
    delete process.env.TIM_WS_PORT;
  });

  function startClient(
    token: string,
    overrides: Partial<RunnerClientOptions> = {}
  ): { client: RunnerClient; states: RunnerClientState[]; result: Promise<RunnerClientResult> } {
    const states: RunnerClientState[] = [];
    const client = new RunnerClient({
      serverUrl,
      token,
      hostId: 'laptop',
      name: 'Laptop',
      buildReport: () => REPORT,
      reconnectBaseMs: 10,
      reconnectMaxMs: 50,
      onStateChange: (state) => states.push(state),
      ...overrides,
    });
    clients.push(client);
    return { client, states, result: client.run() };
  }

  test('sends one report for changes that come close together', async () => {
    const { token } = createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });
    let builds = 0;
    const { client } = startClient(token, {
      buildReport: () => {
        builds += 1;
        return REPORT;
      },
      reportDebounceMs: 20,
    });
    await waitUntil(() => builds === 1);

    client.scheduleReport();
    client.scheduleReport();
    client.scheduleReport();
    await waitUntil(() => builds === 2);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(builds).toBe(2);
  });

  test('connects, sends hello and a report, and stays online with pings', async () => {
    const { token } = createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });
    const { states } = startClient(token, { version: 'runner-v1', platform: 'darwin' });

    await waitUntil(() => getHost(db, 'laptop')?.report !== null);
    expect(hub.isOnline('laptop')).toBe(true);
    expect(getHost(db, 'laptop')).toMatchObject({
      name: 'Laptop',
      platform: 'darwin',
      version: 'runner-v1',
      protocol_version: RUNNER_PROTOCOL_VERSION,
      report: REPORT,
    });
    expect(states.map((state) => state.status)).toEqual(['connecting', 'connected']);

    // More than the server heartbeat timeout (150 ms): the pings keep the connection open.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(hub.isOnline('laptop')).toBe(true);
    expect(states.filter((state) => state.status === 'connected')).toHaveLength(1);
  });

  test('reconnects after the server closes the connection', async () => {
    const { token } = createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });
    const { states } = startClient(token);
    await waitUntil(() => hub.isOnline('laptop'));

    // A second connection of the same host replaces the first one with close code 4003.
    const other = startClient(token);
    await waitUntil(() =>
      states.some(
        (state) => state.status === 'disconnected' && state.code === RUNNER_CLOSE_CODES.replaced
      )
    );
    other.client.stop();
    await waitUntil(() => states.filter((state) => state.status === 'connected').length === 2);
    expect(states.some((state) => state.status === 'reconnecting')).toBe(true);
    await waitUntil(() => hub.isOnline('laptop'));
  });

  test('retries while the server is down', async () => {
    const { token } = createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });
    const port = server.port;
    server.stop();
    const { states } = startClient(token, { serverUrl: `ws://127.0.0.1:${port}` });

    await waitUntil(() => states.filter((state) => state.status === 'reconnecting').length >= 2);
    expect(hub.isOnline('laptop')).toBe(false);
  });

  test('a revoke stops the client without a reconnect', async () => {
    const { token } = createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });
    const { states, result } = startClient(token);
    await waitUntil(() => hub.isOnline('laptop'));

    hub.disconnectHost('laptop', 'revoked');
    const final = await result;
    expect(final).toMatchObject({ kind: 'fatal', reason: 'revoked' });
    expect(final.kind === 'fatal' && final.message).toContain('tim host add');

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(states.some((state) => state.status === 'reconnecting')).toBe(false);
    expect(states.at(-1)).toMatchObject({ status: 'fatal', reason: 'revoked' });
  });

  test('an unknown token is fatal', async () => {
    const { result, states } = startClient('timh_never_issued');
    const final = await result;
    expect(final).toMatchObject({ kind: 'fatal', reason: 'unauthorized' });
    expect(states.some((state) => state.status === 'reconnecting')).toBe(false);
  });

  test('an incompatible protocol version is fatal', async () => {
    const { token } = createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });
    const { result } = startClient(token, { protocolVersion: RUNNER_PROTOCOL_VERSION + 1 });

    const final = await result;
    expect(final).toMatchObject({ kind: 'fatal', reason: 'incompatible_version' });
    expect(final.kind === 'fatal' && final.message).toContain('Update tim');
    expect(getHost(db, 'laptop')?.last_error).toContain('Incompatible protocol version');
  });

  test('passes launch, directory, and clone requests to their callbacks', async () => {
    const { token } = createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });
    const received: string[] = [];
    startClient(token, {
      onLaunchRequest: (message) => received.push(`launch:${message.requestId}`),
      onListDirectories: (message) => received.push(`list:${message.requestId}:${message.path}`),
      onInspectDirectory: (message) =>
        received.push(`inspect:${message.requestId}:${message.path}:${message.create}`),
      onCloneRepository: (message) => received.push(`clone:${message.requestId}:${message.url}`),
    });
    await waitUntil(() => hub.isOnline('laptop'));

    hub.sendToHost('laptop', {
      type: 'launch_request',
      requestId: 'chat-1',
      launch: { kind: 'chat' },
    });
    hub.sendToHost('laptop', { type: 'list_directories', requestId: 'dir-1', path: '~/' });
    hub.sendToHost('laptop', {
      type: 'inspect_directory',
      requestId: 'inspect-1',
      path: '/a',
      create: true,
    });
    hub.sendToHost('laptop', { type: 'clone_repository', requestId: 'clone-1', url: 'u' });
    await waitUntil(() => received.length === 4);
    expect(received).toEqual([
      'launch:chat-1',
      'list:dir-1:~/',
      'inspect:inspect-1:/a:true',
      'clone:clone-1:u',
    ]);
  });

  test('a failed delivery listener does not stop the later messages', async () => {
    const { token } = createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });
    const received: string[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    startClient(token, {
      onLaunchDeliveryRequest: (message) => {
        received.push(message.requestId);
        throw new Error('listener failed');
      },
    });
    await waitUntil(() => hub.isOnline('laptop'));

    hub.sendToHost('laptop', { type: 'launch_delivery_request', requestId: 'one' });
    hub.sendToHost('laptop', { type: 'launch_delivery_request', requestId: 'two' });
    await waitUntil(() => received.length === 2);
    expect(warn).toHaveBeenCalledWith('[runner] Message listener failed', expect.any(Error));
    warn.mockRestore();
  });

  test('a missing pong makes the client reconnect', async () => {
    const { token } = createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });
    // A clock that jumps forward, as after a laptop sleep.
    let offset = 0;
    const { states } = startClient(token, { now: () => Date.now() + offset });
    await waitUntil(() => hub.isOnline('laptop'));

    offset = 10_000;
    await waitUntil(() =>
      states.some((state) => state.status === 'disconnected' && state.code === 4000)
    );
    offset = 0;
    await waitUntil(() => states.filter((state) => state.status === 'connected').length === 2);
  });
});

describe('runnerConnectUrl', () => {
  test('adds the runner path only when it is missing', () => {
    expect(runnerConnectUrl('ws://server:8123')).toBe('ws://server:8123/tim-runner');
    expect(runnerConnectUrl('ws://server:8123/')).toBe('ws://server:8123/tim-runner');
    expect(runnerConnectUrl('wss://server/tim-runner')).toBe('wss://server/tim-runner');
  });
});

describe('tim runner command', () => {
  let tempDir: string;
  const originalEnv = { ...process.env };

  beforeEach(async () => {
    closeDatabaseForTesting();
    clearAllTimCaches();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-runner-cmd-'));
    process.env.XDG_CONFIG_HOME = tempDir;
    // The runner settings come only from the global config.
    delete process.env.TIM_LOAD_GLOBAL_CONFIG;
    delete process.env.TIM_RUNNER_SERVER_URL;
    delete process.env.TIM_RUNNER_TOKEN;
  });

  afterEach(async () => {
    process.env = { ...originalEnv };
    closeDatabaseForTesting();
    clearAllTimCaches();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('fails before connecting when the config is missing', async () => {
    let created = false;
    await expect(handleRunnerCommand({}, { onClient: () => (created = true) })).rejects.toThrow(
      /Missing: runner\.serverUrl \(or TIM_RUNNER_SERVER_URL\), runner\.hostId, runner\.token[\s\S]*tim runner configure/
    );
    expect(created).toBe(false);
  });

  // AS-3
  test('reports the job of a killed command as failed', async () => {
    const server = new PlanServerFixture();
    const { hostId, token } = server.runner;
    await fs.mkdir(path.join(tempDir, 'tim'), { recursive: true });
    await fs.writeFile(
      path.join(tempDir, 'tim', 'config.yml'),
      JSON.stringify({ runner: { serverUrl: server.server.url, hostId, token } })
    );
    const db = getDatabase();
    server.attach(db);
    const child = Bun.spawn(['sleep', '60']);
    const jobId = recordJobStart(db, { jobType: 'agent', pid: child.pid });
    const { uuid } = getJobById(db, jobId)!;
    let client: RunnerClient | undefined;
    const running = handleRunnerCommand(
      {},
      { resultIntervalMs: 20, onClient: (created) => (client = created) }
    );
    try {
      await waitUntil(() => getJobByUuid(server.db, uuid)?.status === 'running');
      child.kill('SIGKILL');
      await child.exited;
      await waitUntil(() => getJobByUuid(server.db, uuid)?.status === 'failed');
      expect(getJobByUuid(server.db, uuid)).toMatchObject({ host_id: 'laptop' });

      client!.stop();
      expect(await running).toEqual({ kind: 'stopped' });
      const { length } = server.requests;
      recordJobStart(db, { jobType: 'agent' });
      await Bun.sleep(80);
      expect(server.requests).toHaveLength(length);
    } finally {
      child.kill('SIGKILL');
      client?.stop();
      await running;
      server.close();
    }
  });

  test('sends the results at each connection', async () => {
    const server = new PlanServerFixture();
    const { hostId, token } = server.runner;
    await fs.mkdir(path.join(tempDir, 'tim'), { recursive: true });
    await fs.writeFile(
      path.join(tempDir, 'tim', 'config.yml'),
      JSON.stringify({ runner: { serverUrl: server.server.url, hostId, token } })
    );
    const db = getDatabase();
    server.attach(db);
    recordJobStart(db, { jobType: 'agent', pid: process.pid });
    let client: RunnerClient | undefined;
    // The interval is the normal one.
    const running = handleRunnerCommand({}, { onClient: (created) => (client = created) });
    try {
      await waitUntil(() => listPendingResults(db).length === 0);
      expect(listRecentJobs(server.db)).toMatchObject([{ status: 'running', host_id: 'laptop' }]);
    } finally {
      client?.stop();
      await running;
      server.close();
    }
  });

  test('runs result commands, and stops them with the runner', async () => {
    const db = openDatabase(':memory:');
    const server = new RunnerTestServer(db);
    const token = server.addHost('laptop');
    await fs.mkdir(path.join(tempDir, 'tim'), { recursive: true });
    await fs.writeFile(
      path.join(tempDir, 'tim', 'config.yml'),
      JSON.stringify({ runner: { serverUrl: server.url, hostId: 'laptop', token } })
    );
    let client: RunnerClient | undefined;
    const running = handleRunnerCommand({}, { onClient: (created) => (client = created) });
    const send = (
      command: string
    ): ReturnType<typeof server.resultCommandClient.sendResultCommand> =>
      server.resultCommandClient.sendResultCommand('laptop', {
        runId: 7,
        command,
        input: 'the input',
        path: tempDir,
        taskName: 'Daily',
      });
    try {
      await waitUntil(() => server.hub.isOnline('laptop'));
      expect(await send('cat')).toEqual({
        ok: true,
        outcome: { exitCode: 0, output: 'the input', error: null },
      });

      const stopped = send('echo $$ > shell.pid; sleep 60');
      const pidPath = path.join(tempDir, 'shell.pid');
      await expect.poll(() => fs.readFile(pidPath, 'utf8').catch(() => '')).toMatch(/\d+\n/);
      client!.stop();
      expect(await running).toEqual({ kind: 'stopped' });
      expect(await stopped).toMatchObject({ ok: false });
      const shell = Number(await fs.readFile(pidPath, 'utf8'));
      await expect.poll(() => isProcessAlive(shell)).toBe(false);
    } finally {
      client?.stop();
      await running;
      server.stop();
      db.close(false);
    }
  });

  test('runs the client with the configured values and returns a fatal result', async () => {
    await fs.mkdir(path.join(tempDir, 'tim'), { recursive: true });
    await fs.writeFile(
      path.join(tempDir, 'tim', 'config.yml'),
      'runner:\n  serverUrl: ws://127.0.0.1:1\n  hostId: laptop\n  token: timh_config\n'
    );

    // A server that refuses the token, to end the run.
    const db = openDatabase(':memory:');
    process.env.TIM_WS_PORT = '0';
    const hub = new RunnerHub(db);
    const server = startWebSocketServer(new SessionManager(db), {}, { getRunnerHub: () => hub });
    process.env.TIM_RUNNER_SERVER_URL = `ws://127.0.0.1:${server.port}`;
    try {
      const result = await handleRunnerCommand({});
      expect(result).toMatchObject({ kind: 'fatal', reason: 'unauthorized' });
    } finally {
      hub.stop();
      server.stop();
      db.close(false);
    }
  });
});
