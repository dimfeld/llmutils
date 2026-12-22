import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { HeadlessAdapter } from './headless_adapter.js';
import type {
  HeadlessMessage,
  HeadlessServerMessage,
  HeadlessSessionToolRequestMessage,
} from './headless_protocol.js';
import {
  SESSION_TOOL_CONNECTION_LOST_ERROR,
  SESSION_TOOL_TIMEOUT_ERROR,
  SESSION_TOOLS_NOT_GRANTED_ERROR,
  type SessionToolRequestTimeouts,
} from './session_tool_requests.js';
import { createRecordingAdapter } from './test_helpers.js';
import { listSessionInfoFiles } from '../tim/session_server/runtime_dir.js';

async function waitFor(condition: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

class TestClient {
  readonly messages: HeadlessMessage[] = [];

  private constructor(readonly ws: WebSocket) {
    ws.addEventListener('message', (event: MessageEvent) => {
      this.messages.push(JSON.parse(String(event.data)) as HeadlessMessage);
    });
  }

  /** Connects and waits for the complete replay. */
  static async connect(port: number): Promise<TestClient> {
    const client = new TestClient(new WebSocket(`ws://127.0.0.1:${port}/tim-agent`));
    await waitFor(() => client.messages.some((message) => message.type === 'replay_end'));
    return client;
  }

  get requests(): HeadlessSessionToolRequestMessage[] {
    return this.messages.filter((message) => message.type === 'session_tool_request');
  }

  send(message: HeadlessServerMessage): void {
    this.ws.send(JSON.stringify(message));
  }

  grant(): void {
    this.send({ type: 'session_tools_granted' });
  }
}

describe('HeadlessAdapter session tool requests', () => {
  const originalXdgCacheHome = process.env.XDG_CACHE_HOME;
  let cacheDir: string;
  let adapter: HeadlessAdapter;
  let clients: TestClient[];

  beforeEach(async () => {
    cacheDir = await mkdtemp(path.join(os.tmpdir(), 'tim-session-tools-test-'));
    process.env.XDG_CACHE_HOME = cacheDir;
    clients = [];
  });

  afterEach(async () => {
    for (const client of clients) client.ws.close();
    await adapter.destroy();
    if (originalXdgCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = originalXdgCacheHome;
    await rm(cacheDir, { recursive: true, force: true });
  });

  function start(sessionToolTimeouts: SessionToolRequestTimeouts = {}): void {
    adapter = new HeadlessAdapter({ command: 'chat' }, createRecordingAdapter().adapter, {
      serverPort: 0,
      serverHostname: '127.0.0.1',
      sessionToolTimeouts,
    });
  }

  async function connect(): Promise<TestClient> {
    const client = await TestClient.connect(listSessionInfoFiles()[0].port);
    clients.push(client);
    return client;
  }

  /** The error of a request that must fail. Attached at once, so no rejection is unhandled. */
  function failure(request: Promise<string>): Promise<string> {
    return request.then(
      (result) => Promise.reject(new Error(`Unexpected result: ${result}`)),
      (error: Error) => error.message
    );
  }

  test('sends the request to a granted connection and returns the result or error', async () => {
    start();
    const client = await connect();
    client.grant();

    const first = adapter.requestSessionTool('ListTimSessions', { scope: 'all' });
    await waitFor(() => client.requests.length === 1);
    expect(client.requests[0]).toMatchObject({ tool: 'ListTimSessions', input: { scope: 'all' } });
    const second = failure(adapter.requestSessionTool('StopTimSession', {}));
    await waitFor(() => client.requests.length === 2);

    client.send({
      type: 'session_tool_response',
      requestId: client.requests[1].requestId,
      ok: false,
      error: 'Not your session.',
    });
    client.send({
      type: 'session_tool_response',
      requestId: client.requests[0].requestId,
      ok: true,
      result: 'none',
    });
    expect(await first).toBe('none');
    expect(await second).toBe('Not your session.');
  });

  test('sends a request to one of two granted connections, and only it can answer', async () => {
    start();
    const plain = await connect();
    const granted = [await connect(), await connect()];
    for (const client of granted) client.grant();

    const result = adapter.requestSessionTool('ListTimSessions', {});
    await waitFor(() => granted.some((client) => client.requests.length > 0));
    // A message to each client shows that no other request is still on its way.
    adapter.log('marker');
    const all = [plain, ...granted];
    await waitFor(() => all.every((c) => c.messages.some((message) => message.type === 'output')));
    expect(all.map((client) => client.requests.length).sort()).toEqual([0, 0, 1]);
    expect(plain.requests).toEqual([]);

    const receiver = granted.find((client) => client.requests.length === 1)!;
    const other = granted.find((client) => client !== receiver)!;
    const { requestId } = receiver.requests[0];
    const messagesAfter = receiver.messages.length;
    other.send({ type: 'session_tool_response', requestId, ok: true, result: 'wrong' });
    other.send({ type: 'set_session_title', title: 'processed' });
    await waitFor(() => receiver.messages.length > messagesAfter);
    receiver.send({ type: 'session_tool_response', requestId, ok: true, result: 'right' });
    expect(await result).toBe('right');

    // The request is not part of the history.
    const late = await connect();
    expect(late.requests).toEqual([]);
  });

  test('waits for a grant, and then sends the request one time', async () => {
    start({ grantWaitMs: 4000 });
    const client = await connect();
    const result = adapter.requestSessionTool('ListTimSessions', {});
    client.grant();
    await waitFor(() => client.requests.length === 1);
    client.grant();
    client.send({
      type: 'session_tool_response',
      requestId: client.requests[0].requestId,
      ok: true,
      result: 'ok',
    });
    expect(await result).toBe('ok');
    expect(client.requests).toHaveLength(1);
  });

  test('fails without a grant', async () => {
    start({ grantWaitMs: 30 });
    const client = await connect();
    expect(await failure(adapter.requestSessionTool('ListTimSessions', {}))).toBe(
      SESSION_TOOLS_NOT_GRANTED_ERROR
    );
    expect(client.requests).toEqual([]);
  });

  test('fails when the server does not answer', async () => {
    start({ responseTimeoutMs: 30 });
    const client = await connect();
    client.grant();
    expect(await failure(adapter.requestSessionTool('StartTimSession', {}))).toBe(
      SESSION_TOOL_TIMEOUT_ERROR
    );
    expect(client.requests).toHaveLength(1);
  });

  test('a closed connection fails its request, and a new connection needs a grant', async () => {
    start({ grantWaitMs: 30 });
    const first = await connect();
    first.grant();
    const lost = failure(adapter.requestSessionTool('StartTimSession', {}));
    await waitFor(() => first.requests.length === 1);
    first.ws.close();
    expect(await lost).toBe(SESSION_TOOL_CONNECTION_LOST_ERROR);

    const second = await connect();
    expect(await failure(adapter.requestSessionTool('ListTimSessions', {}))).toBe(
      SESSION_TOOLS_NOT_GRANTED_ERROR
    );
    expect(second.requests).toEqual([]);
  });

  test('the end of the session fails waiting and sent requests', async () => {
    start();
    const waiting = failure(adapter.requestSessionTool('ListTimSessions', {}));
    const client = await connect();
    client.send({ type: 'end_session' });
    expect(await waiting).toBe('The session ended.');

    client.grant();
    const sent = failure(adapter.requestSessionTool('ListTimSessions', {}));
    await waitFor(() => client.requests.length === 1);
    await adapter.destroy();
    expect(await sent).toBe('The session ended.');
    expect(await failure(adapter.requestSessionTool('ListTimSessions', {}))).toBe(
      'The session ended.'
    );
  });
});
