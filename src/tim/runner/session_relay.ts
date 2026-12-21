import * as fs from 'node:fs/promises';

import { getSessionImageMimeType, resolveSessionImagePath } from '../../common/session_images.js';
import type { HeadlessMessage, HeadlessServerMessage } from '../../logging/headless_protocol.js';
import {
  SessionDiscoveryClient,
  type DiscoveryLogger,
  type SessionDiscoveryClientOptions,
  type SessionDiscoverySink,
} from '../session_server/discovery.js';
import {
  RELAYED_SESSION_COMMAND_TYPES,
  type ImageRequestMessage,
  type ImageResponseMessage,
  type RunnerToServerMessage,
  type SessionCommandMessage,
  type SessionFrameMessage,
} from './protocol.js';

/** Largest session image that the relay sends to the server. */
export const DEFAULT_RELAY_MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export interface SessionRelayOptions {
  /**
   * Sends a message to the server. Returns false when the server link is not ready; the message
   * is then dropped, because the sessions replay their history after the next `welcome`.
   */
  send: (message: RunnerToServerMessage) => boolean;
  discoveryOptions?: SessionDiscoveryClientOptions;
  logger?: DiscoveryLogger;
  /** The session image directory. Default: the image cache of this machine. */
  imageDir?: string;
  maxImageBytes?: number;
}

/**
 * Relays the tim sessions of this machine to the server over the `tim runner` connection.
 *
 * Discovery runs all the time. While the server link is down, nothing is sent or kept. After each
 * `welcome`, `handleWelcome()` sends the list of tracked sessions and reconnects to every session,
 * so that each one sends its full history again.
 */
export class SessionRelay {
  private readonly discovery: SessionDiscoveryClient;
  private readonly senders = new Map<string, (message: HeadlessServerMessage) => void>();
  private readonly logger: DiscoveryLogger;

  constructor(private readonly options: SessionRelayOptions) {
    this.logger = options.logger ?? console;
    const sink: SessionDiscoverySink = {
      connect: (sessionId, send, startedAt) => {
        this.senders.set(sessionId, send);
        this.options.send({ type: 'session_open', sessionId, startedAt });
      },
      message: (sessionId, message: HeadlessMessage) => {
        this.options.send({
          type: 'session_frame',
          sessionId,
          // The protocol checks only the `type` of the frame; the server checks the rest.
          frame: message as unknown as SessionFrameMessage['frame'],
        });
      },
      disconnect: (sessionId) => {
        this.senders.delete(sessionId);
        this.options.send({ type: 'session_closed', sessionId });
      },
      // `session_open` already tells the server to replace the earlier transcript.
      dismiss: () => {},
      // The runner keeps no transcripts. `reconnectAll()` forces the replay path.
      hasOfflineSession: () => false,
    };
    this.discovery = new SessionDiscoveryClient(sink, {
      logger: this.logger,
      ...options.discoveryOptions,
    });
  }

  start(): Promise<void> {
    return this.discovery.start();
  }

  stop(): void {
    this.discovery.stop();
    this.senders.clear();
  }

  /** The server link is ready: sync the session list, then replay every session. */
  handleWelcome(): void {
    this.options.send({ type: 'session_sync', sessionIds: this.discovery.getTrackedSessionIds() });
    this.discovery.reconnectAll();
  }

  handleSessionCommand(message: SessionCommandMessage): void {
    const send = this.senders.get(message.sessionId);
    if (!send) {
      this.logger.warn(
        `[session_relay] Ignoring a command for session ${message.sessionId}, which this host does not track`
      );
      return;
    }
    if (!RELAYED_SESSION_COMMAND_TYPES.has(message.command.type)) {
      this.logger.warn(
        `[session_relay] Ignoring a "${message.command.type}" command, which is not allowed`
      );
      return;
    }
    try {
      send(message.command as unknown as HeadlessServerMessage);
    } catch (err) {
      // For example while `reconnectAll()` replaces the connection to the session.
      this.logger.warn(
        `[session_relay] Failed to send a command to session ${message.sessionId}`,
        err
      );
    }
  }

  async handleImageRequest(message: ImageRequestMessage): Promise<void> {
    this.options.send(await this.readImage(message));
  }

  private async readImage(message: ImageRequestMessage): Promise<ImageResponseMessage> {
    const fail = (error: string): ImageResponseMessage => ({
      type: 'image_response',
      requestId: message.requestId,
      ok: false,
      error,
    });

    const imagePath = resolveSessionImagePath(message.imageId, this.options.imageDir);
    const mimeType = getSessionImageMimeType(message.imageId);
    if (imagePath === undefined || mimeType === undefined) {
      return fail('Invalid image ID');
    }

    let stat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      stat = await fs.lstat(imagePath);
    } catch {
      return fail('Image not found');
    }
    if (!stat.isFile()) {
      return fail('Image not found');
    }
    const maxBytes = this.options.maxImageBytes ?? DEFAULT_RELAY_MAX_IMAGE_BYTES;
    if (stat.size > maxBytes) {
      return fail(`Image is too large (${stat.size} bytes, the maximum is ${maxBytes})`);
    }

    try {
      const data = await fs.readFile(imagePath);
      return {
        type: 'image_response',
        requestId: message.requestId,
        ok: true,
        mimeType,
        dataBase64: data.toString('base64'),
      };
    } catch {
      return fail('Image not found');
    }
  }
}
