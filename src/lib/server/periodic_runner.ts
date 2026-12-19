import { getDeadRunReason, HEARTBEAT_TIMEOUT_MS, type ProcessRun } from '$tim/run_liveness.js';

const TICK_INTERVAL_MS = 60_000;
const INITIAL_DELAY_MS = 30_000;

export interface PeriodicRunnerOptions {
  now?: () => Date;
  intervalMs?: number;
  initialDelayMs?: number;
}

/** Calls `runTick()` every minute. A tick does not start while the one before it is active. */
export abstract class PeriodicRunner {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  protected stopped = false;

  constructor(
    private readonly name: string,
    private readonly timing: PeriodicRunnerOptions
  ) {}

  protected abstract runTick(): Promise<void>;

  start(): void {
    this.stopped = false;
    this.schedule(this.timing.initialDelayMs ?? INITIAL_DELAY_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  protected now(): Date {
    return this.timing.now?.() ?? new Date();
  }

  private schedule(delayMs: number): void {
    if (this.stopped) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick().finally(() => this.schedule(this.timing.intervalMs ?? TICK_INTERVAL_MS));
    }, delayMs);
    this.timer.unref?.();
  }

  async tick(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      await this.runTick();
    } catch (err) {
      console.warn(`[${this.name}] Tick failed`, err);
    } finally {
      this.running = false;
    }
  }
}

export interface InterruptDeadRunsOptions<T extends ProcessRun> {
  now: Date;
  /** A run that takes longer than this is stopped. */
  maxDurationMs: number;
  isProcessAlive?: (pid: number) => boolean;
  /** Stop the process of a run that took too long. */
  stopRun: (run: T) => void;
  /** Record the end of the run. */
  interrupt: (run: T, reason: string) => void;
}

/** End the active runs that took too long or whose process is dead. */
export function interruptDeadRuns<T extends ProcessRun>(
  runs: readonly T[],
  options: InterruptDeadRunsOptions<T>
): void {
  const tooOldBefore = new Date(options.now.getTime() - options.maxDurationMs).toISOString();
  for (const run of runs) {
    let reason: string | null;
    if (run.started_at < tooOldBefore) {
      options.stopRun(run);
      reason = 'The run took too long and was stopped';
    } else {
      reason = getDeadRunReason(run, options.now, options.isProcessAlive);
    }
    if (reason) {
      options.interrupt(run, reason);
    }
  }
}

/** Stop the process of a run that took too long. */
export function stopRunProcess(
  run: ProcessRun,
  now: Date,
  kill: (pid: number) => void = terminateProcess
): void {
  // Without a recent heartbeat, the ID can belong to a different process now.
  const staleBefore = new Date(now.getTime() - HEARTBEAT_TIMEOUT_MS).toISOString();
  if (run.pid !== null && run.heartbeat_at >= staleBefore) {
    kill(run.pid);
  }
}

export function terminateProcess(pid: number): void {
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // The process is already gone.
  }
}
