import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { RunnerTestServer, waitUntil, type TestRunner } from '#lib/test-utils/runner_connection.js';
import type { LaunchSpec } from '$tim/launch/launch_request.js';
import { RunnerLaunchHandler } from '$tim/runner/launch_handler.js';
import { openDatabase } from '$tim/db/database.js';
import { deleteHost } from '$tim/db/host.js';
import type { ServerToRunnerMessage } from '$tim/runner/protocol.js';
import type { RemoteLaunchClientOptions, RemoteLaunchResult } from './remote_launch.js';

const CLONE_DISCONNECT = { ok: false, error: 'The host disconnected during the clone.' };
const INSPECT_DISCONNECT = {
  ok: false,
  error: 'The host disconnected during the directory check.',
};

describe('RemoteLaunchClient setup requests', () => {
  let db: Database;
  let server: RunnerTestServer;

  beforeEach(() => {
    db = openDatabase(':memory:');
  });

  afterEach(() => {
    server.stop();
    db.close(false);
  });

  function start(options?: RemoteLaunchClientOptions): void {
    server = new RunnerTestServer(db, options);
    server.addHost('laptop');
    server.addHost('desk');
  }

  async function received<T extends ServerToRunnerMessage['type']>(
    runner: TestRunner,
    type: T
  ): Promise<Extract<ServerToRunnerMessage, { type: T }>> {
    const find = (): ServerToRunnerMessage | undefined =>
      runner.messages.find((message) => message.type === type);
    await waitUntil(() => find() !== undefined);
    return find() as Extract<ServerToRunnerMessage, { type: T }>;
  }

  test('the answers of the host resolve the requests', async () => {
    start();
    const runner = await server.connect('laptop');

    const info = server.client.requestDirectoryInfo('laptop', { path: '~/app', create: true });
    const inspect = await received(runner, 'inspect_directory');
    expect(inspect).toMatchObject({ path: '~/app', create: true });
    runner.send({
      type: 'directory_info',
      requestId: inspect.requestId,
      ok: true,
      path: '/home/me/app',
      exists: true,
      isGitRepository: true,
      gitRoot: '/home/me/app',
      repositoryId: 'github.com__acme__app',
    });
    expect(await info).toEqual({
      ok: true,
      info: {
        path: '/home/me/app',
        exists: true,
        isGitRepository: true,
        gitRoot: '/home/me/app',
        repositoryId: 'github.com__acme__app',
        remoteUrl: undefined,
        created: false,
      },
    });

    const clone = server.client.requestClone('laptop', { url: 'u', targetPath: '/t' });
    const request = await received(runner, 'clone_repository');
    expect(request).toMatchObject({ url: 'u', targetPath: '/t' });
    runner.send({ type: 'clone_result', requestId: request.requestId, ok: false, error: 'boom' });
    expect(await clone).toEqual({ ok: false, error: 'boom' });
  });

  test('a host that does not answer times out', async () => {
    start({ cloneTimeoutMs: 30, directoryInfoTimeoutMs: 30 });
    await server.connect('laptop');
    expect(await server.client.requestDirectoryInfo('laptop', { path: '/' })).toEqual({
      ok: false,
      error: 'The host did not answer the directory check request.',
    });
    expect(await server.client.requestClone('laptop', { url: 'u' })).toEqual({
      ok: false,
      error: 'The host did not finish the clone in time. The clone may still run on the host.',
    });
  });

  test('a host that is not connected fails at once', async () => {
    start();
    const error = { ok: false, error: 'The host is not connected.' };
    expect(await server.client.requestDirectoryInfo('laptop', { path: '/' })).toEqual(error);
    expect(await server.client.requestClone('laptop', { url: 'u' })).toEqual(error);
  });

  test('a disconnect fails the pending requests, and a reconnect does not send them', async () => {
    start();
    const first = await server.connect('laptop');
    const clone = server.client.requestClone('laptop', { url: 'u' });
    const info = server.client.requestDirectoryInfo('laptop', { path: '/' });
    await received(first, 'inspect_directory');
    await first.close();
    expect(await clone).toEqual(CLONE_DISCONNECT);
    expect(await info).toEqual(INSPECT_DISCONNECT);

    const second = await server.connect('laptop');
    await expectNoSetupMessages(second);
  });

  test('a connection that replaces the old one fails the pending requests', async () => {
    start();
    const first = await server.connect('laptop');
    const clone = server.client.requestClone('laptop', { url: 'u' });
    const info = server.client.requestDirectoryInfo('laptop', { path: '/' });
    await received(first, 'inspect_directory');

    const second = await server.connect('laptop');
    expect(await clone).toEqual(CLONE_DISCONNECT);
    expect(await info).toEqual(INSPECT_DISCONNECT);
    await expectNoSetupMessages(second);
  });

  /** A later message is on the same socket, so nothing before it is still on the way. */
  async function expectNoSetupMessages(runner: TestRunner): Promise<void> {
    server.hub.sendToHost('laptop', { type: 'request_report' });
    await received(runner, 'request_report');
    expect(runner.messages.map((message) => message.type)).toEqual(['welcome', 'request_report']);
  }

  test('removing the host fails a pending clone at once', async () => {
    start();
    const runner = await server.connect('laptop');
    const clone = server.client.requestClone('laptop', { url: 'u' });
    await received(runner, 'clone_repository');
    deleteHost(db, 'laptop');
    server.hub.disconnectHost('laptop', 'removed');
    // The hub closes the connection first, so the clone has the disconnect error.
    expect(await clone).toEqual(CLONE_DISCONNECT);
  });

  test('ignores an answer from a different host or of a different type', async () => {
    start();
    const laptop = await server.connect('laptop');
    const desk = await server.connect('desk');
    const clone = server.client.requestClone('laptop', { url: 'u' });
    const { requestId } = await received(laptop, 'clone_repository');
    desk.send({ type: 'clone_result', requestId, ok: true, path: '/desk' });
    // The answer to this request proves that the server handled the message above.
    const info = server.client.requestDirectoryInfo('desk', { path: '/' });
    const inspect = await received(desk, 'inspect_directory');
    desk.send({ type: 'directory_info', requestId: inspect.requestId, ok: false, error: 'x' });
    await info;

    laptop.send({ type: 'directory_info', requestId, ok: true, path: '/wrong' });
    laptop.send({ type: 'clone_result', requestId, ok: true, path: '/laptop' });
    expect(await clone).toEqual({ ok: true, path: '/laptop' });
  });
});

describe('RemoteLaunchClient plan actions', () => {
  let db: Database;
  let server: RunnerTestServer;
  let spawnCount: number;
  let handler: RunnerLaunchHandler | null;
  let launches: string[];

  beforeEach(() => {
    db = openDatabase(':memory:');
    spawnCount = 0;
    handler = null;
    launches = [];
  });

  afterEach(() => {
    server.stop();
    db.close(false);
  });

  function start(options?: RemoteLaunchClientOptions): void {
    server = new RunnerTestServer(db, options);
    server.addHost('laptop', 'Laptop');
  }

  function actionSpec(requestId: string = crypto.randomUUID()): LaunchSpec {
    return {
      kind: 'plan-action',
      requestId,
      repositoryId: 'github.com__acme__app',
      target: { path: '/does/not/exist', projectKind: 'repository' },
      planId: 1,
      planUuid: crypto.randomUUID(),
      action: { type: 'agent' },
    };
  }

  /** A runner that records the launch requests and answers each with `answer`. */
  function connect(
    answer?: (requestId: string, runner: TestRunner) => void,
    capabilities?: readonly string[]
  ): Promise<TestRunner> {
    return server.connect(
      'laptop',
      (message, runner) => {
        if (message.type !== 'launch_request') return;
        launches.push(message.requestId);
        answer?.(message.requestId, runner);
      },
      capabilities
    );
  }

  const succeed = (requestId: string, runner: TestRunner): void => {
    runner.send({ type: 'launch_result', requestId, ok: true });
  };

  test('each launch has its own request ID, so an intentional repeat starts again', async () => {
    start();
    await connect(succeed);
    const first = actionSpec();
    const second = actionSpec();
    expect(await server.client.requestLaunch('laptop', first)).toEqual({ ok: true });
    expect(await server.client.requestLaunch('laptop', second)).toEqual({ ok: true });
    expect(launches).toEqual([
      (first as { requestId: string }).requestId,
      (second as { requestId: string }).requestId,
    ]);
  });

  test('after a lost reply, the resend does not start a second process', async () => {
    start();
    // The real handler of the runner, whose first answer the connection loses.
    let finishSpawn = (): void => undefined;
    let current: TestRunner;
    handler = new RunnerLaunchHandler({
      db,
      send: (message) => current.send(message),
      spawn: async () => {
        spawnCount += 1;
        await new Promise<void>((resolve) => (finishSpawn = resolve));
        return { success: true };
      },
    });
    const forward = (requestId: string, runner: TestRunner): void => {
      current = runner;
      void handler!.handleLaunchRequest({ type: 'launch_request', requestId, launch: spec });
    };
    const spec: LaunchSpec = {
      kind: 'chat',
      target: { type: 'directory', path: '/tmp' },
      chatId: crypto.randomUUID(),
      prompt: 'Hi',
      executor: 'claude',
    };

    await connect(forward);
    const launch = server.client.requestLaunch('laptop', spec);
    await waitUntil(() => spawnCount === 1);
    await current.close();
    finishSpawn();

    await connect(forward);
    expect(await launch).toEqual({ ok: true, cwd: '/tmp' });
    expect(launches).toHaveLength(2);
    expect(spawnCount).toBe(1);
  });

  test('a late result goes to the listener, and the launch is not sent again', async () => {
    start({ launchTimeoutMs: 30 });
    const runner = await connect();
    const late: Array<[string, string, RemoteLaunchResult]> = [];
    const spec = actionSpec();
    const { requestId } = spec as { requestId: string };

    expect(
      await server.client.requestLaunch('laptop', spec, {
        onLateResult: (...args) => late.push(args),
      })
    ).toEqual({
      ok: false,
      error:
        'The host did not answer the launch request. The command may have started on the host.',
      timedOut: true,
    });

    await runner.close();
    const second = await connect();
    second.send({ type: 'launch_result', requestId, ok: false, error: 'boom' });
    await waitUntil(() => late.length === 1);
    expect(late).toEqual([['laptop', requestId, { ok: false, error: 'boom' }]]);
    expect(launches).toEqual([requestId]);
  });

  test('refuses an action on a runner of an older version', async () => {
    start();
    await connect(succeed, []);
    expect(await server.client.requestLaunch('laptop', actionSpec())).toEqual({
      ok: false,
      error: 'Update tim on host Laptop. Its version cannot start this action.',
    });
    expect(launches).toEqual([]);
  });

  test('refuses a waiting action when an older runner connects', async () => {
    start();
    const launch = server.client.requestLaunch('laptop', actionSpec());
    await connect(succeed, []);
    expect(await launch).toMatchObject({ ok: false, error: expect.stringContaining('Update tim') });
    expect(launches).toEqual([]);
  });
});

describe('RemoteLaunchClient results that no request waits for', () => {
  let db: Database;
  let server: RunnerTestServer;

  beforeEach(() => {
    db = openDatabase(':memory:');
  });

  afterEach(() => {
    server.stop();
    db.close(false);
  });

  test('goes to the unclaimed result listener, with its host', async () => {
    const results: Array<[string, string, RemoteLaunchResult]> = [];
    server = new RunnerTestServer(db, {
      onUnclaimedResult: (hostId, requestId, result) => results.push([hostId, requestId, result]),
    });
    server.addHost('laptop');
    const runner = await server.connect('laptop');

    runner.send({ type: 'launch_result', requestId: 'before-restart', ok: true, earlyExit: true });
    await waitUntil(() => results.length === 1);
    expect(results).toEqual([['laptop', 'before-restart', { ok: true, earlyExit: true }]]);
  });
});
