import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import { DATABASE_FILENAME, openDatabase } from '$tim/db/database.js';

import type { HeadlessServerMessage } from '$common/../logging/headless_protocol.js';
import { SessionManager } from '#lib/server/session_manager.js';
import { startWebSocketServer, type WebSocketServerHandle } from '#lib/server/ws_server.js';
import { invokeCommand } from '#lib/test-utils/invoke_command.js';

let currentManager: SessionManager;
let currentServer: WebSocketServerHandle | null = null;

vi.mock('#lib/server/session_context.js', () => ({
  getSessionManager: () => currentManager,
  getWebSocketServerHandle: () => currentServer,
}));

import {
  createPtyTicket,
  endSession,
  forceEndSession,
  dismissInactiveSessions,
  dismissSession,
  endExecutor,
  sendSessionPromptResponse,
  sendSessionUserInput,
  terminateExecutor,
} from './session_actions.remote.js';

describe('session remote actions', () => {
  let tempDir: string;
  let db: Database;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-sessions-actions-remote-test-'));
  });

  beforeEach(() => {
    db = openDatabase(path.join(tempDir, `${crypto.randomUUID()}-${DATABASE_FILENAME}`));
    currentManager = new SessionManager(db);
  });

  afterEach(() => {
    currentServer?.stop();
    currentServer = null;
    vi.unstubAllEnvs();
    db.close(false);
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('sendSessionPromptResponse validates input and forwards prompt responses', async () => {
    const connectionId = 'conn-1';
    const sentMessages: HeadlessServerMessage[] = [];
    currentManager.handleWebSocketConnect(connectionId, (message) => {
      sentMessages.push(message);
    });

    currentManager.handleWebSocketMessage(connectionId, {
      type: 'session_info',
      command: 'agent',
      interactive: true,
      workspacePath: '/tmp/ws',
    });
    currentManager.handleWebSocketMessage(connectionId, {
      type: 'output',
      seq: 1,
      message: {
        type: 'structured',
        message: {
          type: 'prompt_request',
          timestamp: '2026-03-17T10:00:00.000Z',
          requestId: 'req-1',
          promptType: 'confirm',
          promptConfig: { message: 'Continue?' },
        },
      },
    });

    await expect(
      invokeCommand(sendSessionPromptResponse, {
        connectionId,
        value: true,
      } as never)
    ).rejects.toBeTruthy();

    await expect(
      invokeCommand(sendSessionPromptResponse, {
        connectionId,
        requestId: 'wrong-id',
        value: true,
      })
    ).rejects.toMatchObject({
      status: 400,
      body: { message: 'No active prompt with that requestId' },
    });

    await invokeCommand(sendSessionPromptResponse, {
      connectionId,
      requestId: 'req-1',
      value: true,
    });

    expect(sentMessages).toEqual([
      { type: 'notification_subscribers_changed', hasSubscribers: false },
      { requestId: 'req-1', type: 'prompt_response', value: true },
    ]);
  });

  test('sendSessionPromptResponse rejects invalid input shapes', async () => {
    const connectionId = 'conn-respond-errors';
    currentManager.handleWebSocketConnect(connectionId, vi.fn());

    await expect(invokeCommand(sendSessionPromptResponse, undefined as never)).rejects.toBeTruthy();
    await expect(
      invokeCommand(sendSessionPromptResponse, {
        connectionId,
        requestId: 123,
        value: true,
      } as never)
    ).rejects.toBeTruthy();
  });

  test('sendSessionUserInput validates input and forwards user input', async () => {
    const connectionId = 'conn-2';
    const sentMessages: HeadlessServerMessage[] = [];
    currentManager.handleWebSocketConnect(connectionId, (message) => {
      sentMessages.push(message);
    });

    await expect(
      invokeCommand(sendSessionUserInput, {
        connectionId,
        content: 123,
      } as never)
    ).rejects.toBeTruthy();

    await invokeCommand(sendSessionUserInput, {
      connectionId,
      content: 'continue',
    });

    expect(sentMessages).toEqual([
      { type: 'notification_subscribers_changed', hasSubscribers: false },
      { content: 'continue', type: 'user_input' },
    ]);
  });

  test('sendSessionUserInput rejects malformed values', async () => {
    const connectionId = 'conn-input-errors';
    currentManager.handleWebSocketConnect(connectionId, vi.fn());

    await expect(invokeCommand(sendSessionUserInput, undefined as never)).rejects.toBeTruthy();
    await expect(
      invokeCommand(sendSessionUserInput, {
        connectionId,
      } as never)
    ).rejects.toBeTruthy();
  });

  test('terminateExecutor validates opaque IDs and returns the owner result', async () => {
    const connectionId = 'conn-terminate';
    const sentMessages: HeadlessServerMessage[] = [];
    currentManager.handleWebSocketConnect(connectionId, (message) => {
      sentMessages.push(message);
    });

    const resultPromise = invokeCommand(terminateExecutor, {
      connectionId,
      executorId: 'executor-1',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const request = sentMessages.find((message) => message.type === 'terminate_executor');
    expect(request).toMatchObject({
      type: 'terminate_executor',
      executorId: 'executor-1',
      requestId: expect.any(String),
    });
    if (!request || request.type !== 'terminate_executor') {
      throw new Error('The terminate request was not sent');
    }

    currentManager.handleWebSocketMessage(connectionId, {
      type: 'executor_termination_result',
      requestId: request.requestId,
      executorId: request.executorId,
      result: 'terminated',
    });

    await expect(resultPromise).resolves.toEqual({
      executorId: 'executor-1',
      status: 'terminated',
    });
  });

  test('terminateExecutor returns clear offline and missing-session results', async () => {
    await expect(
      invokeCommand(terminateExecutor, {
        connectionId: 'missing',
        executorId: 'executor-1',
      })
    ).resolves.toEqual({ executorId: 'executor-1', status: 'session_not_found' });

    const connectionId = 'conn-offline-terminate';
    currentManager.handleWebSocketConnect(connectionId, vi.fn());
    currentManager.handleWebSocketDisconnect(connectionId);

    await expect(
      invokeCommand(terminateExecutor, {
        connectionId,
        executorId: 'executor-1',
      })
    ).resolves.toEqual({ executorId: 'executor-1', status: 'offline' });
  });

  test('endExecutor sends the graceful-end operation and returns the owner result', async () => {
    const connectionId = 'conn-end-executor';
    const sentMessages: HeadlessServerMessage[] = [];
    currentManager.handleWebSocketConnect(connectionId, (message) => {
      sentMessages.push(message);
    });

    const resultPromise = invokeCommand(endExecutor, {
      connectionId,
      executorId: 'executor-1',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const request = sentMessages.find((message) => message.type === 'terminate_executor');
    expect(request).toMatchObject({
      type: 'terminate_executor',
      executorId: 'executor-1',
      requestId: expect.any(String),
      action: 'end',
    });
    if (!request || request.type !== 'terminate_executor') {
      throw new Error('The end request was not sent');
    }

    currentManager.handleWebSocketMessage(connectionId, {
      type: 'executor_termination_result',
      requestId: request.requestId,
      executorId: request.executorId,
      result: 'ended',
    });

    await expect(resultPromise).resolves.toEqual({
      executorId: 'executor-1',
      status: 'ended',
    });
  });

  test('terminateExecutor rejects malformed opaque IDs', async () => {
    await expect(
      invokeCommand(terminateExecutor, {
        connectionId: 'missing',
        executorId: 'not an opaque process id',
      })
    ).rejects.toBeTruthy();
  });

  test('terminateExecutor enforces the exact opaque-ID length and character boundary', async () => {
    const maximumLengthId = `a${'b'.repeat(255)}`;
    await expect(
      invokeCommand(terminateExecutor, {
        connectionId: 'missing',
        executorId: maximumLengthId,
      })
    ).resolves.toEqual({ executorId: maximumLengthId, status: 'session_not_found' });

    for (const executorId of ['', ' leading-space', `a${'b'.repeat(256)}`]) {
      await expect(
        invokeCommand(terminateExecutor, {
          connectionId: 'missing',
          executorId,
        } as never)
      ).rejects.toBeTruthy();
    }
  });

  test('endSession validates input and forwards end_session', async () => {
    const connectionId = 'conn-end';
    const sentMessages: HeadlessServerMessage[] = [];
    currentManager.handleWebSocketConnect(connectionId, (message) => {
      sentMessages.push(message);
    });

    await expect(invokeCommand(endSession, undefined as never)).rejects.toBeTruthy();

    await invokeCommand(endSession, { connectionId });

    expect(sentMessages).toEqual([
      { type: 'notification_subscribers_changed', hasSubscribers: false },
      { type: 'end_session' },
    ]);
  });

  test('forceEndSession validates input and forwards force_end_session', async () => {
    const connectionId = 'conn-force-end';
    const sentMessages: HeadlessServerMessage[] = [];
    currentManager.handleWebSocketConnect(connectionId, (message) => {
      sentMessages.push(message);
    });

    await expect(invokeCommand(forceEndSession, undefined as never)).rejects.toBeTruthy();

    await invokeCommand(forceEndSession, { connectionId });

    expect(sentMessages).toEqual([
      { type: 'notification_subscribers_changed', hasSubscribers: false },
      { type: 'force_end_session' },
    ]);
  });

  test('dismissSession removes offline sessions and rejects active or missing sessions', async () => {
    const activeConnectionId = 'conn-active';
    const offlineConnectionId = 'conn-offline';

    currentManager.handleWebSocketConnect(activeConnectionId, () => {});
    currentManager.handleWebSocketConnect(offlineConnectionId, () => {});
    currentManager.handleWebSocketDisconnect(offlineConnectionId);

    await expect(
      invokeCommand(dismissSession, {
        connectionId: activeConnectionId,
      })
    ).rejects.toMatchObject({
      status: 404,
      body: { message: 'Session not found' },
    });

    await invokeCommand(dismissSession, {
      connectionId: offlineConnectionId,
    });

    await expect(
      invokeCommand(dismissSession, {
        connectionId: offlineConnectionId,
      })
    ).rejects.toMatchObject({
      status: 404,
      body: { message: 'Session not found' },
    });
  });

  test('sendSessionPromptResponse forwards prefix_select PrefixPromptResult value', async () => {
    const connectionId = 'conn-prefix';
    const sentMessages: HeadlessServerMessage[] = [];
    currentManager.handleWebSocketConnect(connectionId, (message) => {
      sentMessages.push(message);
    });

    currentManager.handleWebSocketMessage(connectionId, {
      type: 'session_info',
      command: 'agent',
      interactive: true,
      workspacePath: '/tmp/ws',
    });
    currentManager.handleWebSocketMessage(connectionId, {
      type: 'output',
      seq: 1,
      message: {
        type: 'structured',
        message: {
          type: 'prompt_request',
          timestamp: '2026-03-17T10:00:00.000Z',
          requestId: 'req-prefix-1',
          promptType: 'prefix_select',
          promptConfig: { message: 'Allow this command?', command: 'npm run build --production' },
        },
      },
    });

    await invokeCommand(sendSessionPromptResponse, {
      connectionId,
      requestId: 'req-prefix-1',
      value: { exact: false, command: 'npm run' },
    });

    expect(sentMessages).toEqual([
      { type: 'notification_subscribers_changed', hasSubscribers: false },
      {
        type: 'prompt_response',
        requestId: 'req-prefix-1',
        value: { exact: false, command: 'npm run' },
      },
    ]);

    sentMessages.length = 0;
    currentManager.handleWebSocketMessage(connectionId, {
      type: 'output',
      seq: 2,
      message: {
        type: 'structured',
        message: {
          type: 'prompt_request',
          timestamp: '2026-03-17T10:01:00.000Z',
          requestId: 'req-prefix-2',
          promptType: 'prefix_select',
          promptConfig: { message: 'Allow this command?', command: 'npm run build --production' },
        },
      },
    });

    await invokeCommand(sendSessionPromptResponse, {
      connectionId,
      requestId: 'req-prefix-2',
      value: { exact: true, command: 'npm run build --production' },
    });

    expect(sentMessages).toEqual([
      {
        type: 'prompt_response',
        requestId: 'req-prefix-2',
        value: { exact: true, command: 'npm run build --production' },
      },
    ]);
  });

  test('prompt and input actions return 404 when the session is missing', async () => {
    await expect(
      invokeCommand(sendSessionPromptResponse, {
        connectionId: 'missing',
        requestId: 'req-1',
        value: true,
      })
    ).rejects.toMatchObject({
      status: 404,
      body: { message: 'Session not found' },
    });

    await expect(
      invokeCommand(sendSessionUserInput, {
        connectionId: 'missing',
        content: 'hello',
      })
    ).rejects.toMatchObject({
      status: 404,
      body: { message: 'Session not found' },
    });

    await expect(
      invokeCommand(endSession, {
        connectionId: 'missing',
      })
    ).rejects.toMatchObject({
      status: 404,
      body: { message: 'Session not found' },
    });
  });

  test('dismissSession returns 404 for a missing session', async () => {
    await expect(
      invokeCommand(dismissSession, {
        connectionId: 'missing',
      })
    ).rejects.toMatchObject({
      status: 404,
      body: { message: 'Session not found' },
    });
  });

  test('dismissInactiveSessions returns the number of dismissed sessions', async () => {
    currentManager.handleWebSocketConnect('conn-active', () => {});
    currentManager.handleWebSocketConnect('conn-offline-1', () => {});
    currentManager.handleWebSocketConnect('conn-offline-2', () => {});
    currentManager.handleWebSocketDisconnect('conn-offline-1');
    currentManager.handleWebSocketDisconnect('conn-offline-2');

    await expect(invokeCommand(dismissInactiveSessions)).resolves.toEqual({ dismissed: 2 });
    expect(
      currentManager
        .getSessionSnapshot()
        .sessions.map((session) => session.connectionId)
        .toSorted()
    ).toEqual(['conn-active']);
  });

  test('createPtyTicket returns a ticket that authorizes a PTY session that exists', async () => {
    for (const [connectionId, pty] of [
      ['conn-pty', true],
      ['conn-agent', false],
    ] as const) {
      currentManager.handleWebSocketConnect(connectionId, () => {});
      currentManager.handleWebSocketMessage(connectionId, {
        type: 'session_info',
        command: pty ? 'shell' : 'agent',
        interactive: true,
        pty,
        workspacePath: '/tmp/ws',
      });
    }

    await expect(
      invokeCommand(createPtyTicket, { connectionId: 'conn-pty' })
    ).rejects.toMatchObject({ status: 503 });

    vi.stubEnv('TIM_WS_PORT', '0');
    currentServer = startWebSocketServer(currentManager, {});

    const ticket = await invokeCommand(createPtyTicket, { connectionId: 'conn-pty' });
    const response = await fetch(
      `http://127.0.0.1:${currentServer.port}/pty?connectionId=conn-pty&ticket=${ticket}`,
      { headers: { 'X-Forwarded-For': '100.64.0.7' } }
    );
    // The request is authorized, but it is not a websocket upgrade.
    expect(response.status).toBe(400);

    for (const connectionId of ['conn-agent', 'missing']) {
      await expect(invokeCommand(createPtyTicket, { connectionId })).rejects.toMatchObject({
        status: 404,
      });
    }
  });
});
