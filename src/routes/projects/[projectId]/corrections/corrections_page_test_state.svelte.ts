import type { CorrectOverview } from '$lib/remote/correct.remote.js';

const EMPTY: CorrectOverview = {
  refreshIntervalDays: null,
  settingRevision: 0,
  latestRun: null,
  reportRun: null,
};

// Reactive holder for the corrections page browser test. The mocked `getCorrectOverview` reads
// `loaded`, and its refresh() copies `server` to it, as a SvelteKit query does.
export const correctionsPageTestState = $state<{
  server: CorrectOverview;
  loaded: CorrectOverview;
  report: string;
}>({ server: EMPTY, loaded: EMPTY, report: '' });

export function setCorrectionsPageState(overview: Partial<CorrectOverview>, report = ''): void {
  correctionsPageTestState.server = { ...EMPTY, ...overview };
  correctionsPageTestState.loaded = correctionsPageTestState.server;
  correctionsPageTestState.report = report;
}
