import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import { resolveAgentEvents } from '$tim/agent_events.js';
import type {
  AgentApprovalView,
  AgentConversationView,
} from '#lib/remote/agent_conversations.remote.js';
import type { AgentConversationState } from '#lib/types/agent_conversation.js';
import AgentConversation from './AgentConversation.svelte';
import '../../routes/layout.css';

function conversation(overrides: Partial<AgentConversationView> = {}): AgentConversationView {
  return {
    id: 'conversation-1',
    kind: 'main',
    title: 'Overseer',
    agentName: 'Overseer',
    archived: false,
    choice: { provider: 'codex', model: null },
    defaults: { provider: 'codex', model: null },
    eventSettings: null,
    modelOptions: [
      { provider: 'codex', model: null },
      { provider: 'claude', model: null },
      { provider: 'claude', model: 'opus' },
    ],
    state: 'idle',
    lastError: null,
    connectionId: null,
    messages: [],
    hasEarlier: false,
    approvals: [],
    mainNeedsApproval: false,
    tasks: [],
    earlierConversations: [],
    ...overrides,
  };
}

function message(
  seq: number,
  source: AgentConversationView['messages'][number]['source'],
  content: string
): AgentConversationView['messages'][number] {
  return { seq, source, content, attribution: null, createdAt: '2026-01-01T10:00:00.000Z' };
}

const callbacks = {
  onDraftChange: vi.fn(),
  onSend: vi.fn(async (): Promise<void> => {}),
  onDecideApproval: vi.fn(async (): Promise<void> => {}),
  onStartNew: vi.fn(async (): Promise<string> => 'conversation-2'),
  onCreateTask: vi.fn(async (): Promise<string> => 'task-new'),
  onSetDefaults: vi.fn(async (): Promise<void> => {}),
  onSetEvents: vi.fn(async (): Promise<void> => {}),
  onOpenConversation: vi.fn(),
  onShowEarlier: vi.fn(),
  onLoadInstructions: vi.fn(async (): Promise<string> => ''),
  onSaveInstructions: vi.fn(async (_content: string): Promise<void> => {}),
};

const textbox = page.getByRole('textbox', { name: 'Message to Overseer' });
const sendButton = page.getByRole('button', { name: 'Send' });
const newButton = page.getByRole('button', { name: 'Start new conversation' });
const createButton = page.getByRole('button', { name: 'New conversation', exact: true });
const selector = page.getByRole('combobox', { name: 'Conversation' });

const tasks = [
  {
    id: 'task-1',
    title: 'Check the release',
    createdAt: '2026-01-01T00:00:00.000Z',
    needsApproval: false,
  },
];
const task = (overrides: Partial<AgentConversationView> = {}): AgentConversationView =>
  conversation({ id: 'task-1', kind: 'task', title: 'Check the release', tasks, ...overrides });

function show(view: AgentConversationView, sessionHref: string | null = null) {
  return render(AgentConversation, {
    props: { conversation: view, draft: '', sessionHref, ...callbacks },
  });
}

describe('AgentConversation', () => {
  test('event details and links expand from a compact summary', async () => {
    show(
      conversation({
        messages: [
          {
            ...message(1, 'event', 'The session needs input.\n<b>not markup</b>'),
            attribution: {
              kind: 'needs_input',
              sessionHref: '/projects/all/sessions/s1',
              work: { href: '/projects/1/plans/p1', label: 'Open plan' },
            },
          },
          message(2, 'event', 'An ordinary event'),
        ],
      })
    );

    await expect.element(page.getByText('tim: Session needs input')).toBeVisible();
    const details = document.querySelector('li[data-source="event"] details')!;
    expect(details.open).toBe(false);
    await page.getByText('tim: Session needs input').click();
    expect(details.open).toBe(true);
    expect(details.querySelector('div')?.textContent).toContain('<b>not markup</b>');
    await expect
      .element(page.getByRole('link', { name: 'Open session' }))
      .toHaveAttribute('href', '/projects/all/sessions/s1');
    await expect
      .element(page.getByRole('link', { name: 'Open plan' }))
      .toHaveAttribute('href', '/projects/1/plans/p1');
    await expect.element(page.getByText('Event', { exact: true })).toBeVisible();
    await page.getByText('tim: Session needs input').click();
    expect(details.open).toBe(false);
  });

  beforeEach(() => {
    vi.resetAllMocks();
  });

  test('shows the origin of each message', async () => {
    show(
      conversation({
        messages: [
          message(1, 'user', 'a question'),
          message(2, 'agent', 'an **answer**'),
          message(3, 'event', 'a child ended'),
          message(4, 'delegated', 'a request'),
          message(5, 'approval', 'a decision'),
        ],
      })
    );

    const items = page.getByRole('listitem');
    for (const [index, [origin, text]] of [
      ['You', 'a question'],
      ['Overseer', 'an answer'],
      ['Event', 'a child ended'],
      ['Delegated request', 'a request'],
      ['Approval', 'a decision'],
    ].entries()) {
      await expect.element(items.nth(index)).toHaveTextContent(origin);
      await expect.element(items.nth(index)).toHaveTextContent(text);
    }
  });

  test.each<[AgentConversationState, string]>([
    ['starting', 'Starting'],
    ['working', 'Working'],
    ['waiting', 'Waiting for you'],
    ['idle', 'Idle'],
    ['asleep', 'Asleep'],
    ['failed', 'Failed'],
  ])('shows the state %s', async (state, label) => {
    show(conversation({ state }));

    await expect.element(page.getByTestId('conversation-state')).toHaveTextContent(label);
  });

  test('saves the event selection of the overseer', async () => {
    const eventSettings = resolveAgentEvents(null);
    show(conversation({ eventSettings }));

    await page.getByRole('button', { name: 'Agent, model, and instructions' }).click();
    await page.getByRole('switch', { name: 'PR merge conflicts' }).click();

    await expect
      .poll(() => callbacks.onSetEvents)
      .toHaveBeenCalledWith({ ...eventSettings, prMergeConflicts: false });
  });

  test('shows an empty state and the earlier messages button', async () => {
    const screen = show(conversation());
    await expect.element(page.getByText('No messages yet', { exact: false })).toBeVisible();

    await screen.rerender({
      conversation: conversation({ messages: [message(9, 'user', 'late')], hasEarlier: true }),
    });
    await page.getByRole('button', { name: 'Show earlier messages' }).click();

    expect(callbacks.onShowEarlier).toHaveBeenCalledOnce();
  });

  test('links to the session page while the agent waits', async () => {
    show(conversation({ state: 'waiting' }), '/projects/all/sessions/c1');

    await expect
      .element(page.getByRole('link', { name: 'Answer on the session page' }))
      .toHaveAttribute('href', '/projects/all/sessions/c1');
  });

  describe('approvals', () => {
    const approval = (overrides: Partial<AgentApprovalView> = {}): AgentApprovalView => ({
      id: 'approval-1',
      operation: 'start_sessions',
      state: 'pending',
      createdAt: '2026-01-01T00:00:00.000Z',
      targets: [1, 2, 3, 4].map((number) => ({
        projectId: 1,
        title: `Job ${number}`,
        details: [
          { label: 'Project', value: 'acme/app' },
          { label: 'Host', value: 'laptop' },
        ],
        text: { label: 'Prompt', value: `Do the job ${number}` },
      })),
      ...overrides,
    });
    const card = page.getByRole('article', { name: 'Approval: Start sessions' });
    const approve = page.getByRole('button', { name: 'Approve' });
    const reject = page.getByRole('button', { name: 'Reject' });

    test('shows each target, and no hint about the session page', async () => {
      show(conversation({ state: 'waiting', approvals: [approval()] }), '/sessions/c1');

      await expect.element(card).toHaveTextContent('Start sessions: 4 sessions');
      await expect.element(card.getByRole('listitem').nth(3)).toHaveTextContent('Job 4');
      await expect.element(card.getByRole('listitem').nth(3)).toHaveTextContent('Host: laptop');
      const prompt = page.getByText('Do the job 1');
      await expect.element(prompt).not.toBeVisible();
      await card.getByText('Prompt').first().click();
      await expect.element(prompt).toBeVisible();
      await expect
        .element(page.getByRole('link', { name: 'Answer on the session page' }))
        .not.toBeInTheDocument();
    });

    test.each([
      ['approve', approve],
      ['reject', reject],
    ] as const)('sends the decision %s one time', async (decision, button) => {
      const pending = Promise.withResolvers<void>();
      callbacks.onDecideApproval.mockReturnValueOnce(pending.promise);
      show(conversation({ approvals: [approval()] }));

      await button.click();

      expect(callbacks.onDecideApproval.mock.calls).toEqual([
        ['conversation-1', 'approval-1', decision],
      ]);
      await expect.element(approve).toBeDisabled();
      await expect.element(reject).toBeDisabled();
      pending.resolve();
      await expect.element(approve).toBeEnabled();
      expect(callbacks.onSend).not.toHaveBeenCalled();
    });

    test('shows an error on its card only', async () => {
      callbacks.onDecideApproval.mockRejectedValueOnce(new Error('has a decision already'));
      show(conversation({ approvals: [approval(), approval({ id: 'approval-2' })] }));

      await approve.first().click();

      await expect
        .element(card.first().getByRole('alert'))
        .toHaveTextContent('has a decision already');
      await expect.element(card.nth(1).getByRole('alert')).not.toBeInTheDocument();
    });

    test('shows an action that runs, without buttons', async () => {
      show(conversation({ approvals: [approval({ state: 'running' })] }));

      await expect.element(card.getByRole('status')).toHaveTextContent('The action runs');
      await expect.element(approve).not.toBeInTheDocument();
      await expect.element(reject).not.toBeInTheDocument();
    });

    test('marks the conversations with a pending approval in the selector', async () => {
      show(
        conversation({
          mainNeedsApproval: true,
          tasks: [{ ...tasks[0], needsApproval: true }],
        })
      );

      await expect.element(selector).toHaveTextContent('Main conversation (needs approval)');
      await expect.element(selector).toHaveTextContent('Check the release (needs approval)');
    });

    test('shows no card in an archived conversation', async () => {
      show(conversation({ archived: true, approvals: [] }));
      await expect.element(card).not.toBeInTheDocument();
    });
  });

  test('sends a message and clears the text', async () => {
    show(conversation({ state: 'working' }));

    await textbox.fill('one more thing');
    await sendButton.click();

    await expect.element(textbox).toHaveValue('');
    expect(callbacks.onSend).toHaveBeenCalledExactlyOnceWith('conversation-1', 'one more thing');
    expect(callbacks.onDraftChange).toHaveBeenLastCalledWith('conversation-1', '');
  });

  test('cannot send while the agent starts or a send runs', async () => {
    const screen = show(conversation({ state: 'starting' }));
    await textbox.fill('wait');
    await expect.element(sendButton).toBeDisabled();

    const sent = Promise.withResolvers<void>();
    callbacks.onSend.mockReturnValueOnce(sent.promise);
    // The page keeps the draft, so it passes the same text again.
    await screen.rerender({ conversation: conversation({ state: 'idle' }), draft: 'wait' });
    await sendButton.click();

    await expect.element(sendButton).toBeDisabled();
    sent.resolve();
    await expect.element(textbox).toHaveValue('');
  });

  test('keeps the text and shows the error when the send fails', async () => {
    callbacks.onSend.mockRejectedValueOnce(new Error('The connection failed.'));
    show(conversation({ messages: [message(1, 'user', 'earlier')] }));

    await textbox.fill('keep me');
    await sendButton.click();

    await expect.element(page.getByRole('alert')).toHaveTextContent('The connection failed.');
    await expect.element(textbox).toHaveValue('keep me');
    await expect.element(page.getByText('earlier')).toBeVisible();
  });

  test('offers a new conversation after a failure and focuses the message box', async () => {
    const failed = conversation({
      state: 'failed',
      lastError: 'The agent did not start: no rollout',
      messages: [message(1, 'user', 'history')],
    });
    const screen = show(failed);
    callbacks.onStartNew.mockImplementationOnce(async () => {
      await screen.rerender({ conversation: conversation({ id: 'conversation-2' }) });
      return 'conversation-2';
    });

    await expect.element(page.getByRole('alert')).toHaveTextContent('no rollout');
    await expect.element(page.getByText('history')).toBeVisible();
    await textbox.fill('or try again');
    await expect.element(sendButton).toBeEnabled();
    await newButton.click();

    // Without a choice, the replacement keeps the agent and model.
    expect(callbacks.onStartNew).toHaveBeenCalledExactlyOnceWith('conversation-1', undefined);
    await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
    await expect.element(textbox).toHaveFocus();
  });

  test('shows the error when a new conversation does not start', async () => {
    callbacks.onStartNew.mockRejectedValueOnce(new Error('Not now'));
    show(conversation({ state: 'failed', lastError: 'broke' }));

    await newButton.click();

    await expect.element(page.getByText('A new conversation did not start: Not now')).toBeVisible();
  });

  test('opens an archived conversation read-only and returns', async () => {
    const earlierConversations = [
      {
        id: 'old',
        kind: 'main' as const,
        title: 'Overseer',
        createdAt: '2026-01-01T00:00:00.000Z',
        archivedAt: '2026-01-02T00:00:00.000Z',
      },
    ];
    const screen = show(conversation({ earlierConversations }));
    await page.getByRole('combobox', { name: 'Conversation' }).selectOptions('old');
    expect(callbacks.onOpenConversation).toHaveBeenLastCalledWith('old');

    await screen.rerender({
      conversation: conversation({ id: 'old', archived: true, earlierConversations }),
    });
    await expect.element(textbox).not.toBeInTheDocument();
    await page.getByRole('button', { name: 'Return to the main conversation' }).click();

    expect(callbacks.onOpenConversation).toHaveBeenLastCalledWith(null);
  });

  test('lists the main conversation and the tasks, and names the agent in a task', async () => {
    show(task({ messages: [message(1, 'agent', 'a reply')] }));

    await expect.element(selector).toHaveValue('task-1');
    await expect.element(page.getByRole('listitem')).toHaveTextContent('Overseer');
    await expect.element(textbox).toBeVisible();
    await selector.selectOptions('Main conversation');

    expect(callbacks.onOpenConversation).toHaveBeenLastCalledWith(null);
  });

  test('creates one task on a double click, and focuses its empty message box', async () => {
    const created = Promise.withResolvers<string>();
    callbacks.onCreateTask.mockReturnValueOnce(created.promise);
    const screen = show(conversation());

    await createButton.click();
    await expect.element(createButton).toBeDisabled();
    await createButton.click({ force: true });
    expect(callbacks.onCreateTask).toHaveBeenCalledOnce();

    // The page opens the task before its data is there.
    await screen.rerender({ selectedId: 'task-new', unavailable: 'loading' });
    created.resolve('task-new');
    await expect.element(textbox).not.toBeInTheDocument();
    await screen.rerender({
      conversation: task({ id: 'task-new', title: 'New task' }),
      unavailable: null,
    });

    await expect.element(page.getByText('No messages yet', { exact: false })).toBeVisible();
    await expect.element(textbox).toHaveFocus();
  });

  test('shows the error when a task is not created', async () => {
    callbacks.onCreateTask.mockRejectedValueOnce(new Error('Not now'));
    show(conversation());

    await createButton.click();

    await expect
      .element(page.getByText('A new conversation was not created: Not now'))
      .toBeVisible();
    await expect.element(createButton).toBeEnabled();
  });

  test.each(['success', 'failure'])(
    'keeps a pending send with its own conversation until its %s',
    async (outcome) => {
      const sent = Promise.withResolvers<void>();
      callbacks.onSend.mockReturnValueOnce(sent.promise);
      const screen = show(conversation({ tasks }));
      await textbox.fill('for main');
      await sendButton.click();

      await screen.rerender({ conversation: task(), selectedId: 'task-1', draft: '' });
      await textbox.fill('for the task');
      await expect.element(sendButton).toBeEnabled();
      await screen.rerender({
        conversation: conversation({ tasks }),
        selectedId: null,
        draft: 'for main',
      });
      // The text cannot go a second time.
      await expect.element(sendButton).toBeDisabled();
      await screen.rerender({
        conversation: task(),
        selectedId: 'task-1',
        draft: 'for the task',
      });

      if (outcome === 'success') sent.resolve();
      else sent.reject(new Error('The connection failed.'));

      if (outcome === 'success') {
        await vi.waitFor(() =>
          expect(callbacks.onDraftChange).toHaveBeenLastCalledWith('conversation-1', '')
        );
      }
      await expect.element(textbox).toHaveValue('for the task');
      await expect.element(sendButton).toBeEnabled();
      await expect.element(page.getByRole('alert')).not.toBeInTheDocument();

      await screen.rerender({
        conversation: conversation({ tasks }),
        selectedId: null,
        draft: outcome === 'success' ? '' : 'for main',
      });
      if (outcome === 'success') await expect.element(textbox).toHaveValue('');
      else {
        await expect.element(page.getByRole('alert')).toHaveTextContent('The connection failed.');
        await expect.element(textbox).toHaveValue('for main');
      }
    }
  );

  const optionsButton = page.getByRole('button', {
    name: 'Agent, model, and instructions',
  });
  const picker = page.getByRole('combobox', { name: 'Agent and model', exact: true });
  const replacementPicker = page.getByRole('combobox', {
    name: 'Agent and model of the new conversation',
  });
  const headerModel = page.getByTestId('conversation-model');

  test('shows the agent and model of the conversation', async () => {
    show(conversation({ choice: { provider: 'claude', model: 'claude-opus-5-6:high' } }));

    await expect.element(headerModel).toHaveTextContent('Claude: claude-opus-5-6:high');
  });

  test('creates a conversation with a selected agent, and keeps it over a reload', async () => {
    const screen = show(conversation({ defaults: { provider: 'claude', model: 'opus' } }));
    await optionsButton.click();
    await expect.element(page.getByText('Default: Claude: opus')).toBeVisible();
    await expect.element(picker).toHaveValue('claude:opus');

    await picker.selectOptions('claude:');
    await screen.rerender({
      conversation: conversation({ defaults: { provider: 'claude', model: 'opus' } }),
    });
    await expect.element(picker).toHaveValue('claude:');
    await page.getByRole('button', { name: 'Create conversation' }).click();

    expect(callbacks.onCreateTask).toHaveBeenCalledWith({ provider: 'claude', model: null });
    await expect.element(picker).not.toBeInTheDocument();
  });

  test('saves a selected agent as the default, and shows a failure', async () => {
    callbacks.onSetDefaults.mockRejectedValueOnce(new Error('no database'));
    show(conversation());
    const save = page.getByRole('button', { name: 'Save as default' });
    await optionsButton.click();
    await expect.element(save).toBeDisabled();

    await picker.selectOptions('claude:opus');
    await save.click();

    expect(callbacks.onSetDefaults).toHaveBeenCalledWith({ provider: 'claude', model: 'opus' });
    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent('The default was not saved: no database');
  });

  test('preselects the agent of a failed conversation for its replacement', async () => {
    const failed = conversation({
      state: 'failed',
      lastError: 'The agent did not start',
      choice: { provider: 'claude', model: 'claude-haiku-5-5' },
    });
    show(failed);
    await expect.element(replacementPicker).toHaveValue('claude:claude-haiku-5-5');

    await replacementPicker.selectOptions('codex:');
    await newButton.click();

    expect(callbacks.onStartNew).toHaveBeenCalledWith('conversation-1', {
      provider: 'codex',
      model: null,
    });
  });

  const editor = page.getByRole('textbox', { name: 'Instructions for the agent' });
  const saveInstructions = page.getByRole('button', { name: 'Save instructions' });

  test('saves instructions, and keeps the text of a failed save for a retry', async () => {
    callbacks.onLoadInstructions.mockResolvedValue('Be brief.');
    callbacks.onSaveInstructions.mockRejectedValueOnce(new Error('read-only file'));
    show(conversation());
    await optionsButton.click();
    await expect.element(editor).toHaveValue('Be brief.');
    await expect.element(saveInstructions).toBeDisabled();

    await editor.fill('Be very brief.');
    await saveInstructions.click();

    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent('The instructions were not saved: read-only file');
    await expect.element(editor).toHaveValue('Be very brief.');

    const saved = Promise.withResolvers<void>();
    callbacks.onSaveInstructions.mockReturnValueOnce(saved.promise);
    await saveInstructions.click();
    await expect.element(page.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    await editor.fill('Typed during the save.');
    saved.resolve();

    await expect.element(saveInstructions).toBeEnabled();
    await expect.element(page.getByText('Unsaved changes')).toBeVisible();
    await expect.element(editor).toHaveValue('Typed during the save.');
    expect(callbacks.onSaveInstructions).toHaveBeenLastCalledWith('Be very brief.');

    await saveInstructions.click();
    await expect.element(page.getByText('Saved', { exact: true })).toBeVisible();
    await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
  });

  test('keeps unsaved instructions over a closed panel and a conversation switch', async () => {
    callbacks.onLoadInstructions.mockResolvedValue('from the file');
    const screen = show(conversation({ tasks }));
    await optionsButton.click();
    await editor.fill('not saved yet');
    await optionsButton.click();
    await expect.element(editor).not.toBeInTheDocument();

    await screen.rerender({ conversation: task(), selectedId: 'task-1' });
    await optionsButton.click();

    await expect.element(editor).toHaveValue('not saved yet');
    expect(callbacks.onLoadInstructions).toHaveBeenCalledOnce();
  });

  test('gives no editable box when the instructions do not load', async () => {
    callbacks.onLoadInstructions
      .mockRejectedValueOnce(new Error('not readable'))
      .mockResolvedValue('from the file');
    show(conversation());
    await optionsButton.click();

    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent('The instructions did not load: not readable');
    await expect.element(editor).not.toBeInTheDocument();
    await expect.element(saveInstructions).not.toBeInTheDocument();
    await page.getByRole('button', { name: 'Retry' }).click();

    await expect.element(editor).toHaveValue('from the file');
  });

  test('fits the instructions on a narrow screen', async () => {
    await page.viewport(375, 600);
    callbacks.onLoadInstructions.mockResolvedValue('x'.repeat(400));
    show(conversation());
    await optionsButton.click();

    await expect.element(editor).toBeVisible();
    const box = editor.element().getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(375);
    await page.viewport(414, 896);
  });

  test('does not scroll sideways on a narrow screen', async () => {
    await page.viewport(375, 700);
    const long = 'x'.repeat(400);
    const { container } = show(
      conversation({
        state: 'failed',
        lastError: long,
        messages: [
          message(1, 'user', long),
          message(2, 'agent', `${long}\n\n\`\`\`\n${long}\n\`\`\``),
          message(3, 'event', long),
        ],
      })
    );
    await expect.element(newButton).toBeVisible();

    const region = page.getByRole('region', { name: 'Messages' }).element();
    expect(region.scrollWidth).toBeLessThanOrEqual(region.clientWidth);
    expect(container.scrollWidth).toBeLessThanOrEqual(375);
    await page.viewport(414, 896);
  });
});
