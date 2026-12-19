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
  const finish = (
    outcome: ScheduledTaskResultCommandOutcome
  ): ScheduledTaskInboxItemInput | null => {
    const hasFailed = outcome.exitCode !== 0 || outcome.error !== null;
    const notice = hasFailed ? buildCommandErrorNotice(db, run, outcome) : undefined;
    const isStored = finishScheduledTaskResultCommand(db, run, outcome, notice);
    return (isStored && notice) || null;
  };

  const command = new ResultCommandProcess(options);
  // A signal ends the process with `process.exit()`, so the code after the command does not run.
  const handleExit = (): void => {
    command.kill('SIGTERM');
    try {
      finish({ exitCode: null, output: command.output, error: RESULT_COMMAND_LOST_ERROR });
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
    outcome = await command.run(run.result_command!, {
      cwd,
      stdin: buildResultCommandInput(db, run),
      env: {
        TIM_SCHEDULED_TASK_NAME: getRunName(db, run),
        TIM_SCHEDULED_TASK_RUN_ID: String(run.id),
      },
      timEnvironment: buildTimWorkspaceCommandEnvironmentOptionsForPath(
        config ?? (await loadEffectiveConfig(undefined, { cwd })),
        cwd
      ),
    });
  } catch (err) {
    outcome = {
      exitCode: null,
      output: command.output,
      error: `The command could not start: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    process.off('exit', handleExit);
  }
  const notice = await retryOnSqliteBusy(() => finish(outcome), {
    label: `store the result command of run ${run.id}`,
  });
  if (notice) {
    warn(`${notice.title}\n${notice.summary}`);
  }
  return notice ?? undefined;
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
    if (this.pid === undefined) return;
    try {
      process.kill(-this.pid, signal);
    } catch {
      // The group is already gone.
    }
  }
}
