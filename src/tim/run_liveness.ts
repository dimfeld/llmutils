import { isProcessAlive } from './db/workspace_lock.js';

/** Background runs write a heartbeat every 30 seconds. After this time without one, a run is dead. */
export const HEARTBEAT_TIMEOUT_MS = 3 * 60 * 1000;

/** The row of a run that a separate process does. */
export interface ProcessRun {
  id: number;
  /** Null until the process writes its first heartbeat. */
  pid: number | null;
  started_at: string;
  /** The start time until the process writes its first heartbeat. */
  heartbeat_at: string;
}

/**
 * Say why the process of an active run cannot finish it, or return null when the run is alive. A
 * run whose process never started is alive until the heartbeat timeout passes.
 */
export function getDeadRunReason(
  run: ProcessRun,
  now: Date = new Date(),
  isAlive: (pid: number) => boolean = isProcessAlive
): string | null {
  if (run.heartbeat_at < new Date(now.getTime() - HEARTBEAT_TIMEOUT_MS).toISOString()) {
    return 'The run stopped sending heartbeats';
  }
  if (run.pid !== null && !isAlive(run.pid)) {
    return 'The run process exited without finishing';
  }
  return null;
}
