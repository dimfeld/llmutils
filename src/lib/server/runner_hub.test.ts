import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { openDatabase } from '$tim/db/database.js';
import { getProjectHostLocation } from '$tim/db/project_host_location.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { createRunnerHost, getHost, listHosts, recordHostError, revokeHost } from '$tim/db/host.js';
import { getJobById, recordJobStart } from '$tim/db/job.js';
import {
  createManagedMachine,
  getManagedMachine,
  linkManagedMachineHost,
  setManagedMachinePhase,
} from '$tim/db/managed_machine.js';
import {
  RUNNER_CLOSE_CODES,
  RUNNER_PATH,
  RUNNER_PROTOCOL_VERSION,
  type RunnerReport,
  type ServerToRunnerMessage,
} from '$tim/runner/protocol.js';
import { RunnerHub, type RunnerHubOptions } from './runner_hub.js';
import { SessionManager } from './session_manager.js';
import { startWebSocketServer, type WebSocketServerHandle } from './ws_server.js';

const WebSocketWithHeaders = WebSocket as unknown as new (
  url: string,
  init: { headers: Record<string, string> }
) => WebSocket;

const SERVER_HOST = { hostId: 'server-node', name: 'server', platform: 'linux', version: 'v1' };
/** A proxy on this machine adds this header for a remote client. */
const REMOTE_HEADERS = { 'X-Forwarded-For': '100.64.0.7' };

interface RunnerClient {
  ws: WebSocket;
  messages: ServerToRunnerMessage[];
  closed: Promise<{ code: number; reason: string }>;
  send: (message: Record<string, unknown>) => void;
  waitFor: (type: ServerToRunnerMessage['type']) => Promise<ServerToRunnerMessage>;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('timed out');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function helloFor(
  hostId: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    type: 'hello',
    protocolVersion: RUNNER_PROTOCOL_VERSION,
    hostId,
    name: 'Laptop',
    platform: 'darwin',
    version: 'runner-v1',
    ...overrides,
  };
}

describe('RunnerHub over the WebSocket server', () => {
  let db: Database;
  let manager: SessionManager;
  let hub: RunnerHub;
  let server: WebSocketServerHandle;
  let updates: string[];
  const sockets: WebSocket[] = [];

  function startServer(
    hubOptions: Partial<RunnerHubOptions> = {},
    headless: { token?: string } = {}
  ): void {
    process.env.TIM_WS_PORT = '0';
    hub = new RunnerHub(db, {
      serverHost: SERVER_HOST,
      onHostUpdated: (hostId) => updates.push(hostId),
      ...hubOptions,
    });
    hub.start();
    server = startWebSocketServer(manager, { headless }, { getRunnerHub: () => hub });
  }

  function connect(token: string | null, headers: Record<string, string> = {}): RunnerClient {
    const ws = new WebSocketWithHeaders(`ws://127.0.0.1:${server.port}${RUNNER_PATH}`, {
      headers: token ? { ...headers, Authorization: `Bearer ${token}` } : headers,
    });
    sockets.push(ws);
    const messages: ServerToRunnerMessage[] = [];
    ws.addEventListener('message', (event: MessageEvent) => {
      messages.push(JSON.parse(String(event.data)) as ServerToRunnerMessage);
    });
    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.addEventListener('close', (event: CloseEvent) =>
        resolve({ code: event.code, reason: event.reason })
      );
    });
    const opened = new Promise<void>((resolve) => ws.addEventListener('open', () => resolve()));
    return {
      ws,
      messages,
      closed,
      send: (message) => {
        void opened.then(() => ws.send(JSON.stringify(message)));
      },
      waitFor: async (type) => {
        await waitUntil(() => messages.some((message) => message.type === type));
        return messages.find((message) => message.type === type)!;
      },
    };
  }

  async function connectReady(token: string, hostId: string): Promise<RunnerClient> {
    const client = connect(token);
    client.send(helloFor(hostId));
    await client.waitFor('welcome');
    return client;
  }

  beforeEach(() => {
    db = openDatabase(':memory:');
    manager = new SessionManager(db);
    updates = [];
  });

  afterEach(() => {
    for (const ws of sockets.splice(0)) {
      ws.close();
    }
    hub?.stop();
    server?.stop();
    db.close(false);
    delete process.env.TIM_WS_PORT;
  });

  test('a valid token and hello make the host online', async () => {
    startServer({ heartbeatIntervalMs: 15_000 });
    const { token } = createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });

    const client = connect(token);
    client.send(helloFor('laptop'));
    expect(await client.waitFor('welcome')).toEqual({
      type: 'welcome',
      protocolVersion: RUNNER_PROTOCOL_VERSION,
      serverVersion: expect.any(String),
      heartbeatIntervalMs: 15_000,
    });

    expect(hub.isOnline('laptop')).toBe(true);
    expect(hub.isOnline('server-node')).toBe(true);
    expect(hub.listOnlineHostIds()).toEqual(['server-node', 'laptop']);
    expect(getHost(db, 'laptop')).toMatchObject({
      name: 'Laptop',
      platform: 'darwin',
      version: 'runner-v1',
      protocol_version: RUNNER_PROTOCOL_VERSION,
    });
    expect(getHost(db, 'laptop')?.last_connected_at).not.toBeNull();
    expect(updates).toContain('laptop');

    client.send({ type: 'ping', sentAt: 42 });
    expect(await client.waitFor('pong')).toEqual({ type: 'pong', sentAt: 42 });

    client.ws.close();
    await waitUntil(() => !hub.isOnline('laptop'));
    expect(hub.listOnlineHostIds()).toEqual(['server-node']);
  });

  test('an unknown token is refused and no host row changes', async () => {
    startServer();
    createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });
    const before = listHosts(db);

    const client = connect('timh_never_issued');
    expect((await client.closed).code).toBe(RUNNER_CLOSE_CODES.unauthorized);
    expect(client.messages).toEqual([
      { type: 'error', code: 'unauthorized', message: expect.any(String) },
    ]);
    expect(listHosts(db)).toEqual(before);
  });

  test('a revoked token is refused and the attempt is recorded', async () => {
    startServer();
    const { token } = createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });
    revokeHost(db, 'laptop');

    const client = connect(token);
    expect((await client.closed).code).toBe(RUNNER_CLOSE_CODES.unauthorized);
    expect(client.messages[0]).toMatchObject({ type: 'error', code: 'revoked' });
    expect(getHost(db, 'laptop')?.last_error).toBe('A revoked token was used');
    expect(hub.isOnline('laptop')).toBe(false);
  });

  test('the runner path needs a bearer header and ignores a token in the URL', async () => {
    startServer();
    const { token } = createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });
    const base = `http://127.0.0.1:${server.port}${RUNNER_PATH}`;

    expect((await fetch(base)).status).toBe(401);
    expect((await fetch(`${base}?token=${token}`)).status).toBe(401);
    expect((await fetch(base, { headers: REMOTE_HEADERS })).status).toBe(401);

    const client = connect(null);
    expect((await client.closed).code).not.toBe(1000);
    expect(hub.isOnline('laptop')).toBe(false);
  });

  test('an incompatible protocol version is refused and recorded', async () => {
    startServer();
    const { token } = createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });

    const client = connect(token);
    client.send(helloFor('laptop', { protocolVersion: RUNNER_PROTOCOL_VERSION + 1 }));
    expect((await client.closed).code).toBe(RUNNER_CLOSE_CODES.incompatibleVersion);
    expect(client.messages[0]).toMatchObject({ type: 'error', code: 'incompatible_version' });
    expect(getHost(db, 'laptop')?.last_error).toContain(
      `Incompatible protocol version: runner ${RUNNER_PROTOCOL_VERSION + 1}, server ${RUNNER_PROTOCOL_VERSION}`
    );
    expect(hub.isOnline('laptop')).toBe(false);
    expect(getHost(db, 'laptop')?.last_connected_at).toBeNull();
  });

  describe('waitForLiveHost', () => {
    const options = { timeoutMs: 2000, probeTimeoutMs: 50, pollIntervalMs: 5 };

    /** Answers each report request, as a live runner does. */
    function answerReports(client: RunnerClient): void {
      client.ws.addEventListener('message', (event: MessageEvent) => {
        if (JSON.parse(String(event.data)).type === 'request_report') {
          client.send({ type: 'report', projects: [], workspaces: [] });
        }
      });
    }

    test('waits for a connection that answers, and returns its revision', async () => {
      startServer();
      const { token } = createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });
      // This connection is in the map, but it answers nothing, like a dead one.
      const dead = connect(token);
      dead.send(helloFor('laptop', { revision: 'old' }));
      await dead.waitFor('welcome');
      await expect(hub.waitForLiveHost('laptop', { ...options, timeoutMs: 150 })).rejects.toThrow(
        'did not connect in time'
      );

      const waiting = hub.waitForLiveHost('laptop', options);
      const live = connect(token);
      answerReports(live);
      live.send(helloFor('laptop', { revision: 'f00d' }));
      expect(await waiting).toEqual({ revision: 'f00d' });
    });

    test('fails at once for a new host error, but not for an old one', async () => {
      startServer();
      const { token } = createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });
      recordHostError(db, 'laptop', 'an earlier error');
      await expect(hub.waitForLiveHost('laptop', { ...options, timeoutMs: 50 })).rejects.toThrow(
        'did not connect in time'
      );

      await Bun.sleep(5);
      const waiting = hub.waitForLiveHost('laptop', { ...options, timeoutMs: 30_000 });
      connect(token).send(helloFor('desktop'));
      await expect(waiting).rejects.toThrow('its token belongs to host "laptop"');
    });

    test('fails when the host is revoked', async () => {
      startServer();
      createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });
      const waiting = hub.waitForLiveHost('laptop', { ...options, timeoutMs: 30_000 });
      revokeHost(db, 'laptop');
      await expect(waiting).rejects.toThrow('was revoked');
      await expect(hub.waitForLiveHost('missing', options)).rejects.toThrow('was removed');
    });
  });

  test('a hello with another host ID is refused', async () => {
    startServer();
    const { token } = createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });

    const client = connect(token);
    client.send(helloFor('desktop'));
    expect((await client.closed).code).toBe(RUNNER_CLOSE_CODES.unauthorized);
    expect(client.messages[0]).toMatchObject({ type: 'error', code: 'host_id_mismatch' });
    expect(hub.isOnline('laptop')).toBe(false);
  });

  test('messages before hello and invalid messages get bad_message errors', async () => {
    startServer();
    const { token } = createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });

    const client = connect(token);
    client.send({ type: 'ping', sentAt: 1 });
    expect(await client.waitFor('error')).toMatchObject({ code: 'bad_message' });
    expect(hub.isOnline('laptop')).toBe(false);

    client.send({ type: 'future_message' });
    client.send(helloFor('laptop'));
    await client.waitFor('welcome');
    client.send({ type: 'report', projects: 'nope' });
    await waitUntil(() => client.messages.filter((m) => m.type === 'error').length === 2);
    expect(hub.isOnline('laptop')).toBe(true);
  });

  test('a connection without messages times out and the host goes offline', async () => {
    startServer({ heartbeatIntervalMs: 20, heartbeatTimeoutMs: 60, heartbeatCheckIntervalMs: 10 });
    const { token } = createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });

    const client = await connectReady(token, 'laptop');
    expect(hub.isOnline('laptop')).toBe(true);

    expect((await client.closed).code).toBe(RUNNER_CLOSE_CODES.heartbeatTimeout);
    expect(hub.isOnline('laptop')).toBe(false);
  });

  test('pings keep the connection open', async () => {
    startServer({ heartbeatIntervalMs: 20, heartbeatTimeoutMs: 60, heartbeatCheckIntervalMs: 10 });
    const { token } = createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });

    const client = await connectReady(token, 'laptop');
    for (let i = 0; i < 10; i++) {
      client.send({ type: 'ping', sentAt: i });
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(hub.isOnline('laptop')).toBe(true);
    expect(client.ws.readyState).toBe(WebSocket.OPEN);
  });

  test('a new connection of the same host replaces the old one', async () => {
    startServer();
    const { token } = createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });

    const first = await connectReady(token, 'laptop');
    const second = await connectReady(token, 'laptop');

    expect((await first.closed).code).toBe(RUNNER_CLOSE_CODES.replaced);
    // The close of the old socket does not mark the host offline.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(hub.isOnline('laptop')).toBe(true);
    expect(hub.listOnlineHostIds()).toEqual(['server-node', 'laptop']);

    second.send({ type: 'ping', sentAt: 1 });
    await second.waitFor('pong');
  });

  test('reports are stored and replaced', async () => {
    startServer();
    const { token } = createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });
    const client = await connectReady(token, 'laptop');

    const first: RunnerReport = {
      projects: [{ repositoryId: 'github.com__a__b', remoteUrl: null, gitRoot: '/src/b' }],
      workspaces: [
        {
          repositoryId: 'github.com__a__b',
          path: '/src/b-1',
          name: null,
          branch: 'main',
          workspaceType: 0,
          locked: true,
          disabled: false,
        },
      ],
    };
    client.send({ type: 'report', ...first });
    await waitUntil(() => getHost(db, 'laptop')?.report !== null);
    expect(getHost(db, 'laptop')?.report).toEqual(first);

    client.send({ type: 'report', projects: [], workspaces: [] });
    await waitUntil(() => getHost(db, 'laptop')?.report?.projects.length === 0);
    expect(getHost(db, 'laptop')?.report).toEqual({ projects: [], workspaces: [] });
  });

  test('a primary workspace report adds a server project location', async () => {
    startServer();
    const { token } = createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });
    const project = getOrCreateProject(db, 'github.com__acme__reported', { origin: 'created' });
    const client = await connectReady(token, 'laptop');

    client.send({
      type: 'report',
      projects: [],
      workspaces: [
        {
          repositoryId: project.repository_id,
          path: '/Users/me/reported',
          name: null,
          branch: 'main',
          workspaceType: 1,
          locked: false,
          disabled: false,
        },
      ],
    });
    await waitUntil(() => getProjectHostLocation(db, project.id, 'laptop') !== null);
    expect(getProjectHostLocation(db, project.id, 'laptop')).toMatchObject({
      path: '/Users/me/reported',
      state: 'ready',
    });
  });

  test('disconnectHost closes the connection with a revoked error', async () => {
    startServer();
    const { token } = createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });
    const client = await connectReady(token, 'laptop');

    revokeHost(db, 'laptop');
    expect(hub.disconnectHost('laptop', 'revoked')).toBe(true);
    expect(hub.isOnline('laptop')).toBe(false);
    expect((await client.closed).code).toBe(RUNNER_CLOSE_CODES.unauthorized);
    expect(client.messages.at(-1)).toMatchObject({ type: 'error', code: 'revoked' });
  });

  test('a revoke from another process is noticed on the next ping', async () => {
    startServer();
    const { token } = createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });
    const client = await connectReady(token, 'laptop');

    revokeHost(db, 'laptop');
    client.send({ type: 'ping', sentAt: 1 });
    expect((await client.closed).code).toBe(RUNNER_CLOSE_CODES.unauthorized);
    expect(client.messages.at(-1)).toMatchObject({ type: 'error', code: 'revoked' });
    expect(hub.isOnline('laptop')).toBe(false);
  });

  test('a host token gives no access to the other paths', async () => {
    startServer({}, { token: 'global-token' });
    const { token } = createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });
    const headers = { ...REMOTE_HEADERS, Authorization: `Bearer ${token}` };
    const base = `http://127.0.0.1:${server.port}`;

    expect((await fetch(`${base}/tim-agent`, { headers })).status).toBe(401);
    const post = await fetch(`${base}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ message: 'x', workspacePath: '/tmp' }),
    });
    expect(post.status).toBe(401);
    expect((await fetch(`${base}/pty?connectionId=c`, { headers })).status).toBe(401);

    // Local clients without a token still work on the other paths.
    const local = await fetch(`${base}/messages`, {
      method: 'POST',
      body: JSON.stringify({ message: 'x', workspacePath: '/tmp' }),
    });
    expect(local.status).toBe(202);
  });

  test('the runner path refuses connections when no hub is available', async () => {
    process.env.TIM_WS_PORT = '0';
    server = startWebSocketServer(manager, {});
    const response = await fetch(`http://127.0.0.1:${server.port}${RUNNER_PATH}`, {
      headers: { Authorization: 'Bearer timh_x' },
    });
    expect(response.status).toBe(503);
  });
});

describe('RunnerHub ephemeral host cleanup', () => {
  let db: Database;

  beforeEach(() => {
    db = openDatabase(':memory:');
  });

  afterEach(() => {
    db.close(false);
  });

  test('removes old offline ephemeral hosts at start, and keeps the others', () => {
    const now = Date.parse('2026-06-10T12:00:00.000Z');
    const old = '2026-06-08T12:00:00.000Z';
    const recent = '2026-06-10T00:00:00.000Z';
    const { token } = createRunnerHost(db, { name: 'old', hostId: 'old-eph', ephemeral: true });
    createRunnerHost(db, { name: 'never', hostId: 'never-eph', ephemeral: true });
    createRunnerHost(db, { name: 'recent', hostId: 'recent-eph', ephemeral: true });
    createRunnerHost(db, { name: 'online', hostId: 'online-eph', ephemeral: true });
    createRunnerHost(db, { name: 'permanent', hostId: 'permanent' });
    db.run('UPDATE host SET created_at = ?, last_seen_at = ?', [old, old]);
    db.run("UPDATE host SET last_seen_at = NULL WHERE host_id = 'never-eph'");
    db.run("UPDATE host SET last_seen_at = ? WHERE host_id = 'recent-eph'", [recent]);

    const updates: string[] = [];
    const hub = new RunnerHub(db, {
      serverHost: SERVER_HOST,
      now: () => now,
      onHostUpdated: (hostId) => updates.push(hostId),
    });
    // A connected ephemeral host is not removed, even with an old last contact.
    const sent: string[] = [];
    const connection = hub.handleOpen(
      { send: (data) => sent.push(data), close: () => {} },
      { status: 'valid', hostId: 'online-eph' }
    )!;
    hub.handleMessage(connection, JSON.stringify(helloFor('online-eph')));
    db.run("UPDATE host SET last_seen_at = ? WHERE host_id = 'online-eph'", [old]);

    hub.start();
    try {
      expect(
        listHosts(db)
          .map((host) => host.host_id)
          .toSorted()
      ).toEqual(['online-eph', 'permanent', 'recent-eph', 'server-node']);
      expect(updates).toEqual(expect.arrayContaining(['never-eph', 'old-eph']));
      expect(hub.authenticateToken(token)).toEqual({ status: 'unknown' });
    } finally {
      hub.stop();
    }
  });

  test('keeps the sleeping host of a managed machine and its running job', () => {
    const now = Date.parse('2026-06-10T12:00:00.000Z');
    const old = '2026-06-08T12:00:00.000Z';
    createRunnerHost(db, { name: 'manual', hostId: 'manual-eph', ephemeral: true });
    createRunnerHost(db, { name: 'managed', hostId: 'managed-eph', ephemeral: true });
    db.run('UPDATE host SET created_at = ?, last_seen_at = ?', [old, old]);
    const machine = createManagedMachine(db, {
      provider: 'sprites',
      resourceName: 'tim-1',
      ownerId: 'server-node',
      projectId: null,
    });
    linkManagedMachineHost(db, machine.id, 'managed-eph');
    setManagedMachinePhase(db, machine.id, 'hibernated');
    const jobId = recordJobStart(db, {
      jobType: 'agent',
    });
    db.run('UPDATE job SET host_id = ? WHERE id = ?', ['managed-eph', jobId]);

    const hub = new RunnerHub(db, { serverHost: SERVER_HOST, now: () => now });

    expect(hub.cleanupEphemeralHosts()).toEqual(['manual-eph']);
    expect(getHost(db, 'managed-eph')).not.toBeNull();
    expect(getManagedMachine(db, machine.id)).toMatchObject({
      phase: 'hibernated',
      host_id: 'managed-eph',
    });
    expect(getJobById(db, jobId)?.status).toBe('running');
  });
});
