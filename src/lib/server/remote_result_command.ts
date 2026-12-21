import type { ScheduledTaskResultCommandOutcome } from '$tim/db/scheduled_task.js';
import type {
  ScheduledTaskResultCommandDoneMessage,
  ScheduledTaskResultCommandMessage,
} from '$tim/runner/protocol.js';
import { MAX_COMMAND_DURATION_MS } from '$tim/scheduled_tasks/result_command.js';

import { HOST_REMOVED_ERROR, HostRequests } from './host_requests.js';
import type { RunnerHub, RunnerResultCommandHandler } from './runner_hub.js';

export const RESULT_COMMAND_OFFLINE_ERROR = 'The host was offline';
export const RESULT_COMMAND_DISCONNECT_ERROR = 'The host disconnected while the result command ran';
export const RESULT_COMMAND_TIMEOUT_ERROR =
  'The host did not report the end of the result command in time';

export type RemoteResultCommandResult =
  | { ok: true; outcome: ScheduledTaskResultCommandOutcome }
  | { ok: false; error: string };

/**
 * Sends result commands to runner hosts and waits for their end. A command is never sent again,
 * because tim does not know if it is safe to repeat.
 */
export class RemoteResultCommandClient implements RunnerResultCommandHandler {
  private readonly requests: HostRequests;

  constructor(
    hub: Pick<RunnerHub, 'sendToHost'>,
    private readonly options: { timeoutMs?: number } = {}
  ) {
    this.requests = new HostRequests(hub);
  }

  /** Always resolves. `ok` is false when the host did not report the end of the command. */
  async sendResultCommand(
    hostId: string,
    request: Omit<ScheduledTaskResultCommandMessage, 'type' | 'requestId' | 'channel'>
  ): Promise<RemoteResultCommandResult> {
    const result = await this.requests.send<ScheduledTaskResultCommandDoneMessage>(
      hostId,
      { type: 'scheduled_task_result_command', requestId: crypto.randomUUID(), ...request },
      {
        answerType: 'scheduled_task_result_command_done',
        timeoutMs: this.options.timeoutMs ?? MAX_COMMAND_DURATION_MS,
        timeoutError: RESULT_COMMAND_TIMEOUT_ERROR,
        disconnectError: RESULT_COMMAND_DISCONNECT_ERROR,
        offlineError: RESULT_COMMAND_OFFLINE_ERROR,
      }
    );
    if (!result.answered) return { ok: false, error: result.error };
    const { exitCode, output, error } = result.message;
    return { ok: true, outcome: { exitCode, output, error } };
  }

  handleResultCommandDone(hostId: string, message: ScheduledTaskResultCommandDoneMessage): void {
    this.requests.handleAnswer(hostId, message);
  }

  handleHostReady(hostId: string): void {
    // When a new connection replaces an old one, the hub does not call `handleHostDisconnected()`.
    this.requests.failAll(hostId);
  }

  handleHostDisconnected(hostId: string): void {
    this.requests.failAll(hostId);
  }

  handleHostRemoved(hostId: string): void {
    this.requests.failAll(hostId, HOST_REMOVED_ERROR);
  }
}
