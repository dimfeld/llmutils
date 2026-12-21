import type { ScheduledTaskResultCommandOutcome } from '../db/scheduled_task.js';
import { resolveLaunchDirectory } from '../launch/launch_request.js';
import {
  buildStartFailure,
  executeResultCommand,
  type ResultCommandExecution,
  type ResultCommandOptions,
} from '../scheduled_tasks/result_command.js';
import type { RunnerToServerMessage, ScheduledTaskResultCommandMessage } from './protocol.js';

export interface RunnerResultCommandHandlerOptions {
  /** Sends a message to the server. Returns false when the connection is not ready. */
  send: (message: RunnerToServerMessage) => boolean;
  /** Replaces the limits of the command, for tests. */
  commandOptions?: ResultCommandOptions;
}

/**
 * Runs the result commands of scheduled task runs on the runner host, and sends how they ended. The
 * server fails a command when the connection closes, so an answer that cannot be sent is not kept.
 */
export class RunnerResultCommandHandler {
  private readonly active = new Set<ResultCommandExecution>();

  constructor(private readonly options: RunnerResultCommandHandlerOptions) {}

  async handleResultCommand(message: ScheduledTaskResultCommandMessage): Promise<void> {
    const { requestId, runId } = message;
    const outcome = await this.run(message);
    this.options.send({
      type: 'scheduled_task_result_command_done',
      requestId,
      runId,
      ...outcome,
    });
  }

  /** Stop the active commands, because no process would enforce their time limit. */
  stop(): void {
    for (const execution of this.active) {
      execution.kill('SIGTERM');
    }
  }

  private async run({
    command,
    input,
    path,
    taskName,
    runId,
  }: ScheduledTaskResultCommandMessage): Promise<ScheduledTaskResultCommandOutcome> {
    let cwd: string;
    try {
      cwd = resolveLaunchDirectory(path);
    } catch (err) {
      return buildStartFailure(err);
    }
    const execution = executeResultCommand(
      { command, cwd, input, taskName, runId },
      this.options.commandOptions
    );
    this.active.add(execution);
    try {
      return await execution.ended;
    } finally {
      this.active.delete(execution);
    }
  }
}
