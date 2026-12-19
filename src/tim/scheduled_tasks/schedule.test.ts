import { afterEach, describe, expect, test } from 'vitest';

import {
  getNextRunAt,
  getNextRunTimes,
  ScheduleError,
  validateSchedule,
  type ScheduleErrorCode,
} from './schedule.js';

const NEW_YORK = 'America/New_York';

function nextIso(cron: string, timezone: string, from: string): string {
  return getNextRunAt({ cron, timezone }, new Date(from)).toISOString();
}

describe('schedule', () => {
  const originalTz = process.env.TZ;

  afterEach(() => {
    if (originalTz === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = originalTz;
    }
  });

  test('supports named days', () => {
    // 2026-12-18 is a Friday.
    const times = getNextRunTimes(
      { cron: '0 9 * * MON-FRI', timezone: 'UTC' },
      3,
      new Date('2026-12-17T12:00:00Z')
    );
    expect(times.map((time) => time.toISOString())).toEqual([
      '2026-12-18T09:00:00.000Z',
      '2026-12-21T09:00:00.000Z',
      '2026-12-22T09:00:00.000Z',
    ]);
  });

  test('supports nicknames', () => {
    expect(nextIso('@daily', NEW_YORK, '2026-12-17T12:00:00Z')).toBe('2026-12-18T05:00:00.000Z');
    expect(nextIso('@hourly', 'UTC', '2026-12-17T12:30:00Z')).toBe('2026-12-17T13:00:00.000Z');
  });

  test('gives a time that is strictly after the start', () => {
    expect(nextIso('0 9 * * *', 'UTC', '2026-12-17T09:00:00Z')).toBe('2026-12-18T09:00:00.000Z');
  });

  test.each(['UTC', 'Asia/Tokyo', 'America/Los_Angeles'])(
    'uses the time zone of the schedule when the system has %s',
    (systemZone) => {
      process.env.TZ = systemZone;
      const from = '2026-12-17T12:00:00Z';
      expect(nextIso('0 9 * * *', NEW_YORK, from)).toBe('2026-12-17T14:00:00.000Z');
      expect(nextIso('0 9 * * *', 'Asia/Tokyo', from)).toBe('2026-12-18T00:00:00.000Z');
    }
  );

  test('moves a time that does not exist when the clock goes forward', () => {
    const times = getNextRunTimes(
      { cron: '30 2 * * *', timezone: NEW_YORK },
      3,
      new Date('2026-03-07T00:00:00Z')
    );
    expect(times.map((time) => time.toISOString())).toEqual([
      '2026-03-07T07:30:00.000Z',
      // 03:30 EDT, because 02:30 does not exist on this day.
      '2026-03-08T07:30:00.000Z',
      '2026-03-09T06:30:00.000Z',
    ]);
  });

  test('gives a repeated time only once when the clock goes back', () => {
    const times = getNextRunTimes(
      { cron: '30 1 * * *', timezone: NEW_YORK },
      3,
      new Date('2026-10-31T12:00:00Z')
    );
    expect(times.map((time) => time.toISOString())).toEqual([
      '2026-11-01T05:30:00.000Z',
      '2026-11-02T06:30:00.000Z',
      '2026-11-03T06:30:00.000Z',
    ]);
  });

  test.each<[string, string, ScheduleErrorCode, string]>([
    ['every day', 'UTC', 'invalid_expression', 'Invalid cron expression "every day": expected 5'],
    ['61 * * * *', 'UTC', 'invalid_expression', 'out of range'],
    ['* * * * * *', 'UTC', 'invalid_expression', 'too many fields'],
    ['', 'UTC', 'invalid_expression', 'Invalid cron expression'],
    ['0 9 * * *', 'Mars/Base', 'unknown_timezone', 'Unknown time zone: Mars/Base'],
    ['0 9 * * *', '', 'unknown_timezone', 'A time zone is necessary'],
    ['0 9 * * *', '  ', 'unknown_timezone', 'A time zone is necessary'],
    ['0 0 31 2 *', 'UTC', 'never_occurs', 'The schedule "0 0 31 2 *" never occurs'],
  ])('refuses "%s" in "%s"', (cron, timezone, code, message) => {
    let error: unknown;
    try {
      validateSchedule({ cron, timezone });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ScheduleError);
    expect(error).toMatchObject({ code, message: expect.stringContaining(message) });
  });

  test('accepts a valid schedule', () => {
    expect(() => validateSchedule({ cron: '0 9 * * 1', timezone: NEW_YORK })).not.toThrow();
  });
});
