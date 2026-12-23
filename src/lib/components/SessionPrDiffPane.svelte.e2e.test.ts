import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import '../../routes/layout.css';
import type { PrDiff, PrDiffTarget } from '$lib/remote/pr_diff.remote.js';
import type { StackDiffPr } from '$lib/server/pr_stack_diff.js';
import type { SessionData } from '$lib/types/session.js';

const PR_URL = 'https://github.com/example/repo/pull/42';

const mocks = vi.hoisted(() => ({
  getPrDiffTarget: vi.fn(),
  getPrStackDiffTarget: vi.fn(),
  getPrStackDiff: vi.fn(),
  refreshStack: vi.fn(async () => {}),
  refreshTarget: vi.fn(async () => {}),
  refreshThreads: vi.fn(async () => {}),
  refreshSinglePrStatus: vi.fn(async () => ({ success: true })),
  listeners: new Set<(name: string, event: unknown) => void>(),
}));
vi.mock('$app/state', () => ({ page: { params: { projectId: '1' }, data: {} } }));
vi.mock('$app/navigation', () => ({ afterNavigate: vi.fn(), invalidateAll: vi.fn() }));
vi.mock('$lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => ({
    openSession: () => () => {},
    onEvent: (callback: (name: string, event: unknown) => void) => {
      mocks.listeners.add(callback);
      return () => mocks.listeners.delete(callback);
    },
  }),
}));
vi.mock('$lib/stores/ui_state.svelte.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('$lib/stores/ui_state.svelte.js')>();
  const store = new original.UIStateStore();
  return { ...original, useUIState: () => store };
});
vi.mock('$lib/remote/session_actions.remote.js', () => ({
  createPtyTicket: vi.fn(),
  sendSessionPromptResponse: vi.fn(),
  endExecutor: vi.fn(),
  terminateExecutor: vi.fn(),
}));
vi.mock('$lib/remote/plan_task_counts.remote.js', () => ({
  getPlanOpenFollowUpCount: async () => null,
}));
vi.mock('$lib/remote/plan_attention_state.remote.js', () => ({
  getPlanAttentionState: async () => null,
}));
vi.mock('$lib/remote/plan_actions.remote.js', () => ({
  startAgent: vi.fn(),
  queueOrStartAgent: vi.fn(),
}));
// A component that shows nothing.
vi.mock('./PlanAttentionActions.svelte', () => ({ default: () => {} }));
vi.mock('$lib/remote/project_prs.remote.js', () => ({
  getPrReviewThreads: () => ({ current: [], refresh: mocks.refreshThreads }),
}));
vi.mock('$lib/remote/pr_status.remote.js', () => ({
  refreshSinglePrStatus: mocks.refreshSinglePrStatus,
}));
vi.mock('$lib/remote/pr_diff.remote.js', () => ({
  getPrDiffTarget: mocks.getPrDiffTarget,
  getPrStackDiffTarget: mocks.getPrStackDiffTarget,
  getPrStackDiff: mocks.getPrStackDiff,
  getPrDiff: () => ({ current: diff }),
  getPrDraftReviews: () => ({ current: [] }),
  openPrDraftReview: vi.fn(),
  setPrFileViewed: vi.fn(),
}));
vi.mock('$lib/remote/pr_review_submission.remote.js', () => ({
  createReviewIssue: vi.fn(),
  getSubmissionPartition: vi.fn(),
  submitReviewToGitHub: vi.fn(),
  updateReviewIssueFields: vi.fn(),
}));
vi.mock('$lib/remote/review_issue_actions.remote.js', () => ({ deleteReviewIssue: vi.fn() }));
vi.mock('$lib/remote/review_thread_actions.remote.js', () => ({
  convertThreadToTask: vi.fn(),
  replyToThread: vi.fn(),
  resolveThread: vi.fn(),
}));

import TooltipProviderHarness from '$lib/test-utils/TooltipProviderHarness.svelte';
import SessionDetail from './SessionDetail.svelte';

const diff: PrDiff = {
  headSha: 'a'.repeat(40),
  files: [
    {
      path: 'src/a.ts',
      oldPath: null,
      kind: 'changed',
      changeType: 'added',
      patch: '--- /dev/null\n+++ b/src/a.ts\n@@ -0,0 +1,1 @@\n+one\n',
      oldContent: null,
      newContent: null,
      patchHash: 'hash',
    },
  ],
  viewedPaths: [],
};

const target: PrDiffTarget = {
  prUrl: PR_URL,
  headSha: diff.headSha,
  username: 'alice',
  isOwnPr: true,
};

const stackDiff: PrDiff = {
  headSha: 'c'.repeat(40),
  files: [
    ...diff.files,
    {
      ...diff.files[0],
      path: 'src/b.ts',
      patch: '--- /dev/null\n+++ b/src/b.ts\n@@ -0,0 +1,1 @@\n+two\n',
      patchHash: 'hash-b',
    },
  ],
  viewedPaths: [],
};

const BOTTOM_URL = 'https://github.com/example/repo/pull/41';
const TIP_URL = 'https://github.com/example/repo/pull/43';
const stackPrs: StackDiffPr[] = [
  { prUrl: BOTTOM_URL, prNumber: 41, title: 'Bottom', headSha: 'b'.repeat(40) },
  { prUrl: PR_URL, prNumber: 42, title: 'Middle', headSha: diff.headSha },
  { prUrl: TIP_URL, prNumber: 43, title: 'Tip', headSha: stackDiff.headSha },
];

let sessionCount = 0;

function renderSession(sessionInfo: Partial<SessionData['sessionInfo']> = {}): void {
  const session: SessionData = {
    // A new id for each test, because the UI state is stored for each session.
    connectionId: `conn-${++sessionCount}`,
    sessionInfo: {
      command: 'pr-fix',
      interactive: false,
      linkedPrUrl: PR_URL,
      linkedPrNumber: 42,
      ...sessionInfo,
    },
    pty: false,
    status: 'active',
    projectId: 1,
    planContent: 'The plan text',
    planTasks: [],
    processTree: [],
    messages: [],
    activePrompts: [],
    isReplaying: false,
    groupKey: 'group',
    connectedAt: '2026-01-01T00:00:00.000Z',
    disconnectedAt: null,
  };
  render(TooltipProviderHarness, { props: { component: SessionDetail, props: { session } } });
}

const diffButton = () => page.getByRole('button', { name: 'PR diff', exact: true }).first();
const transcript = () => page.getByRole('region', { name: 'Messages', includeHidden: true });
const diffPane = () => page.getByRole('region', { name: 'PR diff', includeHidden: true });
const shownFiles = (): number => document.querySelectorAll('section[data-file-path]').length;

describe('PR diff in a session', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.getPrDiffTarget.mockReturnValue({ current: target, refresh: mocks.refreshTarget });
    mocks.getPrStackDiffTarget.mockReturnValue({
      current: [{ prUrl: PR_URL, prNumber: 42, title: 'Middle', headSha: diff.headSha }],
      refresh: mocks.refreshStack,
    });
    mocks.getPrStackDiff.mockReturnValue({ current: stackDiff, refresh: vi.fn() });
    await page.viewport(1400, 800);
  });

  test('opens beside the transcript and closes again', async () => {
    renderSession();
    await diffButton().click();
    await expect.poll(shownFiles, { timeout: 10_000 }).toBe(1);
    await expect.element(diffPane()).toBeVisible();
    await expect.element(transcript()).toBeVisible();

    await page.getByRole('button', { name: 'Close PR diff' }).click();
    await expect.element(diffPane()).not.toBeInTheDocument();
    await expect.element(transcript()).toBeVisible();
  });

  test('shows one pane at a time when there is not enough width', async () => {
    await page.viewport(640, 800);
    renderSession();
    await diffButton().click();
    await expect.element(diffPane()).toBeVisible();
    await expect.element(transcript()).not.toBeVisible();

    await page.getByRole('button', { name: 'Transcript', exact: true }).click();
    await expect.element(transcript()).toBeVisible();
    await expect.element(diffPane()).not.toBeVisible();
  });

  test('takes the place of the plan pane, and the plan button brings the plan back', async () => {
    renderSession({ planId: 7 });
    await expect.element(page.getByText('The plan text')).toBeVisible();
    const transcriptElement = transcript().element();

    await diffButton().click();
    await expect.element(diffPane()).toBeVisible();
    await expect.element(page.getByText('The plan text')).not.toBeInTheDocument();

    await page.getByRole('button', { name: 'Show plan pane' }).click();
    await expect.element(page.getByText('The plan text')).toBeVisible();
    await expect.element(diffPane()).not.toBeInTheDocument();
    expect(transcript().element()).toBe(transcriptElement);
  });

  test('Alt+D opens and closes the diff, also from the message input', async () => {
    renderSession({ interactive: true });
    await expect.element(diffButton()).toBeVisible();
    await userEvent.keyboard('{Alt>}d{/Alt}');
    await expect.element(diffPane()).toBeVisible();
    await page.getByRole('textbox').click();
    await userEvent.keyboard('{Alt>}d{/Alt}');
    await expect.element(diffPane()).not.toBeInTheDocument();
  });

  test('Alt+D shows an open diff that the transcript hides, and keeps the focus', async () => {
    await page.viewport(640, 800);
    renderSession();
    await diffButton().click();
    await page.getByRole('button', { name: 'Transcript', exact: true }).click();
    (transcript().element() as HTMLElement).focus();
    await userEvent.keyboard('{Alt>}d{/Alt}');
    await expect.element(diffPane()).toBeVisible();
    await expect.element(diffButton()).toHaveFocus();
    await userEvent.keyboard('{Alt>}d{/Alt}');
    await expect.element(diffPane()).not.toBeInTheDocument();
  });

  test('Alt+D does nothing while a dialog is open or the focus is in a terminal or other window', async () => {
    renderSession();
    await expect.element(diffButton()).toBeVisible();
    for (const attributes of [
      { 'aria-modal': 'true' },
      { 'data-terminal': '' },
      { 'data-floating-window': '' },
    ]) {
      const element = document.createElement('div');
      element.tabIndex = -1;
      for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
      document.body.append(element);
      element.focus();
      await userEvent.keyboard('{Alt>}d{/Alt}');
      element.remove();
      await expect.element(diffPane()).not.toBeInTheDocument();
    }
  });

  test('refreshes after an update of this PR and on request', async () => {
    renderSession();
    await diffButton().click();
    await expect.element(diffPane()).toBeVisible();

    const send = (prUrl: string): void => {
      for (const listener of mocks.listeners) {
        listener('pr:updated', { prUrls: [prUrl], projectIds: [1] });
      }
    };
    send('https://github.com/example/repo/pull/1');
    expect(mocks.refreshTarget).not.toHaveBeenCalled();
    send(PR_URL);
    expect(mocks.refreshTarget).toHaveBeenCalledTimes(1);
    expect(mocks.refreshThreads).toHaveBeenCalledTimes(1);

    await page.getByRole('button', { name: 'Refresh PR from GitHub' }).click();
    await expect.poll(() => mocks.refreshTarget.mock.calls.length).toBe(2);
    expect(mocks.refreshSinglePrStatus).toHaveBeenCalledWith({ prUrl: PR_URL });
  });

  test('tells the user to refresh when the PR is not cached', async () => {
    mocks.getPrDiffTarget.mockReturnValue({ current: null, refresh: mocks.refreshTarget });
    renderSession();
    await diffButton().click();
    await expect.element(diffPane()).toHaveTextContent('Refresh the PR to see the diff');
  });

  test('has no stack selector when the PR is not in a stack', async () => {
    renderSession();
    await diffButton().click();
    await expect.poll(shownFiles, { timeout: 10_000 }).toBe(1);
    await expect
      .element(page.getByRole('combobox', { name: 'Diff to show' }))
      .not.toBeInTheDocument();
    expect(mocks.getPrStackDiff).not.toHaveBeenCalled();
  });

  test('shows the read-only diff of the whole stack and can switch to one PR', async () => {
    mocks.getPrStackDiffTarget.mockReturnValue({ current: stackPrs, refresh: mocks.refreshStack });
    renderSession({ command: 'pr-decide', interactive: true });
    await diffButton().click();

    await expect.element(diffPane()).toHaveTextContent('Stack diff');
    await expect.poll(shownFiles, { timeout: 10_000 }).toBe(2);
    expect(mocks.getPrStackDiff).toHaveBeenCalledWith({
      bottomPrUrl: BOTTOM_URL,
      tipPrUrl: TIP_URL,
      headSha: stackDiff.headSha,
    });
    expect(mocks.getPrDiffTarget).not.toHaveBeenCalled();
    await expect
      .element(page.getByRole('button', { name: /Submit review/ }))
      .not.toBeInTheDocument();
    await expect.element(page.getByText('Viewed', { exact: true })).not.toBeInTheDocument();

    await page.getByRole('combobox', { name: 'Diff to show' }).selectOptions('#42 Middle');
    await expect.element(diffPane()).toHaveTextContent('PR #42 diff');
    await expect.poll(shownFiles).toBe(1);
    expect(mocks.getPrDiffTarget).toHaveBeenCalledWith({ prUrl: PR_URL });
    await expect.element(page.getByRole('button', { name: /Submit review/ })).toBeVisible();

    await page.getByRole('button', { name: 'Refresh PR from GitHub' }).click();
    await expect.poll(() => mocks.refreshSinglePrStatus.mock.calls.length).toBe(1);
    expect(mocks.refreshSinglePrStatus).toHaveBeenCalledWith({ prUrl: PR_URL });

    await page.getByRole('combobox', { name: 'Diff to show' }).selectOptions('Whole stack (3 PRs)');
    await expect.poll(shownFiles).toBe(2);
    await page.getByRole('button', { name: 'Refresh PR from GitHub' }).click();
    await expect.poll(() => mocks.refreshSinglePrStatus.mock.calls.length).toBe(4);
  });

  test('refreshes the stack after an update of any PR in it', async () => {
    mocks.getPrStackDiffTarget.mockReturnValue({ current: stackPrs, refresh: mocks.refreshStack });
    renderSession();
    await diffButton().click();
    await expect.element(diffPane()).toHaveTextContent('Stack diff');
    for (const listener of mocks.listeners) {
      listener('pr:updated', { prUrls: [TIP_URL], projectIds: [1] });
    }
    expect(mocks.refreshStack).toHaveBeenCalledTimes(1);
  });

  test('has no button when the session has no PR', async () => {
    renderSession({ linkedPrUrl: undefined, linkedPrNumber: undefined });
    await expect.element(transcript()).toBeVisible();
    await expect.element(diffButton()).not.toBeInTheDocument();
  });
});
