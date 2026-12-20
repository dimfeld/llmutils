import type { Database } from 'bun:sqlite';
import { warn } from '../../logging.js';

/**
 * How long the operation log keeps an applied operation. A caller can send a write again in this
 * time and get the recorded result.
 */
export const OPERATION_LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const DEFAULT_BATCH_SIZE = 500;
const DEFAULT_MAX_BATCHES = 20;

export interface PruneOperationLogOptions {
  now?: Date;
  batchSize?: number;
  /** Stop after this many batches, so one call does not block for long. */
  maxBatches?: number;
}

export interface PruneOperationLogResult {
  deleted: number;
  /** False when the call stopped at maxBatches and more rows can be pruned. */
  complete: boolean;
}

/**
 * Deletes the operation log rows that are older than `OPERATION_LOG_RETENTION_MS`. Each batch is
 * its own transaction, so other processes can take the write lock between batches.
 */
export function pruneOperationLog(
  db: Database,
  options: PruneOperationLogOptions = {}
): PruneOperationLogResult {
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - OPERATION_LOG_RETENTION_MS).toISOString();
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const maxBatches = options.maxBatches ?? DEFAULT_MAX_BATCHES;
  // idx_sync_operation_applied_at gives the old rows without a table scan.
  const deleteBatch = db.prepare(`
    DELETE FROM sync_operation
    WHERE rowid IN (
      SELECT rowid FROM sync_operation WHERE applied_at < ? ORDER BY applied_at LIMIT ?
    )
  `);

  let deleted = 0;
  for (let batch = 0; batch < maxBatches; batch++) {
    const count = deleteBatch.run(cutoff, batchSize).changes;
    deleted += count;
    if (count < batchSize) {
      return { deleted, complete: true };
    }
  }
  return { deleted, complete: false };
}

export interface OperationLogPrunerOptions {
  db: Database;
  intervalMs?: number;
  prune?: PruneOperationLogOptions;
  /** Delay before the next run when a run stopped at its batch limit. */
  followUpDelayMs?: number;
}

export interface OperationLogPruner {
  stop(): void;
}

/**
 * Prunes the operation log now, and then each hour. When a run stops at its batch limit, a
 * follow-up run continues after a short delay.
 */
export function startOperationLogPruner(options: OperationLogPrunerOptions): OperationLogPruner {
  let stopped = false;
  let followUp: ReturnType<typeof setTimeout> | null = null;

  function run(): void {
    try {
      const result = pruneOperationLog(options.db, options.prune);
      if (!result.complete && !followUp && !stopped) {
        // More old rows are left. Continue soon, but give other work the event loop first.
        followUp = setTimeout(() => {
          followUp = null;
          run();
        }, options.followUpDelayMs ?? 1000);
        followUp.unref?.();
      }
    } catch (error) {
      warn(
        `Operation log pruning failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  run();
  const interval = setInterval(run, options.intervalMs ?? 60 * 60 * 1000);

  return {
    stop(): void {
      stopped = true;
      clearInterval(interval);
      if (followUp) {
        clearTimeout(followUp);
        followUp = null;
      }
    },
  };
}
