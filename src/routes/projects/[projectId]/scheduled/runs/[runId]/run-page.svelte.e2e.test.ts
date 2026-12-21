import { SvelteMap } from 'svelte/reactivity';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import {
  applyScheduledTaskProposal,
  runScheduledTaskResultCommand,
  type ScheduledTaskProposalView,
  type ScheduledTaskResultCommandView,
  type ScheduledTaskRunDetail,
} from '$lib/remote/scheduled_tasks.remote.js';
import type { SessionData } from '$lib/types/session.js';
import { scheduledTestState } from '../../scheduled_test_state.svelte.js';
import RunPage from './+page.svelte';

const sessions = new SvelteMap<string, Partial<SessionData>>();
const query = scheduledTestState.run;
const eventListeners = new Set<(eventName: string) => void>();

vi.mock('$lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => ({
    sessions,
    onEvent: (listener: (eventName: string) => void) => {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
  }),
}));
vi.mock('$lib/remote/trunk_chat_actions.remote.js', () => ({
  getTrunkChatOptions: () => ({ current: { available: true, chatExecutorOptions: [] } }),
}));
vi.mock('$lib/remote/scheduled_tasks.remote.js', async () => {
  const { scheduledTestState: state } = await import('../../scheduled_test_state.svelte.js');
  return {
    getScheduledTaskRunDetail: () => state.run,
    applyScheduledTaskProposal: vi.fn(),
    dismissScheduledTaskProposal: vi.fn(),
    editScheduledTaskProposal: vi.fn(),
    getBoardflowLists: () => state.boardflowLists,
    runScheduledTaskResultCommand: vi.fn(),
  };
});

function run(overrides: Partial<ScheduledTaskRunDetail> = {}): ScheduledTaskRunDetail {
  return {
    id: 5,
    status: 'completed',
    reason: 'schedule',
    startedAt: '2026-12-10T10:00:00.000Z',
    finishedAt: '2026-12-10T10:05:00.000Z',
    error: null,
    scheduledTaskId: 1,
    scheduledTaskName: 'Flaky tests',
    hostName: null,
    summary: 'Found **two** tests',
    nothingToReport: false,
    data: null,
    proposals: [],
    resultCommand: null,
    ...overrides,
  };
}

const COMMAND: ScheduledTaskResultCommandView = {
  command: './publish.sh',
  mode: 'manual',
  state: 'not_started',
  startedAt: null,
  finishedAt: null,
  exitCode: null,
  output: null,
  error: null,
  unavailableReason: null,
};
const ACTIVE = run({ status: 'running', finishedAt: null, summary: null });

describe('Scheduled task run page', () => {
  let unmount: (() => unknown) | undefined;
  let poll: () => void;

  function renderPage(): void {
    const setInterval = vi.spyOn(window, 'setInterval');
    unmount = render(RunPage, {
      props: { params: { projectId: '7', runId: '5' } } as never,
    }).unmount;
    poll = setInterval.mock.calls.find(([, delay]) => delay === 5_000)?.[0] as () => void;
  }

  function addSession(id: string, returnTo: string, status: SessionData['status']): void {
    sessions.set(id, {
      connectionId: id,
      status,
      sessionInfo: { command: 'scheduled-task', returnTo } as SessionData['sessionInfo'],
    });
  }

  beforeEach(() => sessions.clear());

  afterEach(async () => {
    await unmount?.();
    vi.restoreAllMocks();
  });

  test('shows the summary as safe Markdown, and the data of a completed run', async () => {
    query.set(
      run({
        summary: 'Found **two** tests\n\n<img src="x" onerror="window.hacked = true">',
        data: { total: 2, tests: [{ name: 'a', runs: 3 }] },
      })
    );
    renderPage();
    await expect.element(page.getByRole('heading', { name: 'Flaky tests' })).toBeVisible();
    await expect.element(page.getByText(/Run 5:/)).toHaveTextContent('Completed, on schedule.');
    const summary = page.getByRole('region', { name: 'Summary' });
    await expect.element(summary).toHaveTextContent('Found two tests');
    expect(summary.element().querySelector('img, [onerror]')).toBeNull();
    const data = page.getByRole('region', { name: 'Data' });
    await expect.element(data.getByRole('columnheader', { name: 'runs' })).toBeVisible();
    expect(page.getByRole('link', { name: 'Open the active session' }).elements()).toEqual([]);
  });

  test('says that a run has nothing to report, and shows no empty data', async () => {
    query.set(run({ nothingToReport: true }));
    renderPage();
    await expect.element(page.getByText(/found nothing new/)).toBeVisible();
    expect(page.getByRole('region', { name: 'Data' }).elements()).toEqual([]);
  });

  test('shows the error of a failed run', async () => {
    query.set(run({ status: 'failed', summary: null, error: 'There is no result file' }));
    renderPage();
    await expect.element(page.getByText(/Run 5:/)).toHaveTextContent('Failed');
    await expect
      .element(page.getByRole('region', { name: 'Error' }))
      .toHaveTextContent('There is no result file');
  });

  test('links to the session of an active run, and updates until the run ends', async () => {
    query.set(ACTIVE);
    addSession('other', '/projects/7/scheduled/runs/55', 'active');
    addSession('old', '/projects/7/scheduled/runs/5', 'offline');
    renderPage();
    const link = page.getByRole('link', { name: 'Open the active session' });
    await expect.element(page.getByRole('status')).toHaveTextContent('The agent is working');
    expect(link.elements()).toEqual([]);
    addSession('conn-1', '/projects/7/scheduled/runs/5', 'active');
    await expect.element(link).toHaveAttribute('href', '/projects/7/sessions/conn-1');

    // A poll that fails keeps the page, and the next poll tries again.
    query.set(new Error('No connection'), { load: false });
    poll();
    await expect.element(page.getByRole('alert')).toHaveTextContent('No connection');
    await expect.element(page.getByRole('heading', { name: 'Flaky tests' })).toBeVisible();

    query.set(run(), { load: false });
    poll();
    await expect.element(page.getByRole('region', { name: 'Summary' })).toBeVisible();
    expect(page.getByRole('status').elements()).toEqual([]);

    const refresh = vi.spyOn(query, 'refresh');
    poll();
    expect(refresh).not.toHaveBeenCalled();
  });

  test('shows pending and decided proposals, and follows the decisions', async () => {
    const plan: ScheduledTaskProposalView = {
      id: 1,
      projectId: 7,
      type: 'plan',
      payload: { title: 'A plan' },
      state: 'applied',
      result: { label: 'Plan 12', href: '/projects/7/plans/x' },
      error: 'The plan was created, but agent did not start: No tim',
    };
    const dismissed: ScheduledTaskProposalView = {
      ...plan,
      id: 2,
      payload: { title: 'Not useful' },
      state: 'dismissed',
      result: null,
      error: 'An old failure',
    };
    const pending: ScheduledTaskProposalView = {
      ...dismissed,
      id: 3,
      error: null,
      type: 'chat',
      payload: { title: 'A chat', prompt: 'Do it' },
      state: 'pending',
    };
    query.set(run({ proposals: [plan, dismissed, pending] }));
    vi.mocked(applyScheduledTaskProposal).mockImplementation((async () => {
      const applied = {
        ...pending,
        state: 'applied' as const,
        result: { label: 'Chat', href: '/projects/7/sessions/chat/c1' },
      };
      query.set(run({ proposals: [plan, dismissed, applied] }), { load: false });
      return applied;
    }) as never);
    renderPage();
    const card = page.getByRole('article', { name: 'A plan' });
    await expect.element(card).toHaveTextContent('(applied)');
    await expect
      .element(card.getByRole('link', { name: 'Plan 12' }))
      .toHaveAttribute('href', '/projects/7/plans/x');
    await expect.element(card.getByRole('alert')).toHaveTextContent('agent did not start: No tim');
    await expect
      .element(page.getByRole('article', { name: 'Not useful' }))
      .toHaveTextContent('(dismissed)');
    await expect.element(page.getByText('An old failure')).not.toBeInTheDocument();
    expect(card.getByRole('button').elements()).toEqual([]);

    const chat = page.getByRole('article', { name: 'A chat' });
    await chat.getByRole('button', { name: 'Start chat' }).click();
    await expect
      .element(chat.getByRole('link', { name: 'Chat' }))
      .toHaveAttribute('href', '/projects/7/sessions/chat/c1');

    // A different tab decides.
    query.set(run({ proposals: [dismissed] }), { load: false });
    for (const listener of eventListeners) listener('inbox:updated');
    await expect.element(card).not.toBeInTheDocument();
  });

  test('starts a manual command, and follows it until its end', async () => {
    const running = {
      ...COMMAND,
      state: 'running',
      startedAt: '2026-12-10T10:06:00.000Z',
    } as const;
    query.set(run({ resultCommand: COMMAND }));
    vi.mocked(runScheduledTaskResultCommand).mockImplementation((async () => {
      query.set(run({ resultCommand: running }), { load: false });
    }) as never);
    renderPage();
    const section = page.getByRole('region', { name: 'Result command' });
    await expect.element(section).toHaveTextContent('./publish.sh');
    await expect.element(section.getByRole('status')).toHaveTextContent('Not started');
    await section.getByRole('button', { name: 'Run command' }).click();
    expect(runScheduledTaskResultCommand).toHaveBeenCalledExactlyOnceWith({
      projectId: 7,
      runId: 5,
    });
    await expect.element(section.getByRole('status')).toHaveTextContent('Running');
    await expect.element(section.getByRole('button')).toBeDisabled();

    query.set(
      run({
        resultCommand: {
          ...running,
          state: 'failed',
          exitCode: 3,
          output: 'line 1\n<b>No access</b>\n',
        },
      }),
      { load: false }
    );
    poll();
    await expect.element(section.getByRole('status')).toHaveTextContent('Failed (exit code 3)');
    await expect.element(section).toHaveTextContent('<b>No access</b>');
    await expect.element(section.getByRole('button', { name: 'Run command again' })).toBeEnabled();

    const refresh = vi.spyOn(query, 'refresh');
    poll();
    expect(refresh).not.toHaveBeenCalled();
  });

  test('asks before it repeats a command that succeeded, and shows why a start failed', async () => {
    const resultCommand = { ...COMMAND, state: 'succeeded', exitCode: 0 } as const;
    query.set(run({ resultCommand }));
    vi.mocked(runScheduledTaskResultCommand).mockReset();
    vi.mocked(runScheduledTaskResultCommand).mockRejectedValue({
      status: 409,
      body: { message: 'It is possibly running.' },
    });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
    renderPage();
    const button = page.getByRole('button', { name: 'Run command again' });
    await button.click();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(runScheduledTaskResultCommand).not.toHaveBeenCalled();
    await button.click();
    await expect.element(page.getByRole('alert')).toHaveTextContent('It is possibly running.');
  });

  test('shows why a command has no usual end', async () => {
    const error = 'The command did not end in 600 seconds, so tim stopped it';
    query.set(run({ resultCommand: { ...COMMAND, mode: 'automatic', state: 'failed', error } }));
    renderPage();
    await expect.element(page.getByRole('alert')).toHaveTextContent(error);
  });

  test('shows the runner host, and a note in place of the button of its command', async () => {
    const unavailableReason = 'Not supported yet.';
    const resultCommand = { ...COMMAND, mode: 'automatic', unavailableReason } as const;
    query.set(run({ hostName: 'Laptop', resultCommand }));
    renderPage();
    await expect.element(page.getByText('Host: Laptop')).toBeVisible();
    const command = page.getByRole('region', { name: 'Result command' });
    await expect.element(command).toHaveTextContent('Not supported yet.');
    expect(command.element().textContent).not.toContain('starts automatically');
    expect(command.getByRole('button').elements()).toEqual([]);
  });

  test('shows that a run does not exist, and that a run could not load', async () => {
    query.set(null);
    renderPage();
    await expect.element(page.getByRole('heading', { name: 'Run not found' })).toBeVisible();

    query.set(new Error('The server is off'));
    await expect.element(page.getByRole('alert')).toHaveTextContent('The server is off');
    await expect.element(page.getByText('Run not found')).not.toBeInTheDocument();
    query.set(run(), { load: false });
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect.element(page.getByRole('heading', { name: 'Flaky tests' })).toBeVisible();
  });
});
