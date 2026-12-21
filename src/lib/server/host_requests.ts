import type { RunnerToServerMessage, ServerToRunnerMessage } from '$tim/runner/protocol.js';

import type { RunnerHub } from './runner_hub.js';

export const HOST_REMOVED_ERROR = 'The host was removed or its token was revoked.';

type RequestMessage = ServerToRunnerMessage & { requestId: string };
type AnswerMessage = RunnerToServerMessage & { requestId: string };

/** The answer of the host, or the reason why there is none. */
export type HostRequestOutcome<T extends AnswerMessage> =
  | { answered: true; message: T }
  | { answered: false; error: string };

export interface HostRequestOptions<T extends AnswerMessage> {
  answerType: T['type'];
  timeoutMs: number;
  timeoutError: string;
  disconnectError: string;
  /** The error when the host is not connected at the start. */
  offlineError?: string;
}

interface PendingRequest {
  hostId: string;
  answerType: AnswerMessage['type'];
  disconnectError: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (outcome: HostRequestOutcome<AnswerMessage>) => void;
}

/**
 * Requests to runner hosts that are sent only one time. The owner must call `failAll()` when the
 * connection of a host closes, and when a new connection is ready.
 */
export class HostRequests {
  private readonly pending = new Map<string, PendingRequest>();

  constructor(private readonly hub: Pick<RunnerHub, 'sendToHost'>) {}

  /** Always resolves. */
  send<T extends AnswerMessage>(
    hostId: string,
    request: RequestMessage,
    options: HostRequestOptions<T>
  ): Promise<HostRequestOutcome<T>> {
    const { requestId } = request;
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => this.settle(requestId, { answered: false, error: options.timeoutError }),
        options.timeoutMs
      );
      this.pending.set(requestId, {
        hostId,
        answerType: options.answerType,
        disconnectError: options.disconnectError,
        timer,
        // `handleAnswer()` checks the type of the answer.
        resolve: resolve as PendingRequest['resolve'],
      });
      if (!this.hub.sendToHost(hostId, request)) {
        const error = options.offlineError ?? 'The host is not connected.';
        this.settle(requestId, { answered: false, error });
      }
    });
  }

  handleAnswer(hostId: string, message: AnswerMessage): void {
    const pending = this.pending.get(message.requestId);
    if (pending?.hostId === hostId && pending.answerType === message.type) {
      this.settle(message.requestId, { answered: true, message });
    }
  }

  /** Fails the pending requests of a host. The default error is the disconnect error of each. */
  failAll(hostId: string, error?: string): void {
    for (const [requestId, pending] of this.pending) {
      if (pending.hostId === hostId) {
        this.settle(requestId, { answered: false, error: error ?? pending.disconnectError });
      }
    }
  }

  private settle(requestId: string, outcome: HostRequestOutcome<AnswerMessage>): void {
    const pending = this.pending.get(requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(requestId);
    pending.resolve(outcome);
  }
}
