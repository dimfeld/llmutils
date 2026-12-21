import type { ChatLaunchSpec } from '$tim/launch/launch_request.js';
import type { ListDirectoriesResult } from '$tim/launch/list_directories.js';
import type {
  CloneRepositoryMessage,
  CloneResultMessage,
  DirectoryInfoMessage,
  DirectoryListMessage,
  InspectDirectoryMessage,
  LaunchResultMessage,
  ListDirectoriesMessage,
} from '$tim/runner/protocol.js';

import type { RunnerHub, RunnerLaunchMessage, RunnerLaunchResponseHandler } from './runner_hub.js';

const DEFAULT_LAUNCH_TIMEOUT_MS = 60_000;
const DEFAULT_DIRECTORY_LIST_TIMEOUT_MS = 5_000;
const DEFAULT_DIRECTORY_INFO_TIMEOUT_MS = 10_000;
const DEFAULT_CLONE_TIMEOUT_MS = 10 * 60_000;
const HOST_REMOVED_ERROR = 'The host was removed or its token was revoked.';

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

/** What a host found at a path. */
export interface RemoteDirectoryInfo {
  /** The resolved path of the directory. */
  path: string;
  exists: boolean;
  /** For a missing directory, the Git fields are about the nearest directory above it that exists. */
  isGitRepository: boolean;
  /** Set only for a Git repository. It can be a parent of `path`. */
  gitRoot?: string;
  /** Set only when the ID comes from the origin remote. */
  repositoryId?: string;
  remoteUrl?: string;
  /** True when the host created the directory for this request. */
  created: boolean;
}

export type RemoteDirectoryInfoResult =
  | { ok: true; info: RemoteDirectoryInfo }
  | { ok: false; error: string };

export type RemoteCloneResult = { ok: true; path: string } | { ok: false; error: string };

type RequestMessage = ListDirectoriesMessage | InspectDirectoryMessage | CloneRepositoryMessage;
type AnswerMessage = DirectoryListMessage | DirectoryInfoMessage | CloneResultMessage;

/** The answer of the host, or the reason why there is none. */
type RequestOutcome<T extends AnswerMessage> =
  | { answered: true; message: T }
  | { answered: false; error: string };

/** A request that is sent only one time. It fails when the connection closes. */
interface PendingRequest {
  hostId: string;
  answerType: AnswerMessage['type'];
  disconnectError: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (outcome: RequestOutcome<AnswerMessage>) => void;
}

interface RequestOptions<T extends AnswerMessage> {
  answerType: T['type'];
  timeoutMs: number;
  timeoutError: string;
  disconnectError: string;
}

export interface RemoteLaunchClientOptions {
  /** How long `requestLaunch()` waits in total, also across reconnects. Default 60 s. */
  launchTimeoutMs?: number;
  /** How long `requestDirectoryList()` waits. Default 5 s. */
  directoryListTimeoutMs?: number;
  /** How long `requestDirectoryInfo()` waits. Default 10 s. */
  directoryInfoTimeoutMs?: number;
  /** How long `requestClone()` waits. Default 10 minutes. */
  cloneTimeoutMs?: number;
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
  private readonly pendingRequests = new Map<string, PendingRequest>();
  private readonly launchTimeoutMs: number;
  private readonly directoryListTimeoutMs: number;
  private readonly directoryInfoTimeoutMs: number;
  private readonly cloneTimeoutMs: number;

  constructor(
    private readonly hub: RunnerHub,
    options: RemoteLaunchClientOptions = {}
  ) {
    this.launchTimeoutMs = options.launchTimeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS;
    this.directoryListTimeoutMs =
      options.directoryListTimeoutMs ?? DEFAULT_DIRECTORY_LIST_TIMEOUT_MS;
    this.directoryInfoTimeoutMs =
      options.directoryInfoTimeoutMs ?? DEFAULT_DIRECTORY_INFO_TIMEOUT_MS;
    this.cloneTimeoutMs = options.cloneTimeoutMs ?? DEFAULT_CLONE_TIMEOUT_MS;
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
  async requestDirectoryList(hostId: string, path: string): Promise<ListDirectoriesResult> {
    const outcome = await this.sendRequest<DirectoryListMessage>(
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
    const outcome = await this.sendRequest<DirectoryInfoMessage>(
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
    const outcome = await this.sendRequest<CloneResultMessage>(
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
      case 'directory_list':
      case 'directory_info':
      case 'clone_result':
        this.handleAnswer(hostId, message);
        return;
    }
  }

  handleHostReady(hostId: string): void {
    // These requests were sent on an older connection, so no answer can arrive. When a new
    // connection replaces an old one, the hub does not call `handleHostDisconnected()`.
    this.failRequests(hostId);
    for (const [requestId, pending] of this.pendingLaunches) {
      if (pending.hostId === hostId) {
        this.sendLaunch(requestId, hostId, pending.spec);
      }
    }
  }

  handleHostDisconnected(hostId: string): void {
    // Launches stay pending and are sent again when the host is ready again.
    this.failRequests(hostId);
  }

  handleHostRemoved(hostId: string): void {
    for (const [requestId, pending] of this.pendingLaunches) {
      if (pending.hostId === hostId) {
        clearTimeout(pending.timer);
        this.pendingLaunches.delete(requestId);
        pending.resolve({ ok: false, error: HOST_REMOVED_ERROR });
      }
    }
    this.failRequests(hostId, HOST_REMOVED_ERROR);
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

  private sendRequest<T extends AnswerMessage>(
    hostId: string,
    request: RequestMessage,
    options: RequestOptions<T>
  ): Promise<RequestOutcome<T>> {
    const { requestId } = request;
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => this.settleRequest(requestId, { answered: false, error: options.timeoutError }),
        options.timeoutMs
      );
      this.pendingRequests.set(requestId, {
        hostId,
        answerType: options.answerType,
        disconnectError: options.disconnectError,
        timer,
        // `handleAnswer()` checks the type of the answer.
        resolve: resolve as PendingRequest['resolve'],
      });
      if (!this.hub.sendToHost(hostId, request)) {
        this.settleRequest(requestId, { answered: false, error: 'The host is not connected.' });
      }
    });
  }

  private handleAnswer(hostId: string, message: AnswerMessage): void {
    const pending = this.pendingRequests.get(message.requestId);
    if (pending?.hostId === hostId && pending.answerType === message.type) {
      this.settleRequest(message.requestId, { answered: true, message });
    }
  }

  private settleRequest(requestId: string, outcome: RequestOutcome<AnswerMessage>): void {
    const pending = this.pendingRequests.get(requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingRequests.delete(requestId);
    pending.resolve(outcome);
  }

  /** Fails the pending requests of a host. The default error is the disconnect error of each. */
  private failRequests(hostId: string, error?: string): void {
    for (const [requestId, pending] of this.pendingRequests) {
      if (pending.hostId === hostId) {
        this.settleRequest(requestId, {
          answered: false,
          error: error ?? pending.disconnectError,
        });
      }
    }
  }
}
