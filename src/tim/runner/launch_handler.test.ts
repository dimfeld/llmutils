import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { DATABASE_FILENAME, openDatabase } from '../db/database.js';
import type { SpawnDetachedTimProcess } from '../launch/spawn_process.js';
import { LAUNCH_DEDUP_WINDOW_MS, RunnerLaunchHandler } from './launch_handler.js';
import { writeLaunchFacts } from './launch_records.js';
import type { RunnerToServerMessage } from './protocol.js';

const chatId = '22222222-2222-4222-8222-222222222222';

describe('RunnerLaunchHandler', () => {
  let tempDir: string;
  let db: Database;
  let sent: RunnerToServerMessage[];
  let spawn: ReturnType<typeof vi.fn<SpawnDetachedTimProcess>>;
  let now: number;
  let handler: RunnerLaunchHandler;

  function directorySpec(directory: string = tempDir): Record<string, unknown> {
    return {
      kind: 'chat',
      target: { type: 'directory', path: directory },
      chatId,
      prompt: 'Hello',
      executor: 'claude',
    };
  }

  beforeEach(async () => {
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-launch-handler-')));
    db = openDatabase(path.join(tempDir, DATABASE_FILENAME));
    sent = [];
    now = 1_000_000;
    spawn = vi.fn<SpawnDetachedTimProcess>(async () => ({ success: true }));
    handler = new RunnerLaunchHandler({
      db,
      send: (message) => {
        sent.push(message);
        return true;
      },
      spawn,
      now: () => now,
    });
  });

  afterEach(async () => {
    db.close(false);
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('starts the chat and sends the result with the resolved directory', async () => {
    await handler.handleLaunchRequest({
      type: 'launch_request',
      requestId: chatId,
      launch: directorySpec(),
    });

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0][0]).toMatchObject({ cwd: tempDir, logPrefix: '[runner]' });
    expect(sent).toEqual([{ type: 'launch_result', requestId: chatId, ok: true, cwd: tempDir }]);
  });

  test('sends a recent result again after a new welcome', async () => {
    let connected = false;
    handler = new RunnerLaunchHandler({
      db,
      send: (message) => {
        if (connected) sent.push(message);
        return connected;
      },
      spawn,
      now: () => now,
    });
    await handler.handleLaunchRequest({
      type: 'launch_request',
      requestId: chatId,
      launch: directorySpec(),
    });
    expect(sent).toEqual([]);

    connected = true;
    handler.handleWelcome();
    expect(sent).toEqual([{ type: 'launch_result', requestId: chatId, ok: true, cwd: tempDir }]);
    expect(spawn).toHaveBeenCalledTimes(1);

    now += LAUNCH_DEDUP_WINDOW_MS + 1;
    handler.handleWelcome();
    expect(sent).toHaveLength(1);
  });

  test('sends the startup error when the process fails', async () => {
    spawn.mockResolvedValueOnce({ success: false, error: 'executor not found' });
    await handler.handleLaunchRequest({
      type: 'launch_request',
      requestId: chatId,
      launch: directorySpec(),
    });
    expect(sent).toEqual([
      {
        type: 'launch_result',
        requestId: chatId,
        ok: false,
        error: 'executor not found',
        cwd: tempDir,
      },
    ]);
  });

  test('a repeated request ID starts one process, also while the first one runs (AS-7)', async () => {
    let finishSpawn!: () => void;
    spawn.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSpawn = () => resolve({ success: true, earlyExit: true });
        })
    );

    const message = {
      type: 'launch_request' as const,
      requestId: chatId,
      launch: directorySpec(),
    };
    const first = handler.handleLaunchRequest(message);
    const second = handler.handleLaunchRequest(message);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    finishSpawn();
    await Promise.all([first, second]);

    // A retry after the launch finished gets the same result.
    now += LAUNCH_DEDUP_WINDOW_MS - 1;
    await handler.handleLaunchRequest(message);

    expect(spawn).toHaveBeenCalledTimes(1);
    const expected = {
      type: 'launch_result',
      requestId: chatId,
      ok: true,
      earlyExit: true,
      cwd: tempDir,
    };
    expect(sent).toEqual([expected, expected, expected]);
  });

  test('forgets finished request IDs after the dedup window', async () => {
    const message = {
      type: 'launch_request' as const,
      requestId: chatId,
      launch: directorySpec(),
    };
    await handler.handleLaunchRequest(message);
    now += LAUNCH_DEDUP_WINDOW_MS + 1;
    await handler.handleLaunchRequest(message);
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  test('refuses an unknown command kind without a process start (AS-8)', async () => {
    await handler.handleLaunchRequest({
      type: 'launch_request',
      requestId: 'r1',
      launch: { kind: 'shell', command: 'rm -rf /' },
    });
    expect(spawn).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'launch_result', requestId: 'r1', ok: false });
    expect((sent[0] as { error?: string }).error).toContain('Invalid launch request');
  });

  test('refuses a spec with a bad field without a process start (AS-8)', async () => {
    await handler.handleLaunchRequest({
      type: 'launch_request',
      requestId: 'r1',
      launch: { ...directorySpec(), executor: 'bash' },
    });
    expect(spawn).not.toHaveBeenCalled();
    expect(sent[0]).toMatchObject({ ok: false });
  });

  test('extra argv and environment fields have no effect (AS-8)', async () => {
    await handler.handleLaunchRequest({
      type: 'launch_request',
      requestId: chatId,
      launch: {
        ...directorySpec(),
        args: ['--dangerous'],
        argv: ['sh', '-c', 'echo hi'],
        env: { EVIL: '1' },
        envOverrides: { EVIL: '1' },
      },
    });
    expect(spawn).toHaveBeenCalledTimes(1);
    const options = spawn.mock.calls[0][0];
    expect(options.args).toEqual([
      'chat',
      'Hello',
      '--executor',
      'claude',
      '--project-chat-id',
      chatId,
      '--no-terminal-input',
    ]);
    expect(options.envOverrides).toEqual({
      TIM_LAUNCH_REQUEST_ID: '22222222-2222-4222-8222-222222222222',
    });
  });

  test('sends a clear error when the directory does not exist', async () => {
    const missing = path.join(tempDir, 'missing');
    await handler.handleLaunchRequest({
      type: 'launch_request',
      requestId: chatId,
      launch: directorySpec(missing),
    });
    expect(spawn).not.toHaveBeenCalled();
    expect(sent).toEqual([
      {
        type: 'launch_result',
        requestId: chatId,
        ok: false,
        error: `The directory does not exist: ${missing}`,
      },
    ]);
  });

  test('answers a directory listing request', async () => {
    await fs.mkdir(path.join(tempDir, 'projects'));
    await fs.mkdir(path.join(tempDir, 'photos'));
    await fs.mkdir(path.join(tempDir, 'other'));
    await fs.writeFile(path.join(tempDir, 'profile.txt'), '');

    await handler.handleListDirectories({
      type: 'list_directories',
      requestId: 'dir-1',
      path: `${tempDir}/p`,
    });
    await handler.handleListDirectories({
      type: 'list_directories',
      requestId: 'dir-2',
      path: `${tempDir}/missing/`,
    });

    expect(sent[0]).toEqual({
      type: 'directory_list',
      requestId: 'dir-1',
      ok: true,
      path: `${tempDir}/`,
      entries: ['photos', 'projects'],
    });
    expect(sent[1]).toMatchObject({ type: 'directory_list', requestId: 'dir-2', ok: false });
    expect((sent[1] as { error?: string }).error).toBeTruthy();
  });

  describe('launch status', () => {
    const request = { type: 'launch_status_request' as const, requestId: chatId };
    const status = (): unknown => {
      sent = [];
      handler.handleLaunchStatusRequest(request);
      return sent[0];
    };
    const answer = (value: string): object => ({
      type: 'launch_status',
      requestId: chatId,
      status: value,
    });
    const writeFacts = (): void =>
      writeLaunchFacts({
        requestId: chatId,
        command: 'chat',
        planId: null,
        projectPath: tempDir,
        createdAt: new Date().toISOString(),
        checkouts: [],
      });

    beforeEach(() => {
      vi.stubEnv('XDG_DATA_HOME', path.join(tempDir, 'data'));
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    test('has no record of an unknown launch', () => {
      expect(status()).toEqual(answer('not_recorded'));
      expect(spawn).not.toHaveBeenCalled();
    });

    test('is starting while the start has no result and no record', async () => {
      const started = Promise.withResolvers<{ success: true }>();
      spawn.mockReturnValueOnce(started.promise);
      const launch = handler.handleLaunchRequest({
        type: 'launch_request',
        requestId: chatId,
        launch: directorySpec(),
      });
      expect(status()).toEqual(answer('starting'));
      started.resolve({ success: true });
      await launch;
    });

    test('has ended when a record exists and no process runs', () => {
      writeFacts();
      expect(status()).toEqual(answer('ended'));
    });

    test('is running while the recorded process runs', async () => {
      writeFacts();
      const child = Bun.spawn(['sleep', '60'], { env: { TIM_LAUNCH_REQUEST_ID: chatId } });
      try {
        await fs.writeFile(
          path.join(tempDir, 'data/tim/runner/launches', chatId, 'process.json'),
          JSON.stringify({ pid: child.pid })
        );
        expect(status()).toEqual(answer('running'));
      } finally {
        child.kill('SIGKILL');
        await child.exited;
      }
      expect(status()).toEqual(answer('ended'));
    });
  });
});
