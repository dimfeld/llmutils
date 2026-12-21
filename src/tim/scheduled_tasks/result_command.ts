import type { Database } from 'bun:sqlite';

import { spawnAndLogOutput } from '../../common/process.js';
import { warn } from '../../logging.js';
import { loadEffectiveConfig } from '../configLoader.js';
import type { TimConfig } from '../configSchema.js';
import {
  finishScheduledTaskResultCommand,
  listScheduledTaskRunProposals,
  type ScheduledTaskInboxItemInput,
  type ScheduledTaskResultCommandOutcome,
  type ScheduledTaskRunRow,
} from '../db/scheduled_task.js';
import { retryOnSqliteBusy } from '../db/sqlite_retry.js';
import { getPrimaryWorkspacePath } from '../db/workspace.js';
import { buildTimWorkspaceCommandEnvironmentOptionsForPath } from '../environment_options.js';
import { buildCommandErrorNotice, getRunName, notifyUser } from './run_notice.js';

export const RESULT_COMMAND_TIME_LIMIT_MS = 10 * 60 * 1000;
/** The time between SIGTERM and SIGKILL. */
export const RESULT_COMMAND_KILL_DELAY_MS = 5_000;
/** The stored end of the output, in characters. */
export const RESULT_COMMAND_OUTPUT_LIMIT = 20_000;
/** After this time, the process that ran the result command is gone, also when its ID is in use. */
export const MAX_COMMAND_DURATION_MS =
  RESULT_COMMAND_TIME_LIMIT_MS + RESULT_COMMAND_KILL_DELAY_MS + 60_000;

export const RESULT_COMMAND_LOST_ERROR =
  'The tim process that ran the command stopped before the command ended';

export interface ResultCommandOptions {
  /** Show the output in the log of this process. */
  showOutput?: boolean;
  timeLimitMs?: number;
  killDelayMs?: number;
}

/** The full result of a run, in the form of the result file. It does not have the user's edits. */
export function buildResultCommandInput(db: Database, run: ScheduledTaskRunRow): string {
  const result = {
    summary: run.summary,
    nothingToReport: run.nothing_to_report,
    proposals: listScheduledTaskRunProposals(db, run.id).map((proposal) => ({
      type: proposal.type,
      ...proposal.original_payload,
    })),
    ...(run.data !== null && { data: run.data }),
  };
  return `${JSON.stringify(result)}\n`;
}

export interface ResultCommandInput {
  command: string;
  cwd: string;
  /** The text for stdin, from `buildResultCommandInput()`. */
  input: string;
  taskName: string;
  runId: number;
  /** Default: the config at `cwd`. */
  config?: TimConfig;
}

/** A result command that is active. */
export interface ResultCommandExecution {
  /** Never rejects: a command that cannot start has an outcome with an error. */
  readonly ended: Promise<ScheduledTaskResultCommandOutcome>;
  /** The end of the output until now. */
  readonly output: string;
  /** Signal the command with its children. A command that did not start yet does not start. */
  kill(signal: NodeJS.Signals): void;
}

/**
 * Run a result command with the project environment of `cwd`. This does not use the scheduled task
 * tables, so it also works on a runner host. The caller must kill the command when its own process
 * stops.
 */
export function executeResultCommand(
  { command, cwd, input, taskName, runId, config }: ResultCommandInput,
  options: ResultCommandOptions = {}
): ResultCommandExecution {
  const commandProcess = new ResultCommandProcess(options);
  const run = async (): Promise<ScheduledTaskResultCommandOutcome> => {
    try {
      return await commandProcess.run(command, {
        cwd,
        stdin: input,
        env: { TIM_SCHEDULED_TASK_NAME: taskName, TIM_SCHEDULED_TASK_RUN_ID: String(runId) },
        timEnvironment: buildTimWorkspaceCommandEnvironmentOptionsForPath(
          config ?? (await loadEffectiveConfig(undefined, { cwd })),
          cwd
        ),
      });
    } catch (err) {
      return buildStartFailure(err, commandProcess.output);
    }
  };
  return {
    ended: run(),
    get output() {
      return commandProcess.output;
    },
    kill: (signal) => commandProcess.kill(signal),
  };
}

export function buildStartFailure(err: unknown, output = ''): ScheduledTaskResultCommandOutcome {
  return {
    exitCode: null,
    output,
    error: `The command could not start: ${err instanceof Error ? err.message : String(err)}`,
  };
}

/** Returns the stored inbox item of a failure. */
function finishResultCommand(
  db: Database,
  run: ScheduledTaskRunRow,
  outcome: ScheduledTaskResultCommandOutcome
): ScheduledTaskInboxItemInput | undefined {
  const hasFailed = outcome.exitCode !== 0 || outcome.error !== null;
  const notice = hasFailed ? buildCommandErrorNotice(db, run, outcome) : undefined;
  return finishScheduledTaskResultCommand(db, run, outcome, notice) ? notice : undefined;
}

/**
 * Store how a reserved result command ended. A failure makes an inbox item. Returns that item, or
 * undefined when the command succeeded or when other code already ended this execution.
 */
export async function storeResultCommandOutcome(
  db: Database,
  run: ScheduledTaskRunRow,
  outcome: ScheduledTaskResultCommandOutcome
): Promise<ScheduledTaskInboxItemInput | undefined> {
  const notice = await retryOnSqliteBusy(() => finishResultCommand(db, run, outcome), {
    label: `store the result command of run ${run.id}`,
  });
  if (notice) {
    warn(`${notice.title}\n${notice.summary}`);
  }
  return notice;
}

/**
 * Run the result command of a run that is reserved with `startScheduledTaskResultCommand()` or
 * `completeScheduledTaskRun()`, and store how it ended. This does not throw when the command fails:
 * a failure makes an inbox item. Returns that item, or undefined when the command succeeded.
 */
export async function runResultCommand(
  db: Database,
  run: ScheduledTaskRunRow,
  config?: TimConfig,
  options: ResultCommandOptions = {}
): Promise<ScheduledTaskInboxItemInput | undefined> {
  let execution: ResultCommandExecution | undefined;
  // A signal ends the process with `process.exit()`, so the code after the command does not run.
  const handleExit = (): void => {
    execution?.kill('SIGTERM');
    try {
      finishResultCommand(db, run, {
        exitCode: null,
        output: execution?.output ?? '',
        error: RESULT_COMMAND_LOST_ERROR,
      });
    } catch (err) {
      // The web server finds a command whose process is gone.
      warn(`Could not store the end of the result command: ${err as Error}`);
    }
  };
  process.once('exit', handleExit);
  let outcome: ScheduledTaskResultCommandOutcome;
  try {
    const cwd = getPrimaryWorkspacePath(db, run.project_id);
    if (!cwd) {
      throw new Error('The project does not have a primary workspace');
    }
    execution = executeResultCommand(
      {
        command: run.result_command!,
        cwd,
        input: buildResultCommandInput(db, run),
        taskName: getRunName(db, run),
        runId: run.id,
        config,
      },
      options
    );
    outcome = await execution.ended;
  } catch (err) {
    outcome = buildStartFailure(err);
  } finally {
    process.off('exit', handleExit);
  }
  return storeResultCommandOutcome(db, run, outcome);
}

/** Run the command in this process for the user, and send a notification when it fails. */
export async function runResultCommandManually(
  db: Database,
  run: ScheduledTaskRunRow,
  options: ResultCommandOptions = {}
): Promise<void> {
  const notice = await runResultCommand(db, run, undefined, options);
  const cwd = getPrimaryWorkspacePath(db, run.project_id);
  if (notice && cwd) {
    try {
      const config = await loadEffectiveConfig(undefined, { cwd });
      await notifyUser(config, notice, { errorMessage: notice.summary ?? notice.title, cwd });
    } catch (err) {
      warn(`Could not send the notification: ${err as Error}`);
    }
  }
}

/** A shell command in its own process group, with a time limit. */
class ResultCommandProcess {
  output = '';
  private pid: number | undefined;
  private isKilled = false;

  constructor(private readonly options: ResultCommandOptions) {}

  /** Throws when the shell cannot start. */
  async run(
    command: string,
    spawnOptions: Parameters<typeof spawnAndLogOutput>[1]
  ): Promise<ScheduledTaskResultCommandOutcome> {
    const {
      showOutput = false,
      timeLimitMs = RESULT_COMMAND_TIME_LIMIT_MS,
      killDelayMs = RESULT_COMMAND_KILL_DELAY_MS,
    } = this.options;
    if (this.isKilled) {
      throw new Error('tim stopped before the command started');
    }
    const collect = (text: string): string => {
      this.output = (this.output + text).slice(-RESULT_COMMAND_OUTPUT_LIMIT);
      return text;
    };
    const result = spawnAndLogOutput(['sh', '-c', command], {
      ...spawnOptions,
      quiet: !showOutput,
      detached: true,
      captureStdout: false,
      captureStderr: false,
      formatStdout: collect,
      formatStderr: collect,
      onSpawn: (pid) => (this.pid = pid),
    });

    let isTooLong = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const killed = Promise.withResolvers<null>();
    const limitTimer = setTimeout(() => {
      isTooLong = true;
      this.kill('SIGTERM');
      killTimer = setTimeout(() => {
        this.kill('SIGKILL');
        // Do not wait for the output: a process that left the group can keep it open.
        killed.resolve(null);
      }, killDelayMs);
    }, timeLimitMs);
    try {
      const ended = await Promise.race([result, killed.promise]);
      return {
        exitCode: isTooLong ? null : ended!.exitCode,
        output: this.output,
        error: isTooLong
          ? `The command did not end in ${timeLimitMs / 1000} seconds, so tim stopped it`
          : null,
      };
    } finally {
      // After the limit, `result` has no reader.
      result.catch(() => {});
      clearTimeout(limitTimer);
      clearTimeout(killTimer);
      if (isTooLong) {
        // The shell is gone, but a child can ignore SIGTERM.
        this.kill('SIGKILL');
      }
    }
  }

  /** Signal the command with its children. */
  kill(signal: NodeJS.Signals): void {
    this.isKilled = true;
    if (this.pid === undefined) return;
    try {
      process.kill(-this.pid, signal);
    } catch {
      // The group is already gone.
    }
  }
}
