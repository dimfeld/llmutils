import type { Database } from 'bun:sqlite';

import { loadActionConfig } from '../launch/action_config.js';
import { LaunchError } from '../launch/launch_directory.js';
import { executeLaunch, type ExecuteLaunchOptions } from '../launch/launch_request.js';
import { listDirectories } from '../launch/list_directories.js';
import type { SpawnDetachedTimProcess } from '../launch/spawn_process.js';
import { isLaunchProcessRunning, readLaunchRecord } from './launch_records.js';
import type {
  DirectoryListMessage,
  GetActionConfigMessage,
  LaunchRequestMessage,
  LaunchResultMessage,
  LaunchStatus,
  LaunchStatusRequestMessage,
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
  result: LaunchResultMessage | null;
  /** Null while the launch runs. */
  finishedAt: number | null;
}

/**
 * Answers `launch_request`, `launch_status_request`, and `list_directories` messages on the runner
 * host.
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
        promise: this.runLaunch(message).then((result) => {
          newEntry.result = result;
          newEntry.finishedAt = this.now();
          return result;
        }),
        result: null,
        finishedAt: null,
      };
      entry = newEntry;
      this.launches.set(message.requestId, entry);
    }
    const result = await entry.promise;
    this.options.send(result);
  }

  /** Tells what this host knows about a launch, from the launch record and the recent requests. */
  handleLaunchStatusRequest({ requestId }: LaunchStatusRequestMessage): void {
    this.options.send({ type: 'launch_status', requestId, status: this.launchStatus(requestId) });
  }

  private launchStatus(requestId: string): LaunchStatus {
    const record = readLaunchRecord(requestId);
    if (record && isLaunchProcessRunning(record)) return 'running';
    const entry = this.launches.get(requestId);
    // The record can be missing or without a process while the start runs.
    if (entry && !entry.result) return 'starting';
    return record ? 'ended' : 'not_recorded';
  }

  /**
   * Send the results of the recent launches again on a new connection. A send on the earlier
   * connection does not show that the server got the result. The server ignores a duplicate.
   */
  handleWelcome(): void {
    this.prune();
    for (const { result } of this.launches.values()) {
      if (result) this.options.send(result);
    }
  }

  async handleGetActionConfig(message: GetActionConfigMessage): Promise<void> {
    const base = { type: 'action_config' as const, requestId: message.requestId };
    try {
      const config = await loadActionConfig(this.options.db, message);
      this.options.send({ ...base, ok: true, config });
    } catch (err) {
      // A config error can quote config values, so only a launch error goes to the server.
      if (!(err instanceof LaunchError)) console.warn('[runner] Failed to read the config', err);
      const error =
        err instanceof LaunchError
          ? err.message
          : 'The host could not read the tim configuration. See the runner log.';
      this.options.send({ ...base, ok: false, error });
    }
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
