import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { runWithLogger } from '../../logging.js';
import { createRecordingAdapter } from '../../logging/test_helpers.js';
import type { TimConfig } from '../configSchema.js';
import { closeDatabaseForTesting, DATABASE_FILENAME, getDatabase } from '../db/database.js';
import { listRecentInboxItems } from '../db/inbox_item.js';
import { getOrCreateProject } from '../db/project.js';
import {
  completeScheduledTaskRun,
  editScheduledTaskProposal,
  getResultCommandState,
  getScheduledTaskRun,
  startScheduledTaskResultCommand,
  startScheduledTaskRun,
  type ScheduledTaskRunRow,
} from '../db/scheduled_task.js';
import { recordWorkspace } from '../db/workspace.js';
import { isProcessAlive } from '../db/workspace_lock.js';
import {
  executeResultCommand,
  RESULT_COMMAND_OUTPUT_LIMIT,
  runResultCommand,
  runResultCommandManually,
  type ResultCommandInput,
  type ResultCommandOptions,
} from './result_command.js';
import { addScheduledTask, changeScheduledTask } from './service.js';

const CHAT = { title: 'Fix it', prompt: 'Fix the test' };

describe('result command', () => {
  let db: Database;
  let projectId: number;
  let tempDir: string;
  let primaryDir: string;
  let originalConfigHome: string | undefined;

  beforeEach(async () => {
    closeDatabaseForTesting();
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-result-command-')));
    originalConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = tempDir;
    primaryDir = path.join(tempDir, 'primary');
    await fs.mkdir(primaryDir);
    db = getDatabase();
    projectId = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' }).id;
    recordWorkspace(db, { projectId, workspacePath: primaryDir, workspaceType: 'primary' });
  });

  afterEach(async () => {
    closeDatabaseForTesting();
    if (originalConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalConfigHome;
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function addRun(resultCommand: string, data?: unknown): number {
    const { id } = addScheduledTask(db, projectId, {
      name: 'Find work',
      prompt: 'Look',
      cron: '@daily',
      timezone: 'UTC',
      resultCommand,
      resultCommandMode: 'manual',
      proposalTypes: ['chat'],
    });
    startScheduledTaskRun(db, { scheduledTaskId: id, reason: 'manual' });
    completeScheduledTaskRun(db, 1, {
      summary: 'The *summary*',
      nothingToReport: false,
      proposals: [{ type: 'chat', payload: CHAT }],
      data,
    });
    return id;
  }

  async function run(
    options?: ResultCommandOptions,
    config: TimConfig = {} as TimConfig
  ): Promise<ScheduledTaskRunRow> {
    const started = startScheduledTaskResultCommand(db, 1, process.pid);
    await runWithLogger(createRecordingAdapter().adapter, () =>
      runResultCommand(db, started!, config, options)
    );
    return getScheduledTaskRun(db, 1)!;
  }

  const inbox = () => listRecentInboxItems(db, { projectId });

  test('gets the full result, the environment, and the primary workspace', async () => {
    const id = addRun(
      'cat > input.json; pwd; echo "$TIM_SCHEDULED_TASK_NAME/$TIM_SCHEDULED_TASK_RUN_ID/$TIM_WORKSPACE_PATH/$TEAM"; echo problem >&2',
      { count: 2 }
    );
    // The command gets the result of the agent, and it is the command from the start of the run.
    editScheduledTaskProposal(db, 1, { ...CHAT, title: 'Edited' });
    changeScheduledTask(db, id, { resultCommand: 'exit 9' });

    const row = await run(undefined, { environment: { TEAM: 'blue' } } as unknown as TimConfig);
    expect(row).toMatchObject({ status: 'completed', command_exit_code: 0, command_error: null });
    expect(getResultCommandState(row)).toBe('succeeded');
    expect(row.command_output).toContain(`${primaryDir}\n`);
    expect(row.command_output).toContain(`Find work/1/${primaryDir}/blue\n`);
    expect(row.command_output).toContain('problem\n');
    expect(JSON.parse(await fs.readFile(path.join(primaryDir, 'input.json'), 'utf8'))).toEqual({
      summary: 'The *summary*',
      nothingToReport: false,
      proposals: [{ type: 'chat', ...CHAT }],
      data: { count: 2 },
    });
    expect(inbox()).toEqual([]);
  });

  test('a failure keeps the result, and makes an inbox item also for a run without one', async () => {
    addRun('echo first; echo "No access" >&2; exit 3');
    expect(inbox()).toEqual([]);
    const row = await run();
    expect(row).toMatchObject({
      status: 'completed',
      summary: 'The *summary*',
      command_exit_code: 3,
    });
    expect(getResultCommandState(row)).toBe('failed');
    expect(inbox()).toMatchObject([
      {
        pr_title: 'Find work: the result command failed',
        summary: 'Exit code 3: No access',
        read_at: null,
      },
    ]);
  });

  test('a command that cannot start is also a failure', async () => {
    addRun('true');
    await fs.rm(primaryDir, { recursive: true });
    const row = await run();
    expect(row).toMatchObject({
      command_exit_code: null,
      command_error: expect.stringContaining('could not start'),
    });
    expect(getResultCommandState(row)).toBe('failed');
    expect(inbox()).toHaveLength(1);
  });

  test('keeps only the end of a long output', async () => {
    addRun(`head -c ${RESULT_COMMAND_OUTPUT_LIMIT * 2} /dev/zero | tr '\\0' a; echo END`);
    const { command_output: output } = await run();
    expect(output).toHaveLength(RESULT_COMMAND_OUTPUT_LIMIT);
    expect(output?.endsWith('aEND\n')).toBe(true);
  });

  test('stops the command and its children at the time limit', async () => {
    // The child ignores SIGTERM and keeps the output open.
    addRun(
      `(trap '' TERM; echo $$ started; sh -c 'echo $PPID > child.pid; sleep 60'; sleep 60) & wait`
    );
    const startedAt = Date.now();
    const row = await run({ timeLimitMs: 500, killDelayMs: 200 });
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(row).toMatchObject({
      command_exit_code: null,
      command_error: 'The command did not end in 0.5 seconds, so tim stopped it',
      command_output: expect.stringContaining('started'),
    });
    expect(getResultCommandState(row)).toBe('failed');
    const child = Number(await fs.readFile(path.join(primaryDir, 'child.pid'), 'utf8'));
    await expect.poll(() => isProcessAlive(child)).toBe(false);
  });

  test('permits one execution at a time, and a repeat after the end', async () => {
    addRun('exit 1');
    const started = startScheduledTaskResultCommand(db, 1, process.pid)!;
    expect(getResultCommandState(started)).toBe('running');
    expect(startScheduledTaskResultCommand(db, 1, process.pid)).toBeNull();
    await runWithLogger(createRecordingAdapter().adapter, () =>
      runResultCommand(db, started, {} as TimConfig)
    );
    const again = startScheduledTaskResultCommand(db, 1, process.pid)!;
    expect(again).toMatchObject({ command_exit_code: null, command_output: null });
  });

  test('a manual command that fails sends a notification', async () => {
    addRun('exit 4');
    const payloadPath = path.join(tempDir, 'payload');
    await fs.mkdir(path.join(primaryDir, '.tim', 'config'), { recursive: true });
    await fs.writeFile(
      path.join(primaryDir, '.tim', 'config', 'tim.yml'),
      JSON.stringify({ notifications: { command: `cat > '${payloadPath}'` } })
    );
    Bun.spawnSync(['git', 'init', '-q'], { cwd: primaryDir });
    const suppress = process.env.TIM_NOTIFY_SUPPRESS;
    delete process.env.TIM_NOTIFY_SUPPRESS;
    try {
      await runWithLogger(createRecordingAdapter().adapter, () =>
        runResultCommandManually(db, startScheduledTaskResultCommand(db, 1, process.pid)!)
      );
    } finally {
      if (suppress !== undefined) process.env.TIM_NOTIFY_SUPPRESS = suppress;
    }
    expect(JSON.parse(await fs.readFile(payloadPath, 'utf8'))).toMatchObject({
      status: 'error',
      message: 'tim scheduled task: Find work: the result command failed',
      errorMessage: 'Exit code 4',
    });
  });

  describe('without the scheduled task tables', () => {
    const execute = (
      command: string,
      input: Partial<ResultCommandInput> = {},
      options?: ResultCommandOptions
    ): ReturnType<typeof executeResultCommand> =>
      executeResultCommand(
        {
          command,
          cwd: primaryDir,
          input: 'the input\n',
          taskName: 'Daily',
          runId: 7,
          config: { environment: { TEAM: 'blue' } } as unknown as TimConfig,
          ...input,
        },
        options
      );

    test('gives the input, the environment, and the exit code', async () => {
      const command =
        'cat; pwd; echo "$TIM_SCHEDULED_TASK_NAME/$TIM_SCHEDULED_TASK_RUN_ID/$TEAM"; exit 3';
      expect(await execute(command).ended).toEqual({
        exitCode: 3,
        output: `the input\n${primaryDir}\nDaily/7/blue\n`,
        error: null,
      });
    });

    test('keeps only the end of a long output', async () => {
      const { ended } = execute(
        `head -c ${RESULT_COMMAND_OUTPUT_LIMIT * 2} /dev/zero | tr '\\0' a; echo END`
      );
      const { output } = await ended;
      expect(output).toHaveLength(RESULT_COMMAND_OUTPUT_LIMIT);
      expect(output.endsWith('aEND\n')).toBe(true);
    });

    test('stops at the time limit, and gives a missing directory as an error', async () => {
      const limits = { timeLimitMs: 200, killDelayMs: 200 };
      expect(await execute('echo begin; sleep 60', {}, limits).ended).toEqual({
        exitCode: null,
        output: 'begin\n',
        error: 'The command did not end in 0.2 seconds, so tim stopped it',
      });
      expect(await execute('true', { cwd: path.join(tempDir, 'missing') }).ended).toEqual({
        exitCode: null,
        output: '',
        error: expect.stringContaining('The command could not start: '),
      });
    });

    test('the caller can stop the command, also before it starts', async () => {
      const active = execute('echo begin; sleep 60; echo end');
      await expect.poll(() => active.output).toBe('begin\n');
      active.kill('SIGTERM');
      const { exitCode, output } = await active.ended;
      expect(exitCode).not.toBe(0);
      expect(output).toBe('begin\n');

      // This command loads its config first.
      const waiting = execute('touch started', { config: undefined });
      waiting.kill('SIGTERM');
      expect((await waiting.ended).error).toContain('stopped before the command started');
      await expect(fs.stat(path.join(primaryDir, 'started'))).rejects.toThrow('ENOENT');
    });
  });

  test('a stop of the tim process stops the command, and stores the failure', async () => {
    addRun('echo $$ > shell.pid; sleep 60');
    const script = path.join(tempDir, 'run.ts');
    const from = (file: string): string => JSON.stringify(path.join(import.meta.dirname, file));
    await fs.writeFile(
      script,
      `import { getDatabase } from ${from('../db/database.ts')};
import { startScheduledTaskResultCommand } from ${from('../db/scheduled_task.ts')};
import { runResultCommand } from ${from('./result_command.ts')};
process.on('SIGTERM', () => process.exit(143));
const run = startScheduledTaskResultCommand(getDatabase(), 1, process.pid);
await runResultCommand(getDatabase(), run, {});
`
    );
    const tim = Bun.spawn([process.execPath, script], {
      env: { ...process.env, TIM_DATABASE_FILENAME: DATABASE_FILENAME },
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    const pidPath = path.join(primaryDir, 'shell.pid');
    await expect
      .poll(() => fs.readFile(pidPath, 'utf8').catch(() => ''), { timeout: 10_000 })
      .toMatch(/\d+\n/);
    tim.kill('SIGTERM');
    await tim.exited;
    const shell = Number(await fs.readFile(pidPath, 'utf8'));
    await expect.poll(() => isProcessAlive(shell)).toBe(false);
    const row = getScheduledTaskRun(db, 1)!;
    expect(getResultCommandState(row)).toBe('failed');
    expect(row.command_error).toContain('stopped before the command ended');
    expect(inbox()).toHaveLength(1);
  });
});
