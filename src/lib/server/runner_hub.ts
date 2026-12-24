import type { Database } from 'bun:sqlite';

import { hashToken } from '../../common/token_hash.js';
import { getVersionString } from '$tim/build_info.js';
import {
  deleteHost,
  ensureServerHost,
  findHostByTokenHash,
  getHost,
  listEphemeralHostsToRemove,
  ManagedHostError,
  recordHostConnected,
  recordHostError,
  recordHostReport,
  recordHostSeen,
  type EnsureServerHostInput,
} from '$tim/db/host.js';
import { addLocationsFromReport } from '$tim/db/project_host_location.js';
import {
  encodeRunnerMessage,
  parseRunnerToServerMessage,
  RUNNER_CLOSE_CODES,
  RUNNER_PROTOCOL_VERSION,
  type CloneResultMessage,
  type DirectoryInfoMessage,
  type DirectoryListMessage,
  type HelloMessage,
  type ImageResponseMessage,
  type LaunchResultMessage,
  type LaunchStatusMessage,
  type RunnerErrorCode,
  type ScheduledTaskHeartbeatMessage,
  type ScheduledTaskResultCommandDoneMessage,
  type ScheduledTaskResultMessage,
  type ServerToRunnerMessage,
  type SessionClosedMessage,
  type SessionFrameMessage,
  type SessionOpenMessage,
  type SessionSyncMessage,
  type ActionConfigMessage,
  type LaunchDeliveryReportMessage,
} from '$tim/runner/protocol.js';

export const DEFAULT_RUNNER_HEARTBEAT_INTERVAL_MS = 15_000;
const HEARTBEAT_TIMEOUT_INTERVALS = 3;
const DEFAULT_EPHEMERAL_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const DEFAULT_EPHEMERAL_MAX_OFFLINE_MS = 24 * 60 * 60 * 1000;
/** Normal close code for a server shutdown. */
const CLOSE_GOING_AWAY = 1001;

/** The part of a WebSocket that the hub uses. The WebSocket server adapts its sockets to this. */
export interface RunnerSocket {
  /** Returns the Bun send status when available: -1 for backpressure, 0 when dropped. */
  send(data: string): number | void;
  close(code: number, reason: string): void;
}

/** Runner messages about relayed sessions. */
export type RunnerSessionMessage =
  | SessionOpenMessage
  | SessionFrameMessage
  | SessionClosedMessage
  | SessionSyncMessage
  | ImageResponseMessage;

/** Receives the relayed session traffic of runner hosts. */
export interface RunnerSessionHandler {
  /** A session message from the current, ready connection of a host. */
  handleSessionMessage(hostId: string, message: RunnerSessionMessage): void;
  /** The current connection of a host closed. Not called for a connection that was replaced. */
  handleHostDisconnected(hostId: string): void;
  /** The host was revoked or removed. */
  handleHostRemoved(hostId: string): void;
}

/** Runner answers to launch, directory, and clone requests. */
export type RunnerLaunchMessage =
  | LaunchResultMessage
  | ActionConfigMessage
  | DirectoryListMessage
  | DirectoryInfoMessage
  | CloneResultMessage
  | LaunchStatusMessage;

/** Receives the answers to these requests, and the host events that pending requests need. */
export interface RunnerLaunchResponseHandler {
  /** An answer from the current, ready connection of a host. */
  handleLaunchMessage(hostId: string, message: RunnerLaunchMessage): void;
  /** A connection of the host became ready (after `hello` and `welcome`). */
  handleHostReady(hostId: string): void;
  /** The current connection of a host closed. Not called for a connection that was replaced. */
  handleHostDisconnected(hostId: string): void;
  /** The host was revoked or removed. */
  handleHostRemoved(hostId: string): void;
}

/** Runner messages about the scheduled task runs on its host. */
export type RunnerScheduledTaskMessage = ScheduledTaskHeartbeatMessage | ScheduledTaskResultMessage;

export interface RunnerScheduledTaskHandler {
  /** A message from the current, ready connection of a host. */
  handleScheduledTaskMessage(hostId: string, message: RunnerScheduledTaskMessage): Promise<void>;
}

/** Receives the ends of result commands, and the host events that pending commands need. */
export interface RunnerResultCommandHandler {
  /** An answer from the current, ready connection of a host. */
  handleResultCommandDone(hostId: string, message: ScheduledTaskResultCommandDoneMessage): void;
  /** A connection of the host became ready (after `hello` and `welcome`). */
  handleHostReady(hostId: string): void;
  /** The current connection of a host closed. Not called for a connection that was replaced. */
  handleHostDisconnected(hostId: string): void;
  /** The host was revoked or removed. */
  handleHostRemoved(hostId: string): void;
}

/** The result of the token check, before the WebSocket upgrade. */
export type RunnerAuthResult =
  | { status: 'valid'; hostId: string }
  | { status: 'revoked'; hostId: string }
  | { status: 'unknown' };

/** One open runner WebSocket. Created by `handleOpen()`. */
export interface RunnerConnection {
  readonly socket: RunnerSocket;
  /** The host of the token. */
  readonly hostId: string;
  /** True after a valid `hello`. Only then is the host online with this connection. */
  ready: boolean;
  closed: boolean;
  lastMessageAt: number;
  /** From `hello`. */
  capabilities?: ReadonlySet<string>;
  /** The source revision from `hello`. Absent for a runner from source or an older runner. */
  revision?: string;
}

export interface WaitForLiveHostOptions {
  timeoutMs: number;
  /** How long one connection has to answer. Default 5 s. */
  probeTimeoutMs?: number;
  /** The wait between two checks while the host is not connected. Default 100 ms. */
  pollIntervalMs?: number;
  /**
   * `last_error_at` of the host before the action that must connect it. A newer error ends the
   * wait. Default: the value at the start of the wait.
   */
  lastErrorAt?: string | null;
}

export interface RunnerHubOptions {
  /** The row of the server host is created or updated in `start()`. */
  serverHost?: EnsureServerHostInput;
  /** Called when the state of a host changes, for example to send a `host:updated` event. */
  onHostUpdated?: (hostId: string) => void;
  /** The interval that the runner uses for pings. Default 15 s. */
  heartbeatIntervalMs?: number;
  /** A connection with no message for this long is closed. Default 3 heartbeat intervals. */
  heartbeatTimeoutMs?: number;
  /** How often the heartbeat timeout is checked. Default: a third of the heartbeat interval. */
  heartbeatCheckIntervalMs?: number;
  /** Default 1 hour. */
  ephemeralCleanupIntervalMs?: number;
  /** Ephemeral hosts without contact for longer than this are removed. Default 24 hours. */
  ephemeralMaxOfflineMs?: number;
  serverVersion?: string;
  now?: () => number;
}

/** How long `requestReport()` waits for the report. */
const REPORT_REQUEST_TIMEOUT_MS = 5_000;

export type RunnerDeliveryReportHandler = (
  hostId: string,
  message: LaunchDeliveryReportMessage
) => void;

/**
 * Keeps the open `tim runner` connections, keyed by host ID, and updates the `host` rows.
 *
 * Online state is in memory only: after a server restart no runner host is online until it
 * connects again. The server host is always online while the hub runs.
 */
export class RunnerHub {
  private readonly connections = new Map<string, RunnerConnection>();
  /** All open connections, also before `hello` and for invalid tokens. */
  private readonly openConnections = new Set<RunnerConnection>();
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly heartbeatCheckIntervalMs: number;
  private readonly ephemeralCleanupIntervalMs: number;
  private readonly ephemeralMaxOfflineMs: number;
  private readonly serverVersion: string;
  private readonly now: () => number;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private serverHostId: string | null = null;
  private sessionHandler: RunnerSessionHandler | null = null;
  private launchHandler: RunnerLaunchResponseHandler | null = null;
  private scheduledTaskHandler: RunnerScheduledTaskHandler | null = null;
  private resultCommandHandler: RunnerResultCommandHandler | null = null;
  private deliveryHandler: RunnerDeliveryReportHandler | null = null;

  private readonly reportWaiters = new Map<string, Set<(received: boolean) => void>>();

  constructor(
    private readonly db: Database,
    private readonly options: RunnerHubOptions = {}
  ) {
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_RUNNER_HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimeoutMs =
      options.heartbeatTimeoutMs ?? this.heartbeatIntervalMs * HEARTBEAT_TIMEOUT_INTERVALS;
    this.heartbeatCheckIntervalMs =
      options.heartbeatCheckIntervalMs ?? Math.max(1, Math.floor(this.heartbeatIntervalMs / 3));
    this.ephemeralCleanupIntervalMs =
      options.ephemeralCleanupIntervalMs ?? DEFAULT_EPHEMERAL_CLEANUP_INTERVAL_MS;
    this.ephemeralMaxOfflineMs = options.ephemeralMaxOfflineMs ?? DEFAULT_EPHEMERAL_MAX_OFFLINE_MS;
    this.serverVersion = options.serverVersion ?? getVersionString();
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (this.options.serverHost) {
      this.serverHostId = ensureServerHost(this.db, this.options.serverHost).host_id;
    }
    this.heartbeatTimer ??= setInterval(
      () => this.checkHeartbeats(),
      this.heartbeatCheckIntervalMs
    );
    this.cleanupTimer ??= setInterval(() => {
      try {
        this.cleanupEphemeralHosts();
      } catch (err) {
        console.warn('[runner_hub] Ephemeral host cleanup failed', err);
      }
    }, this.ephemeralCleanupIntervalMs);
    this.cleanupEphemeralHosts();
  }

  stop(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    this.heartbeatTimer = null;
    this.cleanupTimer = null;
    for (const connection of Array.from(this.openConnections)) {
      this.closeConnection(connection, CLOSE_GOING_AWAY, 'Server shutting down');
    }
  }

  setSessionHandler(handler: RunnerSessionHandler | null): void {
    this.sessionHandler = handler;
  }

  setLaunchHandler(handler: RunnerLaunchResponseHandler | null): void {
    this.launchHandler = handler;
  }

  setScheduledTaskHandler(handler: RunnerScheduledTaskHandler | null): void {
    this.scheduledTaskHandler = handler;
  }

  setDeliveryHandler(handler: RunnerDeliveryReportHandler | null): void {
    this.deliveryHandler = handler;
  }

  setResultCommandHandler(handler: RunnerResultCommandHandler | null): void {
    this.resultCommandHandler = handler;
  }

  /**
   * Sends a message on the current, ready connection of a host. Returns false when the host has
   * no such connection or the socket dropped the message.
   */
  sendToHost(hostId: string, message: ServerToRunnerMessage): boolean {
    const connection = this.connections.get(hostId);
    if (!connection || connection.closed) {
      return false;
    }
    const result = this.send(connection.socket, message);
    if (result === -1) {
      console.warn(`[runner_hub] Backpressure on the connection of host ${hostId}`);
    }
    return result !== false && result !== 0;
  }

  /**
   * True when the ready connection of a host does not have a capability. False for a host without a
   * connection, because its capabilities are not known.
   */
  lacksCapability(hostId: string, capability: string): boolean {
    const connection = this.connections.get(hostId);
    return connection !== undefined && !connection.capabilities?.has(capability);
  }

  /** True only for a connected host whose version has the capability. */
  hasCapability(hostId: string, capability: string): boolean {
    return this.connections.get(hostId)?.capabilities?.has(capability) === true;
  }

  getHostName(hostId: string): string {
    return getHost(this.db, hostId)?.name ?? hostId;
  }

  getServerHostId(): string | null {
    return this.serverHostId;
  }

  /** Checks a bearer token from a runner request. */
  authenticateToken(token: string): RunnerAuthResult {
    const host = findHostByTokenHash(this.db, hashToken(token));
    if (!host || host.kind !== 'runner') {
      return { status: 'unknown' };
    }
    return host.revoked_at
      ? { status: 'revoked', hostId: host.host_id }
      : { status: 'valid', hostId: host.host_id };
  }

  isOnline(hostId: string): boolean {
    return hostId === this.serverHostId || this.connections.has(hostId);
  }

  /**
   * Ask an online host for a new report. Resolves true after the report is stored, and false when
   * the host is not connected or does not answer in time.
   */
  requestReport(hostId: string, timeoutMs: number = REPORT_REQUEST_TIMEOUT_MS): Promise<boolean> {
    if (!this.sendToHost(hostId, { type: 'request_report' })) return Promise.resolve(false);
    return new Promise((resolve) => {
      const waiters = this.reportWaiters.get(hostId) ?? new Set<(received: boolean) => void>();
      this.reportWaiters.set(hostId, waiters);
      const done = (received: boolean): void => {
        clearTimeout(timer);
        waiters.delete(done);
        resolve(received);
      };
      const timer = setTimeout(() => done(false), timeoutMs);
      waiters.add(done);
    });
  }

  /**
   * Waits until a host has a connection that answers now. A connection in the map can be dead for
   * the heartbeat timeout, so this asks for a report. Returns the revision of that connection.
   * Throws after the timeout, and at once for a new host error, a revocation, or a removal.
   */
  async waitForLiveHost(
    hostId: string,
    options: WaitForLiveHostOptions
  ): Promise<{ revision?: string }> {
    const {
      timeoutMs,
      probeTimeoutMs = REPORT_REQUEST_TIMEOUT_MS,
      pollIntervalMs = 100,
      lastErrorAt = getHost(this.db, hostId)?.last_error_at ?? null,
    } = options;
    const deadline = Date.now() + timeoutMs;
    let answered = false;
    while (true) {
      const host = getHost(this.db, hostId);
      if (!host) throw new Error(`Host ${hostId} was removed`);
      if (host.revoked_at) throw new Error(`The token of host ${hostId} was revoked`);
      if (host.last_error && host.last_error_at !== lastErrorAt) {
        throw new Error(host.last_error);
      }
      const connection = this.connections.get(hostId);
      if (answered && connection) return { revision: connection.revision };

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Host ${hostId} did not connect in time`);
      }
      answered = await this.requestReport(hostId, Math.min(probeTimeoutMs, remaining));
      if (!answered) await Bun.sleep(Math.min(pollIntervalMs, remaining));
    }
  }

  /** The IDs of the online hosts, including the server host. */
  listOnlineHostIds(): string[] {
    const ids = [...this.connections.keys()];
    return this.serverHostId ? [this.serverHostId, ...ids] : ids;
  }

  /**
   * Handles a new WebSocket after the upgrade. Returns the connection, or null when the
   * token was refused (the socket is then closed).
   */
  handleOpen(socket: RunnerSocket, auth: RunnerAuthResult): RunnerConnection | null {
    if (auth.status === 'unknown') {
      console.warn('[runner_hub] Refused a runner connection with an unknown token');
      this.refuse(socket, 'unauthorized', 'The host token is not valid. Register this host again.');
      return null;
    }
    if (auth.status === 'revoked') {
      this.refuseRevoked(socket, auth.hostId);
      return null;
    }

    const connection: RunnerConnection = {
      socket,
      hostId: auth.hostId,
      ready: false,
      closed: false,
      lastMessageAt: this.now(),
    };
    this.openConnections.add(connection);
    return connection;
  }

  handleMessage(connection: RunnerConnection, data: string | Buffer | Uint8Array): void {
    if (connection.closed) {
      return;
    }
    connection.lastMessageAt = this.now();

    const parsed = parseRunnerToServerMessage(data);
    if (parsed.kind === 'unknown') {
      console.warn(`[runner_hub] Ignoring unknown message type "${parsed.type}"`);
      return;
    }
    if (parsed.kind === 'invalid') {
      console.warn(`[runner_hub] Invalid message from host ${connection.hostId}: ${parsed.error}`);
      this.send(connection.socket, { type: 'error', code: 'bad_message', message: parsed.error });
      return;
    }

    const message = parsed.message;
    if (!connection.ready && message.type !== 'hello') {
      this.send(connection.socket, {
        type: 'error',
        code: 'bad_message',
        message: `Expected "hello" before "${message.type}"`,
      });
      return;
    }

    switch (message.type) {
      case 'hello':
        this.handleHello(connection, message);
        return;
      case 'ping': {
        // The CLI can revoke or remove a host from another process, so check the row here.
        const host = getHost(this.db, connection.hostId);
        if (!host) {
          this.closeConnection(
            connection,
            RUNNER_CLOSE_CODES.unauthorized,
            'Host removed',
            'unauthorized',
            'This host was removed from the server. Register it again.'
          );
          this.notifyHostRemoved(connection.hostId);
          return;
        }
        if (host.revoked_at) {
          this.closeConnection(
            connection,
            RUNNER_CLOSE_CODES.unauthorized,
            'Token revoked',
            'revoked',
            revokedMessage()
          );
          this.notifyHostRemoved(connection.hostId);
          return;
        }
        recordHostSeen(this.db, connection.hostId);
        this.send(connection.socket, { type: 'pong', sentAt: message.sentAt });
        return;
      }
      case 'report': {
        recordHostReport(this.db, connection.hostId, {
          projects: message.projects,
          workspaces: message.workspaces,
        });
        if (getHost(this.db, connection.hostId)?.kind === 'runner') {
          addLocationsFromReport(this.db, connection.hostId, message);
        }
        if (this.connections.get(connection.hostId) === connection) {
          this.resolveReportWaiters(connection.hostId, true);
        }
        this.notify(connection.hostId);
        return;
      }
      case 'session_open':
      case 'session_frame':
      case 'session_closed':
      case 'session_sync':
      case 'image_response':
        if (this.connections.get(connection.hostId) !== connection) {
          return;
        }
        this.sessionHandler?.handleSessionMessage(connection.hostId, message);
        return;
      case 'launch_result':
      case 'directory_list':
      case 'directory_info':
      case 'clone_result':
      case 'action_config':
      case 'launch_status':
        if (this.connections.get(connection.hostId) !== connection) {
          return;
        }
        this.launchHandler?.handleLaunchMessage(connection.hostId, message);
        return;
      case 'scheduled_task_heartbeat':
      case 'scheduled_task_result':
        if (this.connections.get(connection.hostId) !== connection) {
          return;
        }
        this.scheduledTaskHandler
          ?.handleScheduledTaskMessage(connection.hostId, message)
          .catch((err: unknown) => {
            console.warn(`[runner_hub] Could not handle "${message.type}"`, err);
          });
        return;
      case 'launch_delivery_report':
        if (this.connections.get(connection.hostId) !== connection) {
          return;
        }
        this.deliveryHandler?.(connection.hostId, message);
        return;
      case 'scheduled_task_result_command_done':
        if (this.connections.get(connection.hostId) !== connection) {
          return;
        }
        this.resultCommandHandler?.handleResultCommandDone(connection.hostId, message);
        return;
    }
  }

  handleClose(connection: RunnerConnection): void {
    connection.closed = true;
    this.openConnections.delete(connection);
    // A replaced connection is no longer in the map, so it does not mark the host offline.
    if (this.connections.get(connection.hostId) === connection) {
      this.connections.delete(connection.hostId);
      this.resolveReportWaiters(connection.hostId, false);
      this.notify(connection.hostId);
      this.callHandlers(
        'a host disconnect',
        [this.sessionHandler, this.launchHandler, this.resultCommandHandler],
        (handler) => handler.handleHostDisconnected(connection.hostId)
      );
    }
  }

  /**
   * Closes the connection of a host, for example after a revoke or a removal in the web
   * interface. Returns true when the host had an open connection.
   */
  disconnectHost(hostId: string, reason: 'revoked' | 'removed'): boolean {
    const matching = [...this.openConnections].filter((connection) => connection.hostId === hostId);
    for (const connection of matching) {
      if (reason === 'revoked') {
        this.closeConnection(
          connection,
          RUNNER_CLOSE_CODES.unauthorized,
          'Token revoked',
          'revoked',
          revokedMessage()
        );
      } else {
        this.closeConnection(
          connection,
          RUNNER_CLOSE_CODES.unauthorized,
          'Host removed',
          'unauthorized',
          'This host was removed from the server. Register it again.'
        );
      }
    }
    this.notify(hostId);
    this.notifyHostRemoved(hostId);
    return matching.length > 0;
  }

  /** Removes ephemeral hosts without contact for too long. Returns the removed host IDs. */
  cleanupEphemeralHosts(): string[] {
    const cutoff = new Date(this.now() - this.ephemeralMaxOfflineMs).toISOString();
    const removed: string[] = [];
    for (const host of listEphemeralHostsToRemove(this.db, cutoff)) {
      if (this.isOnline(host.host_id)) {
        continue;
      }
      try {
        if (!deleteHost(this.db, host.host_id)) continue;
      } catch (err) {
        // Another process can link a machine to the host after the list was read.
        if (err instanceof ManagedHostError) continue;
        throw err;
      }
      removed.push(host.host_id);
      console.log(`[runner_hub] Removed ephemeral host ${host.host_id} (${host.name})`);
      this.disconnectHost(host.host_id, 'removed');
    }
    return removed;
  }

  /** Closes connections without a message within the heartbeat timeout. */
  checkHeartbeats(): void {
    const now = this.now();
    for (const connection of Array.from(this.openConnections)) {
      if (now - connection.lastMessageAt > this.heartbeatTimeoutMs) {
        console.warn(`[runner_hub] Heartbeat timeout for host ${connection.hostId}`);
        this.closeConnection(connection, RUNNER_CLOSE_CODES.heartbeatTimeout, 'Heartbeat timeout');
      }
    }
  }

  private handleHello(connection: RunnerConnection, hello: HelloMessage): void {
    if (connection.ready) {
      this.send(connection.socket, {
        type: 'error',
        code: 'bad_message',
        message: 'Already received "hello"',
      });
      return;
    }

    if (hello.protocolVersion !== RUNNER_PROTOCOL_VERSION) {
      const message =
        `Incompatible protocol version: runner ${hello.protocolVersion}, server ${RUNNER_PROTOCOL_VERSION}. ` +
        'Update tim on the runner host or on the server so that both use the same version.';
      recordHostError(this.db, connection.hostId, message);
      this.notify(connection.hostId);
      this.closeConnection(
        connection,
        RUNNER_CLOSE_CODES.incompatibleVersion,
        'Incompatible protocol version',
        'incompatible_version',
        message
      );
      return;
    }

    if (hello.hostId !== connection.hostId) {
      const message =
        `The runner says it is host "${hello.hostId}", but its token belongs to host ` +
        `"${connection.hostId}". Fix runner.hostId in the runner config.`;
      recordHostError(this.db, connection.hostId, message);
      this.notify(connection.hostId);
      this.closeConnection(
        connection,
        RUNNER_CLOSE_CODES.unauthorized,
        'Host ID mismatch',
        'host_id_mismatch',
        message
      );
      return;
    }

    // The token can be revoked between the upgrade and the hello.
    const host = getHost(this.db, connection.hostId);
    if (!host || host.revoked_at) {
      this.closeConnection(
        connection,
        RUNNER_CLOSE_CODES.unauthorized,
        'Token revoked',
        'revoked',
        revokedMessage()
      );
      this.notifyHostRemoved(connection.hostId);
      return;
    }

    recordHostConnected(this.db, connection.hostId, {
      platform: hello.platform,
      version: hello.version,
      protocolVersion: hello.protocolVersion,
      name: hello.name,
    });

    const previous = this.connections.get(connection.hostId);
    connection.ready = true;
    connection.capabilities = new Set(hello.capabilities);
    connection.revision = hello.revision;
    this.connections.set(connection.hostId, connection);
    if (previous && previous !== connection) {
      this.closeConnection(
        previous,
        RUNNER_CLOSE_CODES.replaced,
        'Replaced by a newer connection of the same host'
      );
    }

    this.send(connection.socket, {
      type: 'welcome',
      protocolVersion: RUNNER_PROTOCOL_VERSION,
      serverVersion: this.serverVersion,
      heartbeatIntervalMs: this.heartbeatIntervalMs,
    });
    console.log(`[runner_hub] Host ${connection.hostId} connected`);
    this.notify(connection.hostId);
    this.callHandlers('a ready host', [this.launchHandler, this.resultCommandHandler], (handler) =>
      handler.handleHostReady(connection.hostId)
    );
  }

  private refuseRevoked(socket: RunnerSocket, hostId: string): void {
    console.warn(`[runner_hub] Refused host ${hostId}: its token was revoked`);
    recordHostError(this.db, hostId, 'A revoked token was used');
    this.notify(hostId);
    this.refuse(socket, 'revoked', revokedMessage());
  }

  private refuse(socket: RunnerSocket, code: RunnerErrorCode, message: string): void {
    this.send(socket, { type: 'error', code, message });
    socket.close(RUNNER_CLOSE_CODES.unauthorized, message.slice(0, 120));
  }

  /** Optionally sends an error, then closes the socket and updates the state at once. */
  private closeConnection(
    connection: RunnerConnection,
    code: number,
    reason: string,
    errorCode?: RunnerErrorCode,
    errorMessage?: string
  ): void {
    if (connection.closed) {
      return;
    }
    if (errorCode) {
      this.send(connection.socket, {
        type: 'error',
        code: errorCode,
        message: errorMessage ?? reason,
      });
    }
    // The close event arrives later. Update the state now, so that `isOnline()` is correct.
    this.handleClose(connection);
    try {
      connection.socket.close(code, reason);
    } catch (err) {
      console.warn('[runner_hub] Failed to close a runner socket', err);
    }
  }

  /** Returns the socket's send status, or false when the send threw. */
  private send(socket: RunnerSocket, message: ServerToRunnerMessage): number | void | false {
    try {
      return socket.send(encodeRunnerMessage(message));
    } catch (err) {
      console.warn('[runner_hub] Failed to send a message to a runner', err);
      return false;
    }
  }

  private resolveReportWaiters(hostId: string, received: boolean): void {
    for (const done of this.reportWaiters.get(hostId) ?? []) done(received);
  }

  private notifyHostRemoved(hostId: string): void {
    this.callHandlers(
      'a removed host',
      [this.sessionHandler, this.launchHandler, this.resultCommandHandler],
      (handler) => handler.handleHostRemoved(hostId)
    );
  }

  /** Report a host event. An error in one handler does not stop the others. */
  private callHandlers<T>(
    event: string,
    handlers: ReadonlyArray<T | null>,
    call: (handler: T) => void
  ): void {
    for (const handler of handlers) {
      if (!handler) continue;
      try {
        call(handler);
      } catch (err) {
        console.warn(`[runner_hub] A handler failed for ${event}`, err);
      }
    }
  }

  private notify(hostId: string): void {
    try {
      this.options.onHostUpdated?.(hostId);
    } catch (err) {
      console.warn('[runner_hub] host update listener failed', err);
    }
  }
}

function revokedMessage(): string {
  return 'The token of this host was revoked. Remove the host on the server and register it again.';
}
