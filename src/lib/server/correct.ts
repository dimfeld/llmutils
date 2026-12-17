import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';

import { CORRECT_REVIEW_TITLE, prepareCorrectReview } from '$tim/correct/review_prompt.js';
import {
  CORRECT_SETTING_KEY,
  parseCorrectSetting,
  type CorrectSetting,
} from '$tim/correct/settings.js';
import {
  finishCorrectRun,
  getActiveCorrectRun,
  getCorrectRun,
  getLastFullCorrectRunStartedAt,
  getLatestCorrectRun,
  listRunningCorrectRuns,
  startCorrectRun,
  type CorrectRunRow,
} from '$tim/db/correct.js';
import { getProjectSetting } from '$tim/db/project_settings.js';
import { getPrimaryWorkspacePath } from '$tim/db/workspace.js';
import { HEARTBEAT_TIMEOUT_MS } from '$tim/run_liveness.js';

import {
  interruptDeadRuns,
  PeriodicRunner,
  terminateProcess,
  type PeriodicRunnerOptions,
} from './periodic_runner.js';
import {
  spawnCorrectRunProcess,
  spawnProjectChatProcess,
  type SpawnTargetProcessResult,
} from './plan_actions.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RANGE_DAYS = 30;
/** A first run labels all findings of 30 days, so it can take much longer than the next ones. */
const MAX_RUN_DURATION_MS = 2 * 60 * 60 * 1000;

export type CorrectSpawn = (runId: number, cwd: string) => Promise<SpawnTargetProcessResult>;

export function getCorrectSetting(db: Database, projectId: number): CorrectSetting {
  return parseCorrectSetting(getProjectSetting(db, projectId, CORRECT_SETTING_KEY));
}

export interface StartCorrectRunForProjectInput {
  reason: 'manual' | 'interval';
  /** Start of the time range of the findings. */
  since: Date;
}

export type StartCorrectRunResult =
  | { status: 'started'; runId: number }
  | { status: 'already_running' };

export function getDefaultSince(now: Date = new Date()): Date {
  return new Date(now.getTime() - DEFAULT_RANGE_DAYS * DAY_MS);
}

/**
 * Create a run and start its `tim correct run` process in the primary workspace of the project.
 * When the process cannot start, the run is marked as failed and the error is thrown.
 */
export async function startCorrectRunForProject(
  db: Database,
  projectId: number,
  { reason, since }: StartCorrectRunForProjectInput,
  spawn: CorrectSpawn = spawnCorrectRunProcess
): Promise<StartCorrectRunResult> {
  if (getActiveCorrectRun(db, projectId)) {
    return { status: 'already_running' };
  }
  const cwd = getPrimaryWorkspacePath(db, projectId);
  if (!cwd) {
    throw new Error('The project does not have a primary workspace');
  }
  const runId = startCorrectRun(db, { projectId, reason, since });
  if (runId === null) {
    return { status: 'already_running' };
  }

  let result: SpawnTargetProcessResult;
  try {
    result = await spawn(runId, cwd);
  } catch (err) {
    result = { success: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (!result.success) {
    // This changes nothing when the process recorded its own error before it stopped.
    finishCorrectRun(db, runId, 'failed', { error: result.error });
    throw new Error(result.error);
  }
  return { status: 'started', runId };
}

export type StartCorrectReviewResult =
  | { status: 'started'; chatId: string }
  | { status: 'nothing_to_review'; message: string };

/** Start a trunk chat that goes through the latest report with the user. */
export async function startCorrectReviewChat(
  db: Database,
  projectId: number,
  selection: { executor: string; model?: string },
  startChat: typeof spawnProjectChatProcess = spawnProjectChatProcess
): Promise<StartCorrectReviewResult> {
  const cwd = getPrimaryWorkspacePath(db, projectId);
  if (!cwd) {
    throw new Error('The project does not have a primary workspace');
  }
  const review = await prepareCorrectReview(db, projectId);
  if ('problem' in review) {
    return { status: 'nothing_to_review', message: review.problem };
  }
  const chatId = randomUUID();
  const result = await startChat({
    ...selection,
    chatId,
    cwd,
    prompt: review.prompt,
    title: CORRECT_REVIEW_TITLE,
  });
  if (!result.success) {
    throw new Error(result.error);
  }
  return { status: 'started', chatId };
}

export interface CorrectRunnerOptions extends PeriodicRunnerOptions {
  spawn?: CorrectSpawn;
  isProcessAlive?: (pid: number) => boolean;
  killProcess?: (pid: number) => void;
  /** Called once for each run that ended, whatever its status and its reason. */
  onRunEnded?: (run: CorrectRunRow) => void;
}

/**
 * Ends runs whose process died, and starts the runs of projects that have an interval. The run
 * rows are in the DB. Only the list of runs to report to `onRunEnded` is in memory.
 */
export class CorrectRunner extends PeriodicRunner {
  private readonly watchedRunIds = new Set<number>();

  constructor(
    private readonly db: Database,
    private readonly options: CorrectRunnerOptions = {}
  ) {
    super('correct', options);
  }

  protected async runTick(): Promise<void> {
    this.reconcileRuns();
    await this.startDueRuns();
  }

  reconcileRuns(): void {
    const now = this.now();
    const runs = listRunningCorrectRuns(this.db);
    for (const run of runs) {
      this.watchedRunIds.add(run.id);
    }
    const kill = this.options.killProcess ?? terminateProcess;
    const staleBefore = new Date(now.getTime() - HEARTBEAT_TIMEOUT_MS).toISOString();
    interruptDeadRuns(runs, {
      now,
      maxDurationMs: MAX_RUN_DURATION_MS,
      isProcessAlive: this.options.isProcessAlive,
      stopRun: (run) => {
        // Without a recent heartbeat, the ID can belong to a different process now.
        if (run.pid !== null && run.heartbeat_at >= staleBefore) {
          kill(run.pid);
        }
      },
      interrupt: (run, reason) => {
        console.warn(`[correct] Run ${run.id} interrupted: ${reason}`);
        finishCorrectRun(this.db, run.id, 'interrupted', { error: reason });
      },
    });
    this.reportEndedRuns();
  }

  private reportEndedRuns(): void {
    for (const runId of this.watchedRunIds) {
      const run = getCorrectRun(this.db, runId);
      if (run?.status === 'running') {
        continue;
      }
      this.watchedRunIds.delete(runId);
      if (run) {
        this.options.onRunEnded?.(run);
      }
    }
  }

  /** Start a run for each project whose interval has passed since its last run. */
  async startDueRuns(): Promise<void> {
    const rows = this.db
      .prepare('SELECT project_id FROM project_setting WHERE setting = ?')
      .all(CORRECT_SETTING_KEY) as Array<{ project_id: number }>;
    for (const { project_id: projectId } of rows) {
      if (this.stopped) {
        return;
      }
      if (!this.isRunDue(projectId)) {
        continue;
      }
      try {
        const result = await startCorrectRunForProject(
          this.db,
          projectId,
          { reason: 'interval', since: this.getScheduledSince(projectId) },
          this.options.spawn
        );
        if (result.status === 'started') {
          this.watchedRunIds.add(result.runId);
        }
      } catch (err) {
        console.warn(`[correct] Could not start a run for project ${projectId}`, err);
      }
    }
  }

  private isRunDue(projectId: number): boolean {
    const { refreshIntervalDays } = getCorrectSetting(this.db, projectId);
    // The setting syncs to all nodes. A node without a checkout of the project does not run it.
    if (!refreshIntervalDays || !getPrimaryWorkspacePath(this.db, projectId)) {
      return false;
    }
    const latest = getLatestCorrectRun(this.db, projectId);
    return (
      !latest ||
      Date.parse(latest.started_at) + refreshIntervalDays * DAY_MS <= this.now().getTime()
    );
  }

  /**
   * At least 30 days. When the last full run is older, the range starts at that run, so that a long
   * interval or a time with failed runs does not leave a gap.
   */
  private getScheduledSince(projectId: number): Date {
    const since = getDefaultSince(this.now());
    const lastStartedAt = getLastFullCorrectRunStartedAt(this.db, projectId, DEFAULT_RANGE_DAYS);
    const lastStart = lastStartedAt === null ? since : new Date(lastStartedAt);
    return lastStart < since ? lastStart : since;
  }
}
