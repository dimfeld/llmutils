import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { SvelteMap } from 'svelte/reactivity';

import type {
  BoardflowInboxResponse,
  BoardflowInboxThreadView,
} from '#lib/remote/boardflow_inbox.remote.js';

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
  acknowledgeBoardflowInboxItems: vi.fn(async ({ itemIds }: { itemIds: number[] }) => ({
    itemIds,
  })),
  reopenBoardflowInboxItems: vi.fn(async (): Promise<void> => undefined),
  snoozeBoardflowInbox: vi.fn(async (): Promise<void> => undefined),
  markBoardflowInboxPrepSeen: vi.fn(async (): Promise<void> => undefined),
  startBoardflowInboxChat: vi.fn(async () => ({ status: 'started', chatId: 'chat-1' })),
  prepareBoardflowInboxThread: vi.fn(async (): Promise<void> => undefined),
  refreshBoardflowInbox: vi.fn(async (): Promise<void> => undefined),
  sendBoardflowInboxReply: vi.fn(
    async (): Promise<{ url: string; acknowledgeError: string | null }> => ({
      url: 'u',
      acknowledgeError: null,
    })
  ),
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() },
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

vi.mock(
  '#lib/remote/launch_state.remote.js',
  () => import('#lib/test-utils/launch_state_mock.svelte.js')
);
vi.mock('#lib/remote/boardflow_inbox.remote.js', () => ({
  getBoardflowInbox: mocks.getBoardflowInbox,
  getBoardflowInboxChatOptions: mocks.getBoardflowInboxChatOptions,
  markBoardflowInboxSeen: mocks.markBoardflowInboxSeen,
  acknowledgeBoardflowInboxItems: mocks.acknowledgeBoardflowInboxItems,
  reopenBoardflowInboxItems: mocks.reopenBoardflowInboxItems,
  snoozeBoardflowInbox: mocks.snoozeBoardflowInbox,
  markBoardflowInboxPrepSeen: mocks.markBoardflowInboxPrepSeen,
  startBoardflowInboxChat: mocks.startBoardflowInboxChat,
  prepareBoardflowInboxThread: mocks.prepareBoardflowInboxThread,
  refreshBoardflowInbox: mocks.refreshBoardflowInbox,
  sendBoardflowInboxReply: mocks.sendBoardflowInboxReply,
}));
// SvelteKit's client runtime also imports `afterNavigate`.
vi.mock('$app/navigation', () => ({ goto: vi.fn(), refreshAll: vi.fn(), afterNavigate: vi.fn() }));
vi.mock('#lib/remote/plan_actions.remote.js', () => ({
  startChat: vi.fn(),
  startAgent: mocks.startAgent,
  startGenerate: mocks.startGenerate,
}));
vi.mock('#lib/remote/triage_bot.remote.js', () => ({
  getTriageItemDetail: mocks.getTriageItemDetail,
  prepareTriageItemWork: mocks.prepareTriageItemWork,
}));
vi.mock('#lib/remote/review_thread_actions.remote.js', () => ({ startPrChat: vi.fn() }));
vi.mock('#lib/remote/trunk_chat_actions.remote.js', () => ({ startTrunkChat: vi.fn() }));
vi.mock('#lib/stores/session_windows.svelte.js', () => ({
  useSessionWindows: () => ({ open: vi.fn() }),
}));
vi.mock('#lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => sessions,
}));
vi.mock('svelte-sonner', () => ({ toast: mocks.toast }));

const sessions = {
  sessions: new SvelteMap<string, unknown>(),
  sessionsByPlanUuid: new SvelteMap<string, unknown[]>(),
  sessionsByPrUrl: new SvelteMap<string, unknown[]>(),
  onEvent: vi.fn(() => () => {}),
};

import '../../routes/layout.css';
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
    hasNewerMessages: false,
    prepUnseen: false,
    hasMessages: true,
    chatId: null,
    replySentAt: null,
    replyUrl: null,
    lastEventAt: new Date().toISOString(),
    unseen: true,
    linkedPlan: null,
    pullRequest: null,
    snoozedUntil: null,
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
    snoozed: [],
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
  localStorage.clear();
});

afterEach(() => {
  unmount?.();
  unmount = null;
});

describe('BoardflowInboxSection', () => {
  describe('layout', () => {
    // The default size of the test viewport.
    afterEach(() => page.viewport(414, 896));

    test.each([320, 390, 768, 1280])('keeps a card with all its buttons in %ipx', async (width) => {
      await page.viewport(width, 800);
      renderSection(
        makeResponse({
          threads: [
            makeThread({
              title: 'A long pull request title that does not fit on one line of a small screen',
              chatId: 'chat-1',
              linkedPlan: { uuid: 'plan-1', planId: 123, title: 'Linked plan' },
              pullRequest: {
                repository: 'owner/repo',
                number: 42,
                githubUrl: 'https://github.com/owner/repo/pull/42',
                href: '/projects/7/prs/42',
                status: null,
              },
            }),
          ],
        })
      );
      await expect.element(page.getByRole('button', { name: 'Ack', exact: true })).toBeVisible();
      await expect.element(page.getByRole('link', { name: 'Open PR page' })).toBeVisible();

      const card = page.getByTestId('boardflow-thread').element();
      expect(card.getBoundingClientRect().right).toBeLessThanOrEqual(width);
      const cardRight = card.getBoundingClientRect().right;
      for (const control of card.querySelectorAll('a, button, input, textarea')) {
        expect(control.getBoundingClientRect().right).toBeLessThanOrEqual(cardRight);
      }
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    });
  });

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
      itemIds: expect.any(Array),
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
      itemIds: expect.any(Array),
    });

    await select.selectOptions('m_1');
    await page.getByRole('button', { name: 'Send reply' }).click();
    expect(mocks.sendBoardflowInboxReply).toHaveBeenLastCalledWith({
      threadId: 1,
      body: 'Yes, three times.',
      replyToMessageId: 'm_1',
      itemIds: expect.any(Array),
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
      itemIds: expect.any(Array),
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
        itemIds: expect.any(Array),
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

  test('acknowledges a thread and asks for a preparation of an issue', async () => {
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
    await page.getByRole('button', { name: 'Ack', exact: true }).click();
    expect(mocks.acknowledgeBoardflowInboxItems).toHaveBeenCalledWith({ itemIds: [10] });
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
    await expect
      .element(page.getByRole('button', { name: 'Ack', exact: true }))
      .toBeInTheDocument();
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
                status: href
                  ? {
                      state: 'open',
                      draft: false,
                      checkRollupState: 'success',
                      hasConflicts: false,
                      reviewDecision: 'APPROVED',
                      approvedBy: ['bob'],
                      onlyReviewer: false,
                      currentUserReview: 'requested',
                      pushedAfterReview: false,
                    }
                  : null,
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
        await expect
          .element(page.getByTestId('boardflow-pr-status'))
          .toHaveTextContent('Approved by bob');
      } else {
        expect(prPage.elements()).toHaveLength(0);
        expect(page.getByTestId('boardflow-pr-status').elements()).toHaveLength(0);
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

  /** The options of the last success toast. */
  function lastToastAction(): { label: string; onClick: () => void } {
    return mocks.toast.success.mock.calls.at(-1)![1].action;
  }

  const updateThread = (): BoardflowInboxThreadView =>
    makeThread({
      ...EMPTY_PREPARATION,
      id: 2,
      title: 'Weekly update',
      kind: 'update',
      prepStatus: 'none',
      hasMessages: false,
      threadId: null,
      replyTargetMessageIds: [],
      items: [{ ...makeThread().items[0], id: 20, messageId: null, reason: 'subscribed_update' }],
    });

  test('shows updates collapsed, after the threads that need the user', async () => {
    renderSection(makeResponse({ threads: [updateThread(), makeThread()] }));
    await expect.element(page.getByText('Needs your reply or review (1)')).toBeVisible();
    expect(page.getByText('Weekly update').elements()).toHaveLength(0);
    await page.getByRole('button', { name: 'Updates (1)' }).click();
    await expect.element(page.getByText('Weekly update')).toBeVisible();

    await page.getByRole('button', { name: 'Ack all updates' }).click();
    expect(mocks.acknowledgeBoardflowInboxItems).toHaveBeenCalledWith({ itemIds: [20] });
  });

  test('Ack All acknowledges every thread, and the undo brings back the typed reply', async () => {
    const response = makeResponse({ threads: [makeThread(), updateThread()] });
    const update = renderReactiveSection(response);
    const textbox = page.getByRole('textbox', { name: 'Reply' });
    await textbox.fill('My own text');

    await page.getByRole('button', { name: 'Ack All', exact: true }).click();
    expect(mocks.acknowledgeBoardflowInboxItems).toHaveBeenCalledWith({ itemIds: [10, 20] });
    await vi.waitFor(() => expect(mocks.toast.success).toHaveBeenCalled());
    update(makeResponse({ threads: [] }));
    await expect.element(page.getByText('No open Boardflow items.')).toBeVisible();

    mocks.reopenBoardflowInboxItems.mockImplementationOnce(async () => update(response));
    lastToastAction().onClick();
    expect(mocks.reopenBoardflowInboxItems).toHaveBeenCalledWith({ itemIds: [10, 20] });
    await expect.element(textbox).toHaveValue('My own text');
  });

  test('keeps a typed reply after a reload, but not after the thread is gone', async () => {
    renderReactiveSection(makeResponse());
    await page.getByRole('textbox', { name: 'Reply' }).fill('My own text');
    unmount?.();
    const reload = renderReactiveSection(makeResponse());
    await expect.element(page.getByRole('textbox', { name: 'Reply' })).toHaveValue('My own text');

    // A snoozed thread keeps its text.
    reload(makeResponse({ threads: [], snoozed: [makeThread()] }));
    await expect.element(page.getByText('No open Boardflow items.')).toBeVisible();
    reload(makeResponse());
    await expect.element(page.getByRole('textbox', { name: 'Reply' })).toHaveValue('My own text');

    reload(makeResponse({ threads: [] }));
    await expect.element(page.getByText('No open Boardflow items.')).toBeVisible();
    reload(makeResponse());
    await expect
      .element(page.getByRole('textbox', { name: 'Reply' }))
      .toHaveValue('Yes, three times.');
  });

  test('drops a loaded draft when its message was handled and a new one came in', async () => {
    const update = renderReactiveSection(makeResponse());
    const textbox = page.getByRole('textbox', { name: 'Reply' });
    await expect.element(textbox).toHaveValue('Yes, three times.');
    update(makeResponse({ threads: [makeThread({ ...EMPTY_PREPARATION, prepStatus: 'none' })] }));
    await expect.element(textbox).toHaveValue('');
  });

  test('says that the reply is posted when only the acknowledgement failed', async () => {
    mocks.sendBoardflowInboxReply.mockResolvedValueOnce({ url: 'u', acknowledgeError: 'down' });
    renderSection(makeResponse());
    await page.getByRole('button', { name: 'Send reply' }).click();
    await vi.waitFor(() => expect(mocks.toast.warning).toHaveBeenCalled());
    expect(mocks.toast.warning.mock.calls[0][0]).toMatch(/is posted.*down/);
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  test('sends instructions for a new draft', async () => {
    renderSection(makeResponse());
    await page.getByRole('textbox', { name: 'Instructions for the draft' }).fill('Say no');
    await page.getByRole('button', { name: 'Prepare again' }).click();
    expect(mocks.prepareBoardflowInboxThread).toHaveBeenCalledWith({
      threadId: 1,
      instructions: 'Say no',
    });
    await expect
      .element(page.getByRole('textbox', { name: 'Instructions for the draft' }))
      .toHaveValue('');
  });

  test('snoozes a thread, and shows snoozed threads again', async () => {
    const update = renderReactiveSection(makeResponse());
    await page.getByRole('button', { name: 'Snooze' }).click();
    await page.getByRole('menuitem', { name: '1 hour' }).click();
    const [{ threadId, until }] = mocks.snoozeBoardflowInbox.mock.calls[0] as unknown as [
      { threadId: number; until: string },
    ];
    expect(threadId).toBe(1);
    expect(Date.parse(until) - Date.now()).toBeGreaterThan(59 * 60 * 1000);

    update(makeResponse({ threads: [], snoozed: [makeThread({ snoozedUntil: until })] }));
    await page.getByRole('button', { name: 'Snoozed (1)' }).click();
    await page.getByRole('button', { name: 'Show now' }).click();
    expect(mocks.snoozeBoardflowInbox).toHaveBeenLastCalledWith({ threadId: 1, until: null });
  });

  test('lists finished preparations, and loads one when the user selects it', async () => {
    const update = renderReactiveSection(
      makeResponse({ threads: [makeThread({ ...EMPTY_PREPARATION, prepStatus: 'running' })] })
    );
    const banner = page.getByTestId('boardflow-finished-preparations');
    await expect.element(page.getByRole('textbox', { name: 'Reply' })).toHaveValue('');
    expect(banner.elements()).toHaveLength(0);

    update(makeResponse({ threads: [makeThread({ prepUnseen: true })] }));
    await banner.getByRole('button', { name: 'How do retries work?' }).click();
    await expect
      .element(page.getByRole('textbox', { name: 'Reply' }))
      .toHaveValue('Yes, three times.');
    expect(mocks.markBoardflowInboxPrepSeen).toHaveBeenCalledWith({ threadId: 1 });
  });

  test('opens the thread of a notification, also in the collapsed updates', async () => {
    const onFocused = vi.fn();
    mocks.query.current = makeResponse({ threads: [makeThread(), updateThread()] });
    mocks.getBoardflowInbox.mockReturnValue(mocks.query);
    unmount = render(BoardflowInboxSection, {
      props: { projectId: '7', focusThreadId: 2, onFocused },
    }).unmount;
    await expect.element(page.getByText('Weekly update')).toBeVisible();
    await expect.element(page.getByTestId('boardflow-thread').nth(1)).toHaveClass(/ring-2/);
    expect(onFocused).toHaveBeenCalled();
  });

  test('Discuss starts a chat about the thread without a prompt', async () => {
    renderSection(makeResponse());
    await page.getByRole('button', { name: 'Discuss...' }).click();
    await page.getByRole('button', { name: 'opus-configured, Claude', exact: false }).click();
    await vi.waitFor(() =>
      expect(mocks.startBoardflowInboxChat).toHaveBeenCalledWith({
        threadId: 1,
        executor: 'claude-code',
        model: 'opus-configured',
        initialPrompt: undefined,
        title: undefined,
        draftReply: undefined,
      })
    );
  });

  test('Discuss sends the prompt and the edited reply of the user', async () => {
    renderSection(makeResponse());
    await page.getByRole('textbox', { name: 'Reply' }).fill('Yes, with backoff.');
    await page.getByRole('button', { name: 'Discuss...' }).click();
    await page.getByRole('textbox', { name: 'Initial prompt' }).fill('Make it shorter');
    await page.getByRole('button', { name: 'opus-configured, Claude', exact: false }).click();
    await vi.waitFor(() =>
      expect(mocks.startBoardflowInboxChat).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId: 1,
          initialPrompt: 'Make it shorter',
          draftReply: 'Yes, with backoff.',
        })
      )
    );
  });

  test('marks the items as seen one time, although the command changes reactive state', async () => {
    // A real remote command keeps a reactive count of its pending calls.
    const pending = new SvelteMap([['count', 0]]);
    mocks.markBoardflowInboxSeen.mockImplementation(async () => {
      pending.set('count', pending.get('count')! + 1);
    });
    renderSection(makeResponse({ unseenCount: 1, threads: [makeThread({ unseen: true })] }));
    await expect.element(page.getByTestId('boardflow-thread')).toBeVisible();
    expect(mocks.markBoardflowInboxSeen).toHaveBeenCalledTimes(1);
  });
});
