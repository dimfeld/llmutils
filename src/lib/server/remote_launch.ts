import type { ChatLaunchSpec } from '$tim/launch/launch_request.js';
import type { ListDirectoriesResult } from '$tim/launch/list_directories.js';
import type { DirectoryListMessage, LaunchResultMessage } from '$tim/runner/protocol.js';

import type { RunnerHub, RunnerLaunchMessage, RunnerLaunchResponseHandler } from './runner_hub.js';

const DEFAULT_LAUNCH_TIMEOUT_MS = 60_000;
const DEFAULT_DIRECTORY_LIST_TIMEOUT_MS = 5_000;

export const LAUNCH_TIMEOUT_ERROR =
  'The host did not answer the launch request. The chat may have started on the host.';

/** The answer of a host to a launch request. */
export type RemoteLaunchResult =
  | { ok: true; earlyExit?: boolean; cwd?: string }
  | { ok: false; error: string; cwd?: string };

interface PendingLaunch {
  hostId: string;
  spec: ChatLaunchSpec;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: RemoteLaunchResult) => void;
}

interface PendingDirectoryList {
  hostId: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: ListDirectoriesResult) => void;
}

export interface RemoteLaunchClientOptions {
  /** How long `requestLaunch()` waits in total, also across reconnects. Default 60 s. */
  launchTimeoutMs?: number;
  /** How long `requestDirectoryList()` waits. Default 5 s. */
  directoryListTimeoutMs?: number;
}

/**
 * Sends launch and directory listing requests to runner hosts and waits for their answers.
 *
 * A launch request stays pending when the host disconnects, and is sent again when the host's
 * runner is ready again. The runner deduplicates by request ID, so a resend does not start a
 * second process. A directory listing is not sent again: it fails when the host disconnects.
 */
export class RemoteLaunchClient implements RunnerLaunchResponseHandler {
  private readonly pendingLaunches = new Map<string, PendingLaunch>();
  private readonly pendingDirectoryLists = new Map<string, PendingDirectoryList>();
  private readonly launchTimeoutMs: number;
  private readonly directoryListTimeoutMs: number;

  constructor(
    private readonly hub: RunnerHub,
    options: RemoteLaunchClientOptions = {}
  ) {
    this.launchTimeoutMs = options.launchTimeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS;
    this.directoryListTimeoutMs =
      options.directoryListTimeoutMs ?? DEFAULT_DIRECTORY_LIST_TIMEOUT_MS;
  }

  /**
   * Asks a runner host to start a launch. The request ID is the chat ID. Always resolves: a
   * failure, a timeout, or a removed host gives `ok: false` with the error text.
   */
  requestLaunch(hostId: string, spec: ChatLaunchSpec): Promise<RemoteLaunchResult> {
    const requestId = spec.chatId;
    if (this.pendingLaunches.has(requestId)) {
      return Promise.resolve({
        ok: false,
        error: `A launch with the ID ${requestId} is already in progress.`,
      });
    }

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingLaunches.delete(requestId);
        resolve({ ok: false, error: LAUNCH_TIMEOUT_ERROR });
      }, this.launchTimeoutMs);
      this.pendingLaunches.set(requestId, { hostId, spec, timer, resolve });
      // When the send fails, the request stays pending until the host is ready again.
      this.sendLaunch(requestId, hostId, spec);
    });
  }

  /** Asks a runner host for the subdirectories that match a partial path. */
  requestDirectoryList(hostId: string, path: string): Promise<ListDirectoriesResult> {
    const requestId = crypto.randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingDirectoryLists.delete(requestId);
        resolve({ ok: false, error: 'The host did not answer the directory listing request.' });
      }, this.directoryListTimeoutMs);
      this.pendingDirectoryLists.set(requestId, { hostId, timer, resolve });

      if (!this.hub.sendToHost(hostId, { type: 'list_directories', requestId, path })) {
        clearTimeout(timer);
        this.pendingDirectoryLists.delete(requestId);
        resolve({ ok: false, error: 'The host is not connected.' });
      }
    });
  }

  handleLaunchMessage(hostId: string, message: RunnerLaunchMessage): void {
    if (message.type === 'launch_result') {
      this.handleLaunchResult(hostId, message);
    } else {
      this.handleDirectoryList(hostId, message);
    }
  }

  handleHostReady(hostId: string): void {
    for (const [requestId, pending] of this.pendingLaunches) {
      if (pending.hostId === hostId) {
        this.sendLaunch(requestId, hostId, pending.spec);
      }
    }
  }

  handleHostDisconnected(hostId: string): void {
    // Launches stay pending and are sent again when the host is ready again.
    this.failDirectoryLists(hostId, 'The host disconnected.');
  }

  handleHostRemoved(hostId: string): void {
    for (const [requestId, pending] of this.pendingLaunches) {
      if (pending.hostId === hostId) {
        clearTimeout(pending.timer);
        this.pendingLaunches.delete(requestId);
        pending.resolve({ ok: false, error: 'The host was removed or its token was revoked.' });
      }
    }
    this.failDirectoryLists(hostId, 'The host was removed or its token was revoked.');
  }

  private sendLaunch(requestId: string, hostId: string, spec: ChatLaunchSpec): void {
    this.hub.sendToHost(hostId, { type: 'launch_request', requestId, launch: spec });
  }

  private handleLaunchResult(hostId: string, message: LaunchResultMessage): void {
    const pending = this.pendingLaunches.get(message.requestId);
    if (!pending || pending.hostId !== hostId) {
      return;
    }
    clearTimeout(pending.timer);
    this.pendingLaunches.delete(message.requestId);
    const cwd = message.cwd ? { cwd: message.cwd } : {};
    if (message.ok) {
      pending.resolve({ ok: true, ...(message.earlyExit ? { earlyExit: true } : {}), ...cwd });
    } else {
      pending.resolve({
        ok: false,
        error: message.error || 'The host could not start the chat.',
        ...cwd,
      });
    }
  }

  private handleDirectoryList(hostId: string, message: DirectoryListMessage): void {
    const pending = this.pendingDirectoryLists.get(message.requestId);
    if (!pending || pending.hostId !== hostId) {
      return;
    }
    clearTimeout(pending.timer);
    this.pendingDirectoryLists.delete(message.requestId);
    if (message.ok && message.path !== undefined) {
      pending.resolve({ ok: true, path: message.path, entries: message.entries ?? [] });
    } else {
      pending.resolve({
        ok: false,
        error: message.error || 'The host could not list directories.',
      });
    }
  }

  private failDirectoryLists(hostId: string, error: string): void {
    for (const [requestId, pending] of this.pendingDirectoryLists) {
      if (pending.hostId === hostId) {
        clearTimeout(pending.timer);
        this.pendingDirectoryLists.delete(requestId);
        pending.resolve({ ok: false, error });
      }
    }
  }
}
