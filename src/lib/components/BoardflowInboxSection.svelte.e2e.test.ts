import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { SvelteMap } from 'svelte/reactivity';

import type {
  BoardflowInboxResponse,
  BoardflowInboxThreadView,
} from '$lib/remote/boardflow_inbox.remote.js';

const mocks = vi.hoisted(() => ({
  query: {
    current: null as unknown,
    refresh: vi.fn(async (): Promise<void> => undefined),
  },
  getBoardflowInbox: vi.fn(),
  getBoardflowInboxChatOptions: vi.fn(() => ({
    current: {
      chatExecutorOptions: [{ executor: 'claude-code', model: 'opus-configured' }],
      chatPrompts: [],
    },
  })),
  markBoardflowInboxSeen: vi.fn(async (): Promise<void> => undefined),
  dismissBoardflowInboxThread: vi.fn(async (): Promise<void> => undefined),
  prepareBoardflowInboxThread: vi.fn(async (): Promise<void> => undefined),
  refreshBoardflowInbox: vi.fn(async (): Promise<void> => undefined),
  sendBoardflowInboxReply: vi.fn(async (): Promise<{ url: string }> => ({ url: 'u' })),
  toast: { error: vi.fn(), success: vi.fn() },
  getTriageItemDetail: vi.fn(async () => ({
    source: 'boardflow',
    itemKey: 'BF-4',
    title: 'Fix login',
    url: 'https://board.example.com/issues/BF-4',
    content: 'Login fails',
    planId: null,
    hasTasks: false,
    simple: false,
    comments: [],
  })),
  prepareTriageItemWork: vi.fn(async () => ({ planUuid: 'plan-1', nextStep: 'generate' })),
  startGenerate: vi.fn(async () => ({})),
  startAgent: vi.fn(async () => ({})),
}));

vi.mock('$lib/remote/boardflow_inbox.remote.js', () => ({
  getBoardflowInbox: mocks.getBoardflowInbox,
  getBoardflowInboxChatOptions: mocks.getBoardflowInboxChatOptions,
  markBoardflowInboxSeen: mocks.markBoardflowInboxSeen,
  dismissBoardflowInboxThread: mocks.dismissBoardflowInboxThread,
  prepareBoardflowInboxThread: mocks.prepareBoardflowInboxThread,
  refreshBoardflowInbox: mocks.refreshBoardflowInbox,
  sendBoardflowInboxReply: mocks.sendBoardflowInboxReply,
}));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/remote/plan_actions.remote.js', () => ({
  startChat: vi.fn(),
  startAgent: mocks.startAgent,
  startGenerate: mocks.startGenerate,
}));
vi.mock('$lib/remote/triage_bot.remote.js', () => ({
  getTriageItemDetail: mocks.getTriageItemDetail,
  prepareTriageItemWork: mocks.prepareTriageItemWork,
}));
vi.mock('$lib/remote/review_thread_actions.remote.js', () => ({ startPrChat: vi.fn() }));
vi.mock('$lib/remote/trunk_chat_actions.remote.js', () => ({ startTrunkChat: vi.fn() }));
vi.mock('$lib/stores/session_windows.svelte.js', () => ({
  useSessionWindows: () => ({ open: vi.fn() }),
}));
vi.mock('$lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => sessions,
}));
vi.mock('svelte-sonner', () => ({ toast: mocks.toast }));

const sessions = {
  sessions: new SvelteMap<string, unknown>(),
  sessionsByPlanUuid: new SvelteMap<string, unknown[]>(),
  sessionsByPrUrl: new SvelteMap<string, unknown[]>(),
  onEvent: vi.fn(() => () => {}),
};

import BoardflowInboxSection from './BoardflowInboxSection.svelte';

function makeThread(overrides: Partial<BoardflowInboxThreadView> = {}): BoardflowInboxThreadView {
  return {
    id: 1,
    title: 'How do retries work?',
    url: 'https://board.example.com/threads/t_q1',
    threadId: 't_q1',
    kind: 'conversation',
    category: 'question',
    issueIdentifier: null,
    issueStatus: null,
    boardProjectName: 'Platform',
    prepStatus: 'ready',
    prepError: null,
    summary: 'Alice asks whether the client retries.',
    question: 'Do we retry on 503?',
    draftReply: 'Yes, three times.',
    contextNotes: 'src/http/retry.ts',
    needsReply: true,
    hasMessages: true,
    chatId: null,
    replySentAt: null,
    replyUrl: null,
    lastEventAt: new Date().toISOString(),
    unseen: true,
    linkedPlan: null,
    pullRequest: null,
    replyTargetMessageIds: ['m_1'],
    items: [
      {
        id: 10,
        reason: 'mention',
        actorLabel: 'Alice',
        excerpt: '@me do we retry?',
        messageId: 'm_1',
        messageBody: null,
        url: 'https://board.example.com/threads/t_q1#m_1',
        createdAt: new Date().toISOString(),
        unseen: true,
      },
    ],
    ...overrides,
  };
}

function makeResponse(overrides: Partial<BoardflowInboxResponse> = {}): BoardflowInboxResponse {
  return {
    configured: true,
    handlingProjectId: 7,
    visible: true,
    lastPollAt: new Date().toISOString(),
    lastError: null,
    threads: [makeThread()],
    unseenCount: 1,
    ...overrides,
  };
}

const EMPTY_PREPARATION = {
  summary: null,
  question: null,
  draftReply: null,
  contextNotes: null,
  needsReply: null,
} satisfies Partial<BoardflowInboxThreadView>;

let unmount: (() => void) | null = null;

/** Render with a reactive query. The returned function simulates a refresh of the inbox. */
function renderReactiveSection(
  response: BoardflowInboxResponse
): (next: BoardflowInboxResponse) => void {
  const store = new SvelteMap<'current', BoardflowInboxResponse>([['current', response]]);
  mocks.getBoardflowInbox.mockReturnValue({
    get current() {
      return store.get('current');
    },
    refresh: mocks.query.refresh,
  });
  unmount = render(BoardflowInboxSection, { props: { projectId: '7' } }).unmount;
  return (next) => void store.set('current', next);
}

function renderSection(response: BoardflowInboxResponse): void {
  mocks.query.current = response;
  mocks.getBoardflowInbox.mockReturnValue(mocks.query);
  unmount = render(BoardflowInboxSection, { props: { projectId: '7' } }).unmount;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
});

afterEach(() => {
  unmount?.();
  unmount = null;
});

describe('BoardflowInboxSection', () => {
  test('renders nothing when the inbox is not visible here', async () => {
    renderSection(makeResponse({ visible: false, threads: [] }));
    await expect.element(page.getByRole('heading', { name: 'Boardflow' })).not.toBeInTheDocument();
  });

  test('shows the prepared thread and marks the items as seen', async () => {
    renderSection(makeResponse());
    await expect.element(page.getByRole('heading', { name: 'Boardflow' })).toBeVisible();
    await expect.element(page.getByText('Alice mentioned you', { exact: false })).toBeVisible();
    await expect.element(page.getByText('Do we retry on 503?')).toBeVisible();
    await expect
      .element(page.getByRole('link', { name: 'Open in Boardflow' }))
      .toHaveAttribute('href', 'https://board.example.com/threads/t_q1');
    await expect
      .element(page.getByRole('textbox', { name: 'Reply' }))
      .toHaveValue('Yes, three times.');
    expect(mocks.markBoardflowInboxSeen).toHaveBeenCalled();
  });

  test('shows the full message text of an item, and expands a long one', async () => {
    const longBody = `@me ${'We see 503 errors from the upstream service. '.repeat(8)}\n\nCan you check the **retry** code?`;
    const thread = makeThread();
    renderSection(
      makeResponse({
        threads: [
          {
            ...thread,
            items: [
              { ...thread.items[0], id: 10, messageBody: 'Short **original** text' },
              { ...thread.items[0], id: 11, messageBody: longBody },
            ],
          },
        ],
      })
    );

    // A short message shows in full, as Markdown.
    await expect.element(page.getByText('original', { exact: true })).toBeVisible();
    // The model's summary still shows.
    await expect.element(page.getByText('Alice asks whether the client retries.')).toBeVisible();

    const messages = page.getByTestId('boardflow-item-message');
    await expect.element(messages.nth(1)).toHaveClass(/line-clamp-3/);
    await page.getByRole('button', { name: 'Show full message' }).click();
    await expect.element(page.getByText('retry', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Show less' }).click();
    await expect.element(messages.nth(1)).toHaveClass(/line-clamp-3/);
  });

  test('the Discuss dialog shows the chat models of the handling project', async () => {
    renderSection(makeResponse());
    await page.getByRole('button', { name: 'Discuss...' }).click();
    await expect
      .element(page.getByRole('button', { name: 'opus-configured, Claude', exact: false }))
      .toBeVisible();
    expect(mocks.getBoardflowInboxChatOptions).toHaveBeenCalledWith({ handlingProjectId: 7 });
  });

  test('sends the edited reply', async () => {
    renderSection(makeResponse());
    const textbox = page.getByRole('textbox', { name: 'Reply' });
    await textbox.fill('Yes, with backoff.');
    await page.getByRole('button', { name: 'Send reply' }).click();
    expect(mocks.sendBoardflowInboxReply).toHaveBeenCalledWith({
      threadId: 1,
      body: 'Yes, with backoff.',
      replyToMessageId: 'm_1',
    });
  });

  test('shows no reply target list when the thread has one message', async () => {
    renderSection(makeResponse());
    await expect.element(page.getByRole('textbox', { name: 'Reply' })).toBeVisible();
    expect(page.getByTestId('boardflow-reply-target').elements()).toHaveLength(0);
  });

  test('lets the user choose the message that the reply answers', async () => {
    const base = makeThread();
    renderSection(
      makeResponse({
        threads: [
          makeThread({
            replyTargetMessageIds: ['m_2', 'm_1'],
            items: [
              base.items[0],
              {
                ...base.items[0],
                id: 11,
                reason: 'subscribed_reply',
                actorLabel: 'Bob',
                excerpt: 'And on 429?',
                messageId: 'm_2',
              },
            ],
          }),
        ],
      })
    );
    const select = page.getByRole('combobox', { name: 'In reply to' });
    await expect.element(select).toHaveValue('m_2');
    await expect
      .element(page.getByRole('option', { name: 'Alice mentioned you · @me do we retry?' }))
      .toBeInTheDocument();

    await page.getByRole('button', { name: 'Send reply' }).click();
    expect(mocks.sendBoardflowInboxReply).toHaveBeenLastCalledWith({
      threadId: 1,
      body: 'Yes, three times.',
      replyToMessageId: 'm_2',
    });

    await select.selectOptions('m_1');
    await page.getByRole('button', { name: 'Send reply' }).click();
    expect(mocks.sendBoardflowInboxReply).toHaveBeenLastCalledWith({
      threadId: 1,
      body: 'Yes, three times.',
      replyToMessageId: 'm_1',
    });
  });

  test('keeps the reply target that the user saw when a newer message arrives', async () => {
    const update = renderReactiveSection(makeResponse());

    await page.getByRole('textbox', { name: 'Reply' }).fill('Yes, with backoff.');

    const base = makeThread();
    update(
      makeResponse({
        threads: [
          makeThread({
            replyTargetMessageIds: ['m_2', 'm_1'],
            items: [
              base.items[0],
              {
                ...base.items[0],
                id: 11,
                actorLabel: 'Bob',
                excerpt: 'Also 429?',
                messageId: 'm_2',
              },
            ],
          }),
        ],
      })
    );

    await expect.element(page.getByRole('combobox', { name: 'In reply to' })).toHaveValue('m_1');
    await page.getByRole('button', { name: 'Send reply' }).click();
    expect(mocks.sendBoardflowInboxReply).toHaveBeenLastCalledWith({
      threadId: 1,
      body: 'Yes, with backoff.',
      replyToMessageId: 'm_1',
    });
  });

  test.each(['pending', 'running'] as const)(
    'lets the user send a reply while the preparation is %s',
    async (prepStatus) => {
      renderSection(makeResponse({ threads: [makeThread({ ...EMPTY_PREPARATION, prepStatus })] }));
      await page.getByRole('textbox', { name: 'Reply' }).fill('On it.');
      await page.getByRole('button', { name: 'Send reply' }).click();
      expect(mocks.sendBoardflowInboxReply).toHaveBeenCalledWith({
        threadId: 1,
        body: 'On it.',
        replyToMessageId: 'm_1',
      });
    }
  );

  test('waits for the user to load results that arrive later', async () => {
    const update = renderReactiveSection(
      makeResponse({ threads: [makeThread({ ...EMPTY_PREPARATION, prepStatus: 'running' })] })
    );
    const textbox = page.getByRole('textbox', { name: 'Reply' });
    await expect.element(textbox).toHaveValue('');
    expect(page.getByRole('button', { name: /^Load context/ }).elements()).toHaveLength(0);

    update(makeResponse());
    const load = page.getByRole('button', { name: 'Load context and suggested reply' });
    await expect.element(load).toBeVisible();
    await expect.element(textbox).toHaveValue('');
    expect(page.getByText('Do we retry on 503?').elements()).toHaveLength(0);

    await load.click();
    await expect.element(textbox).toHaveValue('Yes, three times.');
    await expect.element(page.getByText('Do we retry on 503?')).toBeVisible();
    await expect.element(load).not.toBeInTheDocument();
  });

  test('keeps typed text when the user loads the results', async () => {
    const update = renderReactiveSection(
      makeResponse({ threads: [makeThread({ ...EMPTY_PREPARATION, prepStatus: 'running' })] })
    );
    const textbox = page.getByRole('textbox', { name: 'Reply' });
    await textbox.fill('My own text');
    update(makeResponse());
    await page.getByRole('button', { name: 'Load context and suggested reply' }).click();

    await expect.element(textbox).toHaveValue('My own text');
    const suggestion = page.getByTestId('boardflow-suggested-reply');
    await expect.element(suggestion).toHaveTextContent(/Yes, three times\./);
    await page.getByRole('button', { name: 'Replace my text with this reply' }).click();
    await expect.element(textbox).toHaveValue('Yes, three times.');
    await expect.element(suggestion).not.toBeInTheDocument();
  });

  test('keeps the shown results until the user loads those of a second preparation', async () => {
    const update = renderReactiveSection(makeResponse());
    const textbox = page.getByRole('textbox', { name: 'Reply' });
    await expect.element(textbox).toHaveValue('Yes, three times.');
    update(makeResponse({ threads: [makeThread({ draftReply: 'Yes, five times.' })] }));
    const load = page.getByRole('button', { name: 'Load context and suggested reply' });
    await expect.element(load).toBeVisible();
    await expect.element(textbox).toHaveValue('Yes, three times.');
    await load.click();
    await expect.element(textbox).toHaveValue('Yes, five times.');
  });

  test('selects the suggested reply on focus, but not text that the user typed', async () => {
    renderSection(makeResponse());
    const textbox = page.getByRole('textbox', { name: 'Reply' });
    await expect.element(textbox).toBeVisible();
    const element = textbox.element() as HTMLTextAreaElement;
    const selected = (): string =>
      element.value.slice(element.selectionStart, element.selectionEnd);

    await textbox.click();
    expect(selected()).toBe('Yes, three times.');
    // A second click puts the cursor in the text.
    await textbox.click();
    expect(selected()).toBe('');

    element.blur();
    element.focus();
    expect(selected()).toBe('Yes, three times.');

    await textbox.fill('My own text');
    element.blur();
    await textbox.click();
    expect(selected()).toBe('');
  });

  test('dismisses a thread and asks for a preparation of an issue', async () => {
    renderSection(
      makeResponse({
        threads: [
          makeThread({
            kind: 'issue',
            issueIdentifier: 'BF-4',
            issueStatus: 'open',
            prepStatus: 'none',
            summary: null,
            question: null,
            draftReply: null,
            contextNotes: null,
          }),
        ],
      })
    );
    await page.getByRole('button', { name: 'Prepare a draft reply' }).click();
    expect(mocks.prepareBoardflowInboxThread).toHaveBeenCalledWith({ threadId: 1 });
    await page.getByRole('button', { name: 'Dismiss' }).click();
    expect(mocks.dismissBoardflowInboxThread).toHaveBeenCalledWith({ threadId: 1 });
  });

  test('does not offer a preparation for a thread without messages', async () => {
    renderSection(
      makeResponse({
        threads: [
          makeThread({
            kind: 'issue',
            issueIdentifier: 'BF-4',
            issueStatus: 'ready_to_release',
            prepStatus: 'none',
            summary: null,
            question: null,
            draftReply: null,
            contextNotes: null,
            needsReply: null,
            hasMessages: false,
            replyTargetMessageIds: [],
            items: [
              {
                id: 11,
                reason: 'status_change',
                actorLabel: 'Alice',
                detail: 'In review → Ready to release',
                excerpt: null,
                messageId: null,
                messageBody: null,
                url: 'https://board.example.com/threads/t_q1',
                createdAt: new Date().toISOString(),
                unseen: true,
              },
            ],
          }),
        ],
      })
    );
    await expect.element(page.getByText('In review → Ready to release')).toBeInTheDocument();
    await expect.element(page.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
    expect(page.getByRole('button', { name: 'Prepare a draft reply' }).elements()).toHaveLength(0);
    expect(page.getByText('Reply', { exact: true }).elements()).toHaveLength(0);
  });

  test.each(['/projects/30/prs/42', null])(
    'shows a review request with its links (tim page: %s)',
    async (href) => {
      const base = makeThread();
      renderSection(
        makeResponse({
          threads: [
            makeThread({
              ...EMPTY_PREPARATION,
              title: 'Fix login',
              url: 'https://board.example.com/reviews/acme/app/42',
              threadId: null,
              kind: 'review',
              prepStatus: 'none',
              hasMessages: false,
              replyTargetMessageIds: [],
              pullRequest: {
                repository: 'acme/app',
                number: 42,
                githubUrl: 'https://github.com/Acme/App/pull/42',
                href,
              },
              items: [
                {
                  ...base.items[0],
                  reason: 'review_request',
                  actorLabel: 'alice-gh',
                  detail: 'For the team Backend',
                  excerpt: null,
                  messageId: null,
                },
              ],
            }),
          ],
        })
      );
      await expect
        .element(page.getByRole('link', { name: 'Review in Boardflow' }))
        .toHaveAttribute('href', 'https://board.example.com/reviews/acme/app/42');
      await expect
        .element(page.getByRole('link', { name: 'acme/app#42' }))
        .toHaveAttribute('href', 'https://github.com/Acme/App/pull/42');
      await expect
        .element(page.getByText('alice-gh requested your review: For the team Backend'))
        .toBeVisible();
      const prPage = page.getByRole('link', { name: 'Open PR page' });
      if (href) {
        await expect.element(prPage).toHaveAttribute('href', href);
      } else {
        expect(prPage.elements()).toHaveLength(0);
      }
    }
  );

  test('shows a poll error and a failed preparation', async () => {
    renderSection(
      makeResponse({
        lastError: 'Boardflow rejected the credentials',
        threads: [
          makeThread({
            prepStatus: 'failed',
            prepError: 'agent crashed',
            summary: null,
            draftReply: null,
          }),
        ],
      })
    );
    await expect.element(page.getByRole('alert')).toHaveTextContent(/rejected the credentials/);
    await expect.element(page.getByText(/agent crashed/)).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  });

  test('starts work on an issue that no plan links to', async () => {
    renderSection(
      makeResponse({
        threads: [makeThread({ kind: 'issue', issueIdentifier: 'BF-4', title: 'Fix login' })],
      })
    );
    await page.getByRole('button', { name: 'Start...' }).click();
    expect(mocks.getTriageItemDetail).toHaveBeenCalledWith({
      projectId: 7,
      source: 'boardflow',
      itemKey: 'BF-4',
    });
    await page.getByRole('button', { name: /Import and start generate/ }).click();
    await vi.waitFor(() =>
      expect(mocks.startGenerate).toHaveBeenCalledWith({ planUuid: 'plan-1' })
    );
    expect(mocks.prepareTriageItemWork).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 7, source: 'boardflow', itemKey: 'BF-4', simple: false })
    );
  });

  test('links to the plan instead of offering a start when a plan links the issue', async () => {
    renderSection(
      makeResponse({
        threads: [
          makeThread({
            kind: 'issue',
            issueIdentifier: 'BF-4',
            linkedPlan: { planId: 42, uuid: 'plan-42', title: 'Fix login' },
          }),
        ],
      })
    );
    await expect
      .element(page.getByRole('link', { name: 'Plan 42' }))
      .toHaveAttribute('href', '/projects/7/plans/plan-42');
    await expect.element(page.getByRole('button', { name: 'Start...' })).not.toBeInTheDocument();
  });

  test('offers no start for a thread without an issue', async () => {
    renderSection(makeResponse());
    await expect.element(page.getByRole('heading', { name: 'Boardflow' })).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Start...' })).not.toBeInTheDocument();
  });
});
