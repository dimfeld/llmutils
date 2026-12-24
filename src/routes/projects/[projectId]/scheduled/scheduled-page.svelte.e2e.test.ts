import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import {
  createScheduledTask,
  deleteScheduledTask,
  runScheduledTask,
  toggleScheduledTask,
  updateScheduledTask,
  type ScheduledTaskOverview,
  type ScheduledTaskRunSummary,
  type ScheduledTaskSummary,
} from '#lib/remote/scheduled_tasks.remote.js';
import ScheduledPage from './+page.svelte';
import { scheduledTestState as state } from './scheduled_test_state.svelte.js';

vi.mock('#lib/remote/scheduled_tasks.remote.js', async () => {
  const { scheduledTestState } = await import('./scheduled_test_state.svelte.js');
  return {
    getScheduledTasks: () => scheduledTestState.overview,
    getScheduledTaskRuns: () => scheduledTestState.runs,
    previewSchedule: (schedule: { cron: string; timezone: string }) => ({
      current: scheduledTestState.preview(schedule),
    }),
    createScheduledTask: vi.fn(),
    updateScheduledTask: vi.fn(),
    toggleScheduledTask: vi.fn(),
    runScheduledTask: vi.fn(),
    deleteScheduledTask: vi.fn(),
  };
});

function run(overrides: Partial<ScheduledTaskRunSummary> = {}): ScheduledTaskRunSummary {
  return {
    id: 5,
    status: 'completed',
    reason: 'schedule',
    startedAt: '2026-12-10T10:00:00.000Z',
    finishedAt: '2026-12-10T10:05:00.000Z',
    error: null,
    ...overrides,
  };
}

function task(overrides: Partial<ScheduledTaskSummary> = {}): ScheduledTaskSummary {
  return {
    id: 1,
    name: 'Flaky tests',
    prompt: 'Find flaky tests.',
    cron: '0 9 * * *',
    timezone: 'Asia/Tokyo',
    outputSchema: { type: 'object' },
    proposalTypes: ['plan'],
    notifyWhenEmpty: true,
    resultCommand: 'cat',
    resultCommandMode: 'manual',
    executor: 'claude-code',
    model: 'sonnet',
    enabled: true,
    nextRunAt: '2026-12-11T00:00:00.000Z',
    lastRun: run(),
    pendingProposalCount: 2,
    ...overrides,
  };
}

function overview(
  scheduledTasks: ScheduledTaskSummary[],
  overrides: Partial<ScheduledTaskOverview> = {}
): ScheduledTaskOverview {
  return {
    hasPrimaryWorkspace: true,
    runnerHost: null,
    policyProblem: null,
    hasBoardflow: false,
    activeRun: null,
    scheduledTasks,
    ...overrides,
  };
}

const newButton = page.getByRole('button', { name: 'New scheduled task' });
const saveButton = page.getByRole('button', { name: 'Save' });
const runButton = page.getByRole('button', { name: 'Run now' });
const field = (name: string) => page.getByRole('textbox', { name });

describe('Scheduled page', () => {
  let unmount: (() => unknown) | undefined;
  let poll: () => void;

  function renderPage(): void {
    const setInterval = vi.spyOn(window, 'setInterval');
    unmount = render(ScheduledPage, { props: { params: { projectId: '7' } } as never }).unmount;
    poll = setInterval.mock.calls.find(([, delay]) => delay === 10_000)?.[0] as () => void;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    state.overview.set(overview([]));
    state.runs.set([]);
    state.preview = () => ({ status: 'ok', times: ['2026-12-21T00:00:00.000Z'] });
  });

  afterEach(async () => {
    await unmount?.();
    vi.restoreAllMocks();
  });

  test('shows the loading, error, and empty states', async () => {
    state.overview.set(undefined);
    renderPage();
    await expect.element(page.getByRole('status')).toHaveTextContent('Loading');

    state.overview.set(new Error('The server is off'));
    await expect.element(page.getByRole('alert')).toHaveTextContent('The server is off');
    state.overview.set(overview([]), { load: false });
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect.element(page.getByText(/There are no scheduled tasks/)).toBeVisible();
    expect(page.getByRole('alert').elements()).toEqual([]);
  });

  test('offers the Boardflow types only with credentials, and keeps a selected type', async () => {
    const issue = page.getByRole('checkbox', { name: 'Boardflow issue' });
    const update = page.getByRole('checkbox', { name: 'Boardflow project update' });
    state.overview.set(overview([task({ proposalTypes: ['boardflow_issue'] })]));
    renderPage();
    await page.getByRole('button', { name: 'New scheduled task' }).click();
    await expect.element(page.getByRole('checkbox', { name: 'Chat' })).toBeVisible();
    expect(issue.elements()).toEqual([]);
    state.overview.set(
      overview([task({ proposalTypes: ['boardflow_issue'] })], { hasBoardflow: true })
    );
    await expect.element(issue).toBeVisible();
    await expect.element(update).toBeVisible();
    await page.getByRole('button', { name: 'Cancel' }).click();

    state.overview.set(overview([task({ proposalTypes: ['boardflow_issue'] })]));
    await page.getByRole('button', { name: /^Edit/ }).click();
    await expect.element(issue).toBeChecked();
    expect(update.elements()).toEqual([]);
    await expect.element(page.getByText(/Boardflow has no credentials now/)).toBeVisible();
  });

  test('lists a scheduled task with its schedule, next time, and last run', async () => {
    state.overview.set(
      overview([
        task(),
        task({ id: 2, name: 'Off task', enabled: false, nextRunAt: null, lastRun: null }),
        task({ id: 3, name: 'Bad time', nextRunAt: null, lastRun: run({ error: 'It broke' }) }),
      ])
    );
    renderPage();
    const items = page.getByRole('list', { name: 'Scheduled tasks' }).getByRole('listitem');
    await expect.element(items.nth(0)).toHaveTextContent('0 9 * * * (Asia/Tokyo)');
    // 00:00 UTC is 09:00 in Tokyo.
    await expect.element(items.nth(0)).toHaveTextContent(/Next time: .*Dec 11.*9:00/);
    await expect.element(items.nth(0)).toHaveTextContent('Last run: Completed, on schedule.');
    await expect.element(items.nth(0)).toHaveTextContent('2 pending proposals');
    await expect.element(items.nth(1)).toHaveTextContent('Off.');
    await expect.element(items.nth(1)).toHaveTextContent('There was no run yet.');
    await expect.element(items.nth(2)).toHaveTextContent('could not be calculated');
    await expect.element(items.nth(2)).toHaveTextContent('It broke');
  });

  test('creates a scheduled task without a name', async () => {
    renderPage();
    await newButton.click();
    await expect
      .element(page.getByText('Leave blank to generate a name from the prompt.'))
      .toBeVisible();
    await field('Prompt').fill('Review CI failures');
    await saveButton.click();
    expect(createScheduledTask).toHaveBeenCalledWith(
      expect.objectContaining({
        settings: expect.objectContaining({ name: '', prompt: 'Review CI failures' }),
      })
    );
  });

  test('creates a scheduled task with the time zone of the browser', async () => {
    renderPage();
    await newButton.click();
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const timezone = page.getByRole('combobox', { name: 'Time zone' });
    await expect.element(timezone).toHaveValue(zone);
    await expect.element(field('Name')).toHaveFocus();
    await expect.element(field('Model')).toHaveValue('opus');

    await field('Name').fill('Weekly report');
    await field('Prompt').fill('Write a report.');
    await page.getByRole('button', { name: /Each week,/ }).click();
    await expect.element(field('Schedule (cron)')).toHaveValue('0 9 * * 1');
    await timezone.fill('Asia/Tokyo');
    await expect
      .element(page.getByRole('region', { name: 'Next times' }))
      .toHaveTextContent(/Dec 21.*9:00/);
    await page.getByRole('checkbox', { name: 'Chat' }).click();

    const schema = field('JSON Schema for custom data (optional)');
    await schema.fill('{"type":');
    await expect.element(page.getByRole('alert')).toHaveTextContent('This is not valid JSON');
    await expect.element(saveButton).toBeDisabled();
    await schema.fill('{"type":"array"}');
    await page.getByRole('combobox', { name: 'Executor' }).selectOptions('codex-cli');
    await expect.element(field('Model')).toHaveValue('');

    vi.mocked(createScheduledTask).mockImplementation((async () => {
      state.overview.set(overview([task({ name: 'Weekly report' })]), { load: false });
    }) as never);
    await saveButton.click();
    expect(createScheduledTask).toHaveBeenCalledExactlyOnceWith({
      projectId: 7,
      settings: {
        name: 'Weekly report',
        prompt: 'Write a report.',
        cron: '0 9 * * 1',
        timezone: 'Asia/Tokyo',
        outputSchema: { type: 'array' },
        proposalTypes: ['chat'],
        notifyWhenEmpty: false,
        resultCommand: '',
        resultCommandMode: 'automatic',
        executor: 'codex-cli',
        model: '',
      },
    });
    await expect.element(page.getByRole('heading', { name: 'Weekly report' })).toBeVisible();
    await expect.element(saveButton).not.toBeInTheDocument();
  });

  test('a refresh during an edit keeps the typed text, also when the refresh fails', async () => {
    state.overview.set(overview([task()]));
    renderPage();
    await page.getByRole('button', { name: 'Edit Flaky tests' }).click();
    await expect
      .element(page.getByRole('combobox', { name: 'Time zone' }))
      .toHaveValue('Asia/Tokyo');
    await expect.element(field('Model')).toHaveValue('sonnet');
    await field('Prompt').fill('My new text');

    state.overview.set(overview([task({ name: 'Changed name', prompt: 'Server text' })]), {
      load: false,
    });
    poll();
    await expect.element(page.getByRole('heading', { name: 'Changed name' })).toBeVisible();
    await expect.element(field('Prompt')).toHaveValue('My new text');

    state.overview.set(new Error('No connection'), { load: false });
    poll();
    await expect.element(page.getByRole('alert')).toHaveTextContent('No connection');
    await expect.element(field('Prompt')).toHaveValue('My new text');

    await saveButton.click();
    expect(updateScheduledTask).toHaveBeenCalledExactlyOnceWith({
      projectId: 7,
      scheduledTaskId: 1,
      settings: expect.objectContaining({
        prompt: 'My new text',
        outputSchema: { type: 'object' },
        proposalTypes: ['plan'],
        resultCommandMode: 'manual',
        model: 'sonnet',
      }),
    });
  });

  test('shows a refused setting at its field, and keeps the form', async () => {
    state.preview = ({ cron }) =>
      cron === 'bad'
        ? { status: 'invalid', field: 'cron', message: 'Invalid cron expression "bad"' }
        : { status: 'ok', times: [] };
    vi.mocked(createScheduledTask).mockRejectedValueOnce({
      body: { message: 'The name must not be empty', field: 'name' },
    });
    vi.mocked(createScheduledTask).mockRejectedValueOnce({ body: { message: 'Internal Error' } });
    renderPage();
    await newButton.click();
    await field('Schedule (cron)').fill('bad');
    await expect
      .element(field('Schedule (cron)'))
      .toHaveAccessibleDescription('Invalid cron expression "bad"');
    await field('Schedule (cron)').fill('0 1 * * *');
    await expect.element(page.getByRole('alert')).not.toBeInTheDocument();

    await saveButton.click();
    await expect.element(field('Name')).toHaveAccessibleDescription('The name must not be empty');
    await saveButton.click();
    await expect.element(page.getByRole('alert')).toHaveTextContent('Internal Error');
    await expect.element(field('Schedule (cron)')).toHaveValue('0 1 * * *');
  });

  test('turns off and starts a scheduled task, and shows why an action failed', async () => {
    state.overview.set(overview([task(), task({ id: 2, name: 'Second' })]));
    vi.mocked(toggleScheduledTask).mockImplementation((async () => {
      state.overview.set(overview([task({ enabled: false }), task({ id: 2, name: 'Second' })]), {
        load: false,
      });
    }) as never);
    vi.mocked(runScheduledTask).mockRejectedValueOnce({ body: { message: 'tim was not found' } });
    vi.mocked(runScheduledTask).mockImplementationOnce((async () => {
      state.overview.set(
        overview([task(), task({ id: 2, name: 'Second' })], {
          activeRun: { id: 9, scheduledTaskId: 1 },
        }),
        { load: false }
      );
    }) as never);
    renderPage();
    const toggle = page.getByRole('switch', { name: 'Flaky tests is on' });
    await expect.element(toggle).toBeChecked();
    await toggle.click();
    expect(toggleScheduledTask).toHaveBeenCalledExactlyOnceWith({
      projectId: 7,
      scheduledTaskId: 1,
      enabled: false,
    });
    await expect.element(toggle).not.toBeChecked();

    await runButton.first().click();
    await expect.element(page.getByRole('alert')).toHaveTextContent('tim was not found');
    await runButton.first().click();
    await expect.element(page.getByRole('button', { name: 'Running...' })).toBeDisabled();
    // Only one run at a time in a project.
    await expect.element(runButton).toBeDisabled();
    await expect
      .element(page.getByRole('link', { name: 'Open the active run' }))
      .toHaveAttribute('href', '/projects/7/scheduled/runs/9');
  });

  test('cannot run without a primary workspace', async () => {
    state.overview.set(overview([task()], { hasPrimaryWorkspace: false }));
    renderPage();
    await expect.element(page.getByText(/has no primary workspace/)).toBeVisible();
    await expect.element(runButton).toBeDisabled();
  });

  test('can run on a runner host without a primary workspace', async () => {
    state.overview.set(overview([task()], { hasPrimaryWorkspace: false, runnerHost: 'Laptop' }));
    renderPage();
    await expect.element(page.getByText(/runs on host Laptop/)).toBeVisible();
    await expect.element(runButton).toBeEnabled();
    expect(page.getByText(/has no primary workspace/).elements()).toEqual([]);
  });

  test('asks before it deletes, and shows why it was refused', async () => {
    state.overview.set(overview([task()]));
    vi.mocked(deleteScheduledTask).mockRejectedValueOnce({
      body: { message: 'It has an active run' },
    });
    vi.mocked(deleteScheduledTask).mockImplementationOnce((async () => {
      state.overview.set(overview([]), { load: false });
    }) as never);
    renderPage();
    const deleteButton = page.getByRole('button', { name: 'Delete Flaky tests' });
    const dialog = page.getByRole('dialog');
    await deleteButton.click();
    await expect.element(dialog).toHaveTextContent('2 pending proposals');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    expect(deleteScheduledTask).not.toHaveBeenCalled();

    await deleteButton.click();
    await dialog.getByRole('button', { name: 'Delete' }).click();
    await expect.element(page.getByRole('alert')).toHaveTextContent('It has an active run');
    await deleteButton.click();
    await dialog.getByRole('button', { name: 'Delete' }).click();
    await expect.element(page.getByText(/There are no scheduled tasks/)).toBeVisible();
  });

  test('shows the run history, and refreshes it with the list', async () => {
    state.overview.set(overview([task()]));
    state.runs.set([run()]);
    renderPage();
    await page.getByRole('button', { name: 'Run history of Flaky tests' }).click();
    const history = page.getByRole('list', { name: 'Run history' });
    await expect
      .element(history.getByRole('link', { name: 'Run 5' }))
      .toHaveAttribute('href', '/projects/7/scheduled/runs/5');

    state.runs.set([run({ id: 6, status: 'failed', reason: 'manual', error: 'No file' }), run()], {
      load: false,
    });
    poll();
    await expect
      .element(history.getByRole('listitem').first())
      .toHaveTextContent(/Run 6 Failed, started manually\..*No file/);
  });
});
