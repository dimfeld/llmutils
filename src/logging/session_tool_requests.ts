import type {
  HeadlessSessionToolRequestMessage,
  HeadlessSessionToolResponseServerMessage,
} from './headless_protocol.js';

/** How long a request waits for a server connection that permits the session tools. */
const DEFAULT_GRANT_WAIT_MS = 10_000;
/** How long a request waits for the answer. It is longer than the 60 s limit of a remote launch. */
const DEFAULT_RESPONSE_TIMEOUT_MS = 90_000;

export const SESSION_TOOLS_NOT_GRANTED_ERROR =
  'The tim server did not give this session permission to use the session tools, or it is not connected.';
const UNKNOWN_RESULT_ERROR =
  'The result of the request is not known. Use ListTimSessions, if you have it, to check the sessions before you try again.';
export const SESSION_TOOL_CONNECTION_LOST_ERROR = `The connection to the tim server closed during the request. ${UNKNOWN_RESULT_ERROR}`;
export const SESSION_TOOL_TIMEOUT_ERROR = `The tim server did not answer in time. ${UNKNOWN_RESULT_ERROR}`;

export interface SessionToolRequestTimeouts {
  grantWaitMs?: number;
  responseTimeoutMs?: number;
}

interface PendingRequest {
  message: HeadlessSessionToolRequestMessage;
  /** The connection that got the request. Undefined while the request waits for a grant. */
  connectionId?: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: string) => void;
  reject: (error: Error) => void;
}

/**
 * The session tool requests of one session. More than one client can be connected to the session, so
 * each request goes to exactly one connection that sent `session_tools_granted`. Otherwise a request
 * could run two times.
 */
export class SessionToolRequests {
  /** Connections that permit the session tools, oldest first. */
  private readonly grantedConnections = new Set<string>();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly grantWaitMs: number;
  private readonly responseTimeoutMs: number;

  constructor(
    private readonly send: (
      connectionId: string,
      message: HeadlessSessionToolRequestMessage
    ) => boolean,
    timeouts: SessionToolRequestTimeouts = {}
  ) {
    this.grantWaitMs = timeouts.grantWaitMs ?? DEFAULT_GRANT_WAIT_MS;
    this.responseTimeoutMs = timeouts.responseTimeoutMs ?? DEFAULT_RESPONSE_TIMEOUT_MS;
  }

  /** Ask the server to run a session tool. Rejects with an error text for the agent. */
  request(tool: string, input: Record<string, unknown>): Promise<string> {
    return new Promise((resolve, reject) => {
      const requestId = crypto.randomUUID();
      const pending: PendingRequest = {
        message: { type: 'session_tool_request', requestId, tool, input },
        timer: this.failAfter(requestId, this.grantWaitMs, SESSION_TOOLS_NOT_GRANTED_ERROR),
        resolve,
        reject,
      };
      this.pending.set(requestId, pending);

      const newestConnection = [...this.grantedConnections].at(-1);
      if (newestConnection !== undefined) {
        this.sendTo(newestConnection, pending);
      }
    });
  }

  handleGrant(connectionId: string): void {
    this.grantedConnections.add(connectionId);
    for (const pending of this.pending.values()) {
      if (pending.connectionId === undefined) {
        this.sendTo(connectionId, pending);
      }
    }
  }

  handleResponse(connectionId: string, message: HeadlessSessionToolResponseServerMessage): void {
    if (this.pending.get(message.requestId)?.connectionId !== connectionId) {
      return;
    }
    const pending = this.take(message.requestId)!;
    if (message.ok) {
      pending.resolve(message.result);
    } else {
      pending.reject(new Error(message.error));
    }
  }

  handleDisconnect(connectionId: string): void {
    this.grantedConnections.delete(connectionId);
    for (const [requestId, pending] of this.pending) {
      if (pending.connectionId === connectionId) {
        this.fail(requestId, SESSION_TOOL_CONNECTION_LOST_ERROR);
      }
    }
  }

  rejectAll(reason: string): void {
    for (const requestId of this.pending.keys()) {
      this.fail(requestId, reason);
    }
  }

  private sendTo(connectionId: string, pending: PendingRequest): void {
    const { requestId } = pending.message;
    if (!this.send(connectionId, pending.message)) {
      // The connection is gone. The request waits for the next grant.
      this.grantedConnections.delete(connectionId);
      return;
    }
    clearTimeout(pending.timer);
    pending.connectionId = connectionId;
    pending.timer = this.failAfter(requestId, this.responseTimeoutMs, SESSION_TOOL_TIMEOUT_ERROR);
  }

  private failAfter(
    requestId: string,
    delayMs: number,
    error: string
  ): ReturnType<typeof setTimeout> {
    return setTimeout(() => this.fail(requestId, error), delayMs);
  }

  private fail(requestId: string, error: string): void {
    this.take(requestId)?.reject(new Error(error));
  }

  private take(requestId: string): PendingRequest | undefined {
    const pending = this.pending.get(requestId);
    if (pending) {
      clearTimeout(pending.timer);
      this.pending.delete(requestId);
    }
    return pending;
  }
}
