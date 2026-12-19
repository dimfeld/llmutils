import type { Database } from 'bun:sqlite';

import { warn } from '../../logging.js';
import type { TimConfig } from '../configSchema.js';
import {
  getScheduledTask,
  interruptScheduledTaskRun,
  type ScheduledTaskInboxItemInput,
  type ScheduledTaskResultCommandOutcome,
  type ScheduledTaskRunRow,
} from '../db/scheduled_task.js';
import { sendNotification } from '../notifications.js';
import { toPlainLine } from '../utils/markdown.js';
import type { ScheduledTaskOutput } from './output.js';

const MAX_SUMMARY_LENGTH = 200;

export function getRunName(db: Database, run: ScheduledTaskRunRow): string {
  return getScheduledTask(db, run.scheduled_task_id)?.name ?? 'Scheduled task';
}

function toExcerpt(text: string): string {
  const line = toPlainLine(text);
  return line.length > MAX_SUMMARY_LENGTH ? `${line.slice(0, MAX_SUMMARY_LENGTH - 1)}…` : line;
}

/** The inbox item of a failed or interrupted run. */
export function buildErrorNotice(
  db: Database,
  run: ScheduledTaskRunRow,
  error: string
): ScheduledTaskInboxItemInput {
  return { title: `${getRunName(db, run)} did not complete`, summary: toExcerpt(error) };
}

/** The inbox item of a valid result, or undefined when the settings of the run do not want one. */
export function buildResultNotice(
  db: Database,
  run: ScheduledTaskRunRow,
  output: ScheduledTaskOutput
): ScheduledTaskInboxItemInput | undefined {
  const count = output.proposals.length;
  if (count === 0 && output.nothingToReport && !run.notify_when_empty) {
    return undefined;
  }
  const name = getRunName(db, run);
  return {
    title: count === 0 ? name : `${name}: ${count} ${count === 1 ? 'proposal' : 'proposals'}`,
    summary: toExcerpt(output.summary),
  };
}

/** The inbox item of a result command that failed. The result of the run is still available. */
export function buildCommandErrorNotice(
  db: Database,
  run: ScheduledTaskRunRow,
  { exitCode, output, error }: ScheduledTaskResultCommandOutcome
): ScheduledTaskInboxItemInput {
  const lastLine = output.trimEnd().split('\n').at(-1);
  return {
    title: `${getRunName(db, run)}: the result command failed`,
    summary: toExcerpt(error ?? `Exit code ${exitCode}${lastLine ? `: ${lastLine}` : ''}`),
  };
}

/** Send the notification of an inbox item. A failure is only a warning. */
export async function notifyUser(
  config: TimConfig,
  notice: ScheduledTaskInboxItemInput,
  options: { errorMessage?: string; cwd?: string } = {}
): Promise<void> {
  try {
    await sendNotification(config, {
      command: 'scheduled-task',
      event: 'scheduled_task_result',
      status: options.errorMessage === undefined ? 'success' : 'error',
      message: `tim scheduled task: ${notice.title}`,
      ...options,
    });
  } catch (err) {
    warn(`Could not send the notification: ${err as Error}`);
  }
}

/** End a run whose process is gone, and tell the user. Returns false when it had already ended. */
export function interruptRunWithNotice(
  db: Database,
  run: ScheduledTaskRunRow,
  error: string
): boolean {
  return interruptScheduledTaskRun(db, run.id, {
    error,
    inboxItem: buildErrorNotice(db, run, error),
  });
}
