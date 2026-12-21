import * as fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { HeadlessServerMessage } from '../../logging/headless_protocol.js';
import { startEmbeddedServer, type EmbeddedServerHandle } from './embedded_server.js';
import {
  getTimSessionDir,
  readSessionInfoFile,
  removeSessionInfoFile,
  unregisterSessionInfoFileCleanup,
  writeSessionInfoFile,
  type SessionInfoFile,
} from './runtime_dir.js';
import { SessionDiscoveryClient } from './discovery.js';

interface FakeSink {
  connect: ReturnType<typeof vi.fn>;
  message: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  dismiss: ReturnType<typeof vi.fn>;
  hasOfflineSession: ReturnType<typeof vi.fn>;
}

async function waitFor(condition: () => boolean, timeoutMs: number = 2_000): Promise<void> {
  const startedAt = Date.now();
  while (!condition()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function getAvailablePort(): Promise<number> {
  const server = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open() {},
      close() {},
      drain() {},
      data() {},
      error() {},
      end() {},
      timeout() {},
      connectError() {},
    },
  });
  const { port } = server;
  server.stop(true);
  return port;
}

function createFakeSink(): FakeSink {
  return {
    connect: vi.fn(),
    message: vi.fn(),
    disconnect: vi.fn(),
    dismiss: vi.fn(),
    hasOfflineSession: vi.fn(() => false),
  };
}

function createInfo(port: number, overrides: Partial<SessionInfoFile> = {}): SessionInfoFile {
  return {
    sessionId: overrides.sessionId ?? 'session-1',
    pid: overrides.pid ?? process.pid,
    port,
    hostname: overrides.hostname,
    command: overrides.command ?? 'agent',
    workspacePath: overrides.workspacePath ?? '/tmp/workspace',
    planId: overrides.planId ?? 223,
    planUuid: overrides.planUuid ?? 'plan-uuid-223',
    planTitle: overrides.planTitle ?? 'tim web gui connects to websocket server of tim processes',
    gitRemote: overrides.gitRemote ?? 'git@github.com:tim/test.git',
    startedAt: overrides.startedAt ?? '2026-03-23T00:00:00.000Z',
    token: overrides.token,
  };
}

describe('tim/session_server/discovery', () => {
  const originalXdgCacheHome = process.env.XDG_CACHE_HOME;
  let tempDir: string;
  let discovery: SessionDiscoveryClient | null = null;
  const serversToStop: EmbeddedServerHandle[] = [];
  const cleanupPids = new Set<number>();

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'tim-session-discovery-test-'));
    process.env.XDG_CACHE_HOME = tempDir;
  });

  afterEach(async () => {
    discovery?.stop();
    discovery = null;

    for (const server of serversToStop.splice(0)) {
      server.stop();
    }

    for (const pid of cleanupPids) {
      unregisterSessionInfoFileCleanup(pid);
      removeSessionInfoFile(pid);
    }
    cleanupPids.clear();

    if (originalXdgCacheHome === undefined) {
      delete process.env.XDG_CACHE_HOME;
    } else {
      process.env.XDG_CACHE_HOME = originalXdgCacheHome;
    }

    await rm(tempDir, { recursive: true, force: true });
  });

  test('discovers existing sessions, forwards replay messages, and sends messages back to the agent', async () => {
    const sink = createFakeSink();
    const receivedServerMessages: HeadlessServerMessage[] = [];

    let server!: EmbeddedServerHandle;
    server = startEmbeddedServer({
      port: 0,
      onConnect: (connectionId) => {
        server.sendTo(connectionId, {
          type: 'session_info',
          sessionId: 'session-1',
          command: 'agent',
          planId: 223,
          planUuid: 'plan-uuid-223',
          planTitle: 'tim web gui connects to websocket server of tim processes',
          workspacePath: '/tmp/workspace',
          gitRemote: 'git@github.com:tim/test.git',
        });
        server.sendTo(connectionId, { type: 'replay_start' });
        server.sendTo(connectionId, {
          type: 'output',
          seq: 1,
          message: { type: 'log', args: ['hello from agent'] },
        });
        server.sendTo(connectionId, { type: 'replay_end' });
      },
      onMessage: (_connectionId, message) => {
        receivedServerMessages.push(message);
      },
    });
    serversToStop.push(server);

    const info = createInfo(server.port);
    cleanupPids.add(info.pid);
    writeSessionInfoFile(info);

    discovery = new SessionDiscoveryClient(sink, {
      logger: { log() {}, warn() {}, error() {} },
      watchDebounceMs: 10,
      reconcileIntervalMs: 50,
      retryBaseDelayMs: 10,
      retryMaxDelayMs: 20,
    });
    await discovery.start();

    await waitFor(() => sink.connect.mock.calls.length === 1);
    await waitFor(() => sink.message.mock.calls.length === 4);

    expect(server.connectedClients.size).toBe(1);
    expect(sink.dismiss).toHaveBeenCalledWith('session-1');
    expect(sink.connect).toHaveBeenCalledWith('session-1', expect.any(Function), info.startedAt);
    expect(
      sink.message.mock.calls.map(([connectionId, message]) => [connectionId, message.type])
    ).toEqual([
      ['session-1', 'session_info'],
      ['session-1', 'replay_start'],
      ['session-1', 'output'],
      ['session-1', 'replay_end'],
    ]);

    const sender = sink.connect.mock.calls[0]?.[1] as
      | ((message: HeadlessServerMessage) => void)
      | undefined;
    sender?.({ type: 'user_input', content: 'hello from gui' });

    await waitFor(() => receivedServerMessages.length === 1);
    expect(receivedServerMessages).toEqual([{ type: 'user_input', content: 'hello from gui' }]);
  });

  test('connects to the advertised hostname from the session info file', async () => {
    const sink = createFakeSink();

    const server = startEmbeddedServer({
      hostname: '127.0.0.1',
      port: 0,
      onConnect: (connectionId) => {
        server.sendTo(connectionId, {
          type: 'session_info',
          sessionId: 'hostname-session',
          command: 'agent',
        });
        server.sendTo(connectionId, { type: 'replay_start' });
        server.sendTo(connectionId, { type: 'replay_end' });
      },
    });
    serversToStop.push(server);

    const info = createInfo(server.port, {
      pid: process.pid,
      sessionId: 'hostname-session',
      hostname: 'localhost',
    });
    cleanupPids.add(info.pid);
    writeSessionInfoFile(info);

    discovery = new SessionDiscoveryClient(sink, {
      logger: { log() {}, warn() {}, error() {} },
      watchDebounceMs: 10,
      reconcileIntervalMs: 50,
      retryBaseDelayMs: 10,
      retryMaxDelayMs: 20,
    });
    await discovery.start();

    await waitFor(() => sink.connect.mock.calls.length === 1);
    expect(sink.connect).toHaveBeenCalledWith(
      'hostname-session',
      expect.any(Function),
      info.startedAt
    );
    expect(server.connectedClients.size).toBe(1);
  });

  test('accepts the full IPv4 loopback range from the session info file', async () => {
    const sink = createFakeSink();
    const originalWebSocket = globalThis.WebSocket;
    const urls: string[] = [];

    class MockWebSocket {
      static readonly OPEN = 1;
      readonly readyState = MockWebSocket.OPEN;
      private readonly listeners = new Map<string, Array<(event?: any) => void>>();

      constructor(url: string) {
        urls.push(url);
        queueMicrotask(() => this.emit('open'));
        queueMicrotask(() =>
          this.emit('message', {
            data: JSON.stringify({
              type: 'session_info',
              sessionId: 'loopback-session',
              command: 'agent',
            }),
          })
        );
        queueMicrotask(() =>
          this.emit('message', {
            data: JSON.stringify({ type: 'replay_start' }),
          })
        );
        queueMicrotask(() =>
          this.emit('message', {
            data: JSON.stringify({ type: 'replay_end' }),
          })
        );
      }

      addEventListener(type: string, listener: (event?: any) => void): void {
        const listeners = this.listeners.get(type) ?? [];
        listeners.push(listener);
        this.listeners.set(type, listeners);
      }

      close(): void {
        this.emit('close');
      }

      send(): void {}

      private emit(type: string, event?: any): void {
        for (const listener of this.listeners.get(type) ?? []) {
          listener(event);
        }
      }
    }

    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);

    const info = createInfo(9123, {
      sessionId: 'loopback-session',
      hostname: '127.0.0.2',
    });
    cleanupPids.add(info.pid);
    writeSessionInfoFile(info);

    try {
      discovery = new SessionDiscoveryClient(sink, {
        logger: { log() {}, warn() {}, error() {} },
        watchDebounceMs: 10,
        reconcileIntervalMs: 50,
      });
      await discovery.start();

      await waitFor(() => sink.connect.mock.calls.length === 1);
      expect(urls).toEqual(['ws://127.0.0.2:9123/tim-agent']);
    } finally {
      vi.stubGlobal('WebSocket', originalWebSocket);
    }
  });

  test('rejects non-loopback hostnames from session info files', async () => {
    const sink = createFakeSink();
    const logger = {
      log: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    const info = createInfo(9123, {
      sessionId: 'remote-host-session',
      hostname: '192.168.1.44',
    });
    cleanupPids.add(info.pid);
    writeSessionInfoFile(info);

    discovery = new SessionDiscoveryClient(sink, {
      logger,
      watchDebounceMs: 10,
      reconcileIntervalMs: 50,
    });
    await discovery.start();

    await waitFor(() => logger.warn.mock.calls.length > 0);
    expect(logger.warn).toHaveBeenCalledWith(
      `[session_discovery] Skipping pid ${info.pid} because hostname 192.168.1.44 is not loopback-only`
    );
    expect(sink.connect).not.toHaveBeenCalled();
  });

  test('normalizes IPv6 wildcard bind hostnames to IPv6 loopback for connections', async () => {
    const sink = createFakeSink();
    const originalWebSocket = globalThis.WebSocket;
    const urls: string[] = [];

    class MockWebSocket {
      static readonly OPEN = 1;
      readonly readyState = MockWebSocket.OPEN;
      private readonly listeners = new Map<string, Array<(event?: any) => void>>();

      constructor(url: string) {
        urls.push(url);
        queueMicrotask(() => this.emit('open'));
        queueMicrotask(() =>
          this.emit('message', {
            data: JSON.stringify({
              type: 'session_info',
              sessionId: 'ipv6-session',
              command: 'agent',
            }),
          })
        );
        queueMicrotask(() =>
          this.emit('message', {
            data: JSON.stringify({ type: 'replay_start' }),
          })
        );
        queueMicrotask(() =>
          this.emit('message', {
            data: JSON.stringify({ type: 'replay_end' }),
          })
        );
      }

      addEventListener(type: string, listener: (event?: any) => void): void {
        const listeners = this.listeners.get(type) ?? [];
        listeners.push(listener);
        this.listeners.set(type, listeners);
      }

      close(): void {
        this.emit('close');
      }

      send(): void {}

      private emit(type: string, event?: any): void {
        for (const listener of this.listeners.get(type) ?? []) {
          listener(event);
        }
      }
    }

    vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket);

    const info = createInfo(9123, {
      sessionId: 'ipv6-session',
      hostname: '::',
    });
    cleanupPids.add(info.pid);
    writeSessionInfoFile(info);

    try {
      discovery = new SessionDiscoveryClient(sink, {
        logger: { log() {}, warn() {}, error() {} },
        watchDebounceMs: 10,
        reconcileIntervalMs: 50,
      });
      await discovery.start();

      await waitFor(() => sink.connect.mock.calls.length === 1);
      expect(urls).toEqual(['ws://[::1]:9123/tim-agent']);
    } finally {
      vi.stubGlobal('WebSocket', originalWebSocket);
    }
  });

  test('removes stale session files for dead processes', async () => {
    const sink = createFakeSink();
    const staleInfo = createInfo(9123, {
      pid: 999_999_999,
      sessionId: 'dead-session',
    });
    cleanupPids.add(staleInfo.pid);
    writeSessionInfoFile(staleInfo);

    discovery = new SessionDiscoveryClient(sink, {
      logger: { log() {}, warn() {}, error() {} },
      watchDebounceMs: 10,
      reconcileIntervalMs: 50,
    });
    await discovery.start();

    await waitFor(() => !fs.existsSync(path.join(getTimSessionDir(), `${staleInfo.pid}.json`)));
    expect(sink.connect).not.toHaveBeenCalled();
  });

  test('skips token-protected sessions with a warning', async () => {
    const sink = createFakeSink();
    const logger = {
      log: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    const info = createInfo(9123, {
      token: true,
      sessionId: 'token-session',
    });
    cleanupPids.add(info.pid);
    writeSessionInfoFile(info);

    discovery = new SessionDiscoveryClient(sink, {
      logger,
      watchDebounceMs: 10,
      reconcileIntervalMs: 50,
    });
    await discovery.start();

    await waitFor(() => logger.warn.mock.calls.length > 0);
    expect(sink.connect).not.toHaveBeenCalled();
    expect(readSessionInfoFile(info.pid)).toMatchObject({ token: true });
  });

  test('retries until the embedded server becomes available', async () => {
    const sink = createFakeSink();
    const port = await getAvailablePort();
    const info = createInfo(port, {
      sessionId: 'retry-session',
    });
    cleanupPids.add(info.pid);
    writeSessionInfoFile(info);

    discovery = new SessionDiscoveryClient(sink, {
      logger: { log() {}, warn() {}, error() {} },
      watchDebounceMs: 10,
      reconcileIntervalMs: 50,
      retryBaseDelayMs: 10,
      retryMaxDelayMs: 20,
      retryMaxAttempts: 20,
    });
    await discovery.start();

    await waitFor(() => sink.connect.mock.calls.length === 0, 50);

    let server!: EmbeddedServerHandle;
    server = startEmbeddedServer({
      port,
      onConnect: (connectionId) => {
        server.sendTo(connectionId, {
          type: 'session_info',
          sessionId: 'retry-session',
          command: 'agent',
          workspacePath: '/tmp/workspace',
        });
        server.sendTo(connectionId, { type: 'replay_start' });
        server.sendTo(connectionId, { type: 'replay_end' });
      },
    });
    serversToStop.push(server);

    await waitFor(() => sink.connect.mock.calls.length === 1);
    expect(sink.connect).toHaveBeenCalledWith(
      'retry-session',
      expect.any(Function),
      info.startedAt
    );
  });

  test('stop closes tracked websocket clients and prevents future discovery', async () => {
    const sink = createFakeSink();
    const server = startEmbeddedServer({
      port: 0,
      onConnect: (connectionId) => {
        server.sendTo(connectionId, {
          type: 'session_info',
          sessionId: 'stop-session',
          command: 'agent',
        });
        server.sendTo(connectionId, { type: 'replay_start' });
        server.sendTo(connectionId, { type: 'replay_end' });
      },
    });
    serversToStop.push(server);

    const info = createInfo(server.port, {
      sessionId: 'stop-session',
    });
    cleanupPids.add(info.pid);
    writeSessionInfoFile(info);

    discovery = new SessionDiscoveryClient(sink, {
      logger: { log() {}, warn() {}, error() {} },
      watchDebounceMs: 10,
      reconcileIntervalMs: 500,
      retryBaseDelayMs: 10,
      retryMaxDelayMs: 20,
    });
    await discovery.start();

    await waitFor(() => sink.connect.mock.calls.length === 1);
    await waitFor(() => server.connectedClients.size === 1);

    discovery.stop();
    discovery = null;

    await waitFor(() => server.connectedClients.size === 0);

    removeSessionInfoFile(info.pid);
    cleanupPids.delete(info.pid);

    const replacementServer = startEmbeddedServer({
      port: 0,
      onConnect: (connectionId) => {
        replacementServer.sendTo(connectionId, {
          type: 'session_info',
          sessionId: 'stop-session-2',
          command: 'agent',
        });
        replacementServer.sendTo(connectionId, { type: 'replay_start' });
        replacementServer.sendTo(connectionId, { type: 'replay_end' });
      },
    });
    serversToStop.push(replacementServer);

    writeSessionInfoFile(
      createInfo(replacementServer.port, {
        sessionId: 'stop-session-2',
      })
    );
    cleanupPids.add(process.pid);

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sink.connect).toHaveBeenCalledTimes(1);
    expect(replacementServer.connectedClients.size).toBe(0);
  });

  test('reconnectAll replays each session in full, replaces it, and sends no disconnect', async () => {
    const events: string[] = [];
    const senders: Array<(message: HeadlessServerMessage) => void> = [];
    const receivedServerMessages: HeadlessServerMessage[] = [];
    const sink = {
      connect: (
        sessionId: string,
        send: (message: HeadlessServerMessage) => void,
        startedAt: string | undefined
      ) => {
        events.push(`connect:${sessionId}:${startedAt}`);
        senders.push(send);
      },
      message: (sessionId: string, message: { type: string; seq?: number }) => {
        events.push(`message:${sessionId}:${message.type}${message.seq ? `:${message.seq}` : ''}`);
      },
      disconnect: (sessionId: string) => {
        events.push(`disconnect:${sessionId}`);
      },
      dismiss: (sessionId: string) => {
        events.push(`dismiss:${sessionId}`);
      },
      hasOfflineSession: () => false,
    };

    // The embedded server sends its full history to each new client, like the headless adapter.
    const history: Array<{
      type: 'output';
      seq: number;
      message: { type: 'log'; args: string[] };
    }> = [{ type: 'output', seq: 1, message: { type: 'log', args: ['first'] } }];
    let server!: EmbeddedServerHandle;
    server = startEmbeddedServer({
      port: 0,
      onConnect: (connectionId) => {
        server.sendTo(connectionId, {
          type: 'session_info',
          sessionId: 'replay-session',
          command: 'agent',
        });
        server.sendTo(connectionId, { type: 'replay_start' });
        for (const message of history) {
          server.sendTo(connectionId, message);
        }
        server.sendTo(connectionId, { type: 'replay_end' });
      },
      onMessage: (_connectionId, message) => {
        receivedServerMessages.push(message);
      },
    });
    serversToStop.push(server);

    const info = createInfo(server.port, { sessionId: 'replay-session' });
    cleanupPids.add(info.pid);
    writeSessionInfoFile(info);

    discovery = new SessionDiscoveryClient(sink, {
      logger: { log() {}, warn() {}, error() {} },
      watchDebounceMs: 10,
      reconcileIntervalMs: 5_000,
      retryBaseDelayMs: 10,
      retryMaxDelayMs: 20,
    });
    await discovery.start();

    await waitFor(() => events.includes('message:replay-session:replay_end'));
    expect(discovery.getTrackedSessionIds()).toEqual(['replay-session']);

    const live = {
      type: 'output' as const,
      seq: 2,
      message: { type: 'log' as const, args: ['x'] },
    };
    history.push(live);
    server.broadcast(live);
    await waitFor(() => events.includes('message:replay-session:output:2'));

    events.length = 0;
    discovery.reconnectAll();

    await waitFor(() => events.includes('message:replay-session:replay_end'));
    // Nothing reaches the sink until the full replay arrived; then the old transcript is
    // dismissed, the session is connected again, and the buffered replay is flushed once.
    expect(events).toEqual([
      'dismiss:replay-session',
      `connect:replay-session:${info.startedAt}`,
      'message:replay-session:session_info',
      'message:replay-session:replay_start',
      'message:replay-session:output:1',
      'message:replay-session:output:2',
      'message:replay-session:replay_end',
    ]);
    await waitFor(() => server.connectedClients.size === 1);
    expect(discovery.getTrackedSessionIds()).toEqual(['replay-session']);

    // The sender from the new connection reaches the session.
    senders.at(-1)?.({ type: 'user_input', content: 'after reconnect' });
    await waitFor(() => receivedServerMessages.length === 1);
    expect(receivedServerMessages).toEqual([{ type: 'user_input', content: 'after reconnect' }]);

    // Live messages after the replay go straight to the sink.
    server.broadcast({ type: 'output', seq: 3, message: { type: 'log', args: ['y'] } });
    await waitFor(() => events.includes('message:replay-session:output:3'));
    expect(events.filter((event) => event.startsWith('disconnect'))).toEqual([]);
  });

  test('getTrackedSessionIds does not list sessions that are skipped', async () => {
    const sink = createFakeSink();
    const info = createInfo(9123, { sessionId: 'token-only', token: true });
    cleanupPids.add(info.pid);
    writeSessionInfoFile(info);

    discovery = new SessionDiscoveryClient(sink, {
      logger: { log() {}, warn() {}, error() {} },
      watchDebounceMs: 10,
      reconcileIntervalMs: 5_000,
    });
    await discovery.start();

    expect(discovery.getTrackedSessionIds()).toEqual([]);
    discovery.reconnectAll();
    expect(sink.connect).not.toHaveBeenCalled();
  });
});
