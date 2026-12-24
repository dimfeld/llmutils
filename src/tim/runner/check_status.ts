/** The results of `tim runner check`. The server reads them from a managed machine. */
export const RUNNER_CHECK_STATUSES = ['ok', 'not_configured', 'unreachable', 'refused'] as const;
export type RunnerCheckStatus = (typeof RUNNER_CHECK_STATUSES)[number];
