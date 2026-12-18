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
  spawnAgentMultiProcess,
  spawnAgentProcess,
  spawnAutoreviewProcess,
  spawnCiFixForPrProcess,
  spawnCiFixProcess,
  spawnChatProcess,
  spawnChatForPrProcess,
  spawnProjectChatProcess,
  spawnTrunkChatProcess,
  spawnGenerateProcess,
  spawnPlanReviewGuideProcess,
  spawnPrDecideProcess,
  spawnPrFixForPrProcess,
  spawnPrFixProcess,
  spawnPrRebaseForPrProcess,
  spawnPrReviewGuideCommentProcess,
  spawnPrReviewGuideProcess,
  spawnRebaseProcess,
  spawnMergeProcess,
  spawnShellProcess,
  spawnUpdateDocsProcess,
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

  test('spawnGenerateProcess uses TIM_PATH as the tim executable when set', async () => {
    process.env.TIM_PATH = '/opt/tim/bin/tim';
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const resultPromise = spawnGenerateProcess(189, '/tmp/primary-workspace');
    await vi.advanceTimersByTimeAsync(2000);
    const result = await resultPromise;

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const [args, options] = spawnSpy.mock.calls[0];
    expect(args).toEqual(['/opt/tim/bin/tim', '__daemon-launch']);
    expect(daemonPayload(options as never)).toMatchObject({
      launcherCommand: ['/opt/tim/bin/tim'],
      workerCommand: [
        '/opt/tim/bin/tim',
        'generate',
        '189',
        '--auto-workspace',
        '--no-terminal-input',
      ],
    });
    expect(result).toEqual({ success: true, planId: 189 });
  });

  test('spawnGenerateProcess uses project timPath over TIM_PATH and passes it to the child', async () => {
    process.env.TIM_PATH = '/env/tim';
    configMock.timPath = '/branch-build/tim';
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const resultPromise = spawnGenerateProcess(189, '/tmp/primary-workspace');
    await vi.advanceTimersByTimeAsync(2000);
    const result = await resultPromise;

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const [args, options] = spawnSpy.mock.calls[0];
    expect(args).toEqual(['/branch-build/tim', '__daemon-launch']);
    expect(daemonPayload(options as never)).toMatchObject({
      launcherCommand: ['/branch-build/tim'],
      workerCommand: [
        '/branch-build/tim',
        'generate',
        '189',
        '--auto-workspace',
        '--no-terminal-input',
      ],
    });
    expect(options.env).toMatchObject({ TIM_PATH: '/branch-build/tim' });
    expect(buildWorkspaceCommandEnv).toHaveBeenCalledWith('/tmp/primary-workspace', {
      TIM_PATH: '/branch-build/tim',
    });
    expect(result).toEqual({ success: true, planId: 189 });
  });

  test('spawnPlanReviewGuideProcess includes guide-only flag when requested', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const resultPromise = spawnPlanReviewGuideProcess(212, '/tmp/primary-workspace', {
      guideOnly: true,
    });
    await vi.advanceTimersByTimeAsync(2000);
    const result = await resultPromise;

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const [args, options] = spawnSpy.mock.calls[0];
    expect(args).toEqual(['tim', '__daemon-launch']);
    expect(daemonPayload(options as never).workerCommand).toEqual([
      'tim',
      'review-guide',
      'generate',
      '212',
      '--auto-workspace',
      '--guide-only',
    ]);
    expect(options).toMatchObject({
      cwd: '/tmp/primary-workspace',
      stdin: 'ignore',
      detached: true,
    });
    expect(result).toEqual({ success: true, planId: 212 });
  });

  test('spawnPrReviewGuideProcess includes guide-only flag when requested', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const resultPromise = spawnPrReviewGuideProcess(
      42,
      '/tmp/primary-workspace',
      { TIM_LINKED_PR_URL: 'https://github.com/example/repo/pull/42' },
      { guideOnly: true }
    );
    await vi.advanceTimersByTimeAsync(2000);
    const result = await resultPromise;

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const [args, options] = spawnSpy.mock.calls[0];
    expect(args).toEqual(['tim', '__daemon-launch']);
    expect(daemonPayload(options as never).workerCommand).toEqual([
      'tim',
      'pr',
      'review-guide',
      '42',
      '--auto-workspace',
      '--guide-only',
    ]);
    expect(result.success).toBe(true);
  });

  test('spawnPrReviewGuideProcess omits guide-only flag by default', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const resultPromise = spawnPrReviewGuideProcess(42, '/tmp/primary-workspace');
    await vi.advanceTimersByTimeAsync(2000);
    await resultPromise;

    const [, options] = spawnSpy.mock.calls[0];
    expect(daemonPayload(options as never).workerCommand).toEqual([
      'tim',
      'pr',
      'review-guide',
      '42',
      '--auto-workspace',
    ]);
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

  test('spawnGenerateProcess falls back to tim when TIM_PATH is blank', async () => {
    process.env.TIM_PATH = '   ';
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const resultPromise = spawnGenerateProcess(189, '/tmp/primary-workspace');
    await vi.advanceTimersByTimeAsync(2000);
    const result = await resultPromise;

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const [args, options] = spawnSpy.mock.calls[0];
    expect(args).toEqual(['tim', '__daemon-launch']);
    expect(daemonPayload(options as never).workerCommand).toEqual([
      'tim',
      'generate',
      '189',
      '--auto-workspace',
      '--no-terminal-input',
    ]);
    expect(result).toEqual({ success: true, planId: 189 });
  });

  test('spawnGenerateProcess returns stderr when the process exits during the early-exit window', async () => {
    const proc = createFakeProcess({
      exitCode: 1,
      stderrText: 'command not found',
    });
    vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);
    vi.mocked(fs.readFileSync).mockReturnValue('command not found' as never);

    const resultPromise = spawnGenerateProcess(190, '/tmp/primary-workspace');
    await vi.advanceTimersByTimeAsync(2000);
    const result = await resultPromise;

    expect(proc.unref).not.toHaveBeenCalled();
    expect(result).toEqual({
      success: false,
      error: 'command not found',
    });
  });

  test('spawnGenerateProcess falls back to the exit code when early exit has no stderr', async () => {
    const proc = createFakeProcess({
      exitCode: 127,
      stderrText: '',
    });
    vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const resultPromise = spawnGenerateProcess(190, '/tmp/primary-workspace');
    await vi.advanceTimersByTimeAsync(2000);
    const result = await resultPromise;

    expect(proc.unref).not.toHaveBeenCalled();
    expect(result).toEqual({
      success: false,
      error: 'tim generate exited early with code 127',
    });
  });

  test('spawnGenerateProcess returns a spawn error when Bun.spawn throws', async () => {
    vi.spyOn(Bun, 'spawn').mockImplementation(() => {
      throw new Error('spawn failed');
    });

    const result = await spawnGenerateProcess(191, '/tmp/primary-workspace');

    expect(result).toEqual({
      success: false,
      error: 'Failed to start tim generate: Error: spawn failed',
    });
    expect(vi.mocked(console.error)).toHaveBeenCalledWith(
      '[web-ui] Failed to start tim generate 191 --auto-workspace --no-terminal-input for plan 191',
      expect.any(Error)
    );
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

  test('PR chat includes PR context and publishes its identity at startup', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);
    const prUrl = 'https://github.com/owner/repo/pull/42';
    const resultPromise = spawnChatForPrProcess(prUrl, '/tmp/primary-workspace', 'codex');
    await vi.advanceTimersByTimeAsync(2000);
    expect(await resultPromise).toEqual({ success: true });
    const options = spawnSpy.mock.calls[0][1];
    const workerCommand = daemonPayload(options as never).workerCommand;
    expect(workerCommand).toEqual([
      'tim',
      'chat',
      expect.stringContaining(prUrl),
      '--executor',
      'codex',
      '--auto-workspace',
      '--no-terminal-input',
    ]);
    expect(workerCommand[2]).toContain("Wait for the user's first question before doing anything");
    expect(workerCommand[2]).toContain('do not read files');
    expect(workerCommand[2]).toContain('if that additional context would help');
    expect(buildWorkspaceCommandEnv).toHaveBeenCalledWith(
      '/tmp/primary-workspace',
      expect.objectContaining({ TIM_LINKED_PR_URL: prUrl })
    );
  });

  test('PR chat passes a configured model to tim chat', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);
    const prUrl = 'https://github.com/owner/repo/pull/42';
    const resultPromise = spawnChatForPrProcess(
      prUrl,
      '/tmp/primary-workspace',
      'codex-cli',
      'gpt-test'
    );
    await vi.advanceTimersByTimeAsync(2000);
    expect(await resultPromise).toEqual({ success: true });
    const options = spawnSpy.mock.calls[0][1];
    expect(daemonPayload(options as never).workerCommand).toEqual([
      'tim',
      'chat',
      expect.stringContaining(prUrl),
      '--executor',
      'codex-cli',
      '--auto-workspace',
      '--model',
      'gpt-test',
      '--no-terminal-input',
    ]);
  });

  test('PR chat checks out the PR head branch when it is known', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);
    const prUrl = 'https://github.com/owner/repo/pull/42';
    const resultPromise = spawnChatForPrProcess(
      prUrl,
      '/tmp/primary-workspace',
      'codex',
      undefined,
      {},
      { headBranch: 'feature/pr-42', prNumber: 42 }
    );
    await vi.advanceTimersByTimeAsync(2000);
    expect(await resultPromise).toEqual({ success: true });
    const options = spawnSpy.mock.calls[0][1];
    expect(daemonPayload(options as never).workerCommand).toEqual([
      'tim',
      'chat',
      expect.stringContaining(prUrl),
      '--executor',
      'codex',
      '--auto-workspace',
      '--branch',
      'feature/pr-42',
      '--pr-number',
      '42',
      '--no-terminal-input',
    ]);
  });

  test('spawnChatProcess starts tim chat in detached mode and unrefs it after the early-exit window', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const resultPromise = spawnChatProcess(189, '/tmp/primary-workspace', 'codex');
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

  test('chat spawn functions pass a custom title to tim chat', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);
    const prUrl = 'https://github.com/owner/repo/pull/42';

    const planResult = spawnChatProcess(
      189,
      '/tmp/primary-workspace',
      'codex',
      undefined,
      undefined,
      undefined,
      'Plan title'
    );
    const prResult = spawnChatForPrProcess(
      prUrl,
      '/tmp/primary-workspace',
      'codex',
      undefined,
      {},
      {
        title: 'PR title',
      }
    );
    const trunkResult = spawnTrunkChatProcess(
      '11111111-1111-4111-8111-111111111111',
      '/tmp/primary-workspace',
      'claude',
      undefined,
      { title: 'Trunk title' }
    );
    await vi.advanceTimersByTimeAsync(2000);
    await Promise.all([planResult, prResult, trunkResult]);

    const commands = spawnSpy.mock.calls.map(
      (call) => daemonPayload(call[1] as never).workerCommand
    );
    expect(commands).toHaveLength(3);
    for (const [command, title] of [
      [commands[0], 'Plan title'],
      [commands[1], 'PR title'],
      [commands[2], 'Trunk title'],
    ] as const) {
      const index = command.indexOf('--title');
      expect(index).toBeGreaterThan(0);
      expect(command[index + 1]).toBe(title);
    }
  });

  test('chat spawn functions omit --title when no title is given', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const result = spawnChatProcess(189, '/tmp/primary-workspace', 'codex');
    await vi.advanceTimersByTimeAsync(2000);
    await result;

    expect(daemonPayload(spawnSpy.mock.calls[0][1] as never).workerCommand).not.toContain(
      '--title'
    );
  });

  test('spawnTrunkChatProcess launches a trunk chat with an initial prompt', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);
    const chatId = '11111111-1111-4111-8111-111111111111';

    const resultPromise = spawnTrunkChatProcess(
      chatId,
      '/tmp/primary-workspace',
      'claude',
      'opus',
      {
        initialPrompt: 'Rebase plan 12',
      }
    );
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

    test('PR chat lists unique linked issue URLs before the first request', () => {
      const prompt = buildPrChatPrompt('https://x/pull/1', 'Summarize', [
        'https://linear.app/t/issue/ABC-1',
        ' https://linear.app/t/issue/ABC-1 ',
        '',
        'https://github.com/o/r/issues/2',
      ]);
      expect(prompt.split('https://linear.app/t/issue/ABC-1')).toHaveLength(2);
      expect(prompt).toContain('https://github.com/o/r/issues/2');
      expect(prompt.indexOf('https://github.com/o/r/issues/2')).toBeLessThan(
        prompt.indexOf("The user's first request")
      );
    });

    test('PR chat omits the issue sentence without linked issue URLs', () => {
      expect(buildPrChatPrompt('https://x/pull/1', undefined, [])).toBe(
        buildPrChatPrompt('https://x/pull/1')
      );
      expect(buildPrChatPrompt('https://x/pull/1')).not.toContain('issue tracker');
    });

    test('spawnChatForPrProcess puts linked issue URLs in the tim chat prompt', async () => {
      const proc = createFakeProcess({ exitCode: null });
      const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);
      const resultPromise = spawnChatForPrProcess(
        'https://github.com/o/r/pull/3',
        '/tmp/primary-workspace',
        'claude',
        undefined,
        {},
        { issueUrls: ['https://linear.app/t/issue/ABC-3'] }
      );
      await vi.advanceTimersByTimeAsync(2000);
      expect(await resultPromise).toEqual({ success: true });
      const workerCommand = daemonPayload(spawnSpy.mock.calls[0][1] as never).workerCommand;
      expect(workerCommand[2]).toContain('https://linear.app/t/issue/ABC-3');
    });
  });

  test('spawnChatProcess passes an initial prompt to tim chat', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const resultPromise = spawnChatProcess(
      192,
      '/tmp/primary-workspace',
      'claude',
      undefined,
      undefined,
      'Summarize the plan'
    );
    await vi.advanceTimersByTimeAsync(2000);
    await resultPromise;

    const workerCommand = daemonPayload(spawnSpy.mock.calls[0][1] as never).workerCommand;
    expect(workerCommand[2]).toContain('plan 192');
    expect(workerCommand[2]).toContain('Summarize the plan');
    expect(workerCommand).not.toContain('--model');
  });

  test('spawnChatProcess passes a configured model to tim chat', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const resultPromise = spawnChatProcess(
      192,
      '/tmp/primary-workspace',
      'codex-cli',
      'gpt-6-luna:high'
    );
    await vi.advanceTimersByTimeAsync(2000);
    await resultPromise;

    expect(daemonPayload(spawnSpy.mock.calls[0][1] as never).workerCommand).toEqual([
      'tim',
      'chat',
      expect.stringContaining("Wait for the user's first question before doing anything"),
      '--plan',
      '192',
      '--executor',
      'codex-cli',
      '--auto-workspace',
      '--model',
      'gpt-6-luna:high',
      '--no-terminal-input',
    ]);
  });

  test('spawnChatProcess returns stderr when the process exits during the early-exit window', async () => {
    const proc = createFakeProcess({
      exitCode: 1,
      stderrText: 'command not found',
    });
    vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const resultPromise = spawnChatProcess(190, '/tmp/primary-workspace', 'claude');
    await vi.advanceTimersByTimeAsync(2000);
    const result = await resultPromise;

    expect(proc.unref).not.toHaveBeenCalled();
    expect(result).toEqual({
      success: false,
      error: 'tim chat exited early with code 1',
    });
  });

  test('spawnChatProcess falls back to the exit code when early exit has no stderr', async () => {
    const proc = createFakeProcess({
      exitCode: 127,
      stderrText: '',
    });
    vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const resultPromise = spawnChatProcess(190, '/tmp/primary-workspace', 'claude');
    await vi.advanceTimersByTimeAsync(2000);
    const result = await resultPromise;

    expect(proc.unref).not.toHaveBeenCalled();
    expect(result).toEqual({
      success: false,
      error: 'tim chat exited early with code 127',
    });
  });

  test('spawnChatProcess returns a spawn error when Bun.spawn throws', async () => {
    vi.spyOn(Bun, 'spawn').mockImplementation(() => {
      throw new Error('spawn failed');
    });

    const result = await spawnChatProcess(191, '/tmp/primary-workspace', 'claude');

    expect(result).toEqual({
      success: false,
      error: 'Failed to start tim chat: Error: spawn failed',
    });
  });

  test('spawnRebaseProcess starts tim rebase in detached mode and unrefs it after the early-exit window', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const resultPromise = spawnRebaseProcess(200, '/tmp/primary-workspace');
    await vi.advanceTimersByTimeAsync(2000);
    const result = await resultPromise;

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const [args, options] = spawnSpy.mock.calls[0];
    expect(args).toEqual(['tim', '__daemon-launch']);
    expect(daemonPayload(options as never).workerCommand).toEqual([
      'tim',
      'rebase',
      '200',
      '--auto-workspace',
      '--no-terminal-input',
    ]);
    expect(options).toMatchObject({
      cwd: '/tmp/primary-workspace',
      stdin: 'ignore',
      detached: true,
    });
    expect(options.env).toBeDefined();
    expect(result).toEqual({ success: true, planId: 200 });
  });

  test('spawnMergeProcess starts tim merge in an auto workspace', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const resultPromise = spawnMergeProcess(210, '/tmp/primary-workspace');
    await vi.advanceTimersByTimeAsync(2000);

    expect(await resultPromise).toEqual({ success: true, planId: 210 });
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const [, options] = spawnSpy.mock.calls[0];
    expect(daemonPayload(options as never).workerCommand).toEqual([
      'tim',
      'merge',
      '210',
      '--auto-workspace',
      '--no-terminal-input',
    ]);
    expect(options).toMatchObject({ cwd: '/tmp/primary-workspace', detached: true });
  });

  test('spawnRebaseProcess returns earlyExit true when process exits with code 0 during the early-exit window', async () => {
    const proc = createFakeProcess({ exitCode: 0 });
    vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const resultPromise = spawnRebaseProcess(201, '/tmp/primary-workspace');
    await vi.advanceTimersByTimeAsync(2000);
    const result = await resultPromise;

    expect(result).toEqual({ success: true, planId: 201, earlyExit: true });
  });

  test('spawnRebaseProcess returns error when the process exits with non-zero during the early-exit window', async () => {
    const proc = createFakeProcess({
      exitCode: 1,
    });
    vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const resultPromise = spawnRebaseProcess(202, '/tmp/primary-workspace');
    await vi.advanceTimersByTimeAsync(2000);
    const result = await resultPromise;

    expect(proc.unref).not.toHaveBeenCalled();
    expect(result).toEqual({
      success: false,
      error: 'tim rebase exited early with code 1',
    });
  });

  test('spawnRebaseProcess returns a spawn error when Bun.spawn throws', async () => {
    vi.spyOn(Bun, 'spawn').mockImplementation(() => {
      throw new Error('spawn failed');
    });

    const result = await spawnRebaseProcess(203, '/tmp/primary-workspace');

    expect(result).toEqual({
      success: false,
      error: 'Failed to start tim rebase: Error: spawn failed',
    });
  });

  test('spawnUpdateDocsProcess starts tim update-docs in detached mode and unrefs it after the early-exit window', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const resultPromise = spawnUpdateDocsProcess(204, '/tmp/primary-workspace');
    await vi.advanceTimersByTimeAsync(2000);
    const result = await resultPromise;

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const [args, options] = spawnSpy.mock.calls[0];
    expect(args).toEqual(['tim', '__daemon-launch']);
    expect(daemonPayload(options as never).workerCommand).toEqual([
      'tim',
      'update-docs',
      '204',
      '--auto-workspace',
      '--no-terminal-input',
    ]);
    expect(options).toMatchObject({
      cwd: '/tmp/primary-workspace',
      stdin: 'ignore',
      detached: true,
    });
    expect(options.env).toBeDefined();
    expect(result).toEqual({ success: true, planId: 204 });
  });

  test('web-launched shell hides plan details but autoreview keeps the plan pane', async () => {
    vi.mocked(buildWorkspaceCommandEnv).mockResolvedValue({ PATH: '/usr/bin' });
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const shellPromise = spawnShellProcess(205, '/tmp/primary-workspace');
    await vi.advanceTimersByTimeAsync(2000);
    await expect(shellPromise).resolves.toEqual({ success: true, planId: 205 });

    const autoreviewPromise = spawnAutoreviewProcess(206, '/tmp/primary-workspace');
    await vi.advanceTimersByTimeAsync(2000);
    await expect(autoreviewPromise).resolves.toEqual({ success: true, planId: 206 });

    expect(daemonPayload(spawnSpy.mock.calls[0][1] as never).workerCommand).toEqual([
      'tim',
      'shell',
      '205',
      '--auto-workspace',
      '--non-interactive',
    ]);
    expect(daemonPayload(spawnSpy.mock.calls[1][1] as never).workerCommand).toEqual([
      'tim',
      'autoreview',
      '206',
      '--no-terminal-input',
    ]);
    expect(vi.mocked(buildWorkspaceCommandEnv)).toHaveBeenNthCalledWith(
      1,
      '/tmp/primary-workspace',
      { TIM_HIDE_PLAN_DETAILS: '1' }
    );
    expect(vi.mocked(buildWorkspaceCommandEnv)).toHaveBeenNthCalledWith(
      2,
      '/tmp/primary-workspace',
      undefined
    );
  });

  test('spawnAgentMultiProcess passes the epic plan id to the CLI', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const resultPromise = spawnAgentMultiProcess(300, [301, 302], '/tmp/primary-workspace');
    await vi.advanceTimersByTimeAsync(2000);
    const result = await resultPromise;

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const [args, options] = spawnSpy.mock.calls[0];
    expect(args).toEqual(['tim', '__daemon-launch']);
    expect(daemonPayload(options as never).workerCommand).toEqual([
      'tim',
      'agent-multi',
      '301',
      '302',
      '--epic',
      '300',
      '--no-terminal-input',
      '--non-interactive',
    ]);
    expect(result).toEqual({ success: true, planId: 300 });
  });

  test('formatLogFileName uses planId, timestamp, and command in the expected order', () => {
    const filename = formatLogFileName(189, 'generate', new Date('2026-04-19T00:00:00.000Z'));

    expect(filename).toBe('189-2026-04-19T00-00-00-000Z-generate.log');
  });

  test('spawnPrFixForPrProcess spawns tim pr fix --pr with the PR URL and auto-workspace flags', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const prUrl = 'https://github.com/owner/repo/pull/5';
    const resultPromise = spawnPrFixForPrProcess(prUrl, '/tmp/primary-workspace', {
      unattended: true,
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

  test('spawnPrDecideProcess spawns tim pr decide with the PR URL', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const prUrl = 'https://github.com/owner/repo/pull/5';
    const resultPromise = spawnPrDecideProcess(prUrl, '/tmp/primary-workspace');
    await vi.advanceTimersByTimeAsync(2000);

    expect(await resultPromise).toEqual({ success: true });
    expect(daemonPayload(spawnSpy.mock.calls[0][1] as never).workerCommand).toEqual([
      'tim',
      'pr',
      'decide',
      prUrl,
      '--auto-workspace',
      '--no-terminal-input',
    ]);
  });

  test('spawnPrDecideProcess passes the text of the user as one argument', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const prUrl = 'https://github.com/owner/repo/pull/5';
    const resultPromise = spawnPrDecideProcess(prUrl, '/tmp/primary-workspace', '- 1: A\n- 2: B');
    await vi.advanceTimersByTimeAsync(2000);
    await resultPromise;

    expect(daemonPayload(spawnSpy.mock.calls[0][1] as never).workerCommand).toEqual([
      'tim',
      'pr',
      'decide',
      prUrl,
      '--message=- 1: A\n- 2: B',
      '--auto-workspace',
      '--no-terminal-input',
    ]);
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

  test('spawnPrFixProcess passes the selected executor without a model', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const resultPromise = spawnPrFixProcess(205, '/tmp/primary-workspace', {
      unattended: true,
      executor: 'claude-code',
    });
    await vi.advanceTimersByTimeAsync(2000);
    await resultPromise;

    const [, options] = spawnSpy.mock.calls[0];
    expect(daemonPayload(options as never).workerCommand).toEqual([
      'tim',
      'pr',
      'fix',
      '205',
      '--unattended',
      '--executor',
      'claude-code',
      '--auto-workspace',
      '--no-terminal-input',
    ]);
  });

  test('spawnCiFixProcess spawns tim pr fix-ci for the plan with auto-workspace flags', async () => {
    const proc = createFakeProcess({ exitCode: null });
    const spawnSpy = vi.spyOn(Bun, 'spawn').mockReturnValue(proc as never);

    const resultPromise = spawnCiFixProcess(205, '/tmp/primary-workspace');
    await vi.advanceTimersByTimeAsync(2000);
    const result = await resultPromise;

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const [args, options] = spawnSpy.mock.calls[0];
    expect(args).toEqual(['tim', '__daemon-launch']);
    expect(daemonPayload(options as never).workerCommand).toEqual([
      'tim',
      'pr',
      'fix-ci',
      '205',
      '--auto-workspace',
      '--no-terminal-input',
    ]);
    expect(result).toEqual({ success: true, planId: 205 });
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
