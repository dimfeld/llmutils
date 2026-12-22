import type { Database } from 'bun:sqlite';

import { parseHeadlessMessage } from '../../logging/headless_message_utils.js';
import type { HeadlessServerMessage } from '../../logging/headless_protocol.js';
import { getHost } from '$tim/db/host.js';
import type { ImageResponseMessage, SessionCommandMessage } from '$tim/runner/protocol.js';

import type { RunnerHub, RunnerSessionHandler, RunnerSessionMessage } from './runner_hub.js';
import type { SessionManager } from './session_manager.js';

const DEFAULT_IMAGE_TIMEOUT_MS = 15_000;

export interface RemoteSessionImage {
  mimeType: string;
  data: Buffer;
}

interface PendingImageRequest {
  hostId: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (image: RemoteSessionImage | null) => void;
}

export interface RemoteSessionRelayOptions {
  /** How long `requestImage()` waits for the runner. Default 15 s. */
  imageTimeoutMs?: number;
  /** Called after a `session_sync`, with the sessions that run on the host. */
  onSessionSync?: (hostId: string, sessionIds: readonly string[]) => void;
}

/** The connection ID of a relayed session. Host IDs cannot contain `:`. */
export function remoteConnectionId(hostId: string, sessionId: string): string {
  return `${hostId}:${sessionId}`;
}

/** Splits a relayed connection ID. Returns null for a local session ID. */
export function parseRemoteConnectionId(
  connectionId: string
): { hostId: string; sessionId: string } | null {
  const separator = connectionId.indexOf(':');
  if (separator <= 0) {
    return null;
  }
  return {
    hostId: connectionId.slice(0, separator),
    sessionId: connectionId.slice(separator + 1),
  };
}

/**
 * Shows the sessions that runner hosts relay in `SessionManager`, and sends the controls of those
 * sessions back to the runner of their host.
 */
export class RemoteSessionRelay implements RunnerSessionHandler {
  /** The session IDs that each host opened and did not close. */
  private readonly openedSessions = new Map<string, Set<string>>();
  private readonly pendingImages = new Map<string, PendingImageRequest>();
  private readonly imageTimeoutMs: number;

  constructor(
    private readonly hub: RunnerHub,
    private readonly db: Database,
    private readonly getSessionManager: () => SessionManager | null,
    private readonly options: RemoteSessionRelayOptions = {}
  ) {
    this.imageTimeoutMs = options.imageTimeoutMs ?? DEFAULT_IMAGE_TIMEOUT_MS;
  }

  handleSessionMessage(hostId: string, message: RunnerSessionMessage): void {
    if (message.type === 'image_response') {
      this.handleImageResponse(hostId, message);
      return;
    }

    const manager = this.getSessionManager();
    if (!manager) {
      return;
    }

    switch (message.type) {
      case 'session_open': {
        const connectionId = remoteConnectionId(hostId, message.sessionId);
        // A full replay follows, so the earlier transcript (and its PTY cache) goes away.
        manager.replaceSession(connectionId);
        manager.handleWebSocketConnect(
          connectionId,
          (command) => this.sendCommand(hostId, message.sessionId, command),
          message.startedAt,
          { hostId, hostName: getHost(this.db, hostId)?.name ?? null }
        );
        this.getOpenedSessions(hostId).add(message.sessionId);
        return;
      }
      case 'session_frame': {
        if (!this.openedSessions.get(hostId)?.has(message.sessionId)) {
          return;
        }
        const frame = parseHeadlessMessage(JSON.stringify(message.frame));
        if (!frame) {
          console.warn(
            `[remote_sessions] Dropping an invalid frame from host ${hostId} for session ${message.sessionId}`
          );
          return;
        }
        manager.handleWebSocketMessage(remoteConnectionId(hostId, message.sessionId), frame);
        return;
      }
      case 'session_closed': {
        const opened = this.openedSessions.get(hostId);
        if (!opened?.delete(message.sessionId)) {
          return;
        }
        manager.handleWebSocketDisconnect(remoteConnectionId(hostId, message.sessionId));
        return;
      }
      case 'session_sync': {
        const running = new Set(message.sessionIds);
        const opened = this.openedSessions.get(hostId);
        for (const sessionId of opened ?? []) {
          if (!running.has(sessionId)) {
            opened?.delete(sessionId);
            manager.handleWebSocketDisconnect(remoteConnectionId(hostId, sessionId));
          }
        }
        this.options.onSessionSync?.(hostId, message.sessionIds);
        return;
      }
    }
  }

  handleHostDisconnected(hostId: string): void {
    this.resolvePendingImages(hostId);
    const manager = this.getSessionManager();
    for (const sessionId of this.openedSessions.get(hostId) ?? []) {
      manager?.markHostOffline(remoteConnectionId(hostId, sessionId));
    }
  }

  handleHostRemoved(hostId: string): void {
    this.resolvePendingImages(hostId);
    const manager = this.getSessionManager();
    for (const sessionId of this.openedSessions.get(hostId) ?? []) {
      manager?.handleWebSocketDisconnect(remoteConnectionId(hostId, sessionId));
    }
    this.openedSessions.delete(hostId);
  }

  /**
   * Gets a session image from the runner of a remote session's host. Resolves null for a local
   * session, when the host is offline, on timeout, or when the runner cannot read the image.
   */
  requestImage(connectionId: string, imageId: string): Promise<RemoteSessionImage | null> {
    const remote = parseRemoteConnectionId(connectionId);
    if (!remote || !this.openedSessions.get(remote.hostId)?.has(remote.sessionId)) {
      return Promise.resolve(null);
    }

    const requestId = crypto.randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingImages.delete(requestId);
        resolve(null);
      }, this.imageTimeoutMs);
      this.pendingImages.set(requestId, { hostId: remote.hostId, timer, resolve });

      if (!this.hub.sendToHost(remote.hostId, { type: 'image_request', requestId, imageId })) {
        clearTimeout(timer);
        this.pendingImages.delete(requestId);
        resolve(null);
      }
    });
  }

  private sendCommand(hostId: string, sessionId: string, command: HeadlessServerMessage): void {
    const sent = this.hub.sendToHost(hostId, {
      type: 'session_command',
      sessionId,
      // The protocol checks only the `type` of the command; the runner checks the rest.
      command: command as unknown as SessionCommandMessage['command'],
    });
    if (!sent) {
      throw new Error(`Host ${hostId} is not connected`);
    }
  }

  private handleImageResponse(hostId: string, message: ImageResponseMessage): void {
    const pending = this.pendingImages.get(message.requestId);
    if (!pending || pending.hostId !== hostId) {
      return;
    }
    clearTimeout(pending.timer);
    this.pendingImages.delete(message.requestId);
    if (!message.ok || !message.mimeType || message.dataBase64 === undefined) {
      pending.resolve(null);
      return;
    }
    pending.resolve({
      mimeType: message.mimeType,
      data: Buffer.from(message.dataBase64, 'base64'),
    });
  }

  private resolvePendingImages(hostId: string): void {
    for (const [requestId, pending] of this.pendingImages) {
      if (pending.hostId === hostId) {
        clearTimeout(pending.timer);
        this.pendingImages.delete(requestId);
        pending.resolve(null);
      }
    }
  }

  private getOpenedSessions(hostId: string): Set<string> {
    let opened = this.openedSessions.get(hostId);
    if (!opened) {
      opened = new Set();
      this.openedSessions.set(hostId, opened);
    }
    return opened;
  }
}
