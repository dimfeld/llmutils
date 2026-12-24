import { SvelteMap } from 'svelte/reactivity';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import { goto } from '$app/navigation';
import { runCorrect, startCorrectReview } from '#lib/remote/correct.remote.js';
import type { CorrectRunSummary } from '#lib/remote/correct.remote.js';
import { updateProjectSetting } from '#lib/remote/project_settings.remote.js';
import type { SessionData } from '#lib/types/session.js';
import {
  correctionsPageTestState as state,
  setCorrectionsPageState,
} from './corrections_page_test_state.svelte.js';
import CorrectionsPage from './+page.svelte';

const sessions = {
  sessions: new SvelteMap<string, Partial<SessionData>>(),
  sessionsByPlanUuid: new SvelteMap(),
  sessionsByPrUrl: new SvelteMap(),
};

vi.mock(
  '#lib/remote/launch_state.remote.js',
  () => import('#lib/test-utils/launch_state_mock.svelte.js')
);
// SvelteKit's client runtime also imports `afterNavigate`.
vi.mock('$app/navigation', () => ({
  refreshAll: vi.fn(),
  goto: vi.fn(),
  afterNavigate: vi.fn(),
}));
vi.mock('#lib/remote/boardflow_inbox.remote.js', () => ({ startBoardflowInboxChat: vi.fn() }));
vi.mock('#lib/remote/plan_actions.remote.js', () => ({ startChat: vi.fn() }));
vi.mock('#lib/remote/review_thread_actions.remote.js', () => ({ startPrChat: vi.fn() }));
vi.mock('#lib/remote/trunk_chat_actions.remote.js', () => ({ startTrunkChat: vi.fn() }));
vi.mock('#lib/remote/project_settings.remote.js', () => ({ updateProjectSetting: vi.fn() }));
vi.mock('#lib/stores/session_windows.svelte.js', () => ({
  useSessionWindows: () => ({ open: vi.fn() }),
}));
vi.mock('#lib/stores/session_state.svelte.js', () => ({ useSessionManager: () => sessions }));
vi.mock('#lib/remote/correct.remote.js', async () => {
  const { correctionsPageTestState } = await import('./corrections_page_test_state.svelte.js');
  return {
    getCorrectOverview: () =>
      Object.assign(Promise.resolve(correctionsPageTestState.loaded), {
        refresh: async () => {
          correctionsPageTestState.loaded = correctionsPageTestState.server;
        },
      }),
    getCorrectReport: async () => correctionsPageTestState.report,
    runCorrect: vi.fn(),
    startCorrectReview: vi.fn(),
  };
});

function run(overrides: Partial<CorrectRunSummary> = {}): CorrectRunSummary {
  return {
    id: 1,
    status: 'completed',
    startedAt: '2026-12-10T10:00:00.000Z',
    finishedAt: '2026-12-10T10:05:00.000Z',
    summary: '2 classes wait for a decision: 1 new, 1 returned.',
    error: null,
    ...overrides,
  };
}

const ACTIVE = run({ id: 2, status: 'running', finishedAt: null, summary: null });
const runButton = page.getByRole('button', { name: 'Run now' });
const reviewButton = page.getByRole('button', { name: 'Review with agent' });

describe('Corrections page', () => {
  let unmount: (() => unknown) | undefined;

  function renderPage(hasPrimaryWorkspace = true): void {
    unmount = render(CorrectionsPage, {
      props: {
        data: {
          projectId: '7',
          chatExecutorOptions: [{ executor: 'claude-code', model: 'opus' }],
          hasPrimaryWorkspace,
        },
      } as never,
    }).unmount;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    sessions.sessions.clear();
  });

  afterEach(async () => {
    await unmount?.();
    vi.restoreAllMocks();
  });

  test('without a report, starts the first run', async () => {
    setCorrectionsPageState({});
    vi.mocked(runCorrect).mockImplementation((async () => {
      state.server = { ...state.server, latestRun: ACTIVE };
      return { status: 'started', runId: 2 };
    }) as never);
    renderPage();
    await expect.element(page.getByText('There was no run yet.')).toBeVisible();
    await expect.element(page.getByText(/There is no report yet/)).toBeVisible();
    await expect.element(reviewButton).not.toBeInTheDocument();

    await runButton.click();
    expect(runCorrect).toHaveBeenCalledExactlyOnceWith({ projectId: 7 });
    await expect.element(page.getByRole('button', { name: 'Running...' })).toBeDisabled();
  });

  test('shows the report as safe Markdown, with GitHub links in a new tab', async () => {
    setCorrectionsPageState(
      { latestRun: run(), reportRun: run() },
      [
        '# Repeated findings',
        '[PR #1](https://github.com/owner/repo/pull/1)',
        '<script>window.hacked = true</script>',
        '<img src="x" onerror="window.hacked = true">',
        '[bad](javascript:window.hacked=true)',
      ].join('\n\n')
    );
    renderPage();
    const report = page.getByRole('region', { name: 'Report' });
    await expect.element(page.getByRole('heading', { name: 'Repeated findings' })).toBeVisible();
    await expect.element(report.getByText(/Report of the run from/)).toBeVisible();
    const link = page.getByRole('link', { name: 'PR #1' });
    await expect.element(link).toHaveAttribute('target', '_blank');
    expect(report.element().querySelector('script, img, [onerror]')).toBeNull();
    expect(report.element().querySelector('a[href^="javascript:"]')).toBeNull();
    for (const name of [/accept/i, /reject/i]) {
      expect(page.getByRole('button', { name }).elements()).toEqual([]);
    }
  });

  test('shows the end of an active run, and keeps the earlier report', async () => {
    const setInterval = vi.spyOn(window, 'setInterval');
    setCorrectionsPageState({ latestRun: ACTIVE, reportRun: run() }, '# Earlier report');
    renderPage();
    await expect.element(page.getByRole('status')).toHaveTextContent('Working...');
    await expect.element(page.getByRole('button', { name: 'Running...' })).toBeDisabled();
    await expect.element(page.getByRole('heading', { name: 'Earlier report' })).toBeVisible();

    state.server = {
      ...state.server,
      latestRun: { ...ACTIVE, status: 'failed', error: 'The model has no quota' },
    };
    const poll = setInterval.mock.calls.find(([, delay]) => delay === 10_000)?.[0];
    (poll as () => void)();
    await expect.element(page.getByText('The model has no quota')).toBeVisible();
    await expect.element(runButton).toBeEnabled();
    await expect.element(page.getByRole('heading', { name: 'Earlier report' })).toBeVisible();
  });

  test('cannot run without a primary workspace', async () => {
    setCorrectionsPageState({});
    renderPage(false);
    await expect.element(page.getByText(/has no primary workspace/)).toBeVisible();
    await expect.element(runButton).toBeDisabled();
  });

  test('starts a review chat without a prompt, and opens its session', async () => {
    setCorrectionsPageState({ latestRun: run(), reportRun: run() }, '# Report');
    vi.mocked(startCorrectReview).mockResolvedValueOnce({
      status: 'nothing_to_review',
      message: 'No class of the latest report waits for a decision.',
    });
    vi.mocked(startCorrectReview).mockResolvedValueOnce({ status: 'started', chatId: 'chat-1' });
    renderPage();
    await reviewButton.click();
    await expect.element(page.getByRole('dialog')).toBeVisible();
    expect(page.getByRole('textbox', { name: 'Initial prompt' }).elements()).toEqual([]);
    await page.getByRole('button', { name: /^opus/ }).click();
    await expect.element(page.getByRole('alert')).toHaveTextContent('waits for a decision');

    await reviewButton.click();
    await page.getByRole('button', { name: /^opus/ }).click();
    await expect.poll(() => vi.mocked(startCorrectReview).mock.calls).toHaveLength(2);
    expect(startCorrectReview).toHaveBeenLastCalledWith({
      projectId: 7,
      executor: 'claude-code',
      model: 'opus',
    });
    sessions.sessions.set('conn-1', {
      connectionId: 'conn-1',
      sessionInfo: { command: 'chat', projectChatId: 'chat-1' },
    } as unknown as Partial<SessionData>);
    await expect.poll(() => vi.mocked(goto).mock.calls).toEqual([['/projects/7/sessions/conn-1']]);
  });

  test('saves the interval, and a poll does not remove what the user typed', async () => {
    setCorrectionsPageState({ refreshIntervalDays: 7, settingRevision: 3 });
    renderPage();
    const input = page.getByRole('textbox', { name: 'Days between automatic runs' });
    const save = page.getByRole('button', { name: 'Save' });
    await expect.element(input).toHaveValue('7');
    await expect.element(save).toBeDisabled();

    await input.fill('1.5');
    state.loaded = { ...state.server };
    await save.click();
    await expect.element(page.getByRole('alert')).toHaveTextContent('whole number');
    await expect.element(input).toHaveValue('1.5');
    expect(updateProjectSetting).not.toHaveBeenCalled();

    await input.fill('');
    await save.click();
    expect(updateProjectSetting).toHaveBeenCalledExactlyOnceWith({
      projectId: 7,
      setting: 'correct',
      value: { refreshIntervalDays: null },
      baseRevision: 3,
    });
  });
});
