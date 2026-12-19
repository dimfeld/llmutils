/**
 * The cron schedule of a scheduled task. `Bun` does not exist in the browser, so browser code must
 * not import this module.
 */

/** `@types/bun` does not declare the third parameter yet. */
type CronParse = (expression: string, relativeDate: Date, options: { tz: string }) => Date | null;

const cronParse = Bun.cron.parse as CronParse;

export type ScheduleErrorCode = 'invalid_expression' | 'unknown_timezone' | 'never_occurs';

export class ScheduleError extends Error {
  constructor(
    readonly code: ScheduleErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'ScheduleError';
  }
}

export interface Schedule {
  /** Five fields (minute, hour, day, month, weekday), or a nickname such as `@daily`. */
  cron: string;
  /** An IANA time zone name, such as `America/New_York`. */
  timezone: string;
}

function assertKnownTimezone(timezone: string): void {
  // A missing value would silently select the time zone of the system.
  if (!timezone?.trim()) {
    throw new ScheduleError('unknown_timezone', 'A time zone is necessary');
  }
  try {
    cronParse('* * * * *', new Date(0), { tz: timezone });
  } catch {
    throw new ScheduleError('unknown_timezone', `Unknown time zone: ${timezone}`);
  }
}

/**
 * The first time of the schedule after `from`. Throws a `ScheduleError` when the schedule is not
 * valid.
 */
export function getNextRunAt(schedule: Schedule, from: Date = new Date()): Date {
  assertKnownTimezone(schedule.timezone);
  let next: Date | null;
  try {
    next = cronParse(schedule.cron, from, { tz: schedule.timezone });
  } catch (err) {
    const reason = (err as Error).message.replace(/^Invalid cron expression: /, '');
    throw new ScheduleError(
      'invalid_expression',
      `Invalid cron expression "${schedule.cron}": ${reason}`
    );
  }
  if (!next) {
    throw new ScheduleError('never_occurs', `The schedule "${schedule.cron}" never occurs`);
  }
  return next;
}

/** Throws a `ScheduleError` when the schedule is not valid. */
export function validateSchedule(schedule: Schedule): void {
  getNextRunAt(schedule);
}

/** The next `count` times of the schedule after `from`, earliest first. */
export function getNextRunTimes(
  schedule: Schedule,
  count: number,
  from: Date = new Date()
): Date[] {
  const times: Date[] = [];
  let previous = from;
  while (times.length < count) {
    previous = getNextRunAt(schedule, previous);
    times.push(previous);
  }
  return times;
}
