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

vi.mock('../../tim/configLoader.js', () => ({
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

vi.mock('$common/env.js', () => ({
  buildWorkspaceCommandEnv: vi.fn(async () => ({ PATH: '/usr/bin' })),
}));

import {
  buildPlanChatPrompt,
  buildPrChatPrompt,
  buildTrunkChatPrompt,
  formatLogFileName,
  spawnAgentProcess,
  spawnCiFixForPrProcess,
  spawnProjectChatProcess,
  spawnGenerateProcess,
  spawnPrFixForPrProcess,
  spawnPrRebaseForPrProcess,
  spawnPrReviewGuideCommentProcess,
} from './plan_actions.js';
import { buildWorkspaceCommandEnv } from '$common/env.js';

interface FakeSubprocess {
  exitCode: number | null;
  exited: Promise<number>;
  stderr: ReadableStream<Uint8Array> | null;
  unref: ReturnType<typeof vi.fn>;
}

function createTextStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

function createFakeProcess(options: {
  exitCode: number | null;
  stderrText?: string;
}): FakeSubprocess {
  daemonMock.status =
    options.exitCode === null
      ? { state: 'running', pid: 999 }
      : { state: 'exited', pid: 999, exitCode: options.exitCode };
  return {
    exitCode: 0,
    exited: Promise.resolve(0),
    stderr: options.stderrText ? createTextStream(options.stderrText) : createTextStream(''),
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

describe('lib/server/plan_actions', () => {
  const originalTimPath = process.env.TIM_PATH;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(buildWorkspaceCommandEnv).mockClear();
    configMock.timPath = undefined;
    delete process.env.TIM_PATH;
    vi.setSystemTime(new Date('2026-04-19T00:00:00.000Z'));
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

  test('spawnGenerateProcess starts tim generate through the daemon launcher', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const resultPromise = spawnGenerateProcess(189, '/tmp/primary-workspace');
    await vi.advanceTimersByTimeAsync(2000);
    const result = await resultPromise;

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const [args, options] = spawnSpy.mock.calls[0];
    expect(args).toEqual(['tim', '__daemon-launch']);
    expect(daemonPayload(options as never)).toMatchObject({
      launcherCommand: ['tim'],
      workerCommand: ['tim', 'generate', '189', '--auto-workspace', '--no-terminal-input'],
      startupCheckDelayMs: 2000,
    });
    expect(options).toMatchObject({
      cwd: '/tmp/primary-workspace',
      stdin: 'ignore',
      detached: true,
    });
    expect(options.env).toBeDefined();
    expect(options.stdout).toEqual(expect.any(Number));
    expect(options.stderr).toEqual(expect.any(Number));
    expect(result).toEqual({ success: true, planId: 189 });
    expect(vi.mocked(console.info)).toHaveBeenCalledWith(
      '[web-ui] Starting tim generate 189 --auto-workspace --no-terminal-input for plan 189 in /tmp/primary-workspace'
    );
    expect(vi.mocked(console.info)).toHaveBeenCalledWith(
      '[web-ui] tim generate 189 --auto-workspace --no-terminal-input for plan 189 is running detached'
    );
  });

  test.each([
    { parts: { guide: true, review: true }, flags: [] },
    { parts: { guide: false, review: true }, flags: ['--review-only'] },
    { parts: { guide: true, review: false }, flags: ['--no-post-review'] },
  ])('spawnPrReviewGuideCommentProcess passes $flags and the run ID', async ({ parts, flags }) => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const resultPromise = spawnPrReviewGuideCommentProcess(42, '/tmp/primary-workspace', {
      runId: 9,
      parts,
    });
    await vi.advanceTimersByTimeAsync(2000);
    await resultPromise;

    expect(daemonPayload(spawnSpy.mock.calls[0]![1] as never).workerCommand).toEqual([
      'tim',
      'pr',
      'review-guide-comment',
      '42',
      ...flags,
      '--run-id',
      '9',
      '--auto-workspace',
      '--no-terminal-input',
      '--non-interactive',
    ]);
  });

  test('spawnAgentProcess starts tim agent in detached mode and unrefs it after the early-exit window', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const resultPromise = spawnAgentProcess(189, '/tmp/primary-workspace');
    await vi.advanceTimersByTimeAsync(2000);
    const result = await resultPromise;

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const [, options] = spawnSpy.mock.calls[0];
    expect(options).toMatchObject({
      cwd: '/tmp/primary-workspace',
      stdin: 'ignore',
      detached: true,
    });
    expect(options.env).toBeDefined();
    expect(options.stdout).toEqual(expect.any(Number));
    expect(options.stderr).toEqual(expect.any(Number));
    expect(result).toEqual({ success: true, planId: 189 });
  });

  test('spawnAgentProcess returns stderr when the process exits during the early-exit window', async () => {
    const proc = createFakeProcess({
      exitCode: 1,
      stderrText: 'command not found',
    });
    vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);
    vi.mocked(fs.readFileSync).mockReturnValue('command not found' as never);

    const resultPromise = spawnAgentProcess(190, '/tmp/primary-workspace');
    await vi.advanceTimersByTimeAsync(2000);
    const result = await resultPromise;

    expect(proc.unref).not.toHaveBeenCalled();
    expect(result).toEqual({
      success: false,
      error: 'command not found',
    });
  });

  test('spawnAgentProcess falls back to the exit code when early exit has no stderr', async () => {
    const proc = createFakeProcess({
      exitCode: 127,
      stderrText: '',
    });
    vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const resultPromise = spawnAgentProcess(190, '/tmp/primary-workspace');
    await vi.advanceTimersByTimeAsync(2000);
    const result = await resultPromise;

    expect(proc.unref).not.toHaveBeenCalled();
    expect(result).toEqual({
      success: false,
      error: 'tim agent exited early with code 127',
    });
  });

  test('spawnAgentProcess returns a spawn error when Bun.spawn throws', async () => {
    vi.spyOn(Bun, 'spawn').mockImplementation(() => {
      throw new Error('spawn failed');
    });

    const result = await spawnAgentProcess(191, '/tmp/primary-workspace');

    expect(result).toEqual({
      success: false,
      error: 'Failed to start tim agent: Error: spawn failed',
    });
  });

  test('spawnProjectChatProcess launches a trunk chat with an initial prompt', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);
    const chatId = '11111111-1111-4111-8111-111111111111';

    const resultPromise = spawnProjectChatProcess({
      chatId,
      cwd: '/tmp/primary-workspace',
      executor: 'claude',
      model: 'opus',
      prompt: buildTrunkChatPrompt('Rebase plan 12'),
      sessionTools: 'manager',
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(await resultPromise).toEqual({ success: true });
    const workerCommand = daemonPayload(spawnSpy.mock.calls[0][1] as never).workerCommand;
    expect(workerCommand).toEqual([
      'tim',
      'chat',
      expect.stringContaining('trunk branch'),
      '--executor',
      'claude',
      '--trunk',
      '--project-chat-id',
      chatId,
      '--model',
      'opus',
      '--session-tools',
      'manager',
      '--no-terminal-input',
    ]);
    expect(workerCommand[2]).toContain('Rebase plan 12');
    expect(workerCommand[2]).not.toContain('Do not change files');
    expect(workerCommand[2]).not.toContain("Wait for the user's first question");
  });

  test('spawnProjectChatProcess runs on the head branch of a pull request', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);
    const chatId = '11111111-1111-4111-8111-111111111111';

    const resultPromise = spawnProjectChatProcess({
      chatId,
      cwd: '/tmp/primary-workspace',
      executor: 'codex-cli',
      prompt: 'About the thread',
      title: 'Retries',
      pullRequest: { number: 7, headBranch: 'retry-bf-12' },
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(await resultPromise).toEqual({ success: true });
    expect(daemonPayload(spawnSpy.mock.calls[0][1] as never).workerCommand).toEqual([
      'tim',
      'chat',
      'About the thread',
      '--executor',
      'codex-cli',
      '--auto-workspace',
      '--branch',
      'retry-bf-12',
      '--pr-number',
      '7',
      '--project-chat-id',
      chatId,
      '--title',
      'Retries',
      '--no-terminal-input',
    ]);
  });

  describe('chat prompts', () => {
    const builders = [
      ['plan', (initialPrompt?: string) => buildPlanChatPrompt(5, initialPrompt)],
      ['PR', (initialPrompt?: string) => buildPrChatPrompt('https://x/pull/1', initialPrompt)],
      ['trunk', buildTrunkChatPrompt],
    ] as const;

    test.each(builders)('%s chat waits for the first question without a prompt', (_, build) => {
      expect(build()).toContain("Wait for the user's first question before doing anything");
      expect(build('   ')).toContain("Wait for the user's first question before doing anything");
    });

    test.each(builders)('%s chat includes the initial prompt instead of waiting', (_, build) => {
      const prompt = build('  What is left to do?\n');
      expect(prompt).not.toContain("Wait for the user's first question");
      expect(prompt).toContain("The user's first request:\n\nWhat is left to do?");
      expect(prompt.endsWith('What is left to do?')).toBe(true);
    });
  });

  test('formatLogFileName uses planId, timestamp, and command in the expected order', () => {
    const filename = formatLogFileName(189, 'generate', new Date('2026-04-19T00:00:00.000Z'));

    expect(filename).toBe('189-2026-04-19T00-00-00-000Z-generate.log');
  });

  test('spawnPrFixForPrProcess passes the PR URL and stack flags', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const prUrl = 'https://github.com/owner/repo/pull/5';
    const resultPromise = spawnPrFixForPrProcess(prUrl, '/tmp/primary-workspace', {
      unattended: true,
      stack: true,
    });
    await vi.advanceTimersByTimeAsync(2000);
    const result = await resultPromise;

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const [args, options] = spawnSpy.mock.calls[0];
    expect(args).toEqual(['tim', '__daemon-launch']);
    expect(daemonPayload(options as never).workerCommand).toEqual([
      'tim',
      'pr',
      'fix',
      '--pr',
      prUrl,
      '--unattended',
      '--stack',
      '--auto-workspace',
      '--no-terminal-input',
    ]);
    expect(options).toMatchObject({
      cwd: '/tmp/primary-workspace',
      stdin: 'ignore',
      detached: true,
    });
    expect(result).toEqual({ success: true });
    expect((result as { planId?: number }).planId).toBeUndefined();
  });

  test('spawnPrFixForPrProcess passes the selected executor and model', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const prUrl = 'https://github.com/owner/repo/pull/5';
    const resultPromise = spawnPrFixForPrProcess(prUrl, '/tmp/primary-workspace', {
      unattended: false,
      executor: 'codex-cli',
      model: 'gpt-5-codex',
    });
    await vi.advanceTimersByTimeAsync(2000);
    await resultPromise;

    const [, options] = spawnSpy.mock.calls[0];
    expect(daemonPayload(options as never).workerCommand).toEqual([
      'tim',
      'pr',
      'fix',
      '--pr',
      prUrl,
      '--executor',
      'codex-cli',
      '--model',
      'gpt-5-codex',
      '--auto-workspace',
      '--no-terminal-input',
    ]);
  });

  test('spawnCiFixForPrProcess spawns tim pr fix-ci --pr with the PR URL and auto-workspace flags', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const prUrl = 'https://github.com/owner/repo/pull/5';
    const resultPromise = spawnCiFixForPrProcess(prUrl, '/tmp/primary-workspace');
    await vi.advanceTimersByTimeAsync(2000);
    const result = await resultPromise;

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const [args, options] = spawnSpy.mock.calls[0];
    expect(args).toEqual(['tim', '__daemon-launch']);
    expect(daemonPayload(options as never).workerCommand).toEqual([
      'tim',
      'pr',
      'fix-ci',
      '--pr',
      prUrl,
      '--auto-workspace',
      '--no-terminal-input',
    ]);
    expect(options).toMatchObject({
      cwd: '/tmp/primary-workspace',
      stdin: 'ignore',
      detached: true,
    });
    expect(result).toEqual({ success: true });
    expect((result as { planId?: number }).planId).toBeUndefined();
  });

  test('spawnPrRebaseForPrProcess spawns tim pr rebase --pr with the PR URL and auto-workspace flags', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const prUrl = 'https://github.com/owner/repo/pull/5';
    const resultPromise = spawnPrRebaseForPrProcess(prUrl, '/tmp/primary-workspace');
    await vi.advanceTimersByTimeAsync(2000);
    const result = await resultPromise;

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const [args, options] = spawnSpy.mock.calls[0];
    expect(args).toEqual(['tim', '__daemon-launch']);
    expect(daemonPayload(options as never).workerCommand).toEqual([
      'tim',
      'pr',
      'rebase',
      '--pr',
      prUrl,
      '--auto-workspace',
      '--no-terminal-input',
    ]);
    expect(options).toMatchObject({ cwd: '/tmp/primary-workspace', detached: true });
    expect(result).toEqual({ success: true });
  });

  test('spawnPrFixForPrProcess returns earlyExit true when process exits with code 0', async () => {
    const proc = createFakeProcess({ exitCode: 0 });
    vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const resultPromise = spawnPrFixForPrProcess(
      'https://github.com/owner/repo/pull/5',
      '/tmp/primary-workspace',
      { unattended: true }
    );
    await vi.advanceTimersByTimeAsync(2000);
    const result = await resultPromise;

    expect(result).toEqual({ success: true, earlyExit: true });
    expect((result as { planId?: number }).planId).toBeUndefined();
  });

  test('spawnPrFixForPrProcess returns error when process exits with non-zero code', async () => {
    const proc = createFakeProcess({ exitCode: 1, stderrText: 'token error' });
    vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);
    vi.mocked(fs.readFileSync).mockReturnValue('token error' as never);

    const resultPromise = spawnPrFixForPrProcess(
      'https://github.com/owner/repo/pull/5',
      '/tmp/primary-workspace',
      { unattended: true }
    );
    await vi.advanceTimersByTimeAsync(2000);
    const result = await resultPromise;

    expect(proc.unref).not.toHaveBeenCalled();
    expect(result).toEqual({ success: false, error: 'token error' });
  });

  test('spawnPrFixForPrProcess returns a spawn error when Bun.spawn throws', async () => {
    vi.spyOn(Bun, 'spawn').mockImplementation(() => {
      throw new Error('spawn failed');
    });

    const result = await spawnPrFixForPrProcess(
      'https://github.com/owner/repo/pull/5',
      '/tmp/primary-workspace',
      { unattended: true }
    );

    expect(result).toEqual({
      success: false,
      error: 'Failed to start tim pr: Error: spawn failed',
    });
  });
});
