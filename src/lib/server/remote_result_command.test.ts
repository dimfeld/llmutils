import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { RunnerTestServer, waitUntil, type TestRunner } from '$lib/test-utils/runner_connection.js';
import { openDatabase } from '$tim/db/database.js';
import type { ScheduledTaskResultCommandMessage } from '$tim/runner/protocol.js';

import {
  RESULT_COMMAND_DISCONNECT_ERROR,
  RESULT_COMMAND_OFFLINE_ERROR,
  RESULT_COMMAND_TIMEOUT_ERROR,
  type RemoteResultCommandResult,
} from './remote_result_command.js';

const REQUEST = { runId: 5, command: 'cat', input: '{}\n', path: '/notes', taskName: 'Daily' };
const OUTCOME = { exitCode: 0, output: 'ok', error: null };

describe('RemoteResultCommandClient', () => {
  let db: Database;
  let server: RunnerTestServer;

  beforeEach(() => {
    db = openDatabase(':memory:');
  });

  afterEach(() => {
    server.stop();
    db.close(false);
  });

  function start(resultCommandTimeoutMs?: number): void {
    server = new RunnerTestServer(db, { resultCommandTimeoutMs });
    server.addHost('laptop');
    server.addHost('desk');
  }

  const send = (): Promise<RemoteResultCommandResult> =>
    server.resultCommandClient.sendResultCommand('laptop', REQUEST);

  async function received(runner: TestRunner): Promise<ScheduledTaskResultCommandMessage> {
    const find = (): ScheduledTaskResultCommandMessage | undefined =>
      runner.messages.find((message) => message.type === 'scheduled_task_result_command');
    await waitUntil(() => find() !== undefined);
    return find()!;
  }

  const answer = (runner: TestRunner, requestId: string, output = 'ok'): boolean =>
    runner.send({
      type: 'scheduled_task_result_command_done',
      requestId,
      runId: 5,
      ...OUTCOME,
      output,
    });

  test('only the answer of the host to the request resolves it', async () => {
    start();
    const laptop = await server.connect('laptop');
    const desk = await server.connect('desk');
    const result = send();
    const message = await received(laptop);
    expect(message).toMatchObject(REQUEST);
    answer(desk, message.requestId, 'from the desk');
    // The pong proves that the server handled the message above.
    desk.send({ type: 'ping', sentAt: 1 });
    await waitUntil(() => desk.messages.some(({ type }) => type === 'pong'));
    answer(laptop, 'unknown', 'unknown request');
    answer(laptop, message.requestId);
    expect(await result).toEqual({ ok: true, outcome: OUTCOME });
  });

  test('fails at once when the host is not connected', async () => {
    start();
    expect(await send()).toEqual({ ok: false, error: RESULT_COMMAND_OFFLINE_ERROR });
  });

  test('fails when the host does not answer in time', async () => {
    start(30);
    await server.connect('laptop');
    expect(await send()).toEqual({ ok: false, error: RESULT_COMMAND_TIMEOUT_ERROR });
  });

  test('fails after a disconnect or a new connection, and is not sent again', async () => {
    start();
    const first = await server.connect('laptop');
    const disconnected = send();
    await received(first);
    await first.close();
    expect(await disconnected).toEqual({ ok: false, error: RESULT_COMMAND_DISCONNECT_ERROR });

    const second = await server.connect('laptop');
    const replaced = send();
    await received(second);
    const third = await server.connect('laptop');
    expect(await replaced).toEqual({ ok: false, error: RESULT_COMMAND_DISCONNECT_ERROR });
    server.hub.sendToHost('laptop', { type: 'request_report' });
    await waitUntil(() => third.messages.some(({ type }) => type === 'request_report'));
    expect(third.messages.map(({ type }) => type)).toEqual(['welcome', 'request_report']);
  });
});
