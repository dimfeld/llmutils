import type { Database } from 'bun:sqlite';

import { executeLaunch, type ExecuteLaunchOptions } from '../launch/launch_request.js';
import { listDirectories } from '../launch/list_directories.js';
import type { SpawnDetachedTimProcess } from '../launch/spawn_process.js';
import type {
  DirectoryListMessage,
  LaunchRequestMessage,
  LaunchResultMessage,
  ListDirectoriesMessage,
  RunnerToServerMessage,
} from './protocol.js';

/** A request ID that finished within this time returns its earlier result. */
export const LAUNCH_DEDUP_WINDOW_MS = 10 * 60 * 1000;

export interface RunnerLaunchHandlerOptions {
  db: Database;
  /** Sends a message to the server. Returns false when the connection is not ready. */
  send: (message: RunnerToServerMessage) => boolean;
  /** Replaces the real process start, for tests. */
  spawn?: SpawnDetachedTimProcess;
  now?: () => number;
  startScheduledTaskRun?: ExecuteLaunchOptions['startScheduledTaskRun'];
}

interface LaunchEntry {
  promise: Promise<LaunchResultMessage>;
  /** Null while the launch runs. */
  finishedAt: number | null;
}

/**
 * Answers `launch_request` and `list_directories` messages on the runner host.
 *
 * The server sends a launch request again after a reconnect when it got no result. A request ID
 * that is in progress, or that finished in the last 10 minutes, does not start a second process;
 * the handler sends the same result again.
 */
export class RunnerLaunchHandler {
  private readonly launches = new Map<string, LaunchEntry>();

  constructor(private readonly options: RunnerLaunchHandlerOptions) {}

  async handleLaunchRequest(message: LaunchRequestMessage): Promise<void> {
    this.prune();
    let entry = this.launches.get(message.requestId);
    if (!entry) {
      const newEntry: LaunchEntry = {
        promise: this.runLaunch(message).finally(() => {
          newEntry.finishedAt = this.now();
        }),
        finishedAt: null,
      };
      entry = newEntry;
      this.launches.set(message.requestId, entry);
    }
    const result = await entry.promise;
    this.options.send(result);
  }

  async handleListDirectories(message: ListDirectoriesMessage): Promise<void> {
    let reply: DirectoryListMessage;
    try {
      const result = await listDirectories(message.path);
      reply = result.ok
        ? {
            type: 'directory_list',
            requestId: message.requestId,
            ok: true,
            path: result.path,
            entries: result.entries,
          }
        : { type: 'directory_list', requestId: message.requestId, ok: false, error: result.error };
    } catch (err) {
      reply = {
        type: 'directory_list',
        requestId: message.requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    this.options.send(reply);
  }

  private async runLaunch(message: LaunchRequestMessage): Promise<LaunchResultMessage> {
    const base = { type: 'launch_result' as const, requestId: message.requestId };
    try {
      const result = await executeLaunch(message.launch, this.options.db, {
        spawn: this.options.spawn,
        logPrefix: '[runner]',
        startScheduledTaskRun: this.options.startScheduledTaskRun,
      });
      if (result.success) {
        return {
          ...base,
          ok: true,
          cwd: result.cwd,
          ...(result.earlyExit ? { earlyExit: true } : {}),
        };
      }
      return {
        ...base,
        ok: false,
        error: result.error,
        ...(result.cwd ? { cwd: result.cwd } : {}),
      };
    } catch (err) {
      return {
        ...base,
        ok: false,
        error: `The launch failed on the host: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private prune(): void {
    const now = this.now();
    for (const [requestId, entry] of this.launches) {
      if (entry.finishedAt !== null && now - entry.finishedAt > LAUNCH_DEDUP_WINDOW_MS) {
        this.launches.delete(requestId);
      }
    }
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}
