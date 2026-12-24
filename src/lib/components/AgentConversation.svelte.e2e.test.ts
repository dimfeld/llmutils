import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import type { AgentConversationView } from '#lib/remote/agent_conversations.remote.js';
import type { AgentConversationState } from '#lib/types/agent_conversation.js';
import AgentConversation from './AgentConversation.svelte';
import '../../routes/layout.css';

function conversation(overrides: Partial<AgentConversationView> = {}): AgentConversationView {
  return {
    id: 'conversation-1',
    title: 'Overseer',
    archived: false,
    state: 'idle',
    lastError: null,
    connectionId: null,
    messages: [],
    hasEarlier: false,
    earlierConversations: [],
    ...overrides,
  };
}

function message(
  seq: number,
  source: AgentConversationView['messages'][number]['source'],
  content: string
): AgentConversationView['messages'][number] {
  return { seq, source, content, createdAt: '2026-01-01T10:00:00.000Z' };
}

const callbacks = {
  onDraftChange: vi.fn(),
  onSend: vi.fn(async (): Promise<void> => {}),
  onStartNew: vi.fn(async (): Promise<void> => {}),
  onOpenConversation: vi.fn(),
  onShowEarlier: vi.fn(),
};

const textbox = page.getByRole('textbox', { name: 'Message to Overseer' });
const sendButton = page.getByRole('button', { name: 'Send' });
const newButton = page.getByRole('button', { name: 'Start new conversation' });

function show(view: AgentConversationView, sessionHref: string | null = null) {
  return render(AgentConversation, {
    props: { conversation: view, draft: '', sessionHref, ...callbacks },
  });
}

describe('AgentConversation', () => {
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
    });

    await expect.element(page.getByRole('alert')).toHaveTextContent('no rollout');
    await expect.element(page.getByText('history')).toBeVisible();
    await textbox.fill('or try again');
    await expect.element(sendButton).toBeEnabled();
    await newButton.click();

    expect(callbacks.onStartNew).toHaveBeenCalledExactlyOnceWith('conversation-1');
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
    await page.getByRole('button', { name: 'Return to the current conversation' }).click();

    expect(callbacks.onOpenConversation).toHaveBeenLastCalledWith(null);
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
