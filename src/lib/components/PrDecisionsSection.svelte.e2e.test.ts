import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import type {
  PrDecisionsSummary,
  PrDecisionSummary,
  PrFixItemGroups,
  PrFixItemSummary,
  StackDecisionsSummary,
} from '#lib/server/pr_decisions.js';
import { prDecisionsTestState as state } from './pr_decisions_test_state.svelte.js';

const mocks = vi.hoisted(() => ({
  listeners: new Set<(eventName: string, event: unknown) => void>(),
  startPrDecide: vi.fn(),
  goto: vi.fn(),
}));

vi.mock('#lib/remote/managed_launches.remote.js', () => ({
  getManagedLaunchStatus: vi.fn(() => ({ current: null, refresh: vi.fn() })),
  cancelManagedLaunch: vi.fn(),
  retryManagedDelivery: vi.fn(),
}));

vi.mock(
  '#lib/remote/launch_state.remote.js',
  () => import('#lib/test-utils/launch_state_mock.svelte.js')
);
vi.mock('$app/navigation', () => ({ goto: mocks.goto, refreshAll: vi.fn() }));

vi.mock('#lib/remote/pr_decisions.remote.js', async () => {
  const { prDecisionsTestState } = await import('./pr_decisions_test_state.svelte.js');
  // Like a SvelteKit query: refresh() loads the data again.
  const query = (read: () => unknown) => () => {
    return Object.defineProperties(Promise.resolve(read()), {
      current: {
        get: () => {
          void prDecisionsTestState.version;
          return read();
        },
      },
      refresh: {
        value: async () => {
          prDecisionsTestState.version += 1;
        },
      },
    });
  };
  return {
    getStackDecisions: query(() => prDecisionsTestState.stacks),
    getPrFixItems: query(() => prDecisionsTestState.items),
    startPrDecide: mocks.startPrDecide,
  };
});

vi.mock('#lib/stores/session_state.svelte.js', async () => {
  const { prDecisionsTestState } = await import('./pr_decisions_test_state.svelte.js');
  return {
    useSessionManager: () => ({
      initialized: true,
      onEvent: (listener: (eventName: string, event: unknown) => void) => {
        mocks.listeners.add(listener);
        return () => mocks.listeners.delete(listener);
      },
      hasActiveSessionForPr: (prUrl: string, command: string | string[]) => {
        const session = prDecisionsTestState.activeSession;
        return session?.prUrl === prUrl && [command].flat().includes(session.command)
          ? { active: true, connectionId: session.connectionId }
          : { active: false };
      },
    }),
  };
});

import PrDecideAction from './PrDecideAction.svelte';
import PrDecisionsSection from './PrDecisionsSection.svelte';
import PrFixItemsSection from './PrFixItemsSection.svelte';

const prUrl = (prNumber: number): string => `https://github.com/example/repo/pull/${prNumber}`;

let nextId = 1;

function makeItem(title: string, overrides: Partial<PrFixItemSummary> = {}): PrFixItemSummary {
  return {
    id: nextId++,
    outcome: 'needs_decision',
    title,
    author: 'bot[bot]',
    path: 'src/limit.ts',
    line: 12,
    fixBranch: 'feature-1',
    originalText: 'The **original** comment',
    action: null,
    behaviorChange: false,
    options: ['A: Use 3', 'B: Use 5'],
    recommendation: 'A, because it is the limit of the API.',
    context: null,
    sourceUrl: `${prUrl(1)}#discussion_r100`,
    ...overrides,
  };
}

function makeDecision(title: string, feedbackPrNumber: number): PrDecisionSummary {
  return { ...makeItem(title), feedbackPrNumber, duplicateCount: 0 };
}

function makePr(
  prNumber: number,
  decisions: PrDecisionSummary[],
  scopeCount: number,
  scopePrNumbers: number[] = [prNumber]
): PrDecisionsSummary {
  return {
    prUrl: prUrl(prNumber),
    prNumber,
    title: `PR number ${prNumber}`,
    branch: `feature-${prNumber}`,
    decisions,
    scopeCount,
    scopePrNumbers,
    stacked: prNumber > 1,
  };
}

function makeStack(): StackDecisionsSummary {
  return {
    projectId: 7,
    stackPrUrls: [prUrl(1), prUrl(2)],
    prs: [
      makePr(1, [makeDecision('Choose the limit', 2)], 1),
      makePr(2, [makeDecision('Choose a name', 2)], 2, [1, 2]),
    ],
  };
}

function emitSession(eventName: string, prNumber = 2, connectionId = 'conn-1'): void {
  const sessionInfo = { command: 'pr-decide', linkedPrUrl: prUrl(prNumber) };
  for (const listener of mocks.listeners) {
    listener(eventName, { session: { connectionId, sessionInfo } });
  }
}

const dialog = page.getByRole('dialog', { name: 'Decide review items' });
const startSession = dialog.getByRole('button', { name: 'Start session' });
const decisionText = dialog.getByRole('textbox', { name: 'Your decision' });

let unmount: (() => void) | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listeners.clear();
  state.stacks = [];
  state.items = null;
  state.activeSession = null;
});

afterEach(() => {
  unmount?.();
  unmount = null;
});

describe('PrDecisionsSection', () => {
  const section = page.getByRole('region', { name: 'Decisions' });
  const decideStack = page.getByRole('button', { name: 'Decide 2', exact: true });
  const starting = page.getByRole('button', { name: 'Starting...' });

  function renderSection(): void {
    unmount = render(PrDecisionsSection, { props: { projectId: '7' } }).unmount;
  }

  test('is hidden without decisions, and shows when a session records one', async () => {
    renderSection();
    await expect.poll(() => mocks.listeners.size).toBe(1);
    await expect.element(section).not.toBeInTheDocument();

    state.stacks = [makeStack()];
    emitSession('session:disconnect');
    await expect.element(page.getByRole('heading', { name: 'Decisions (2)' })).toBeVisible();
    expect(document.getElementById('decisions')).not.toBeNull();
  });

  test('shows the empty message without decisions when one is given', async () => {
    unmount = render(PrDecisionsSection, {
      props: { projectId: '7', emptyMessage: 'Nothing to decide.' },
    }).unmount;
    await expect.element(page.getByText('Nothing to decide.')).toBeVisible();
    await expect.element(section).not.toBeInTheDocument();

    state.stacks = [makeStack()];
    emitSession('session:disconnect');
    await expect.element(page.getByRole('heading', { name: 'Decisions (2)' })).toBeVisible();
    await expect.element(page.getByText('Nothing to decide.')).not.toBeInTheDocument();
  });

  test('shows PRs, branches, and counts in the stack, and item details in the dialog', async () => {
    state.stacks = [makeStack()];
    renderSection();

    const root = section.getByRole('listitem').filter({ hasText: 'PR number 1' });
    await expect.element(root).toHaveTextContent('feature-1');
    await expect.element(root).toHaveTextContent('1 item');
    await expect
      .element(root.getByRole('button', { name: 'Decide 1 item for PR #1' }))
      .toBeEnabled();
    await expect.element(section.getByText('Choose the limit')).not.toBeInTheDocument();

    await decideStack.click();
    await expect.element(dialog).toHaveTextContent('Choose the limit');
    await expect.element(dialog).toHaveTextContent('src/limit.ts:12');
    await expect.element(dialog).toHaveTextContent('Feedback on #2');
    await expect.element(dialog).toHaveTextContent('B: Use 5');
    await expect.element(dialog).toHaveTextContent('A, because it is the limit of the API.');
    await expect
      .element(dialog.getByRole('link', { name: 'View "Choose the limit" in GitHub' }))
      .toHaveAttribute('href', `${prUrl(1)}#discussion_r100`);
  });

  test('the item count opens decisions through the selected PR', async () => {
    mocks.startPrDecide.mockResolvedValue({ status: 'started', prUrl: prUrl(1) });
    state.stacks = [makeStack()];
    renderSection();

    await page.getByRole('button', { name: 'Decide 1 item for PR #1' }).click();
    await expect.element(dialog).toHaveTextContent('Choose the limit');
    await expect.element(dialog).not.toHaveTextContent('Choose a name');
    await startSession.click();
    expect(mocks.startPrDecide).toHaveBeenCalledWith({
      projectId: 7,
      prNumber: 1,
      message: undefined,
    });
    await expect.element(dialog).not.toBeInTheDocument();
  });

  test('starts a session for the stack and disables its button while it starts', async () => {
    mocks.startPrDecide.mockResolvedValue({ status: 'started', prUrl: prUrl(2) });
    state.stacks = [makeStack()];
    renderSection();

    await decideStack.click();
    await expect.element(dialog).toHaveTextContent('Choose the limit');
    await expect.element(dialog).toHaveTextContent('Choose a name');
    expect(mocks.startPrDecide).not.toHaveBeenCalled();
    await startSession.click();
    expect(mocks.startPrDecide).toHaveBeenCalledWith({
      projectId: 7,
      prNumber: 2,
      message: undefined,
    });
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(starting).toBeDisabled();

    // A session of a different stack does not change the state.
    emitSession('session:disconnect', 9);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect.element(starting).toBeDisabled();

    emitSession('session:disconnect');
    await expect.element(decideStack).toBeEnabled();
    expect(mocks.goto).not.toHaveBeenCalled();
  });

  test('Decide 2 shows both items and opens the session that it starts', async () => {
    mocks.startPrDecide.mockResolvedValue({ status: 'started', prUrl: prUrl(2) });
    state.stacks = [makeStack()];
    renderSection();
    await decideStack.click();
    await expect.element(dialog).toHaveTextContent('Choose the limit');
    await expect.element(dialog).toHaveTextContent('Choose a name');
    await startSession.click();
    expect(mocks.startPrDecide.mock.calls).toEqual([
      [{ projectId: 7, prNumber: 2, message: undefined, itemIds: undefined }],
    ]);
    await expect.element(page.getByRole('button', { name: 'Starting...' })).toBeVisible();
    expect(mocks.goto).not.toHaveBeenCalled();

    state.activeSession = { prUrl: prUrl(2), connectionId: 'conn 1', command: 'pr-decide' };
    await expect.poll(() => mocks.goto.mock.calls).toEqual([['/projects/7/sessions/conn%201']]);
  });

  test('counts only the items on the selected path of a forked stack', async () => {
    const stack = makeStack();
    stack.stackPrUrls.push(prUrl(3));
    stack.prs.push(makePr(3, [makeDecision('Choose a color', 3)], 2, [1, 3]));
    state.stacks = [stack];
    renderSection();

    await expect.element(section.getByRole('heading', { name: /3 decisions/ })).toBeVisible();
    await decideStack.click();
    await expect.element(dialog).toHaveTextContent('Choose the limit');
    await expect.element(dialog).toHaveTextContent('Choose a color');
    await expect.element(dialog).not.toHaveTextContent('Choose a name');
  });

  test('does not open a session after the component is removed', async () => {
    mocks.startPrDecide.mockResolvedValue({ status: 'started', prUrl: prUrl(2) });
    state.stacks = [makeStack()];
    renderSection();
    await decideStack.click();
    await startSession.click();
    await expect.element(page.getByRole('button', { name: 'Starting...' })).toBeVisible();
    unmount?.();
    unmount = null;

    state.activeSession = { prUrl: prUrl(2), connectionId: 'conn-1', command: 'pr-decide' };
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mocks.goto).not.toHaveBeenCalled();
  });

  test('does not open a session after the launch timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      mocks.startPrDecide.mockResolvedValue({ status: 'started', prUrl: prUrl(2) });
      state.stacks = [makeStack()];
      renderSection();
      await vi.waitFor(() => expect(decideStack.element()).toBeEnabled());
      (decideStack.element() as HTMLButtonElement).click();
      await vi.waitFor(() => (startSession.element() as HTMLButtonElement).click());
      await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() => expect(decideStack.element()).toBeEnabled());

      state.activeSession = { prUrl: prUrl(2), connectionId: 'conn-1', command: 'pr-decide' };
      await expect.element(decideStack).not.toBeInTheDocument();
      expect(mocks.goto).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test('links to a session that this page did not start, and enables the buttons after it', async () => {
    state.stacks = [makeStack()];
    state.activeSession = { prUrl: prUrl(2), connectionId: 'conn-1', command: 'pr-decide' };
    renderSection();

    // A stack with an active session starts collapsed.
    const toggle = page.getByRole('button', { name: /Stack · 2 PRs/ });
    await expect.element(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect.element(decideStack).not.toBeInTheDocument();
    await toggle.click();
    await expect
      .element(page.getByRole('link', { name: 'Session Active' }))
      .toHaveAttribute('href', '/projects/7/sessions/conn-1');
    expect(mocks.goto).not.toHaveBeenCalled();

    state.activeSession = null;
    await expect.element(decideStack).toBeEnabled();
  });

  test('Decide all starts one session per stack without a session, on the PR nearest the tip', async () => {
    mocks.startPrDecide.mockResolvedValue({ status: 'started', prUrl: prUrl(2) });
    const busyStack: StackDecisionsSummary = {
      projectId: 7,
      stackPrUrls: [prUrl(10)],
      prs: [makePr(10, [makeDecision('Choose a color', 10)], 1)],
    };
    const singleStack: StackDecisionsSummary = {
      projectId: 7,
      stackPrUrls: [prUrl(20)],
      prs: [makePr(20, [makeDecision('Choose a size', 20)], 1)],
    };
    state.stacks = [makeStack(), busyStack, singleStack];
    state.activeSession = { prUrl: prUrl(10), connectionId: 'conn-1', command: 'pr-fix' };
    renderSection();

    await page.getByRole('button', { name: 'Decide all (2)' }).click();

    await expect.element(page.getByRole('status')).toHaveTextContent('Started 2 sessions.');
    expect(mocks.startPrDecide.mock.calls).toEqual([
      [{ projectId: 7, prNumber: 2 }],
      [{ projectId: 7, prNumber: 20 }],
    ]);
    expect(mocks.goto).not.toHaveBeenCalled();
  });

  test('Decide all reports stacks that already run a session and failed starts', async () => {
    mocks.startPrDecide
      .mockResolvedValueOnce({ status: 'already_running' })
      .mockRejectedValueOnce(new Error('No workspace'));
    state.stacks = [
      makeStack(),
      {
        projectId: 7,
        stackPrUrls: [prUrl(20)],
        prs: [makePr(20, [makeDecision('Choose a size', 20)], 1)],
      },
    ];
    renderSection();

    await page.getByRole('button', { name: 'Decide all (2)' }).click();

    await expect
      .element(page.getByRole('status'))
      .toHaveTextContent('Started 0 sessions. 1 stack already has a session. Failed: #20:');
  });

  test('hides Decide all when every stack has a session', async () => {
    state.stacks = [makeStack()];
    state.activeSession = { prUrl: prUrl(1), connectionId: 'conn-1', command: 'pr-decide' };
    renderSection();

    await expect.element(page.getByRole('heading', { name: 'Decisions (2)' })).toBeVisible();
    await expect.element(page.getByRole('button', { name: /Decide all/ })).not.toBeInTheDocument();
  });

  test('collapses and expands a stack', async () => {
    state.stacks = [makeStack()];
    renderSection();

    const toggle = page.getByRole('button', { name: 'Stack · 2 PRs · 2 decisions' });
    await expect.element(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect.element(section.getByRole('link', { name: '#1 PR number 1' })).toBeVisible();

    await toggle.click();
    await expect.element(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect
      .element(section.getByRole('link', { name: '#1 PR number 1' }))
      .not.toBeInTheDocument();
    await expect.element(decideStack).toBeEnabled();

    // A session that starts later does not change the choice of the user.
    state.activeSession = { prUrl: prUrl(2), connectionId: 'conn-1', command: 'pr-decide' };
    await expect.element(page.getByRole('link', { name: 'Session Active' })).toBeVisible();
    await toggle.click();
    await expect.element(section.getByRole('link', { name: '#1 PR number 1' })).toBeVisible();
  });

  test('sends the text of the user, and shows only the items of the session', async () => {
    mocks.startPrDecide.mockResolvedValue({ status: 'started', prUrl: prUrl(1) });
    const stack = makeStack();
    state.stacks = [{ ...stack, stackPrUrls: [prUrl(1)], prs: [stack.prs[0]] }];
    renderSection();
    await page.getByRole('button', { name: 'Decide 1', exact: true }).click();
    await expect.element(dialog).toHaveTextContent('Choose the limit');

    await expect.element(decisionText).toHaveFocus();
    await userEvent.keyboard('  Use 5  {Control>}{Enter}{/Control}');
    await expect
      .poll(() => mocks.startPrDecide.mock.calls)
      .toEqual([[{ projectId: 7, prNumber: 1, message: 'Use 5', itemIds: [expect.any(Number)] }]]);
    await expect.element(dialog).not.toBeInTheDocument();
  });

  test('numbers the items, and keeps the numbers while the text stays', async () => {
    mocks.startPrDecide.mockResolvedValue({ status: 'started', prUrl: prUrl(2) });
    const stack = makeStack();
    const [first, second] = stack.prs.map((pr) => pr.decisions[0]);
    state.stacks = [stack];
    renderSection();
    await decideStack.click();
    await expect.element(dialog).toHaveTextContent(/1\.\s*Choose the limit/);
    await expect.element(dialog).toHaveTextContent(/2\.\s*Choose a name/);
    await decisionText.fill('2. do option A');

    // The first item closes and a new one opens while the dialog is open.
    const added = makeDecision('Choose a color', 1);
    state.stacks = [
      {
        ...stack,
        prs: [{ ...stack.prs[0], branch: 'updated-branch', decisions: [added] }, stack.prs[1]],
      },
    ];
    emitSession('session:disconnect');
    await expect.element(section).toHaveTextContent('updated-branch');
    await expect.element(dialog).toHaveTextContent(/1\.\s*Choose the limit/);
    await expect.element(dialog).not.toHaveTextContent('Choose a color');

    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await decideStack.click();
    await expect.element(dialog).toHaveTextContent(/3\.\s*Choose a color/);
    await expect.element(dialog).toHaveTextContent(/2\.\s*Choose a name/);
    await startSession.click();
    await expect
      .poll(() => mocks.startPrDecide.mock.calls)
      .toEqual([
        [
          {
            projectId: 7,
            prNumber: 2,
            message: '2. do option A',
            itemIds: [first.id, second.id, added.id],
          },
        ],
      ]);
  });

  test('does not start a session when the user cancels, and keeps the text', async () => {
    state.stacks = [makeStack()];
    renderSection();
    await decideStack.click();
    await decisionText.fill('Use 5');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    expect(mocks.startPrDecide).not.toHaveBeenCalled();

    await decideStack.click();
    await expect.element(decisionText).toHaveValue('Use 5');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
  });

  test('shows why a session did not start, and keeps the text', async () => {
    mocks.startPrDecide.mockResolvedValue({ status: 'already_running', connectionId: 'conn-1' });
    state.stacks = [makeStack()];
    renderSection();
    await decideStack.click();
    await decisionText.fill('Use 5');
    await startSession.click();
    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent('A session is already running in this stack');
    await expect.element(startSession).toBeEnabled();
    await expect.element(decisionText).toHaveValue('Use 5');
    const link = page.getByRole('link', { name: 'Session Active' });
    await expect.element(link).toHaveAttribute('href', '/projects/7/sessions/conn-1');
    expect(mocks.goto).not.toHaveBeenCalled();

    emitSession('session:disconnect');
    await expect.element(link).not.toBeInTheDocument();
  });
});

describe('PrDecideAction', () => {
  const decide = page.getByRole('button', { name: /^Decide \d/ });

  function renderAction(prNumber: number): void {
    unmount = render(PrDecideAction, {
      props: { projectId: '7', prUrl: prUrl(prNumber) },
    }).unmount;
  }

  test('closes immediately with a decision and stays on the page when the session starts', async () => {
    let finishStart!: (result: { status: string; prUrl: string }) => void;
    mocks.startPrDecide.mockReturnValue(
      new Promise((resolve) => {
        finishStart = resolve;
      })
    );
    state.stacks = [makeStack()];
    renderAction(2);
    await expect.element(decide).toHaveTextContent('Decide 2 (from root)');
    await decide.click();
    await expect.element(dialog).toHaveTextContent('Choose the limit');
    await decisionText.fill('lgtm');
    await startSession.click();
    await expect.element(dialog).not.toBeInTheDocument();
    await expect
      .poll(() => mocks.startPrDecide.mock.calls)
      .toEqual([
        [
          {
            projectId: 7,
            prNumber: 2,
            message: 'lgtm',
            itemIds: [expect.any(Number), expect.any(Number)],
          },
        ],
      ]);

    finishStart({ status: 'started', prUrl: prUrl(2) });
    state.activeSession = { prUrl: prUrl(2), connectionId: 'conn-1', command: 'pr-decide' };
    await expect.element(page.getByRole('link', { name: 'Session Active' })).toBeVisible();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mocks.goto).not.toHaveBeenCalled();
  });

  test('shows only for a PR with decisions in its scope, and refreshes after a session', async () => {
    state.stacks = [makeStack()];
    renderAction(9);
    await expect.poll(() => mocks.listeners.size).toBeGreaterThan(0);
    await expect.element(decide).not.toBeInTheDocument();

    const stack = makeStack();
    stack.stackPrUrls.push(prUrl(9));
    stack.prs.push(makePr(9, [], 2, [1, 2, 9]));
    state.stacks = [stack];
    emitSession('session:disconnect');
    await expect.element(decide).toBeVisible();
  });

  test('links to a session that runs in the stack', async () => {
    state.stacks = [makeStack()];
    state.activeSession = { prUrl: prUrl(1), connectionId: 'conn-1', command: 'pr-fix' };
    renderAction(2);
    await expect
      .element(page.getByRole('link', { name: 'Session Active' }))
      .toHaveAttribute('href', '/projects/7/sessions/conn-1');
    await expect.element(decide).not.toBeInTheDocument();
  });
});

describe('PrFixItemsSection', () => {
  function renderItems(): void {
    unmount = render(PrFixItemsSection, {
      props: { prUrl: prUrl(1), headBranch: 'feature-1' },
    }).unmount;
  }

  test('is hidden when tim recorded nothing', async () => {
    renderItems();
    await expect.poll(() => mocks.listeners.size).toBe(1);
    await expect.element(page.getByText(/Review items handled by tim/)).not.toBeInTheDocument();
  });

  test('shows the groups in order, and the options only for open decisions', async () => {
    const groups: PrFixItemGroups = {
      behaviorFixes: [
        makeItem('Retry limit', { outcome: 'fixed', action: 'Set it to 3', behaviorChange: true }),
      ],
      openDecisions: [makeItem('Choose a name', { fixBranch: 'feature-2' })],
      otherFixes: [],
      declined: [
        makeItem('Remove the test', { outcome: 'declined', action: 'It is used', options: [] }),
      ],
      duplicates: [],
      closedDecisions: [makeItem('Old question', { options: ['A: Old option'] })],
    };
    state.items = groups;
    renderItems();

    await expect.element(page.getByText('Review items handled by tim (4)')).toBeVisible();
    const labels = [...document.querySelectorAll('section[aria-label]')].map((element) =>
      element.getAttribute('aria-label')
    );
    expect(labels).toEqual([
      'Fixes that changed behavior',
      'Open decisions',
      'Declined',
      'Resolved on GitHub without a decision in tim',
    ]);
    await expect.element(page.getByText('Set it to 3')).toBeVisible();
    const open = page.getByRole('region', { name: 'Open decisions' });
    await expect.element(open).toHaveTextContent('on feature-2');
    await expect.element(open).toHaveTextContent('B: Use 5');
    await expect.element(page.getByText('A: Old option')).not.toBeInTheDocument();
  });
});
