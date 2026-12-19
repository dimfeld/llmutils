import type { Database } from 'bun:sqlite';

import {
  deleteOldScheduledTaskRuns,
  failScheduledTaskRun,
  getLatestScheduledTaskRunId,
  getScheduledTask,
  finishScheduledTaskResultCommand,
  getResultCommandState,
  getScheduledTaskRun,
  listDueScheduledTasks,
  listRunningScheduledTaskResultCommands,
  listRunningScheduledTaskRuns,
  listScheduledTaskRunsAfter,
  returnStuckScheduledTaskProposals,
  startScheduledTaskResultCommand,
  startScheduledTaskRun,
  type ScheduledTaskRow,
  type ScheduledTaskRunRow,
  type StartScheduledTaskRunInput,
} from '$tim/db/scheduled_task.js';
import { getPrimaryWorkspacePath } from '$tim/db/workspace.js';
import { isProcessAlive } from '$tim/db/workspace_lock.js';
import {
  RESULT_COMMAND_KILL_DELAY_MS,
  RESULT_COMMAND_LOST_ERROR,
  RESULT_COMMAND_TIME_LIMIT_MS,
  runResultCommandManually,
} from '$tim/scheduled_tasks/result_command.js';
import {
  buildCommandErrorNotice,
  buildErrorNotice,
  interruptRunWithNotice,
} from '$tim/scheduled_tasks/run_notice.js';
import { getNextRunAt } from '$tim/scheduled_tasks/schedule.js';

import {
  interruptDeadRuns,
  PeriodicRunner,
  stopRunProcess,
  type PeriodicRunnerOptions,
} from './periodic_runner.js';
import { spawnScheduledTaskRunProcess, type SpawnTargetProcessResult } from './plan_actions.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_RUN_DURATION_MS = 2 * 60 * 60 * 1000;
const MAX_APPLY_DURATION_MS = 5 * 60 * 1000;
/** After this time, the process that ran the result command is gone, also when its ID is in use. */
const MAX_COMMAND_DURATION_MS =
  RESULT_COMMAND_TIME_LIMIT_MS + RESULT_COMMAND_KILL_DELAY_MS + 60_000;
const RUN_RETENTION_MS = 90 * DAY_MS;

export type ScheduledTaskSpawn = (
  ids: { scheduledTaskId: number; runId: number },
  cwd: string
) => Promise<SpawnTargetProcessResult>;

export type StartScheduledTaskResult =
  | { status: 'started'; runId: number }
  /** A run of this or of a different scheduled task is active in the project. */
  | { status: 'run_active'; runId: number }
  | { status: 'no_primary_workspace' };

/**
 * Create a run and start its process in the primary workspace, where the process gets an auto
 * workspace for the agent. When the process cannot start, the run fails and the error is thrown.
 */
async function startRun(
  db: Database,
  scheduledTask: ScheduledTaskRow,
  input: Omit<StartScheduledTaskRunInput, 'scheduledTaskId'>,
  spawn: ScheduledTaskSpawn
): Promise<StartScheduledTaskResult> {
  const cwd = getPrimaryWorkspacePath(db, scheduledTask.project_id);
  if (!cwd) {
    return { status: 'no_primary_workspace' };
  }
  const started = startScheduledTaskRun(db, { ...input, scheduledTaskId: scheduledTask.id });
  if (started.status === 'run_active') {
    return { status: 'run_active', runId: started.activeRun.id };
  }

  const { run } = started;
  let result: SpawnTargetProcessResult;
  try {
    result = await spawn({ scheduledTaskId: scheduledTask.id, runId: run.id }, cwd);
  } catch (err) {
    result = { success: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (!result.success) {
    // This changes nothing when the process recorded its own error before it stopped.
    failRun(db, run, result.error);
    throw new Error(result.error);
  }
  return { status: 'started', runId: run.id };
}

function failRun(db: Database, run: ScheduledTaskRunRow, error: string): void {
  failScheduledTaskRun(db, run.id, { error, inboxItem: buildErrorNotice(db, run, error) });
}

/**
 * Start a scheduled task for the user, also when it is disabled. The next time does not change.
 * Throws when the scheduled task does not exist or its process cannot start.
 */
export async function startScheduledTaskManually(
  db: Database,
  scheduledTaskId: number,
  spawn: ScheduledTaskSpawn = spawnScheduledTaskRunProcess
): Promise<StartScheduledTaskResult> {
  const scheduledTask = getScheduledTask(db, scheduledTaskId);
  if (!scheduledTask) {
    throw new Error(`Scheduled task ${scheduledTaskId} not found`);
  }
  return startRun(db, scheduledTask, { reason: 'manual' }, spawn);
}

/**
 * Start the result command of a completed run for the user, also when it ran before. The command
 * runs in this process. Returns null when it cannot start now, because it is running or because the
 * run has no result or no command. `ended` resolves after its result is stored.
 */
export function startResultCommandManually(
  db: Database,
  runId: number
): { ended: Promise<void> } | null {
  const run = startScheduledTaskResultCommand(db, runId, process.pid);
  return run && { ended: runResultCommandManually(db, run) };
}

export interface ScheduledTaskRunnerOptions extends PeriodicRunnerOptions {
  spawn?: ScheduledTaskSpawn;
  isProcessAlive?: (pid: number) => boolean;
  killProcess?: (pid: number) => void;
  /** Called with the projects whose runs ended, or whose proposals are pending again. */
  onInboxChange?: (projectIds: number[]) => void;
}

/**
 * Starts the scheduled tasks that are due, and ends the runs that cannot finish. The state is in the
 * DB. Only the list of runs whose end it must report is in memory.
 */
export class ScheduledTaskRunner extends PeriodicRunner {
  private readonly watchedRunIds = new Set<number>();
  /** The newest run that the runner knows. Null until the first tick. */
  private lastRunId: number | null = null;
  private lastCleanupAt: Date | null = null;

  constructor(
    private readonly db: Database,
    private readonly options: ScheduledTaskRunnerOptions = {}
  ) {
    super('scheduled_tasks', options);
  }

  protected async runTick(): Promise<void> {
    this.watchRuns();
    this.interruptDeadRuns();
    this.endLostCommands();
    this.returnStuckProposals();
    this.deleteOldRuns();
    await this.startDueRuns();
    this.watchRuns();
    this.reportEndedRuns();
  }

  /** Find the runs that other code started, also when they ended before this tick. */
  private watchRuns(): void {
    const runs =
      this.lastRunId === null
        ? listRunningScheduledTaskRuns(this.db)
        : listScheduledTaskRunsAfter(this.db, this.lastRunId);
    for (const run of runs) {
      this.watchedRunIds.add(run.id);
    }
    this.lastRunId = Math.max(this.lastRunId ?? 0, getLatestScheduledTaskRunId(this.db));
  }

  private interruptDeadRuns(): void {
    const now = this.now();
    interruptDeadRuns(listRunningScheduledTaskRuns(this.db), {
      now,
      maxDurationMs: MAX_RUN_DURATION_MS,
      isProcessAlive: this.options.isProcessAlive,
      stopRun: (run) => stopRunProcess(run, now, this.options.killProcess),
      interrupt: (run, reason) => {
        console.warn(`[scheduled_tasks] Run ${run.id} interrupted: ${reason}`);
        interruptRunWithNotice(this.db, run, reason);
      },
    });
  }

  /** A result command cannot store its end when its tim process was killed. */
  private endLostCommands(): void {
    const tooOldBefore = new Date(this.now().getTime() - MAX_COMMAND_DURATION_MS).toISOString();
    const isAlive = this.options.isProcessAlive ?? isProcessAlive;
    const lostRuns = listRunningScheduledTaskResultCommands(this.db).filter(
      (run) => run.command_started_at! < tooOldBefore || !isAlive(run.command_pid!)
    );
    for (const run of lostRuns) {
      const outcome = { exitCode: null, output: '', error: RESULT_COMMAND_LOST_ERROR };
      finishScheduledTaskResultCommand(
        this.db,
        run,
        outcome,
        buildCommandErrorNotice(this.db, run, outcome)
      );
    }
    this.reportInboxChange(lostRuns);
  }

  private returnStuckProposals(): void {
    const proposals = returnStuckScheduledTaskProposals(
      this.db,
      new Date(this.now().getTime() - MAX_APPLY_DURATION_MS),
      'The action did not report its end. It possibly occurred, so check this before you try again.'
    );
    this.reportInboxChange(proposals);
  }

  private deleteOldRuns(): void {
    const now = this.now();
    if (this.lastCleanupAt && now.getTime() - this.lastCleanupAt.getTime() < DAY_MS) {
      return;
    }
    deleteOldScheduledTaskRuns(this.db, new Date(now.getTime() - RUN_RETENTION_MS));
    this.lastCleanupAt = now;
  }

  /**
   * A scheduled task stays due while a different run is active in its project, or while the project
   * has no primary workspace. It then does one late run, whatever the number of missed times.
   */
  private async startDueRuns(): Promise<void> {
    for (const scheduledTask of listDueScheduledTasks(this.db, this.now())) {
      if (this.stopped) {
        return;
      }
      try {
        await this.startDueRun(scheduledTask);
      } catch (err) {
        console.warn(`[scheduled_tasks] Could not run scheduled task ${scheduledTask.id}`, err);
      }
    }
  }

  private async startDueRun(scheduledTask: ScheduledTaskRow): Promise<void> {
    const spawn = this.options.spawn ?? spawnScheduledTaskRunProcess;
    let nextRunAt: Date;
    try {
      nextRunAt = getNextRunAt(scheduledTask, this.now());
    } catch (err) {
      // For example, the time zone does not exist any more. The failed run shows this to the user.
      // Without a next time, it occurs only once.
      const error = `Could not calculate the next time: ${(err as Error).message}`;
      await startRun(this.db, scheduledTask, { reason: 'schedule', nextRunAt: null }, async () => ({
        success: false,
        error,
      }));
      return;
    }
    await startRun(this.db, scheduledTask, { reason: 'schedule', nextRunAt }, spawn);
  }

  private reportEndedRuns(): void {
    const endedRuns: ScheduledTaskRunRow[] = [];
    for (const runId of this.watchedRunIds) {
      const run = getScheduledTaskRun(this.db, runId);
      if (run?.status === 'running') {
        continue;
      }
      // An automatic result command runs after the end of its run, and its failure is also news.
      if (!run || getResultCommandState(run) !== 'running') {
        this.watchedRunIds.delete(runId);
      }
      if (run) {
        endedRuns.push(run);
      }
    }
    this.reportInboxChange(endedRuns);
  }

  private reportInboxChange(rows: ReadonlyArray<{ project_id: number }>): void {
    if (rows.length > 0) {
      this.options.onInboxChange?.([...new Set(rows.map((row) => row.project_id))]);
    }
  }
}
