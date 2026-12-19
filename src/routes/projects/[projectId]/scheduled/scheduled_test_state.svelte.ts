import type {
  BoardflowListsResult,
  SchedulePreview,
  ScheduledTaskProposalGroup,
  ScheduledTaskOverview,
  ScheduledTaskRunDetail,
  ScheduledTaskRunSummary,
} from '$lib/remote/scheduled_tasks.remote.js';

/** Has the parts of a SvelteKit query that the pages use. refresh() reads what is on the server. */
export class TestQuery<T> {
  current = $state.raw<T | undefined>();
  error = $state.raw<Error | undefined>();
  server: T | Error | undefined;

  refresh = async (): Promise<void> => {
    if (this.server instanceof Error) {
      this.error = this.server;
      throw this.server;
    }
    this.error = undefined;
    this.current = this.server;
  };

  /** Change the server. The page shows it at once, or after its next refresh. */
  set(value: T | Error | undefined, options: { load: boolean } = { load: true }): void {
    this.server = value;
    if (options.load) {
      this.current = value instanceof Error ? undefined : value;
      this.error = value instanceof Error ? value : undefined;
    }
  }
}

export const scheduledTestState = {
  overview: new TestQuery<ScheduledTaskOverview>(),
  runs: new TestQuery<ScheduledTaskRunSummary[]>(),
  run: new TestQuery<ScheduledTaskRunDetail | null>(),
  proposals: new TestQuery<ScheduledTaskProposalGroup[]>(),
  boardflowLists: new TestQuery<BoardflowListsResult>(),
  preview: (_schedule: { cron: string; timezone: string }): SchedulePreview => ({
    status: 'ok',
    times: [],
  }),
};
