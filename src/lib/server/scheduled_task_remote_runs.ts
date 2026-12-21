import type { Database } from 'bun:sqlite';

import {
  completeScheduledTaskRun,
  failScheduledTaskRun,
  getScheduledTaskRun,
  heartbeatScheduledTaskRun,
  type ScheduledTaskInboxItemInput,
  type ScheduledTaskRunRow,
} from '$tim/db/scheduled_task.js';
import { retryOnSqliteBusy } from '$tim/db/sqlite_retry.js';
import type { ScheduledTaskResultMessage } from '$tim/runner/protocol.js';
import {
  parseScheduledTaskOutput,
  type ScheduledTaskOutputResult,
} from '$tim/scheduled_tasks/output.js';
import { buildErrorNotice, buildResultNotice } from '$tim/scheduled_tasks/run_notice.js';

import type { RemoteResultCommandClient } from './remote_result_command.js';
import type {
  RunnerHub,
  RunnerScheduledTaskHandler,
  RunnerScheduledTaskMessage,
} from './runner_hub.js';
import { notifyForRemoteRun, runResultCommandOnHost } from './scheduled_task_remote_command.js';

interface StoredEnd {
  /** Undefined when the settings of the run do not want an inbox item. */
  notice?: ScheduledTaskInboxItemInput;
  /** Undefined for a valid result. */
  error?: string;
  /** The reserved row of an automatic result command that must start now. */
  commandRun?: ScheduledTaskRunRow;
}

/** Stores what runner hosts report about their scheduled task runs. */
export class RemoteScheduledTaskRuns implements RunnerScheduledTaskHandler {
  constructor(
    private readonly db: Database,
    private readonly remote: { hub: RunnerHub; resultCommandClient: RemoteResultCommandClient },
    private readonly options: { onInboxChange?: (projectId: number) => void } = {}
  ) {}

  async handleScheduledTaskMessage(
    hostId: string,
    message: RunnerScheduledTaskMessage
  ): Promise<void> {
    const run = this.getActiveRun(hostId, message.runId);
    if (message.type === 'scheduled_task_heartbeat') {
      if (run) heartbeatScheduledTaskRun(this.db, run.id);
      return;
    }

    // When this throws, there is no ack, so the host sends the result again after a reconnect.
    const end = run && (await this.storeResult(run, message));
    // The host keeps a result until this answer, so also confirm a result that nobody wants.
    this.remote.hub.sendToHost(hostId, { type: 'scheduled_task_result_ack', runId: message.runId });
    if (run && end) {
      this.options.onInboxChange?.(run.project_id);
      await this.finishEnd(run, end);
    }
  }

  /** Run the automatic result command, and send at most one notification, as for a server run. */
  private async finishEnd(
    run: ScheduledTaskRunRow,
    { notice, error, commandRun }: StoredEnd
  ): Promise<void> {
    if (commandRun) {
      const commandNotice = await runResultCommandOnHost(this.db, this.remote, commandRun);
      this.options.onInboxChange?.(run.project_id);
      if (commandNotice) {
        // This replaced the inbox item of the result.
        const { summary, title } = commandNotice;
        await notifyForRemoteRun(this.db, run, commandNotice, summary ?? title);
        return;
      }
    }
    if (notice) await notifyForRemoteRun(this.db, run, notice, error);
  }

  private getActiveRun(hostId: string, runId: number): ScheduledTaskRunRow | null {
    const run = getScheduledTaskRun(this.db, runId);
    return run?.status === 'running' && run.host_id === hostId ? run : null;
  }

  /** Returns null when the run ended before. The DB functions change only an active run. */
  private async storeResult(
    run: ScheduledTaskRunRow,
    message: ScheduledTaskResultMessage
  ): Promise<StoredEnd | null> {
    const result = parseResult(run, message);
    const label = `end scheduled task run ${run.id}`;
    if (result.ok) {
      const notice = buildResultNotice(this.db, run, result.output);
      const hasCommand = run.result_command !== null && run.result_command_mode === 'automatic';
      // The command runs on the host, but this process waits for its end and stores it.
      const commandPid = hasCommand ? process.pid : undefined;
      const isStored = await retryOnSqliteBusy(
        () =>
          completeScheduledTaskRun(this.db, run.id, {
            ...result.output,
            inboxItem: notice,
            commandPid,
          }),
        { label }
      );
      if (!isStored) return null;
      const commandRun = hasCommand ? getScheduledTaskRun(this.db, run.id)! : undefined;
      return { notice, commandRun };
    }
    const error = result.errors.join('\n');
    const notice = buildErrorNotice(this.db, run, error);
    const isStored = await retryOnSqliteBusy(
      () => failScheduledTaskRun(this.db, run.id, { error, inboxItem: notice }),
      { label }
    );
    return isStored ? { notice, error } : null;
  }
}

/** The host checked its result, but the contract of the server decides. */
function parseResult(
  run: ScheduledTaskRunRow,
  { ok, output, error }: ScheduledTaskResultMessage
): ScheduledTaskOutputResult {
  if (!ok) {
    return { ok: false, errors: [error || 'The run failed on the host without an error text'] };
  }
  const result = parseScheduledTaskOutput(JSON.stringify(output ?? null), {
    proposalTypes: run.proposal_types,
    outputSchema: run.output_schema,
  });
  return result.ok
    ? result
    : { ok: false, errors: ['The host sent a result that is not valid:', ...result.errors] };
}
