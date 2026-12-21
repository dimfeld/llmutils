import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import {
  applyScheduledTaskProposal,
  dismissScheduledTaskProposal,
  editScheduledTaskProposal,
  runScheduledTaskResultCommand,
  type BoardflowListsResult,
  type ScheduledTaskProposalGroup,
  type ScheduledTaskProposalView,
  type ScheduledTaskResultCommandView,
} from '$lib/remote/scheduled_tasks.remote.js';
import { scheduledTestState } from '../../routes/projects/[projectId]/scheduled/scheduled_test_state.svelte.js';
import ScheduledTaskInboxSection from './ScheduledTaskInboxSection.svelte';

const query = scheduledTestState.proposals;
const lists = scheduledTestState.boardflowLists;
const eventListeners = new Set<(eventName: string) => void>();

vi.mock('$lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => ({
    onEvent: (listener: (eventName: string) => void) => {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
  }),
}));
vi.mock('$lib/remote/trunk_chat_actions.remote.js', () => ({
  getTrunkChatOptions: ({ projectId }: { projectId: number }) => ({
    current: {
      available: projectId === 7,
      chatExecutorOptions: [
        { executor: 'claude-code', model: 'opus' },
        { executor: 'codex-cli', model: 'gpt-5' },
      ],
    },
  }),
}));
vi.mock('$lib/remote/scheduled_tasks.remote.js', async () => {
  const { scheduledTestState: state } =
    await import('../../routes/projects/[projectId]/scheduled/scheduled_test_state.svelte.js');
  return {
    getScheduledTaskProposals: () => state.proposals,
    applyScheduledTaskProposal: vi.fn(),
    dismissScheduledTaskProposal: vi.fn(),
    editScheduledTaskProposal: vi.fn(),
    getBoardflowLists: () => state.boardflowLists,
    runScheduledTaskResultCommand: vi.fn(),
  };
});

const CHAT: ScheduledTaskProposalView = {
  id: 1,
  projectId: 7,
  type: 'chat',
  payload: { title: 'Fix the test', prompt: 'Old prompt' },
  state: 'pending',
  result: null,
  error: null,
};
const PLAN: ScheduledTaskProposalView = {
  ...CHAT,
  id: 2,
  type: 'plan',
  payload: { title: 'Remove the format', details: 'Old details' },
};

const ISSUE: ScheduledTaskProposalView = {
  ...CHAT,
  id: 3,
  type: 'boardflow_issue',
  payload: { title: 'A bug', body: 'The text', projectId: 'p_gone', assigneeId: 'u_one' },
};
const UPDATE: ScheduledTaskProposalView = {
  ...CHAT,
  id: 4,
  type: 'boardflow_project_update',
  payload: { body: 'Half done' },
};
const LISTS: BoardflowListsResult = {
  status: 'ok',
  projects: [
    { id: 'p_one', name: 'Project One' },
    { id: 'p_two', name: 'Project Two' },
  ],
  people: [
    { id: 'u_one', name: 'Person One' },
    { id: 'u_two', name: 'Person Two' },
  ],
};

function group(
  proposals: ScheduledTaskProposalView[],
  overrides: Partial<ScheduledTaskProposalGroup> = {}
): ScheduledTaskProposalGroup {
  return {
    runId: 5,
    projectId: 7,
    projectName: 'owner/repo',
    scheduledTaskName: 'Find work',
    startedAt: '2026-12-10T10:00:00.000Z',
    summary: 'Found **two** things\n\n<img src="x" onerror="window.hacked = true">',
    proposals,
    resultCommand: null,
    ...overrides,
  };
}

const chat = page.getByRole('article', { name: 'Fix the test' });
const plan = page.getByRole('article', { name: 'Remove the format' });
const issue = page.getByRole('article', { name: 'A bug' });
const update = page.getByRole('article', { name: 'Half done' });
const decided = page.getByRole('list', { name: 'Decided proposals' });

describe('ScheduledTaskInboxSection', () => {
  let unmount: (() => unknown) | undefined;

  function renderSection(projectId = '7'): void {
    unmount = render(ScheduledTaskInboxSection, { props: { projectId } }).unmount;
  }

  function sendEvent(): void {
    for (const listener of eventListeners) listener('inbox:updated');
  }

  beforeEach(() => {
    vi.resetAllMocks();
    query.set([group([CHAT, PLAN])]);
    lists.set(LISTS);
  });

  async function leave(): Promise<void> {
    await unmount?.();
    unmount = undefined;
  }

  afterEach(leave);

  test('shows loading and an error, and nothing when there are no proposals', async () => {
    query.set(undefined);
    renderSection();
    await expect.element(page.getByRole('status')).toHaveTextContent('Loading');
    query.set(new Error('The server is off'));
    await expect.element(page.getByRole('alert')).toHaveTextContent('The server is off');
    query.set([], { load: false });
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect.poll(() => document.body.innerText.trim()).toBe('');
  });

  test('groups the proposals by run, and shows the project only for all projects', async () => {
    query.set([group([CHAT]), group([PLAN], { runId: 4, scheduledTaskName: 'Other work' })]);
    renderSection();
    const run = page.getByRole('region', { name: 'Find work' });
    await expect.element(run).toHaveTextContent('Found two things');
    expect(run.element().querySelector('img, [onerror]')).toBeNull();
    await expect
      .element(run.getByRole('link', { name: 'Run 5' }))
      .toHaveAttribute('href', '/projects/7/scheduled/runs/5');
    await expect.element(page.getByRole('region', { name: 'Other work' })).toBeVisible();
    await expect.element(run).not.toHaveTextContent('owner/repo');
    await leave();
    renderSection('all');
    await expect.element(run).toHaveTextContent('owner/repo');
  });

  test('stores what the user types, and a refresh does not replace it', async () => {
    renderSection();
    const prompt = chat.getByRole('textbox', { name: 'Prompt' });
    await prompt.fill('My new prompt');
    await expect.element(chat).toHaveTextContent('Saved');
    expect(editScheduledTaskProposal).toHaveBeenCalledExactlyOnceWith({
      projectId: 7,
      proposalId: 1,
      payload: { title: 'Fix the test', prompt: 'My new prompt' },
    });

    // The user did not change the plan, so it gets the edits from a different tab.
    query.set(
      [
        group([
          { ...CHAT, payload: { title: 'Fix the test', prompt: 'From the server' } },
          { ...PLAN, payload: { title: 'Remove the format', details: 'From the server' } },
        ]),
      ],
      { load: false }
    );
    sendEvent();
    await expect
      .element(plan.getByRole('textbox', { name: 'Details' }))
      .toHaveValue('From the server');
    await expect.element(prompt).toHaveValue('My new prompt');

    query.set(new Error('No connection'), { load: false });
    sendEvent();
    await expect.element(page.getByRole('alert')).toHaveTextContent('No connection');
    await expect.element(prompt).toHaveValue('My new prompt');
  });

  test('stores the last words when the user leaves the page', async () => {
    renderSection();
    await chat.getByRole('textbox', { name: 'Prompt' }).fill('Last words');
    await leave();
    await expect.poll(() => vi.mocked(editScheduledTaskProposal).mock.calls.length).toBe(1);
  });

  test('shows a text that is not valid at its field', async () => {
    vi.mocked(editScheduledTaskProposal).mockRejectedValue({
      status: 400,
      body: { field: 'title', message: 'This field must not be empty' },
    });
    renderSection();
    const title = chat.getByRole('textbox', { name: 'Title' });
    await title.fill('');
    await expect.element(title).toHaveAccessibleDescription('This field must not be empty');
    await expect.element(chat).toHaveTextContent('Not saved');
    await expect.element(title).toHaveValue('');
  });

  test('applies the text that the user just typed, after an active save', async () => {
    let finishSave!: () => void;
    vi.mocked(editScheduledTaskProposal).mockReturnValueOnce(
      new Promise<void>((resolve) => (finishSave = resolve)) as never
    );
    vi.mocked(applyScheduledTaskProposal).mockImplementation((async (input: {
      payload: ScheduledTaskProposalView['payload'];
    }) => {
      query.set([group([PLAN])], { load: false });
      return {
        ...CHAT,
        payload: input.payload,
        state: 'applied',
        result: { label: 'Chat', href: '/projects/7/sessions/chat/c1' },
      };
    }) as never);
    renderSection();
    const prompt = chat.getByRole('textbox', { name: 'Prompt' });
    await prompt.fill('First');
    await expect.poll(() => vi.mocked(editScheduledTaskProposal).mock.calls.length).toBe(1);
    await prompt.fill('Second');
    await chat
      .getByRole('combobox', { name: 'Executor and model' })
      .selectOptions('Codex CLI: gpt-5');
    await chat.getByRole('button', { name: 'Start chat' }).click();
    await expect.element(chat).toHaveTextContent('Working...');
    expect(applyScheduledTaskProposal).not.toHaveBeenCalled();

    finishSave();
    await expect
      .element(decided.getByRole('link', { name: 'Chat' }))
      .toHaveAttribute('href', '/projects/7/sessions/chat/c1');
    expect(applyScheduledTaskProposal).toHaveBeenCalledExactlyOnceWith({
      projectId: 7,
      proposalId: 1,
      payload: { title: 'Fix the test', prompt: 'Second' },
      options: { executor: 'codex-cli', model: 'gpt-5' },
    });
    await expect.element(chat).not.toBeInTheDocument();
    await expect.element(plan).toBeVisible();
  });

  test.each([
    ['Create plan', 'none'],
    ['Create and generate', 'generate'],
    ['Create and run agent', 'agent'],
  ])('%s sends the choice, and shows a start error with the link', async (button, start) => {
    vi.mocked(applyScheduledTaskProposal).mockImplementation((async () => {
      query.set([], { load: false });
      return {
        ...PLAN,
        state: 'applied',
        result: { label: 'Plan 12', href: '/projects/7/plans/x' },
        error: start === 'none' ? null : 'It did not start',
      };
    }) as never);
    renderSection();
    await plan.getByRole('textbox', { name: 'Goal' }).fill('The goal');
    await plan.getByRole('combobox', { name: 'Priority' }).selectOptions('urgent');
    await plan.getByRole('button', { name: button }).click();
    await expect.element(decided.getByRole('link', { name: 'Plan 12' })).toBeVisible();
    expect(applyScheduledTaskProposal).toHaveBeenCalledExactlyOnceWith({
      projectId: 7,
      proposalId: 2,
      payload: {
        title: 'Remove the format',
        goal: 'The goal',
        details: 'Old details',
        priority: 'urgent',
      },
      options: { start },
    });
    const errors = decided
      .getByRole('alert')
      .elements()
      .map((node) => node.textContent?.trim());
    expect(errors).toEqual(start === 'none' ? [] : ['It did not start']);
  });

  test('changes the lists of an issue, and opens the issue in a new tab', async () => {
    query.set([group([ISSUE])]);
    vi.mocked(applyScheduledTaskProposal).mockImplementation((async () => {
      query.set([], { load: false });
      return {
        ...ISSUE,
        state: 'applied',
        result: { label: 'BF-1', href: 'https://board.example.com/issues/BF-1' },
      };
    }) as never);
    renderSection();
    const project = issue.getByRole('combobox', { name: 'Project' });
    // The agent used an ID that does not exist.
    await expect.element(project).toHaveDisplayValue('Unknown: p_gone');
    await project.selectOptions('Project Two');
    await issue.getByRole('combobox', { name: 'Assignee' }).selectOptions('No assignee');
    await issue.getByRole('combobox', { name: 'Priority' }).selectOptions('high');
    await issue.getByRole('combobox', { name: 'Category' }).selectOptions('bug');
    await issue.getByRole('button', { name: 'Create issue' }).click();
    const link = decided.getByRole('link', { name: 'BF-1' });
    await expect.element(link).toHaveAttribute('href', 'https://board.example.com/issues/BF-1');
    await expect.element(link).toHaveAttribute('target', '_blank');
    expect(applyScheduledTaskProposal).toHaveBeenCalledExactlyOnceWith({
      projectId: 7,
      proposalId: 3,
      payload: {
        title: 'A bug',
        body: 'The text',
        projectId: 'p_two',
        assigneeId: undefined,
        priority: 'high',
        category: 'bug',
      },
      options: {},
    });
  });

  test('a project update needs a project, and sends the progress as a number', async () => {
    query.set([group([UPDATE])]);
    vi.mocked(applyScheduledTaskProposal).mockResolvedValue({ ...UPDATE, state: 'applied' });
    renderSection();
    const post = update.getByRole('button', { name: 'Post update' });
    await expect.element(post).toBeDisabled();
    await update.getByRole('combobox', { name: 'Project' }).selectOptions('Project One');
    await update.getByRole('spinbutton', { name: /Progress/ }).fill('40');
    await post.click();
    expect(applyScheduledTaskProposal).toHaveBeenCalledExactlyOnceWith({
      projectId: 7,
      proposalId: 4,
      payload: { projectId: 'p_one', body: 'Half done', progress: 40 },
      options: {},
    });
  });

  test('keeps the text of the user when the lists cannot load', async () => {
    query.set([group([ISSUE])]);
    lists.set(undefined);
    renderSection();
    await expect.element(issue).toHaveTextContent('Loading the projects and people');
    const title = issue.getByRole('textbox', { name: 'Title' });
    await title.fill('A bug in the export');
    lists.set(new Error('Boardflow is down'));
    await expect.element(issue.getByRole('alert')).toHaveTextContent('Boardflow is down');
    await expect.element(title).toHaveValue('A bug in the export');
    await expect
      .element(issue.getByRole('combobox', { name: 'Project' }))
      .toHaveDisplayValue('p_gone');

    lists.set(LISTS, { load: false });
    await issue.getByRole('button', { name: 'Load again' }).click();
    await expect
      .element(issue.getByRole('combobox', { name: 'Assignee' }))
      .toHaveDisplayValue('Person One');
    await expect.element(title).toHaveValue('A bug in the export');

    lists.set({ status: 'no_credentials' });
    await expect.element(issue).toHaveTextContent('Boardflow has no credentials');
    await expect.element(issue.getByRole('button', { name: 'Create issue' })).toBeDisabled();
    await expect.element(issue.getByRole('button', { name: 'Dismiss' })).toBeEnabled();
  });

  test('shows the button of a manual command, and an automatic command only after a failure', async () => {
    const resultCommand: ScheduledTaskResultCommandView = {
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
    query.set([
      group([CHAT], { resultCommand }),
      group([PLAN], {
        runId: 4,
        scheduledTaskName: 'Other work',
        resultCommand: { ...resultCommand, mode: 'automatic', state: 'succeeded' },
      }),
    ]);
    renderSection();
    const command = page.getByRole('group', { name: 'Result command' });
    await command.getByRole('button', { name: 'Run command' }).click();
    expect(runScheduledTaskResultCommand).toHaveBeenCalledExactlyOnceWith({
      projectId: 7,
      runId: 5,
    });
    expect(command.elements()).toHaveLength(1);
  });

  test('shows why an action failed, keeps the text, and permits a retry', async () => {
    vi.mocked(applyScheduledTaskProposal).mockImplementationOnce((async () => {
      query.set([group([{ ...CHAT, error: 'No tim' }])], { load: false });
      throw { status: 500, body: { message: 'No tim' } };
    }) as never);
    vi.mocked(applyScheduledTaskProposal).mockRejectedValueOnce({
      status: 409,
      body: { message: 'This proposal was already applied.' },
    });
    renderSection();
    await chat.getByRole('textbox', { name: 'Prompt' }).fill('My text');
    await chat.getByRole('button', { name: 'Start chat' }).click();
    await expect.element(chat.getByRole('alert')).toHaveTextContent('No tim');
    await expect.element(chat.getByRole('textbox', { name: 'Prompt' })).toHaveValue('My text');

    query.set([], { load: false });
    await chat.getByRole('button', { name: 'Start chat' }).click();
    await expect.element(decided).toHaveTextContent('This proposal was already applied.');
    await expect.element(chat).not.toBeInTheDocument();
  });

  test('shows the error of an earlier action after a reload', async () => {
    query.set([group([{ ...CHAT, error: 'No tim' }])]);
    renderSection();
    await expect
      .element(chat.getByRole('alert'))
      .toHaveTextContent('The last action failed: No tim');
  });

  test('dismisses one proposal, and the other one stays', async () => {
    vi.mocked(dismissScheduledTaskProposal).mockImplementation((async () => {
      query.set([group([PLAN])], { load: false });
    }) as never);
    renderSection();
    await chat.getByRole('button', { name: 'Dismiss' }).click();
    await expect.element(decided).toHaveTextContent('Fix the test: Dismissed.');
    expect(dismissScheduledTaskProposal).toHaveBeenCalledExactlyOnceWith({
      projectId: 7,
      proposalId: 1,
    });
    await expect.element(chat).not.toBeInTheDocument();
    await expect.element(plan).toBeVisible();
    expect(applyScheduledTaskProposal).not.toHaveBeenCalled();
  });

  test('cannot change a proposal that is being applied, or chat without a workspace', async () => {
    query.set([
      group([
        { ...CHAT, projectId: 8 },
        { ...PLAN, state: 'applying' },
      ]),
    ]);
    renderSection();
    await expect.element(plan.getByRole('button', { name: 'Create plan' })).toBeDisabled();
    await expect.element(plan.getByRole('textbox', { name: 'Title' })).toBeDisabled();
    await expect.element(chat.getByRole('button', { name: 'Start chat' })).toBeDisabled();
    await expect.element(chat).toHaveTextContent('A chat cannot start now');
  });
});
