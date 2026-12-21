import * as fs from 'node:fs';
import * as path from 'node:path';

import { getTimDataDir } from '../../common/config_paths.js';
import { isProcessAlive } from '../db/workspace_lock.js';
import {
  LaunchError,
  resolveLaunchDirectory,
  type ExecuteLaunchResult,
  type ScheduledTaskRunLaunchSpec,
} from '../launch/launch_request.js';
import { spawnDetachedTimProcess, type SpawnDetachedTimProcess } from '../launch/spawn_process.js';
import { HEARTBEAT_TIMEOUT_MS } from '../run_liveness.js';
import { TIM_PROJECT_REPOSITORY_ID_ENV } from '../session_environment.js';
import {
  scheduledTaskResultMessageSchema,
  type RunnerToServerMessage,
  type ScheduledTaskResultMessage,
} from './protocol.js';
import {
  readFileIfExists,
  RUN_FILES,
  scheduledTaskRunOutcomeSchema,
  writeFileAtomically,
  type ScheduledTaskRunOutcome,
} from './scheduled_task_run_files.js';

const WATCH_INTERVAL_MS = 5_000;
const HEARTBEAT_INTERVAL_MS = 30_000;
const START_TIME_LIMIT_MS = 2 * 60 * 1000;
const RUN_TIME_LIMIT_MS = 2 * 60 * 60 * 1000;

export interface RunnerScheduledTaskRunsOptions {
  /** Sends a message to the server. Returns false when the connection is not ready. */
  send: (message: RunnerToServerMessage) => boolean;
  /** Default: `<tim data dir>/runner/scheduled-task-runs`. */
  stateDir?: string;
  /** These replace the real processes and the clock, for tests. */
  spawn?: SpawnDetachedTimProcess;
  isProcessAlive?: (pid: number) => boolean;
  killProcess?: (pid: number) => void;
  now?: () => number;
  watchIntervalMs?: number;
}

/**
 * The scheduled task runs on this host. The process of a run is detached, so it also continues when
 * the runner stops. All the state is in files, so that a new runner process finds the active runs
 * and the results that the server did not confirm. See `RUN_FILES`.
 */
export class RunnerScheduledTaskRuns {
  private readonly stateDir: string;
  /** Their start can still fail. The launch result then has the error. */
  private readonly startingRunIds = new Set<number>();
  private readonly lastHeartbeats = new Map<number, number>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly options: RunnerScheduledTaskRunsOptions) {
    this.stateDir = options.stateDir ?? path.join(getTimDataDir(), 'runner', 'scheduled-task-runs');
  }

  /** Watch the active runs, also those from before a restart of the runner. */
  startWatching(): void {
    this.timer ??= setInterval(
      () => this.checkRuns(),
      this.options.watchIntervalMs ?? WATCH_INTERVAL_MS
    );
  }

  stopWatching(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Start the process of a run. A run that already started here does not start again: the server
   * sends a launch again when it got no answer, for example after a restart of the runner.
   */
  async start(spec: ScheduledTaskRunLaunchSpec): Promise<ExecuteLaunchResult> {
    let cwd: string;
    try {
      cwd = resolveLaunchDirectory(spec.target.path);
    } catch (err) {
      if (err instanceof LaunchError) return { success: false, error: err.message };
      throw err;
    }
    const { runId } = spec;
    const runDir = this.getRunDir(runId);
    if (fs.existsSync(runDir)) {
      return { success: true, cwd };
    }

    this.startingRunIds.add(runId);
    let isStarted = false;
    try {
      fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
      writeFileAtomically(path.join(runDir, RUN_FILES.startedAt), String(this.now()));
      const specPath = path.join(runDir, RUN_FILES.spec);
      writeFileAtomically(specPath, JSON.stringify(spec));
      const spawn = this.options.spawn ?? spawnDetachedTimProcess;
      const result = await spawn({
        targetLabel: `scheduled task run ${runId}`,
        planId: null,
        args: [
          'scheduled-task',
          'agent-run',
          '--spec-file',
          specPath,
          '--output',
          path.join(runDir, RUN_FILES.output),
        ],
        cwd,
        envOverrides: {
          TIM_HIDE_PLAN_DETAILS: '1',
          [TIM_PROJECT_REPOSITORY_ID_ENV]: spec.repositoryId,
        },
        logPrefix: '[runner]',
      });
      if (!result.success) return { success: false, error: result.error, cwd };
      isStarted = true;
      return { success: true, ...(result.earlyExit ? { earlyExit: true } : {}), cwd };
    } finally {
      // Without this, the watch loop would report a run that never started.
      if (!isStarted) this.removeRun(runId);
      this.startingRunIds.delete(runId);
    }
  }

  /** The server has the result, or does not want it. */
  handleAck(runId: number): void {
    this.removeRun(runId);
  }

  /** Send the results that the server did not confirm. Call this after each `welcome`. */
  resendPending(): void {
    this.forEachRun((runId) => {
      const text = readFileIfExists(path.join(this.getRunDir(runId), RUN_FILES.result));
      if (text !== null) {
        this.options.send(scheduledTaskResultMessageSchema.parse(JSON.parse(text)));
      }
    });
  }

  /** One step of the watch loop. */
  checkRuns(): void {
    this.forEachRun((runId) => {
      if (!this.startingRunIds.has(runId)) this.checkRun(runId);
    });
  }

  private checkRun(runId: number): void {
    const runDir = this.getRunDir(runId);
    if (fs.existsSync(path.join(runDir, RUN_FILES.result))) {
      return;
    }
    const outcome = this.getOutcome(runDir);
    if (outcome) {
      const message: ScheduledTaskResultMessage = {
        type: 'scheduled_task_result',
        runId,
        ...outcome,
      };
      // Store it first, so that it is not lost when the runner stops now.
      writeFileAtomically(path.join(runDir, RUN_FILES.result), JSON.stringify(message));
      this.options.send(message);
      return;
    }
    const last = this.lastHeartbeats.get(runId);
    if (last !== undefined && this.now() - last < HEARTBEAT_INTERVAL_MS) {
      return;
    }
    const process = this.readProcess(runDir);
    if (process && !process.isRecent) {
      // The ID can belong to a different process now. The server ends a run without heartbeats.
      return;
    }
    if (this.options.send({ type: 'scheduled_task_heartbeat', runId })) {
      this.lastHeartbeats.set(runId, this.now());
    }
  }

  /** How the run ended, or null while it is active. */
  private getOutcome(runDir: string): ScheduledTaskRunOutcome | null {
    const outcome = this.readOutcome(runDir);
    if (outcome) return outcome;

    // Without a valid start time, the run counts as too old.
    const age =
      this.now() - (Number(readFileIfExists(path.join(runDir, RUN_FILES.startedAt))) || 0);
    const process = this.readProcess(runDir);
    if (process && !this.isAlive(process.pid)) {
      // The process can write the file and stop after the first check.
      return (
        this.readOutcome(runDir) ?? {
          ok: false,
          error: 'The run process exited without a result',
        }
      );
    }
    if (age > RUN_TIME_LIMIT_MS) {
      if (process?.isRecent) {
        (this.options.killProcess ?? terminateProcessGroup)(process.pid);
      }
      return { ok: false, error: 'The run took too long and was stopped' };
    }
    if (!process && age > START_TIME_LIMIT_MS) {
      return { ok: false, error: 'The run process did not start' };
    }
    return null;
  }

  private readOutcome(runDir: string): ScheduledTaskRunOutcome | null {
    const text = readFileIfExists(path.join(runDir, RUN_FILES.output));
    if (text === null) return null;
    try {
      return scheduledTaskRunOutcomeSchema.parse(JSON.parse(text));
    } catch (err) {
      return { ok: false, error: `The output of the run is not valid: ${(err as Error).message}` };
    }
  }

  /** Null until the process of the run writes its ID. */
  private readProcess(runDir: string): { pid: number; isRecent: boolean } | null {
    const pidPath = path.join(runDir, RUN_FILES.pid);
    const pid = Number(readFileIfExists(pidPath));
    if (!Number.isInteger(pid) || pid <= 0) return null;
    // The process updates this time every 30 seconds.
    return { pid, isRecent: this.now() - fs.statSync(pidPath).mtimeMs <= HEARTBEAT_TIMEOUT_MS };
  }

  /** A problem with one run must not stop the others. */
  private forEachRun(action: (runId: number) => void): void {
    let names: string[];
    try {
      names = fs.readdirSync(this.stateDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[runner] Could not list the scheduled task runs', err);
      }
      return;
    }
    for (const name of names) {
      if (!/^[1-9]\d*$/.test(name)) continue;
      try {
        action(Number(name));
      } catch (err) {
        console.warn(`[runner] Could not check the scheduled task run ${name}`, err);
      }
    }
  }

  private removeRun(runId: number): void {
    fs.rmSync(this.getRunDir(runId), { recursive: true, force: true });
    this.lastHeartbeats.delete(runId);
  }

  private getRunDir(runId: number): string {
    return path.join(this.stateDir, String(runId));
  }

  private isAlive(pid: number): boolean {
    return (this.options.isProcessAlive ?? isProcessAlive)(pid);
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}

/**
 * Stop the process of a run with its agent. The daemon launcher starts the process as the leader of
 * its own group, and the agent is in this group.
 */
function terminateProcessGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    // The group is already gone.
  }
}
