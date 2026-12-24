import {
  actionConfigSchema,
  type ActionConfig,
  type ActionConfigTarget,
} from '$tim/launch/action_config.js';
import type { LaunchSpec } from '$tim/launch/launch_request.js';
import type { ListDirectoriesResult } from '$tim/launch/list_directories.js';
import type { HostDirectoryInfo } from '$tim/projects/host_directory.js';
import {
  ACTION_CONFIG_CAPABILITY,
  LAUNCH_ACTIONS_CAPABILITY,
  LAUNCH_STATUS_CAPABILITY,
  type ActionConfigMessage,
  type CloneResultMessage,
  type DirectoryInfoMessage,
  type DirectoryListMessage,
  type LaunchResultMessage,
  type LaunchStatus,
  type LaunchStatusMessage,
} from '$tim/runner/protocol.js';

import { HOST_REMOVED_ERROR, HostRequests } from './host_requests.js';
import type { RunnerHub, RunnerLaunchMessage, RunnerLaunchResponseHandler } from './runner_hub.js';

const DEFAULT_LAUNCH_TIMEOUT_MS = 60_000;
const DEFAULT_DIRECTORY_LIST_TIMEOUT_MS = 5_000;
const DEFAULT_DIRECTORY_INFO_TIMEOUT_MS = 10_000;
const DEFAULT_CLONE_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_ACTION_CONFIG_TIMEOUT_MS = 10_000;
const LAUNCH_STATUS_TIMEOUT_MS = 10_000;
/** How long a config answer of a host is used again. */
const ACTION_CONFIG_CACHE_MS = 30_000;

export const LAUNCH_TIMEOUT_ERROR =
  'The host did not answer the launch request. The chat may have started on the host.';

/** What a launch starts, for the texts that the user sees. */
function describeLaunch(spec: LaunchSpec): 'chat' | 'run' | 'command' | 'shell' {
  switch (spec.kind) {
    case 'chat':
      return 'chat';
    case 'scheduled-task-run':
      return 'run';
    case 'plan-action':
    case 'pr-action':
      if (spec.action.type === 'chat') return 'chat';
      return spec.action.type === 'shell' ? 'shell' : 'command';
    default: {
      const unknownSpec: never = spec;
      throw new Error(`Unknown launch spec: ${JSON.stringify(unknownSpec)}`);
    }
  }
}

export function launchTimeoutError(spec: LaunchSpec): string {
  return `The host did not answer the launch request. The ${describeLaunch(spec)} may have started on the host.`;
}

/** The answer of a host to a launch request. */
export type RemoteLaunchResult =
  | { ok: true; earlyExit?: boolean; cwd?: string }
  | {
      ok: false;
      error: string;
      cwd?: string;
      /** The host did not answer in time, so the process may have started. */
      timedOut?: true;
      /** The host was removed before it answered, so the process may have started. */
      hostRemoved?: true;
    };

/** Gets the result of a launch that arrived after `requestLaunch()` gave a timeout. */
export type LateLaunchResultListener = (
  hostId: string,
  requestId: string,
  result: RemoteLaunchResult
) => void;

export interface RequestLaunchOptions {
  onLateResult?: LateLaunchResultListener;
}

interface PendingLaunch {
  hostId: string;
  spec: LaunchSpec;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: RemoteLaunchResult) => void;
}

export type RemoteDirectoryInfoResult =
  | { ok: true; info: HostDirectoryInfo }
  | { ok: false; error: string };

export type RemoteActionConfigResult =
  | { ok: true; config: ActionConfig }
  | { ok: false; error: string };

export type RemoteCloneResult = { ok: true; path: string } | { ok: false; error: string };

/** The runner starts only one process for each ID. */
function getLaunchRequestId(spec: LaunchSpec): string {
  switch (spec.kind) {
    case 'chat':
      return spec.chatId;
    case 'scheduled-task-run':
      return `scheduled-task-run-${spec.runId}`;
    case 'plan-action':
    case 'pr-action':
      return spec.requestId;
    default: {
      const unknownSpec: never = spec;
      throw new Error(`Unknown launch spec: ${JSON.stringify(unknownSpec)}`);
    }
  }
}

function toLaunchResult(spec: LaunchSpec, message: LaunchResultMessage): RemoteLaunchResult {
  const cwd = message.cwd ? { cwd: message.cwd } : {};
  return message.ok
    ? { ok: true, ...(message.earlyExit ? { earlyExit: true } : {}), ...cwd }
    : {
        ok: false,
        error: message.error || `The host could not start the ${describeLaunch(spec)}.`,
        ...cwd,
      };
}

export interface RemoteLaunchClientOptions {
  /** How long `requestLaunch()` waits in total, also across reconnects. Default 60 s. */
  launchTimeoutMs?: number;
  /** How long `requestDirectoryList()` waits. Default 5 s. */
  directoryListTimeoutMs?: number;
  /** How long `requestDirectoryInfo()` waits. Default 10 s. */
  directoryInfoTimeoutMs?: number;
  /** How long `requestActionConfig()` waits. Default 10 s. */
  actionConfigTimeoutMs?: number;
  /** How long `requestClone()` waits. Default 10 minutes. */
  cloneTimeoutMs?: number;
  /**
   * Gets a launch result that no request waits for: a late one, one from before a restart of
   * the server, or a duplicate. The runner sends recent results again after each reconnect.
   */
  onUnclaimedResult?: LateLaunchResultListener;
}

/**
 * Sends launch, directory, and clone requests to runner hosts and waits for their answers.
 *
 * A launch request stays pending when the host disconnects, and is sent again when the host's
 * runner is ready again. The runner deduplicates by request ID, so a resend does not start a
 * second process. The other requests are not sent again: they fail when the host disconnects.
 */
export class RemoteLaunchClient implements RunnerLaunchResponseHandler {
  private readonly pendingLaunches = new Map<string, PendingLaunch>();
  /** Timed out launches whose caller wants a later result. They are never sent again. */
  private readonly lateLaunches = new Map<
    string,
    { hostId: string; spec: LaunchSpec; listener: LateLaunchResultListener }
  >();
  private readonly actionConfigs = new Map<
    string,
    { hostId: string; config: ActionConfig; expiresAt: number }
  >();
  private readonly actionConfigTimeoutMs: number;
  private readonly requests: HostRequests;
  private readonly launchTimeoutMs: number;
  private readonly directoryListTimeoutMs: number;
  private readonly directoryInfoTimeoutMs: number;
  private readonly cloneTimeoutMs: number;
  private readonly onUnclaimedResult: LateLaunchResultListener | undefined;

  constructor(
    private readonly hub: RunnerHub,
    options: RemoteLaunchClientOptions = {}
  ) {
    this.requests = new HostRequests(hub);
    this.launchTimeoutMs = options.launchTimeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS;
    this.directoryListTimeoutMs =
      options.directoryListTimeoutMs ?? DEFAULT_DIRECTORY_LIST_TIMEOUT_MS;
    this.directoryInfoTimeoutMs =
      options.directoryInfoTimeoutMs ?? DEFAULT_DIRECTORY_INFO_TIMEOUT_MS;
    this.cloneTimeoutMs = options.cloneTimeoutMs ?? DEFAULT_CLONE_TIMEOUT_MS;
    this.onUnclaimedResult = options.onUnclaimedResult;
    this.actionConfigTimeoutMs = options.actionConfigTimeoutMs ?? DEFAULT_ACTION_CONFIG_TIMEOUT_MS;
  }

  /**
   * Asks a runner host to start a launch. Always resolves: a failure, a timeout, or a removed host
   * gives `ok: false` with the error text.
   */
  requestLaunch(
    hostId: string,
    spec: LaunchSpec,
    { onLateResult }: RequestLaunchOptions = {}
  ): Promise<RemoteLaunchResult> {
    const requestId = getLaunchRequestId(spec);
    if (this.pendingLaunches.has(requestId)) {
      return Promise.resolve({
        ok: false,
        error: `A launch with the ID ${requestId} is already in progress.`,
      });
    }

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingLaunches.delete(requestId);
        if (onLateResult) {
          this.lateLaunches.set(requestId, { hostId, spec, listener: onLateResult });
        }
        resolve({ ok: false, error: launchTimeoutError(spec), timedOut: true });
      }, this.launchTimeoutMs);
      this.pendingLaunches.set(requestId, { hostId, spec, timer, resolve });
      // When the send fails, the request stays pending until the host is ready again.
      this.sendLaunch(requestId, hostId, spec);
    });
  }

  /**
   * Asks a runner host what it knows about a launch. Null when there is no answer, or when its
   * version cannot answer.
   */
  async requestLaunchStatus(hostId: string, requestId: string): Promise<LaunchStatus | null> {
    if (!this.hub.hasCapability(hostId, LAUNCH_STATUS_CAPABILITY)) return null;
    const outcome = await this.requests.send<LaunchStatusMessage>(
      hostId,
      { type: 'launch_status_request', requestId },
      {
        answerType: 'launch_status',
        timeoutMs: LAUNCH_STATUS_TIMEOUT_MS,
        timeoutError: 'The host did not answer the launch status request.',
        disconnectError: 'The host disconnected.',
      }
    );
    return outcome.answered ? outcome.message.status : null;
  }

  /** Asks a runner host for the subdirectories that match a partial path. */
  async requestDirectoryList(hostId: string, path: string): Promise<ListDirectoriesResult> {
    const outcome = await this.requests.send<DirectoryListMessage>(
      hostId,
      { type: 'list_directories', requestId: crypto.randomUUID(), path },
      {
        answerType: 'directory_list',
        timeoutMs: this.directoryListTimeoutMs,
        timeoutError: 'The host did not answer the directory listing request.',
        disconnectError: 'The host disconnected.',
      }
    );
    if (!outcome.answered) return { ok: false, error: outcome.error };
    const { message } = outcome;
    return message.ok && message.path !== undefined
      ? { ok: true, path: message.path, entries: message.entries ?? [] }
      : { ok: false, error: message.error || 'The host could not list directories.' };
  }

  /** Asks a runner host about a directory. With `create`, the host creates a missing directory. */
  async requestDirectoryInfo(
    hostId: string,
    request: { path: string; create?: boolean }
  ): Promise<RemoteDirectoryInfoResult> {
    const outcome = await this.requests.send<DirectoryInfoMessage>(
      hostId,
      {
        type: 'inspect_directory',
        requestId: crypto.randomUUID(),
        path: request.path,
        ...(request.create ? { create: true } : {}),
      },
      {
        answerType: 'directory_info',
        timeoutMs: this.directoryInfoTimeoutMs,
        timeoutError: 'The host did not answer the directory check request.',
        disconnectError: 'The host disconnected during the directory check.',
      }
    );
    if (!outcome.answered) return { ok: false, error: outcome.error };
    const { message } = outcome;
    if (!message.ok || message.path === undefined) {
      return { ok: false, error: message.error || 'The host could not check the directory.' };
    }
    return {
      ok: true,
      info: {
        path: message.path,
        exists: message.exists ?? false,
        isGitRepository: message.isGitRepository ?? false,
        gitRoot: message.gitRoot,
        repositoryId: message.repositoryId,
        remoteUrl: message.remoteUrl,
        created: message.created ?? false,
      },
    };
  }

  /** Asks a runner host to clone a repository. Without `targetPath`, the host chooses the target. */
  async requestClone(
    hostId: string,
    request: { url: string; targetPath?: string }
  ): Promise<RemoteCloneResult> {
    const outcome = await this.requests.send<CloneResultMessage>(
      hostId,
      {
        type: 'clone_repository',
        requestId: crypto.randomUUID(),
        url: request.url,
        ...(request.targetPath ? { targetPath: request.targetPath } : {}),
      },
      {
        answerType: 'clone_result',
        timeoutMs: this.cloneTimeoutMs,
        timeoutError:
          'The host did not finish the clone in time. The clone may still run on the host.',
        disconnectError: 'The host disconnected during the clone.',
      }
    );
    if (!outcome.answered) return { ok: false, error: outcome.error };
    const { message } = outcome;
    return message.ok && message.path !== undefined
      ? { ok: true, path: message.path }
      : { ok: false, error: message.error || 'The host could not clone the repository.' };
  }

  handleLaunchMessage(hostId: string, message: RunnerLaunchMessage): void {
    switch (message.type) {
      case 'launch_result':
        this.handleLaunchResult(hostId, message);
        return;
      case 'launch_status':
      case 'directory_list':
      case 'directory_info':
      case 'clone_result':
      case 'action_config':
        this.requests.handleAnswer(hostId, message);
        return;
    }
  }

  /**
   * Asks a runner host for the action settings of a project directory. An answer is kept for a
   * short time, until the host connects again.
   */
  async requestActionConfig(
    hostId: string,
    request: ActionConfigTarget
  ): Promise<RemoteActionConfigResult> {
    const key = JSON.stringify([hostId, request.repositoryId, request.target.path]);
    const cached = this.actionConfigs.get(key);
    if (cached && Date.now() < cached.expiresAt) return { ok: true, config: cached.config };
    if (this.hub.lacksCapability(hostId, ACTION_CONFIG_CAPABILITY)) {
      return {
        ok: false,
        error: `Update tim on host ${this.hub.getHostName(hostId)}. Its version cannot give its action settings.`,
      };
    }

    const outcome = await this.requests.send<ActionConfigMessage>(
      hostId,
      { type: 'get_action_config', requestId: crypto.randomUUID(), ...request },
      {
        answerType: 'action_config',
        timeoutMs: this.actionConfigTimeoutMs,
        timeoutError: 'The host did not answer the request for its settings.',
        disconnectError: 'The host disconnected.',
      }
    );
    if (!outcome.answered) return { ok: false, error: outcome.error };
    const { message } = outcome;
    if (!message.ok) {
      return { ok: false, error: message.error || 'The host could not read its settings.' };
    }
    const parsed = actionConfigSchema.safeParse(message.config);
    if (!parsed.success) {
      return { ok: false, error: 'The host sent settings that this server cannot read.' };
    }
    this.actionConfigs.set(key, {
      hostId,
      config: parsed.data,
      expiresAt: Date.now() + ACTION_CONFIG_CACHE_MS,
    });
    return { ok: true, config: parsed.data };
  }

  /** The config of an earlier answer that is still current, without a request. */
  getCachedActionConfig(hostId: string, request: ActionConfigTarget): ActionConfig | null {
    const cached = this.actionConfigs.get(
      JSON.stringify([hostId, request.repositoryId, request.target.path])
    );
    return cached && Date.now() < cached.expiresAt ? cached.config : null;
  }

  private forgetActionConfigs(hostId: string): void {
    for (const [key, cached] of this.actionConfigs) {
      if (cached.hostId === hostId) this.actionConfigs.delete(key);
    }
  }

  handleHostReady(hostId: string): void {
    this.forgetActionConfigs(hostId);
    // These requests were sent on an older connection, so no answer can arrive. When a new
    // connection replaces an old one, the hub does not call `handleHostDisconnected()`.
    this.requests.failAll(hostId);
    for (const [requestId, pending] of this.pendingLaunches) {
      if (pending.hostId === hostId) {
        this.sendLaunch(requestId, hostId, pending.spec);
      }
    }
  }

  handleHostDisconnected(hostId: string): void {
    this.forgetActionConfigs(hostId);
    // Launches stay pending and are sent again when the host is ready again.
    this.requests.failAll(hostId);
  }

  handleHostRemoved(hostId: string): void {
    this.forgetActionConfigs(hostId);
    for (const [requestId, pending] of this.pendingLaunches) {
      if (pending.hostId === hostId) {
        clearTimeout(pending.timer);
        this.pendingLaunches.delete(requestId);
        pending.resolve({ ok: false, error: HOST_REMOVED_ERROR, hostRemoved: true });
      }
    }
    for (const [requestId, late] of this.lateLaunches) {
      if (late.hostId === hostId) this.lateLaunches.delete(requestId);
    }
    this.requests.failAll(hostId, HOST_REMOVED_ERROR);
  }

  private sendLaunch(requestId: string, hostId: string, spec: LaunchSpec): void {
    // An older runner refuses these specs with a text about an invalid request.
    if (
      (spec.kind === 'plan-action' || spec.kind === 'pr-action') &&
      this.hub.lacksCapability(hostId, LAUNCH_ACTIONS_CAPABILITY)
    ) {
      this.settleLaunch(requestId, {
        ok: false,
        error: `Update tim on host ${this.hub.getHostName(hostId)}. Its version cannot start this action.`,
      });
      return;
    }
    this.hub.sendToHost(hostId, { type: 'launch_request', requestId, launch: spec });
  }

  private settleLaunch(requestId: string, result: RemoteLaunchResult): void {
    const pending = this.pendingLaunches.get(requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingLaunches.delete(requestId);
    pending.resolve(result);
  }

  private handleLaunchResult(hostId: string, message: LaunchResultMessage): void {
    const { requestId } = message;
    const pending = this.pendingLaunches.get(requestId);
    if (pending) {
      if (pending.hostId === hostId) {
        this.settleLaunch(requestId, toLaunchResult(pending.spec, message));
      }
      return;
    }
    const late = this.lateLaunches.get(requestId);
    if (late?.hostId === hostId) {
      this.lateLaunches.delete(requestId);
      late.listener(hostId, requestId, toLaunchResult(late.spec, message));
      return;
    }
    this.onUnclaimedResult?.(
      hostId,
      requestId,
      message.ok
        ? { ok: true, ...(message.earlyExit ? { earlyExit: true } : {}) }
        : { ok: false, error: message.error || 'The host could not start the launch.' }
    );
  }
}
