import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs';

const daemonMock = vi.hoisted(() => ({
  status: { state: 'running', pid: 999 } as
    | { state: 'running'; pid: number }
    | { state: 'exited'; pid: number; exitCode: number },
}));
const configMock = vi.hoisted(() => ({ timPath: undefined as string | undefined }));

vi.mock('../../common/daemon_process.js', () => ({
  TIM_DAEMON_PAYLOAD_ENV: 'TIM_INTERNAL_DAEMON_PAYLOAD',
  readDaemonProcessStatus: vi.fn(() => daemonMock.status),
}));

vi.mock('../configLoader.js', () => ({
  loadEffectiveConfig: vi.fn(async () => ({ timPath: configMock.timPath })),
}));

vi.mock('node:fs', async (importOriginal) => {
  const realFs = await importOriginal<typeof import('node:fs')>();
  const mockedFs = {
    ...realFs,
    mkdirSync: vi.fn(),
    openSync: vi.fn(),
    closeSync: vi.fn(),
    readFileSync: vi.fn(),
  };

  return {
    ...mockedFs,
    default: mockedFs,
  };
});

vi.mock('../../common/env.js', () => ({
  buildWorkspaceCommandEnv: vi.fn(async () => ({ PATH: '/usr/bin' })),
}));

import { EARLY_EXIT_CHECK_DELAY_MS, spawnDetachedTimProcess } from './spawn_process.js';
import { buildWorkspaceCommandEnv } from '../../common/env.js';

interface FakeSubprocess {
  exitCode: number | null;
  exited: Promise<number>;
  unref: ReturnType<typeof vi.fn>;
}

function createFakeProcess(options: {
  /** null: still running after the startup window. */
  exitCode: number | null;
  launcherExitCode?: number;
}): FakeSubprocess {
  daemonMock.status =
    options.exitCode === null
      ? { state: 'running', pid: 999 }
      : { state: 'exited', pid: 999, exitCode: options.exitCode };
  const launcherExitCode = options.launcherExitCode ?? 0;
  return {
    exitCode: launcherExitCode,
    exited: Promise.resolve(launcherExitCode),
    unref: vi.fn(),
  };
}

function daemonPayload(options: { env?: Record<string, string> }): {
  launcherCommand: string[];
  workerCommand: string[];
  startupCheckDelayMs: number;
} {
  return JSON.parse(options.env?.TIM_INTERNAL_DAEMON_PAYLOAD ?? '{}') as {
    launcherCommand: string[];
    workerCommand: string[];
    startupCheckDelayMs: number;
  };
}

const generateArgs = ['generate', '189', '--auto-workspace', '--no-terminal-input'];

async function runSpawn(
  overrides: Partial<Parameters<typeof spawnDetachedTimProcess>[0]> = {}
): Promise<Awaited<ReturnType<typeof spawnDetachedTimProcess>>> {
  const resultPromise = spawnDetachedTimProcess({
    targetLabel: 'plan 189',
    planId: 189,
    args: generateArgs,
    cwd: '/tmp/primary-workspace',
    ...overrides,
  });
  await vi.advanceTimersByTimeAsync(EARLY_EXIT_CHECK_DELAY_MS);
  return resultPromise;
}

describe('tim/launch/spawn_process', () => {
  const originalTimPath = process.env.TIM_PATH;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(buildWorkspaceCommandEnv).mockClear();
    configMock.timPath = undefined;
    delete process.env.TIM_PATH;
    vi.mocked(fs.mkdirSync).mockImplementation(() => {});
    vi.mocked(fs.openSync).mockReturnValue(7);
    vi.mocked(fs.closeSync).mockImplementation(() => {});
    vi.mocked(fs.readFileSync).mockImplementation(() => '');
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalTimPath === undefined) {
      delete process.env.TIM_PATH;
    } else {
      process.env.TIM_PATH = originalTimPath;
    }
    vi.restoreAllMocks();
  });

  test('starts the command through the daemon launcher with the env overrides', async () => {
    const spawnSpy = vi
      .spyOn(Bun, 'spawn')
      .mockReturnValue(createFakeProcess({ exitCode: null }) as never);

    const result = await runSpawn({ envOverrides: { TIM_HIDE_PLAN_DETAILS: '1' } });

    const [args, options] = spawnSpy.mock.calls[0];
    expect(args).toEqual(['tim', '__daemon-launch']);
    expect(daemonPayload(options as never)).toMatchObject({
      launcherCommand: ['tim'],
      workerCommand: ['tim', ...generateArgs],
      startupCheckDelayMs: EARLY_EXIT_CHECK_DELAY_MS,
    });
    expect(options).toMatchObject({
      cwd: '/tmp/primary-workspace',
      stdin: 'ignore',
      detached: true,
    });
    expect(buildWorkspaceCommandEnv).toHaveBeenCalledWith('/tmp/primary-workspace', {
      TIM_HIDE_PLAN_DETAILS: '1',
    });
    expect(result).toEqual({ success: true, planId: 189 });
  });

  test('omits planId from the result when there is no plan', async () => {
    vi.spyOn(Bun, 'spawn').mockReturnValue(createFakeProcess({ exitCode: null }) as never);
    expect(await runSpawn({ planId: null, targetLabel: 'project chat x' })).toEqual({
      success: true,
    });
  });

  test('uses the log prefix in console messages', async () => {
    vi.spyOn(Bun, 'spawn').mockReturnValue(createFakeProcess({ exitCode: null }) as never);

    await runSpawn({ logPrefix: '[runner]' });

    expect(vi.mocked(console.info)).toHaveBeenCalledWith(
      '[runner] Starting tim generate 189 --auto-workspace --no-terminal-input for plan 189 in /tmp/primary-workspace'
    );
    expect(vi.mocked(console.info)).toHaveBeenCalledWith(
      '[runner] tim generate 189 --auto-workspace --no-terminal-input for plan 189 is running detached'
    );
  });

  test('uses TIM_PATH as the tim executable when set', async () => {
    process.env.TIM_PATH = '/opt/tim/bin/tim';
    const spawnSpy = vi
      .spyOn(Bun, 'spawn')
      .mockReturnValue(createFakeProcess({ exitCode: null }) as never);

    const result = await runSpawn();

    const [args, options] = spawnSpy.mock.calls[0];
    expect(args).toEqual(['/opt/tim/bin/tim', '__daemon-launch']);
    expect(daemonPayload(options as never)).toMatchObject({
      launcherCommand: ['/opt/tim/bin/tim'],
      workerCommand: ['/opt/tim/bin/tim', ...generateArgs],
    });
    expect(result).toEqual({ success: true, planId: 189 });
  });

  test('uses project timPath over TIM_PATH and passes it to the child', async () => {
    process.env.TIM_PATH = '/env/tim';
    configMock.timPath = '/branch-build/tim';
    const spawnSpy = vi
      .spyOn(Bun, 'spawn')
      .mockReturnValue(createFakeProcess({ exitCode: null }) as never);

    const result = await runSpawn();

    const [args, options] = spawnSpy.mock.calls[0];
    expect(args).toEqual(['/branch-build/tim', '__daemon-launch']);
    expect(daemonPayload(options as never).workerCommand).toEqual([
      '/branch-build/tim',
      ...generateArgs,
    ]);
    expect(options.env).toMatchObject({ TIM_PATH: '/branch-build/tim' });
    expect(buildWorkspaceCommandEnv).toHaveBeenCalledWith('/tmp/primary-workspace', {
      TIM_PATH: '/branch-build/tim',
    });
    expect(result).toEqual({ success: true, planId: 189 });
  });

  test('falls back to tim when TIM_PATH is blank', async () => {
    process.env.TIM_PATH = '   ';
    const spawnSpy = vi
      .spyOn(Bun, 'spawn')
      .mockReturnValue(createFakeProcess({ exitCode: null }) as never);

    await runSpawn();

    expect(spawnSpy.mock.calls[0][0]).toEqual(['tim', '__daemon-launch']);
  });

  test('returns earlyExit when the process exits with code 0 during startup', async () => {
    vi.spyOn(Bun, 'spawn').mockReturnValue(createFakeProcess({ exitCode: 0 }) as never);
    expect(await runSpawn()).toEqual({ success: true, planId: 189, earlyExit: true });
  });

  test('returns the log contents when the process exits early with an error', async () => {
    vi.spyOn(Bun, 'spawn').mockReturnValue(createFakeProcess({ exitCode: 1 }) as never);
    vi.mocked(fs.readFileSync).mockReturnValue('command not found\n' as never);

    expect(await runSpawn()).toEqual({ success: false, error: 'command not found' });
  });

  test('falls back to the exit code when an early exit has no log output', async () => {
    vi.spyOn(Bun, 'spawn').mockReturnValue(createFakeProcess({ exitCode: 127 }) as never);

    expect(await runSpawn()).toEqual({
      success: false,
      error: 'tim generate exited early with code 127',
    });
  });

  test('returns the log contents when the launcher fails', async () => {
    vi.spyOn(Bun, 'spawn').mockReturnValue(
      createFakeProcess({ exitCode: null, launcherExitCode: 2 }) as never
    );

    expect(await runSpawn()).toEqual({
      success: false,
      error: 'Failed to daemonize tim generate (exit code 2)',
    });
  });

  test('returns a spawn error when Bun.spawn throws', async () => {
    vi.spyOn(Bun, 'spawn').mockImplementation(() => {
      throw new Error('spawn failed');
    });

    const result = await spawnDetachedTimProcess({
      targetLabel: 'plan 191',
      planId: 191,
      args: ['generate', '191'],
      cwd: '/tmp/primary-workspace',
    });

    expect(result).toEqual({
      success: false,
      error: 'Failed to start tim generate: Error: spawn failed',
    });
    expect(vi.mocked(console.error)).toHaveBeenCalledWith(
      '[web-ui] Failed to start tim generate 191 for plan 191',
      expect.any(Error)
    );
  });
});
