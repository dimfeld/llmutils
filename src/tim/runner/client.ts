import { getBuildRevision, getVersionString } from '../build_info.js';
import {
  encodeRunnerMessage,
  isFatalRunnerCloseCode,
  isFatalRunnerErrorCode,
  parseServerToRunnerMessage,
  RUNNER_CLOSE_CODES,
  RUNNER_PATH,
  RUNNER_CAPABILITIES,
  RUNNER_PROTOCOL_VERSION,
  type CloneRepositoryMessage,
  type GetActionConfigMessage,
  type ImageRequestMessage,
  type InspectDirectoryMessage,
  type LaunchDeliveryRequestMessage,
  type LaunchStatusRequestMessage,
  type LaunchRequestMessage,
  type ListDirectoriesMessage,
  type RunnerErrorCode,
  type RunnerReport,
  type RunnerToServerMessage,
  type ScheduledTaskResultAckMessage,
  type ScheduledTaskResultCommandMessage,
  type SessionCommandMessage,
} from './protocol.js';

/**
 * Exit code of `tim runner` after a fatal error (revoked or unknown token, incompatible
 * version). A service manager must not restart the runner for it; see
 * `RestartPreventExitStatus` in docs/runner.md. 78 is EX_CONFIG from sysexits.h.
 */
export const RUNNER_FATAL_EXIT_CODE = 78;

const DEFAULT_RECONNECT_BASE_MS = 1000;
const DEFAULT_RECONNECT_MAX_MS = 60_000;
const DEFAULT_REPORT_INTERVAL_MS = 5 * 60 * 1000;
/** Lock state changes come in groups, so one report follows them after this time. */
const DEFAULT_REPORT_DEBOUNCE_MS = 2000;
const MISSED_PONG_LIMIT = 3;
/** Close code that the runner uses when it drops a connection without pongs. */
const CLIENT_HEARTBEAT_CLOSE_CODE = 4000;
/** Default for `maxBufferedBytes`. */
export const DEFAULT_RUNNER_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;

export interface RunnerTimers {
  setTimeout: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => void;
  setInterval: (callback: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval: (timer: ReturnType<typeof setInterval>) => void;
}

export type RunnerWebSocketFactory = (
  url: string,
  init: { headers: Record<string, string> }
) => WebSocket;

export interface RunnerClientOptions {
  serverUrl: string;
  token: string;
  hostId: string;
  name: string;
  /** Builds the project and workspace report of this host. */
  buildReport: () => RunnerReport | Promise<RunnerReport>;
  version?: string;
  /** Only for tests: the source revision sent in `hello`. */
  revision?: string;
  platform?: string;
  /** Only for tests: the protocol version sent in `hello`. */
  protocolVersion?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  reportIntervalMs?: number;
  /** How long `scheduleReport()` waits for more changes. Default 2 s. */
  reportDebounceMs?: number;
  onStateChange?: (state: RunnerClientState) => void;
  /** Called after each `welcome`, when `sendRelayMessage()` can send. */
  onWelcome?: () => void;
  onSessionCommand?: (message: SessionCommandMessage) => void;
  onImageRequest?: (message: ImageRequestMessage) => void;
  onLaunchRequest?: (message: LaunchRequestMessage) => void;
  onLaunchDeliveryRequest?: (message: LaunchDeliveryRequestMessage) => void;
  onLaunchStatusRequest?: (message: LaunchStatusRequestMessage) => void;
  onListDirectories?: (message: ListDirectoriesMessage) => void;
  onGetActionConfig?: (message: GetActionConfigMessage) => void;
  onInspectDirectory?: (message: InspectDirectoryMessage) => void;
  onCloneRepository?: (message: CloneRepositoryMessage) => void;
  onScheduledTaskResultAck?: (message: ScheduledTaskResultAckMessage) => void;
  onScheduledTaskResultCommand?: (message: ScheduledTaskResultCommandMessage) => void;
  /**
   * When the socket has more than this many bytes queued, `sendRelayMessage()` closes the
   * connection (close code `backpressure`) and the normal reconnect runs. Default 8 MB.
   */
  maxBufferedBytes?: number;
  createWebSocket?: RunnerWebSocketFactory;
  timers?: RunnerTimers;
  now?: () => number;
  random?: () => number;
}

export type RunnerFatalReason =
  | 'unauthorized'
  | 'revoked'
  | 'incompatible_version'
  | 'host_id_mismatch';

export type RunnerClientState =
  | { status: 'connecting'; url: string }
  | { status: 'connected'; serverVersion: string }
  | { status: 'disconnected'; code: number; reason: string }
  | { status: 'reconnecting'; delayMs: number; attempt: number }
  | { status: 'fatal'; reason: RunnerFatalReason; message: string }
  | { status: 'stopped' };

export type RunnerClientResult =
  | { kind: 'stopped' }
  | { kind: 'fatal'; reason: RunnerFatalReason; message: string };

const defaultTimers: RunnerTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (timer) => clearTimeout(timer),
  setInterval: (callback, ms) => setInterval(callback, ms),
  clearInterval: (timer) => clearInterval(timer),
};

const defaultWebSocketFactory: RunnerWebSocketFactory = (url, init) =>
  new (WebSocket as unknown as new (
    url: string,
    init: { headers: Record<string, string> }
  ) => WebSocket)(url, init);

/** Adds the runner path to the server URL, unless the URL already ends with it. */
export function runnerConnectUrl(serverUrl: string): string {
  const trimmed = serverUrl.replace(/\/+$/, '');
  return trimmed.endsWith(RUNNER_PATH) ? trimmed : trimmed + RUNNER_PATH;
}

/** A clear message for a fatal error: what happened and what to do. */
export function describeFatalRunnerError(
  reason: RunnerFatalReason,
  serverMessage?: string
): string {
  const detail = serverMessage ? ` Server: ${serverMessage}` : '';
  switch (reason) {
    case 'revoked':
      return (
        `The server refused this host because its token was revoked.${detail}\n` +
        'Remove the host and register it again with `tim host add` on the server, then run `tim runner configure` on this machine.'
      );
    case 'unauthorized':
      return (
        `The server refused the host token: it is not known.${detail}\n` +
        'Register the host again with `tim host add` on the server, then run `tim runner configure` on this machine.'
      );
    case 'incompatible_version':
      return (
        `The protocol version of this runner (${RUNNER_PROTOCOL_VERSION}) is not compatible with the server.${detail}\n` +
        'Update tim on this host or on the server so that both use the same version.'
      );
    case 'host_id_mismatch':
      return (
        `The host ID of this runner does not match its token.${detail}\n` +
        'Run `tim runner configure` again with the host ID and token from `tim host add`.'
      );
  }
}

function fatalReasonFromErrorCode(code: RunnerErrorCode): RunnerFatalReason | null {
  switch (code) {
    case 'unauthorized':
    case 'revoked':
    case 'incompatible_version':
    case 'host_id_mismatch':
      return code;
    default:
      return null;
  }
}

/**
 * The `tim runner` connection: one outbound WebSocket to the server, with hello, heartbeat,
 * reports, and reconnect with exponential backoff. `run()` resolves when `stop()` is called or
 * after a fatal error.
 */
export class RunnerClient {
  private readonly timers: RunnerTimers;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly createWebSocket: RunnerWebSocketFactory;
  private readonly url: string;

  private socket: WebSocket | null = null;
  /** True after `welcome` on the current socket. */
  private ready = false;
  private attempt = 0;
  private stopped = false;
  private pendingError: { code: RunnerErrorCode; message: string } | null = null;
  private lastPongAt = 0;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reportTimer: ReturnType<typeof setInterval> | null = null;
  private scheduledReport: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private resolveRun: ((result: RunnerClientResult) => void) | null = null;
  private runPromise: Promise<RunnerClientResult> | null = null;

  constructor(private readonly options: RunnerClientOptions) {
    this.timers = options.timers ?? defaultTimers;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.createWebSocket = options.createWebSocket ?? defaultWebSocketFactory;
    this.url = runnerConnectUrl(options.serverUrl);
  }

  run(): Promise<RunnerClientResult> {
    this.runPromise ??= new Promise<RunnerClientResult>((resolve) => {
      this.resolveRun = resolve;
      this.connect();
    });
    return this.runPromise;
  }

  stop(): void {
    if (this.stopped) {
      return;
    }
    this.finish({ kind: 'stopped' });
    this.setState({ status: 'stopped' });
  }

  /**
   * Sends a session relay message. Returns false, and sends nothing, when the connection is not
   * ready. Nothing is buffered: after a reconnect the sessions replay their history.
   */
  sendRelayMessage(message: RunnerToServerMessage): boolean {
    const socket = this.socket;
    if (!this.ready || socket?.readyState !== WebSocket.OPEN) {
      return false;
    }
    const maxBufferedBytes = this.options.maxBufferedBytes ?? DEFAULT_RUNNER_MAX_BUFFERED_BYTES;
    if (socket.bufferedAmount > maxBufferedBytes) {
      console.warn(
        `[runner] Closing the server connection: ${socket.bufferedAmount} bytes are waiting to be sent`
      );
      this.dropConnection(RUNNER_CLOSE_CODES.backpressure, 'Send buffer full');
      return false;
    }
    try {
      socket.send(encodeRunnerMessage(message));
      return true;
    } catch (err) {
      console.warn('[runner] Failed to send a message', err);
      return false;
    }
  }

  /**
   * Send a report soon, because the lock state of a workspace can have changed. Calls that come
   * close together give one report. Without a connection, the report after `welcome` covers it.
   */
  scheduleReport(): void {
    if (!this.ready || this.scheduledReport) return;
    this.scheduledReport = this.timers.setTimeout(() => {
      this.scheduledReport = null;
      void this.sendReport();
    }, this.options.reportDebounceMs ?? DEFAULT_REPORT_DEBOUNCE_MS);
  }

  private connect(): void {
    if (this.stopped) {
      return;
    }
    this.pendingError = null;
    this.setState({ status: 'connecting', url: this.url });

    let socket: WebSocket;
    try {
      socket = this.createWebSocket(this.url, {
        headers: { Authorization: `Bearer ${this.options.token}` },
      });
    } catch (err) {
      this.setState({ status: 'disconnected', code: 1006, reason: String(err) });
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;

    socket.addEventListener('open', () => {
      if (socket !== this.socket) return;
      this.send({
        type: 'hello',
        protocolVersion: this.options.protocolVersion ?? RUNNER_PROTOCOL_VERSION,
        hostId: this.options.hostId,
        name: this.options.name,
        platform: this.options.platform ?? process.platform,
        version: this.options.version ?? getVersionString(),
        revision: this.options.revision ?? getBuildRevision() ?? undefined,
        capabilities: [...RUNNER_CAPABILITIES],
      });
    });
    socket.addEventListener('message', (event: MessageEvent) => {
      if (socket !== this.socket) return;
      this.handleMessage(event.data as string | ArrayBuffer | Uint8Array);
    });
    socket.addEventListener('close', (event: CloseEvent) => {
      if (socket !== this.socket) return;
      this.handleClose(event.code, event.reason);
    });
    // A failed connection also fires `close`, which schedules the reconnect.
    socket.addEventListener('error', () => {});
  }

  private handleMessage(data: string | ArrayBuffer | Uint8Array): void {
    const parsed = parseServerToRunnerMessage(data);
    if (parsed.kind === 'unknown') {
      return;
    }
    if (parsed.kind === 'invalid') {
      console.warn(`[runner] Ignoring an invalid message from the server: ${parsed.error}`);
      return;
    }

    const message = parsed.message;
    switch (message.type) {
      case 'welcome':
        this.attempt = 0;
        this.ready = true;
        this.lastPongAt = this.now();
        this.startHeartbeat(message.heartbeatIntervalMs);
        this.startReports();
        this.setState({ status: 'connected', serverVersion: message.serverVersion });
        void this.sendReport();
        this.callListener(() => this.options.onWelcome?.());
        return;
      case 'session_command':
        this.callListener(() => this.options.onSessionCommand?.(message));
        return;
      case 'image_request':
        this.callListener(() => this.options.onImageRequest?.(message));
        return;
      case 'launch_delivery_request':
        this.callListener(() => this.options.onLaunchDeliveryRequest?.(message));
        return;
      case 'launch_status_request':
        this.callListener(() => this.options.onLaunchStatusRequest?.(message));
        return;
      case 'launch_request':
        this.callListener(() => this.options.onLaunchRequest?.(message));
        return;
      case 'list_directories':
        this.callListener(() => this.options.onListDirectories?.(message));
        return;
      case 'get_action_config':
        this.callListener(() => this.options.onGetActionConfig?.(message));
        return;
      case 'inspect_directory':
        this.callListener(() => this.options.onInspectDirectory?.(message));
        return;
      case 'clone_repository':
        this.callListener(() => this.options.onCloneRepository?.(message));
        return;
      case 'scheduled_task_result_ack':
        this.callListener(() => this.options.onScheduledTaskResultAck?.(message));
        return;
      case 'scheduled_task_result_command':
        this.callListener(() => this.options.onScheduledTaskResultCommand?.(message));
        return;
      case 'pong':
        this.lastPongAt = this.now();
        return;
      case 'request_report':
        void this.sendReport();
        return;
      case 'error':
        if (isFatalRunnerErrorCode(message.code) || message.code === 'host_id_mismatch') {
          // The server closes the socket next. The close handler uses this reason.
          this.pendingError = { code: message.code, message: message.message };
        } else {
          console.warn(`[runner] Server error (${message.code}): ${message.message}`);
        }
        return;
    }
  }

  private handleClose(code: number, reason: string): void {
    this.socket = null;
    this.ready = false;
    this.clearConnectionTimers();
    if (this.stopped) {
      return;
    }

    const fatalReason =
      (this.pendingError && fatalReasonFromErrorCode(this.pendingError.code)) ??
      (isFatalRunnerCloseCode(code)
        ? code === RUNNER_CLOSE_CODES.incompatibleVersion
          ? 'incompatible_version'
          : 'unauthorized'
        : null);
    if (fatalReason) {
      const message = describeFatalRunnerError(
        fatalReason,
        this.pendingError?.message ?? (reason || undefined)
      );
      this.setState({ status: 'fatal', reason: fatalReason, message });
      this.finish({ kind: 'fatal', reason: fatalReason, message });
      return;
    }

    this.setState({ status: 'disconnected', code, reason });
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped) {
      return;
    }
    const base = this.options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    const max = this.options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
    const ceiling = Math.min(max, base * 2 ** this.attempt);
    // Jitter: a random delay between half and all of the ceiling.
    const delayMs = Math.round(ceiling * (0.5 + this.random() * 0.5));
    this.attempt += 1;
    this.setState({ status: 'reconnecting', delayMs, attempt: this.attempt });
    this.reconnectTimer = this.timers.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
  }

  private startHeartbeat(intervalMs: number): void {
    this.pingTimer = this.timers.setInterval(() => {
      if (this.now() - this.lastPongAt > intervalMs * MISSED_PONG_LIMIT) {
        // A sleeping laptop wakes with a dead connection. Do not wait for its close event.
        this.dropConnection(CLIENT_HEARTBEAT_CLOSE_CODE, 'No pong from the server');
        return;
      }
      this.send({ type: 'ping', sentAt: this.now() });
    }, intervalMs);
  }

  /** Closes the current socket and starts the reconnect now, without waiting for its close event. */
  private dropConnection(code: number, reason: string): void {
    const socket = this.socket;
    this.handleClose(code, reason);
    try {
      socket?.close(code, reason);
    } catch {
      // The socket is dead already.
    }
  }

  private callListener(listener: () => void): void {
    try {
      listener();
    } catch (err) {
      console.warn('[runner] Message listener failed', err);
    }
  }

  private startReports(): void {
    this.reportTimer = this.timers.setInterval(
      () => void this.sendReport(),
      this.options.reportIntervalMs ?? DEFAULT_REPORT_INTERVAL_MS
    );
  }

  private async sendReport(): Promise<void> {
    let report: RunnerReport;
    try {
      report = await this.options.buildReport();
    } catch (err) {
      console.warn('[runner] Failed to build the host report', err);
      return;
    }
    this.send({ type: 'report', ...report });
  }

  private send(message: RunnerToServerMessage): void {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      return;
    }
    try {
      this.socket.send(encodeRunnerMessage(message));
    } catch (err) {
      console.warn('[runner] Failed to send a message', err);
    }
  }

  private clearConnectionTimers(): void {
    if (this.pingTimer) this.timers.clearInterval(this.pingTimer);
    if (this.reportTimer) this.timers.clearInterval(this.reportTimer);
    if (this.scheduledReport) this.timers.clearTimeout(this.scheduledReport);
    this.scheduledReport = null;
    this.pingTimer = null;
    this.reportTimer = null;
  }

  private finish(result: RunnerClientResult): void {
    this.stopped = true;
    this.ready = false;
    this.clearConnectionTimers();
    if (this.reconnectTimer) {
      this.timers.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const socket = this.socket;
    this.socket = null;
    try {
      socket?.close(1000, 'Runner stopped');
    } catch {
      // Ignore.
    }
    this.resolveRun?.(result);
    this.resolveRun = null;
  }

  private setState(state: RunnerClientState): void {
    try {
      this.options.onStateChange?.(state);
    } catch (err) {
      console.warn('[runner] State listener failed', err);
    }
  }
}
