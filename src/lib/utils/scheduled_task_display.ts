import type { ScheduledTaskRunReason, ScheduledTaskRunStatus } from '$tim/db/scheduled_task.js';

export const RUN_STATUS_DISPLAY: Record<ScheduledTaskRunStatus, { label: string; class: string }> =
  {
    running: { label: 'Running', class: 'text-sky-700 dark:text-sky-400' },
    completed: { label: 'Completed', class: 'text-green-700 dark:text-green-400' },
    failed: { label: 'Failed', class: 'text-red-700 dark:text-red-400' },
    interrupted: { label: 'Interrupted', class: 'text-amber-700 dark:text-amber-400' },
  };

export const RUN_REASON_LABELS: Record<ScheduledTaskRunReason, string> = {
  schedule: 'on schedule',
  manual: 'started manually',
};

/** A time in the time zone of the schedule, with the name of the zone. */
export function formatTimeInZone(iso: string, timeZone: string): string {
  return new Date(iso).toLocaleString(undefined, {
    timeZone,
    weekday: 'short',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });
}

/** A time in the time zone of the browser. */
export function formatTime(iso: string): string {
  return new Date(iso).toLocaleString();
}
