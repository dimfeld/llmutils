import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { RemoteSessionRelay } from '../../lib/server/remote_sessions.js';
import { RunnerHub } from '../../lib/server/runner_hub.js';
import {
  SessionManager,
  subscribeToAllSessionEvents,
  type SessionData,
  type SessionToolRequestEvent,
} from '../../lib/server/session_manager.js';
import { startWebSocketServer, type WebSocketServerHandle } from '../../lib/server/ws_server.js';
import type { HeadlessMessage, HeadlessServerMessage } from '../../logging/headless_protocol.js';
import { openDatabase } from '../db/database.js';
import { createRunnerHost } from '../db/host.js';
import {
  startEmbeddedServer,
  type EmbeddedServerHandle,
} from '../session_server/embedded_server.js';
import {
  removeSessionInfoFile,
  unregisterSessionInfoFileCleanup,
  writeSessionInfoFile,
} from '../session_server/runtime_dir.js';
import { RunnerClient, type RunnerClientState } from './client.js';
import {
  RUNNER_CLOSE_CODES,
  type ImageResponseMessage,
  type RunnerToServerMessage,
  type ServerToRunnerMessage,
} from './protocol.js';
import { SessionRelay } from './session_relay.js';

const quietLogger = { log() {}, warn() {}, error() {} };

async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('timed out');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('SessionRelay with a real session, runner client, and server', () => {
  const originalXdgCacheHome = process.env.XDG_CACHE_HOME;
  let tempDir: string;
  let db: Database;
  let manager: SessionManager;
  let hub: RunnerHub;
  let server: WebSocketServerHandle;
  let session: EmbeddedServerHandle;
  let relay: SessionRelay;
  let client: RunnerClient;
  let runnerSockets: WebSocket[];
  let states: RunnerClientState[];
  /** The history that the session sends to each new client, like the headless adapter. */
  let history: HeadlessMessage[];
  let sessionReceived: HeadlessServerMessage[];

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-session-relay-test-'));
    process.env.XDG_CACHE_HOME = tempDir;
    process.env.TIM_WS_PORT = '0';

    db = openDatabase(':memory:');
    manager = new SessionManager(db, { autoPruneIntervalMs: 0 });
    hub = new RunnerHub(db);
    const serverRelay = new RemoteSessionRelay(hub, db, () => manager);
    hub.setSessionHandler(serverRelay);
    hub.start();
    server = startWebSocketServer(manager, { headless: {} }, { getRunnerHub: () => hub });

    history = [
      { type: 'output', seq: 1, message: { type: 'log', args: ['first'] } },
      { type: 'pty_output', data: Buffer.from('$ ').toString('base64') },
    ];
    sessionReceived = [];
    session = startEmbeddedServer({
      port: 0,
      onConnect: (connectionId) => {
        session.sendTo(connectionId, {
          type: 'session_info',
          sessionId: 'session-1',
          command: 'shell',
          interactive: true,
          pty: true,
          workspacePath: '/src/project',
        });
        session.sendTo(connectionId, { type: 'replay_start' });
        for (const message of history) {
          session.sendTo(connectionId, message);
        }
        session.sendTo(connectionId, { type: 'replay_end' });
      },
      onMessage: (_connectionId, message) => {
        sessionReceived.push(message);
      },
    });
    writeSessionInfoFile({
      sessionId: 'session-1',
      pid: process.pid,
      port: session.port,
      command: 'shell',
      workspacePath: '/src/project',
      startedAt: '2026-03-23T00:00:00.000Z',
    });

    const { token } = createRunnerHost(db, { name: 'Laptop', hostId: 'laptop' });
    runnerSockets = [];
    states = [];
    let link: RunnerClient | null = null;
    relay = new SessionRelay({
      send: (message) => link?.sendRelayMessage(message) ?? false,
      logger: quietLogger,
      discoveryOptions: {
        watchDebounceMs: 10,
        reconcileIntervalMs: 5_000,
        retryBaseDelayMs: 10,
        retryMaxDelayMs: 20,
      },
    });
    client = new RunnerClient({
      serverUrl: `ws://127.0.0.1:${server.port}`,
      token,
      hostId: 'laptop',
      name: 'Laptop',
      buildReport: () => ({ projects: [], workspaces: [] }),
      reconnectBaseMs: 10,
      reconnectMaxMs: 20,
      onStateChange: (state) => states.push(state),
      onWelcome: () => relay.handleWelcome(),
      onSessionCommand: (message) => relay.handleSessionCommand(message),
      createWebSocket: (url, init) => {
        const ws = new (WebSocket as unknown as new (
          url: string,
          init: { headers: Record<string, string> }
        ) => WebSocket)(url, init);
        runnerSockets.push(ws);
        return ws;
      },
    });
    link = client;
  });

  afterEach(async () => {
    client.stop();
    relay.stop();
    session.stop();
    hub.stop();
    server.stop();
    manager.stop();
    db.close(false);
    unregisterSessionInfoFileCleanup(process.pid);
    removeSessionInfoFile(process.pid);
    delete process.env.TIM_WS_PORT;
    if (originalXdgCacheHome === undefined) {
      delete process.env.XDG_CACHE_HOME;
    } else {
      process.env.XDG_CACHE_HOME = originalXdgCacheHome;
    }
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function remoteSession(): SessionData | undefined {
    return manager
      .getSessionSnapshot()
      .sessions.find((candidate) => candidate.connectionId === 'laptop:session-1');
  }

  function logTexts(): string[] {
    return (remoteSession()?.messages ?? []).map((message) =>
      message.body.type === 'text' ? message.body.text : message.rawType
    );
  }

  async function startAndWaitForSession(): Promise<void> {
    // Discovery finds the session before the server link exists; nothing is sent then.
    await relay.start();
    await waitUntil(() => session.connectedClients.size === 1);
    void client.run();
    await waitUntil(() => {
      const remote = remoteSession();
      return remote?.status === 'active' && !remote.isReplaying && remote.pty;
    });
  }

  test('a local session shows on the server and gets its commands', async () => {
    await startAndWaitForSession();
    expect(remoteSession()).toMatchObject({
      hostId: 'laptop',
      hostName: 'Laptop',
      connectedAt: '2026-03-23T00:00:00.000Z',
      sessionInfo: expect.objectContaining({ sessionId: 'session-1', command: 'shell' }),
    });
    expect(logTexts()).toEqual(['first']);

    // Live output is relayed.
    const live: HeadlessMessage = { type: 'output', seq: 2, message: { type: 'log', args: ['x'] } };
    history.push(live);
    session.broadcast(live);
    await waitUntil(() => logTexts().includes('x'));

    // Commands reach the session.
    expect(manager.sendUserInput('laptop:session-1', 'hello')).toBe(true);
    expect(manager.sendPtyInput('laptop:session-1', Buffer.from('ls').toString('base64'))).toBe(
      true
    );
    await waitUntil(() => sessionReceived.some((message) => message.type === 'pty_input'));
    expect(sessionReceived).toContainEqual({ type: 'user_input', content: 'hello' });

    // Commands for an unknown session, and command types that are not allowed, are ignored.
    hub.sendToHost('laptop', {
      type: 'session_command',
      sessionId: 'other-session',
      command: { type: 'user_input', content: 'wrong session' },
    });
    hub.sendToHost('laptop', {
      type: 'session_command',
      sessionId: 'session-1',
      command: { type: 'output', seq: 9, message: { type: 'log', args: ['bad'] } },
    });
    expect(manager.endSession('laptop:session-1')).toBe(true);
    await waitUntil(() => sessionReceived.some((message) => message.type === 'end_session'));
    expect(sessionReceived.map((message) => message.type)).toEqual([
      'notification_subscribers_changed',
      'user_input',
      'pty_input',
      'end_session',
    ]);
  });

  test('relays a session tool grant, request, and response', async () => {
    const requests: SessionToolRequestEvent[] = [];
    manager.subscribe('session:tool-request', (event) => requests.push(event));
    const webEvents: string[] = [];
    const unsubscribe = subscribeToAllSessionEvents(manager, (name) => webEvents.push(name));
    await startAndWaitForSession();

    expect(manager.sendSessionToolsGranted('laptop:session-1')).toBe(true);
    await waitUntil(() => sessionReceived.some((m) => m.type === 'session_tools_granted'));

    session.broadcast({
      type: 'session_tool_request',
      requestId: 'request-1',
      tool: 'ListTimSessions',
      input: { scope: 'all' },
    });
    await waitUntil(() => requests.length === 1);
    expect(requests).toEqual([
      {
        connectionId: 'laptop:session-1',
        requestId: 'request-1',
        tool: 'ListTimSessions',
        input: { scope: 'all' },
      },
    ]);

    manager.sendSessionToolResponse('laptop:session-1', 'request-1', { ok: true, result: 'none' });
    manager.sendSessionToolResponse('laptop:session-1', 'request-2', { ok: false, error: 'no' });
    await waitUntil(
      () => sessionReceived.filter((m) => m.type === 'session_tool_response').length === 2
    );
    expect(sessionReceived.filter((m) => m.type === 'session_tool_response')).toEqual([
      { type: 'session_tool_response', requestId: 'request-1', ok: true, result: 'none' },
      { type: 'session_tool_response', requestId: 'request-2', ok: false, error: 'no' },
    ]);

    // The request does not go to the web clients.
    expect(webEvents).toContain('session:update');
    expect(webEvents).not.toContain('session:tool-request');
    unsubscribe();
  });

  test('after the runner reconnects, the session is synced and replayed without duplicates', async () => {
    await startAndWaitForSession();
    const live: HeadlessMessage = { type: 'output', seq: 2, message: { type: 'log', args: ['x'] } };
    history.push(live);
    session.broadcast(live);
    await waitUntil(() => logTexts().includes('x'));

    // Drop the server link from the runner side.
    const firstSocket = runnerSockets[0]!;
    firstSocket.close();
    await waitUntil(() => states.filter((state) => state.status === 'connected').length === 2);
    await waitUntil(() => remoteSession()?.status === 'active' && !remoteSession()?.isReplaying);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(logTexts()).toEqual(['first', 'x']);
    const ptyFrames: string[] = [];
    manager.registerPtySubscriber('laptop:session-1', (data) => ptyFrames.push(data));
    expect(ptyFrames).toHaveLength(1);
    // The runner reopened its session connection and the old one is gone.
    await waitUntil(() => session.connectedClients.size === 1);

    expect(manager.sendUserInput('laptop:session-1', 'after reconnect')).toBe(true);
    await waitUntil(() =>
      sessionReceived.some(
        (message) => message.type === 'user_input' && message.content === 'after reconnect'
      )
    );
  });
});

describe('SessionRelay without a server', () => {
  let imageDir: string;

  beforeEach(async () => {
    imageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-session-relay-images-'));
  });

  afterEach(async () => {
    await fs.rm(imageDir, { recursive: true, force: true });
  });

  function createRelay(maxImageBytes?: number): {
    relay: SessionRelay;
    sent: RunnerToServerMessage[];
  } {
    const sent: RunnerToServerMessage[] = [];
    const relay = new SessionRelay({
      send: (message) => {
        sent.push(message);
        return true;
      },
      logger: quietLogger,
      imageDir,
      maxImageBytes,
    });
    return { relay, sent };
  }

  test('answers image requests and refuses missing, invalid, and too large images', async () => {
    const imageId = '01234567-89ab-cdef-0123-456789abcdef.png';
    const largeId = 'aaaaaaaa-89ab-cdef-0123-456789abcdef.jpg';
    await fs.writeFile(path.join(imageDir, imageId), 'png-bytes');
    await fs.writeFile(path.join(imageDir, largeId), 'x'.repeat(100));
    const { relay, sent } = createRelay(50);

    await relay.handleImageRequest({ type: 'image_request', requestId: 'r1', imageId });
    await relay.handleImageRequest({ type: 'image_request', requestId: 'r2', imageId: largeId });
    await relay.handleImageRequest({
      type: 'image_request',
      requestId: 'r3',
      imageId: 'bbbbbbbb-89ab-cdef-0123-456789abcdef.png',
    });
    await relay.handleImageRequest({
      type: 'image_request',
      requestId: 'r4',
      imageId: '../secret.png',
    });

    const responses = sent as ImageResponseMessage[];
    expect(responses[0]).toEqual({
      type: 'image_response',
      requestId: 'r1',
      ok: true,
      mimeType: 'image/png',
      dataBase64: Buffer.from('png-bytes').toString('base64'),
    });
    expect(responses[1]).toMatchObject({ requestId: 'r2', ok: false, error: /too large/ });
    expect(responses[2]).toMatchObject({ requestId: 'r3', ok: false, error: 'Image not found' });
    expect(responses[3]).toMatchObject({ requestId: 'r4', ok: false, error: 'Invalid image ID' });
  });

  test('welcome sends the tracked session list', () => {
    const { relay, sent } = createRelay();
    relay.handleWelcome();
    expect(sent).toEqual([{ type: 'session_sync', sessionIds: [] }]);
  });
});

describe('RunnerClient backpressure', () => {
  class FakeSocket {
    static instances: FakeSocket[] = [];
    readyState: number = WebSocket.OPEN;
    bufferedAmount = 0;
    sent: string[] = [];
    closedWith: number | null = null;
    private readonly listeners = new Map<string, Array<(event: unknown) => void>>();

    constructor() {
      FakeSocket.instances.push(this);
    }

    addEventListener(type: string, listener: (event: unknown) => void): void {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
    }

    send(data: string): void {
      this.sent.push(data);
    }

    close(code: number): void {
      this.closedWith = code;
      this.readyState = WebSocket.CLOSED;
    }

    emit(type: string, event: unknown = {}): void {
      for (const listener of this.listeners.get(type) ?? []) {
        listener(event);
      }
    }

    receive(message: ServerToRunnerMessage): void {
      this.emit('message', { data: JSON.stringify(message) });
    }
  }

  test('closes the connection when too much data is queued, and reconnects', async () => {
    FakeSocket.instances = [];
    const states: RunnerClientState[] = [];
    const onWelcome = vi.fn();
    const client = new RunnerClient({
      serverUrl: 'ws://server',
      token: 'token',
      hostId: 'laptop',
      name: 'Laptop',
      buildReport: () => ({ projects: [], workspaces: [] }),
      reconnectBaseMs: 1,
      reconnectMaxMs: 1,
      maxBufferedBytes: 1000,
      onWelcome,
      onStateChange: (state) => states.push(state),
      createWebSocket: () => new FakeSocket() as unknown as WebSocket,
    });
    void client.run();

    const socket = FakeSocket.instances[0]!;
    const frame: RunnerToServerMessage = { type: 'session_closed', sessionId: 's1' };
    // Not ready before welcome: nothing is sent.
    expect(client.sendRelayMessage(frame)).toBe(false);

    socket.emit('open');
    socket.receive({
      type: 'welcome',
      protocolVersion: 1,
      serverVersion: 'v1',
      heartbeatIntervalMs: 60_000,
    });
    expect(onWelcome).toHaveBeenCalledOnce();
    expect(client.sendRelayMessage(frame)).toBe(true);
    expect(socket.sent.at(-1)).toBe(JSON.stringify(frame));

    socket.bufferedAmount = 5000;
    expect(client.sendRelayMessage(frame)).toBe(false);
    expect(socket.closedWith).toBe(RUNNER_CLOSE_CODES.backpressure);
    expect(states).toContainEqual(
      expect.objectContaining({ status: 'disconnected', code: RUNNER_CLOSE_CODES.backpressure })
    );

    // The backpressure close is not fatal: the client connects again.
    await waitUntil(() => FakeSocket.instances.length === 2);
    expect(client.sendRelayMessage(frame)).toBe(false);
    client.stop();
  });
});
