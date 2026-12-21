import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { openDatabase } from '$tim/db/database.js';
import { createRunnerHost, revokeHost } from '$tim/db/host.js';
import {
  RUNNER_CLOSE_CODES,
  RUNNER_PATH,
  RUNNER_PROTOCOL_VERSION,
  type ServerToRunnerMessage,
} from '$tim/runner/protocol.js';
import { RemoteSessionRelay, parseRemoteConnectionId } from './remote_sessions.js';
import { RunnerHub } from './runner_hub.js';
import { SessionManager, sessionGroupKey, type SessionData } from './session_manager.js';
import { startWebSocketServer, type WebSocketServerHandle } from './ws_server.js';

const WebSocketWithHeaders = WebSocket as unknown as new (
  url: string,
  init: { headers: Record<string, string> }
) => WebSocket;

interface TestRunner {
  messages: ServerToRunnerMessage[];
  closed: Promise<{ code: number }>;
  send: (message: Record<string, unknown>) => void;
  commands: () => Array<{ sessionId: string; command: Record<string, unknown> }>;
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

function sessionInfoFrame(sessionId: string, extra: Record<string, unknown> = {}) {
  return {
    type: 'session_info',
    sessionId,
    command: 'agent',
    interactive: true,
    workspacePath: '/src/same-path',
    ...extra,
  };
}

function logFrame(seq: number, text: string) {
  return { type: 'output', seq, message: { type: 'log', args: [text] } };
}

function promptFrame(seq: number, requestId: string) {
  return {
    type: 'output',
    seq,
    message: {
      type: 'structured',
      message: {
        type: 'prompt_request',
        timestamp: '2026-03-23T00:00:01.000Z',
        requestId,
        promptType: 'confirm',
        promptConfig: { message: 'Continue?' },
      },
    },
  };
}

describe('RemoteSessionRelay', () => {
  let db: Database;
  let manager: SessionManager;
  let hub: RunnerHub;
  let relay: RemoteSessionRelay;
  let server: WebSocketServerHandle;
  const sockets: WebSocket[] = [];
  const tokens = new Map<string, { token: string; name: string }>();

  function startServer(imageTimeoutMs = 2_000): void {
    process.env.TIM_WS_PORT = '0';
    hub = new RunnerHub(db, {
      serverHost: { hostId: 'server-node', name: 'server', platform: 'linux', version: 'v1' },
    });
    relay = new RemoteSessionRelay(hub, db, () => manager, { imageTimeoutMs });
    hub.setSessionHandler(relay);
    hub.start();
    server = startWebSocketServer(manager, { headless: {} }, { getRunnerHub: () => hub });
  }

  function addHost(hostId: string, name: string): void {
    tokens.set(hostId, { token: createRunnerHost(db, { name, hostId }).token, name });
  }

  async function connectRunner(hostId: string): Promise<TestRunner> {
    const ws = new WebSocketWithHeaders(`ws://127.0.0.1:${server.port}${RUNNER_PATH}`, {
      headers: { Authorization: `Bearer ${tokens.get(hostId)?.token}` },
    });
    sockets.push(ws);
    const messages: ServerToRunnerMessage[] = [];
    ws.addEventListener('message', (event: MessageEvent) => {
      messages.push(JSON.parse(String(event.data)) as ServerToRunnerMessage);
    });
    const closed = new Promise<{ code: number }>((resolve) => {
      ws.addEventListener('close', (event: CloseEvent) => resolve({ code: event.code }));
    });
    await new Promise<void>((resolve) => ws.addEventListener('open', () => resolve()));
    const send = (message: Record<string, unknown>): void => ws.send(JSON.stringify(message));
    send({
      type: 'hello',
      protocolVersion: RUNNER_PROTOCOL_VERSION,
      hostId,
      name: tokens.get(hostId)?.name,
      platform: 'darwin',
      version: 'v1',
    });
    await waitUntil(() => messages.some((message) => message.type === 'welcome'));
    return {
      messages,
      closed,
      send,
      commands: () =>
        messages.flatMap((message) =>
          message.type === 'session_command'
            ? [{ sessionId: message.sessionId, command: message.command }]
            : []
        ),
    };
  }

  /** Opens a session on a runner and sends its replay. */
  async function openSession(
    runner: TestRunner,
    connectionId: string,
    frames: Array<Record<string, unknown>>
  ): Promise<void> {
    const { sessionId } = parseRemoteConnectionId(connectionId)!;
    runner.send({ type: 'session_open', sessionId, startedAt: '2026-03-23T00:00:00.000Z' });
    runner.send({ type: 'session_frame', sessionId, frame: sessionInfoFrame(sessionId) });
    runner.send({ type: 'session_frame', sessionId, frame: { type: 'replay_start' } });
    for (const frame of frames) {
      runner.send({ type: 'session_frame', sessionId, frame });
    }
    runner.send({ type: 'session_frame', sessionId, frame: { type: 'replay_end' } });
    await waitUntil(() => {
      const session = getSession(connectionId);
      return session?.status === 'active' && !session.isReplaying;
    });
  }

  function getSession(connectionId: string): SessionData | undefined {
    return manager
      .getSessionSnapshot()
      .sessions.find((session) => session.connectionId === connectionId);
  }

  function messageTexts(connectionId: string): string[] {
    return (getSession(connectionId)?.messages ?? []).map((message) =>
      message.body.type === 'text' ? message.body.text : message.rawType
    );
  }

  beforeEach(() => {
    db = openDatabase(':memory:');
    manager = new SessionManager(db, { autoPruneIntervalMs: 0 });
    tokens.clear();
  });

  afterEach(() => {
    for (const ws of sockets.splice(0)) {
      ws.close();
    }
    hub?.stop();
    server?.stop();
    manager.stop();
    db.close(false);
    delete process.env.TIM_WS_PORT;
  });

  test('equal session IDs and paths on two hosts stay separate and route controls to their host', async () => {
    startServer();
    addHost('laptop', 'My Laptop');
    addHost('desktop', 'Desktop');
    const laptop = await connectRunner('laptop');
    const desktop = await connectRunner('desktop');

    await openSession(laptop, 'laptop:same-id', [logFrame(1, 'laptop log'), promptFrame(2, 'p1')]);
    await openSession(desktop, 'desktop:same-id', [logFrame(1, 'desktop log')]);

    const laptopSession = getSession('laptop:same-id')!;
    const desktopSession = getSession('desktop:same-id')!;
    expect(laptopSession).toMatchObject({
      hostId: 'laptop',
      hostName: 'My Laptop',
      connectedAt: '2026-03-23T00:00:00.000Z',
      groupKey: '|laptop|/src/same-path',
      activePrompts: [expect.objectContaining({ requestId: 'p1' })],
    });
    expect(desktopSession).toMatchObject({
      hostId: 'desktop',
      hostName: 'Desktop',
      groupKey: '|desktop|/src/same-path',
    });
    expect(messageTexts('laptop:same-id')).toEqual(['laptop log', 'prompt_request']);
    expect(messageTexts('desktop:same-id')).toEqual(['desktop log']);

    expect(manager.sendPromptResponse('laptop:same-id', 'p1', true)).toBe('sent');
    expect(manager.sendUserInput('desktop:same-id', 'hello desktop')).toBe(true);

    await waitUntil(() =>
      laptop.commands().some(({ command }) => command.type === 'prompt_response')
    );
    await waitUntil(() => desktop.commands().some(({ command }) => command.type === 'user_input'));
    expect(laptop.commands().map(({ command }) => command.type)).not.toContain('user_input');
    expect(desktop.commands().map(({ command }) => command.type)).not.toContain('prompt_response');
    expect(laptop.commands()).toContainEqual({
      sessionId: 'same-id',
      command: { type: 'prompt_response', requestId: 'p1', value: true },
    });

    // Live frames go to the right session.
    laptop.send({ type: 'session_frame', sessionId: 'same-id', frame: logFrame(3, 'live') });
    await waitUntil(() => messageTexts('laptop:same-id').includes('live'));
    expect(messageTexts('desktop:same-id')).toEqual(['desktop log']);
  });

  test('a remote session cannot replace a local session with the same ID', async () => {
    startServer();
    addHost('laptop', 'Laptop');
    manager.handleWebSocketConnect('shared-id', () => {});
    manager.handleWebSocketMessage('shared-id', sessionInfoFrame('shared-id') as never);
    const laptop = await connectRunner('laptop');

    await openSession(laptop, 'laptop:shared-id', []);

    expect(getSession('shared-id')).toMatchObject({
      hostId: null,
      status: 'active',
      groupKey: '|/src/same-path',
    });
    expect(getSession('laptop:shared-id')).toMatchObject({ hostId: 'laptop', status: 'active' });
  });

  test('frames for sessions the host did not open, and invalid frames, are ignored', async () => {
    startServer();
    addHost('laptop', 'Laptop');
    addHost('desktop', 'Desktop');
    const laptop = await connectRunner('laptop');
    const desktop = await connectRunner('desktop');
    await openSession(laptop, 'laptop:s1', [logFrame(1, 'one')]);

    desktop.send({ type: 'session_frame', sessionId: 's1', frame: logFrame(2, 'from desktop') });
    laptop.send({ type: 'session_frame', sessionId: 'never-opened', frame: logFrame(1, 'x') });
    laptop.send({ type: 'session_frame', sessionId: 's1', frame: { type: 'no_such_type' } });
    laptop.send({ type: 'session_frame', sessionId: 's1', frame: logFrame(3, 'after') });

    await waitUntil(() => messageTexts('laptop:s1').includes('after'));
    expect(messageTexts('laptop:s1')).toEqual(['one', 'after']);
    expect(getSession('desktop:s1')).toBeUndefined();
    expect(getSession('laptop:never-opened')).toBeUndefined();
  });

  test('session_closed ends the session', async () => {
    startServer();
    addHost('laptop', 'Laptop');
    const laptop = await connectRunner('laptop');
    await openSession(laptop, 'laptop:s1', []);

    laptop.send({ type: 'session_closed', sessionId: 's1' });
    await waitUntil(() => getSession('laptop:s1')?.status === 'offline');
  });

  test('a host disconnect gives host_offline sessions that stay and still count as running', async () => {
    startServer();
    addHost('laptop', 'Laptop');
    const laptop = await connectRunner('laptop');
    await openSession(laptop, 'laptop:s1', [logFrame(1, 'one'), promptFrame(2, 'p1')]);
    laptop.send({
      type: 'session_frame',
      sessionId: 's1',
      frame: sessionInfoFrame('s1', { planUuid: 'plan-1' }),
    });
    await waitUntil(() => manager.hasActiveSessionForPlan('plan-1').active);
    const ended: string[] = [];
    manager.subscribe('session:disconnect', ({ session }) => ended.push(session.connectionId));

    sockets.at(-1)!.close();
    await waitUntil(() => getSession('laptop:s1')?.status === 'host_offline');

    const session = getSession('laptop:s1')!;
    expect(session.activePrompts).toEqual([]);
    expect(messageTexts('laptop:s1')).toEqual(['one', 'prompt_request']);
    expect(ended).toEqual([]);
    expect(manager.sendUserInput('laptop:s1', 'hi')).toBe(false);
    expect(manager.hasActiveSessionForPlan('plan-1')).toEqual({
      active: true,
      connectionId: 'laptop:s1',
    });

    expect(manager.dismissSession('laptop:s1')).toBe(false);
    expect(manager.dismissInactiveSessions()).toBe(0);
    expect(manager.pruneSessions(Date.now() + 365 * 24 * 60 * 60 * 1000).removed).toBe(0);
    expect(getSession('laptop:s1')?.status).toBe('host_offline');
  });

  test('a reconnect replays without duplicates, and session_sync ends sessions that are gone', async () => {
    startServer();
    addHost('laptop', 'Laptop');
    const first = await connectRunner('laptop');
    await openSession(first, 'laptop:running', [logFrame(1, 'one')]);
    await openSession(first, 'laptop:gone', [logFrame(1, 'gone one')]);

    sockets.at(-1)!.close();
    await waitUntil(() => getSession('laptop:running')?.status === 'host_offline');
    expect(getSession('laptop:gone')?.status).toBe('host_offline');

    const second = await connectRunner('laptop');
    second.send({ type: 'session_sync', sessionIds: ['running'] });
    await waitUntil(() => getSession('laptop:gone')?.status === 'offline');

    await openSession(second, 'laptop:running', [
      logFrame(1, 'one'),
      logFrame(2, 'written while offline'),
    ]);
    expect(messageTexts('laptop:running')).toEqual(['one', 'written while offline']);

    expect(manager.sendUserInput('laptop:running', 'back')).toBe(true);
    await waitUntil(() => second.commands().some(({ command }) => command.type === 'user_input'));
  });

  test('a replayed PTY session does not show its output twice', async () => {
    startServer();
    addHost('laptop', 'Laptop');
    const laptop = await connectRunner('laptop');
    const openPty = async (): Promise<void> => {
      laptop.send({ type: 'session_open', sessionId: 'shell' });
      laptop.send({
        type: 'session_frame',
        sessionId: 'shell',
        frame: sessionInfoFrame('shell', { command: 'shell', pty: true }),
      });
      laptop.send({ type: 'session_frame', sessionId: 'shell', frame: { type: 'replay_start' } });
      laptop.send({
        type: 'session_frame',
        sessionId: 'shell',
        frame: { type: 'pty_output', data: Buffer.from('$ ls').toString('base64') },
      });
      laptop.send({ type: 'session_frame', sessionId: 'shell', frame: { type: 'replay_end' } });
      await waitUntil(() => manager.hasPtySession('laptop:shell'));
    };

    await openPty();
    await openPty();
    await new Promise((resolve) => setTimeout(resolve, 20));

    const received: string[] = [];
    manager.registerPtySubscriber('laptop:shell', (data) => received.push(data));
    expect(received).toHaveLength(1);

    expect(manager.sendPtyInput('laptop:shell', Buffer.from('pwd').toString('base64'))).toBe(true);
    await waitUntil(() => laptop.commands().some(({ command }) => command.type === 'pty_input'));
  });

  test('a connection replaced by a newer one does not mark sessions host offline', async () => {
    startServer();
    addHost('laptop', 'Laptop');
    const first = await connectRunner('laptop');
    await openSession(first, 'laptop:s1', []);

    const second = await connectRunner('laptop');
    expect((await first.closed).code).toBe(RUNNER_CLOSE_CODES.replaced);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getSession('laptop:s1')?.status).toBe('active');

    // Commands go to the current connection.
    expect(manager.sendUserInput('laptop:s1', 'to second')).toBe(true);
    await waitUntil(() => second.commands().length > 0);
    expect(first.commands().map(({ command }) => command.type)).not.toContain('user_input');
  });

  test('revoking a host ends its sessions', async () => {
    startServer();
    addHost('laptop', 'Laptop');
    const laptop = await connectRunner('laptop');
    await openSession(laptop, 'laptop:s1', []);

    revokeHost(db, 'laptop');
    hub.disconnectHost('laptop', 'revoked');

    expect(getSession('laptop:s1')?.status).toBe('offline');
    expect((await laptop.closed).code).toBe(RUNNER_CLOSE_CODES.unauthorized);
  });

  test('requestImage gets images through the runner', async () => {
    startServer(100);
    addHost('laptop', 'Laptop');
    const laptop = await connectRunner('laptop');
    await openSession(laptop, 'laptop:s1', []);

    // Local sessions and sessions that the host did not open have no remote image.
    expect(await relay.requestImage('local-session', 'img.png')).toBeNull();
    expect(await relay.requestImage('laptop:other', 'img.png')).toBeNull();

    const success = relay.requestImage('laptop:s1', 'img.png');
    await waitUntil(() => laptop.messages.some((message) => message.type === 'image_request'));
    const request = laptop.messages.find((message) => message.type === 'image_request')!;
    expect(request).toMatchObject({ type: 'image_request', imageId: 'img.png' });
    laptop.send({
      type: 'image_response',
      requestId: request.requestId,
      ok: true,
      mimeType: 'image/png',
      dataBase64: Buffer.from('png-bytes').toString('base64'),
    });
    const image = await success;
    expect(image?.mimeType).toBe('image/png');
    expect(image?.data.toString()).toBe('png-bytes');

    const missing = relay.requestImage('laptop:s1', 'missing.png');
    await waitUntil(
      () => laptop.messages.filter((message) => message.type === 'image_request').length === 2
    );
    const missingRequest = laptop.messages.filter((m) => m.type === 'image_request').at(-1)!;
    laptop.send({
      type: 'image_response',
      requestId: missingRequest.requestId,
      ok: false,
      error: 'not found',
    });
    expect(await missing).toBeNull();

    // No answer: the request times out.
    expect(await relay.requestImage('laptop:s1', 'slow.png')).toBeNull();

    // A pending request resolves when the host disconnects, and an offline host gives null.
    const pending = relay.requestImage('laptop:s1', 'pending.png');
    sockets.at(-1)!.close();
    expect(await pending).toBeNull();
    await waitUntil(() => getSession('laptop:s1')?.status === 'host_offline');
    expect(await relay.requestImage('laptop:s1', 'img.png')).toBeNull();
  });

  test('sessionGroupKey keeps local and remote keys apart', () => {
    expect(sessionGroupKey(null, '/src/a')).toBe('|/src/a');
    expect(sessionGroupKey(null, '/src/a', 'laptop')).toBe('|laptop|/src/a');
    expect(sessionGroupKey('git@github.com:Owner/Repo.git', '/src/a', 'laptop')).toBe(
      'github.com/owner/repo'
    );
    expect(sessionGroupKey('git@github.com:Owner/Repo.git', '/other')).toBe(
      'github.com/owner/repo'
    );
  });
});
