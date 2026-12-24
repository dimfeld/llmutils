/** The deadlines of an idle or sleeping managed machine, from the provider settings. */
import {
  DEFAULT_MANAGED_MACHINE_IDLE_MINUTES,
  DEFAULT_MANAGED_MACHINE_SLEEP_RETENTION_HOURS,
  type TimConfig,
} from '$tim/configSchema.js';

export function getIdlePeriodMs(config: TimConfig): number {
  const minutes = config.managedMachines?.providers?.sprites?.idleMinutes;
  return (minutes ?? DEFAULT_MANAGED_MACHINE_IDLE_MINUTES) * 60_000;
}

export function getIdleDeadline(config: TimConfig, now: number): string {
  return new Date(now + getIdlePeriodMs(config)).toISOString();
}

export function getDeletionDeadline(config: TimConfig, now: number): string {
  const hours =
    config.managedMachines?.providers?.sprites?.sleepRetentionHours ??
    DEFAULT_MANAGED_MACHINE_SLEEP_RETENTION_HOURS;
  return new Date(now + hours * 60 * 60_000).toISOString();
}
