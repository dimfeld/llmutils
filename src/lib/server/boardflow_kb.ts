import type { Database } from 'bun:sqlite';

import { BoardflowApi } from '$common/boardflow/api.js';
import { getBoardflowCredentials } from '$common/boardflow/credentials.js';
import {
  claimBoardflowKbRun,
  failBoardflowKbRun,
  getActiveBoardflowKbRun,
  skipBoardflowKbRun,
  type BoardflowKbRunRow,
} from '$tim/db/boardflow_kb_run.js';

import { createServerLaunchSkipLogger, type ServerLaunchSkipLogger } from './launch_host.js';
import { spawnBoardflowKbRunProcess, type SpawnTargetProcessResult } from './plan_actions.js';

const TICK_INTERVAL_MS = 15_000;
const INITIAL_DELAY_MS = 20_000;
/** Wait this long after Boardflow could not be read. */
const QUEUE_ERROR_RETRY_MS = 60_000;
/** A run that has no process after this time did not start. */
const START_TIMEOUT_MS = 3 * 60 * 1000;
/**
 * A run whose heartbeat does not change in this many ticks is lost, also when a process with its
 * PID exists (the PID can be reused after a restart). The command writes a heartbeat every 30
 * seconds. Ticks, not clock time, so that a computer that slept does not lose its run.
 */
const MAX_TICKS_WITHOUT_HEARTBEAT = 20;

export interface BoardflowKbRunnerOptions {
  /** The IDs of the pending items of the KB integration queue. */
  listPendingItemIds?: (projectId: number) => Promise<string[]>;
  spawnRun?: (runId: number, cwd: string) => Promise<SpawnTargetProcessResult>;
  isProcessAlive?: (pid: number) => boolean;
  now?: () => Date;
  intervalMs?: number;
  initialDelayMs?: number;
}

async function defaultListPendingItemIds(projectId: number): Promise<string[]> {
  const credentials = await getBoardflowCredentials(projectId);
  if (!credentials) {
    throw new Error('Boardflow is not configured. Set BOARD_URL or run `board setup`.');
  }
  const items = await new BoardflowApi(credentials).listPendingKbIntegrations();
  return items.map((item) => item.id);
}

function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function hasSameItems(previousItemIds: string, itemIds: readonly string[]): boolean {
  const previous = new Set(JSON.parse(previousItemIds) as string[]);
  return previous.size === itemIds.length && itemIds.every((id) => previous.has(id));
}

/**
 * Starts the agent runs for the Boardflow KB integration queue. One run is active at a time, and
 * one run handles all items. Before each run the queue is checked, and after each run it is
 * checked again (see `completeBoardflowKbRun`). The run state is in the DB.
 */
export class BoardflowKbRunner {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private ticking = false;
  private stopped = false;
  private retryQueueAt = 0;
  private readonly serverLaunch: ServerLaunchSkipLogger;
  private lastHeartbeat: { runId: number; heartbeatAt: string | null; ticks: number } | null = null;

  constructor(
    private readonly db: Database,
    private readonly options: BoardflowKbRunnerOptions = {}
  ) {
    this.serverLaunch = createServerLaunchSkipLogger(db, '[boardflow_kb]');
  }

  start(): void {
    this.stopped = false;
    this.schedule(this.options.initialDelayMs ?? INITIAL_DELAY_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private schedule(delayMs: number): void {
    if (this.stopped) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick().finally(() => this.schedule(this.options.intervalMs ?? TICK_INTERVAL_MS));
    }, delayMs);
    this.timer.unref?.();
  }

  async tick(): Promise<void> {
    if (this.ticking) {
      return;
    }
    this.ticking = true;
    try {
      const running = getActiveBoardflowKbRun(this.db, 'running');
      if (running && !this.failLostRun(running)) {
        return;
      }
      const pending = getActiveBoardflowKbRun(this.db, 'pending');
      if (pending && this.now().getTime() >= this.retryQueueAt) {
        await this.startRun(pending);
      }
    } catch (err) {
      console.warn('[boardflow_kb] Tick failed', err);
    } finally {
      this.ticking = false;
    }
  }

  /** Mark a run whose process is gone as failed. Returns false while the run is active. */
  private failLostRun(run: BoardflowKbRunRow): boolean {
    const last = this.lastHeartbeat;
    const ticks =
      last?.runId === run.id && last.heartbeatAt === run.heartbeat_at ? last.ticks + 1 : 0;
    this.lastHeartbeat = { runId: run.id, heartbeatAt: run.heartbeat_at, ticks };

    let reason: string | null = null;
    if (run.pid === null) {
      const startedAt = new Date(run.started_at ?? run.created_at).getTime();
      if (this.now().getTime() - startedAt > START_TIMEOUT_MS) {
        reason = 'The run did not start';
      }
    } else if (!(this.options.isProcessAlive ?? defaultIsProcessAlive)(run.pid)) {
      reason = 'The process of the run exited without finishing';
    } else if (ticks >= MAX_TICKS_WITHOUT_HEARTBEAT) {
      reason = 'The run stopped sending heartbeats';
    }
    if (!reason) {
      return false;
    }
    this.fail(run.id, reason);
    return true;
  }

  private fail(runId: number, reason: string): void {
    if (failBoardflowKbRun(this.db, runId, reason)) {
      console.warn(`[boardflow_kb] Run ${runId} failed: ${reason}`);
    }
  }

  private async startRun(pending: BoardflowKbRunRow): Promise<void> {
    // A skipped project keeps its pending run without a change.
    const cwd = this.serverLaunch.check(pending.project_id);
    if (!cwd) {
      return;
    }

    let itemIds: string[];
    try {
      itemIds = await (this.options.listPendingItemIds ?? defaultListPendingItemIds)(
        pending.project_id
      );
    } catch (err) {
      this.retryQueueAt = this.now().getTime() + QUEUE_ERROR_RETRY_MS;
      console.warn('[boardflow_kb] Could not read the KB integration queue. tim tries again.', err);
      return;
    }

    if (itemIds.length === 0) {
      skipBoardflowKbRun(this.db, pending.id, pending.event_id, 'The queue is empty');
      return;
    }
    if (pending.previous_item_ids && hasSameItems(pending.previous_item_ids, itemIds)) {
      const note = `The previous run handled none of the ${itemIds.length} pending items`;
      if (skipBoardflowKbRun(this.db, pending.id, pending.event_id, note)) {
        console.warn(`[boardflow_kb] ${note}. tim waits for the next webhook event.`);
      }
      return;
    }

    const run = claimBoardflowKbRun(this.db, pending.id, itemIds);
    if (!run) {
      return;
    }
    console.info(`[boardflow_kb] Starting run ${run.id} for ${itemIds.length} pending items`);
    try {
      const result = await (this.options.spawnRun ?? spawnBoardflowKbRunProcess)(run.id, cwd);
      if (!result.success) {
        this.fail(run.id, result.error);
      }
    } catch (err) {
      this.fail(run.id, err instanceof Error ? err.message : String(err));
    }
  }
}
