import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import type {
  ShepherdOpenPr,
  ShepherdMergedPr,
  ShepherdPrsData,
} from '#lib/remote/project_prs.remote.js';
import { shepherdPageTestState } from './shepherd_page_test_state.svelte.js';

const mocks = vi.hoisted(() => {
  const listeners: Array<(eventName: string, event: unknown) => void> = [];
  return {
    setPrShepherded: vi.fn(),
    startFixPrThreads: vi.fn(),
    markPrReadyForReview: vi.fn(),
    listeners,
    sessionManager: {
      onEvent: vi.fn((listener: (eventName: string, event: unknown) => void) => {
        listeners.push(listener);
        return () => {};
      }),
      hasActiveSessionForPr: vi.fn(() => ({ active: false })),
    },
  };
});

vi.mock(
  '#lib/remote/launch_state.remote.js',
  () => import('#lib/test-utils/launch_state_mock.svelte.js')
);
vi.mock('#lib/remote/project_prs.remote.js', async () => {
  const { shepherdPageTestState: state } = await import('./shepherd_page_test_state.svelte.js');
  // Like a SvelteKit query: refresh() loads the data again after a network delay.
  const getShepherdPrs = vi.fn(() => {
    void state.version;
    const value = state.value;
    const promise = new Promise((resolve) => setTimeout(() => resolve(value), 30));
    return Object.assign(promise, {
      refresh: vi.fn(() => {
        state.version += 1;
      }),
    });
  });
  return { getShepherdPrs, refreshProjectPrs: vi.fn(async () => ({ newLinks: [] })) };
});

vi.mock('#lib/remote/pr_shepherd.remote.js', () => ({
  setPrShepherded: mocks.setPrShepherded,
  markPrReadyForReview: mocks.markPrReadyForReview,
  updateShepherdedPrBranch: vi.fn(),
  rerunCancelledPrChecks: vi.fn(),
  prepareDraftPr: vi.fn(),
  retryPrDraftPreparation: vi.fn(),
  addPrStackToShepherdBot: vi.fn(),
  removePrStackFromShepherdBot: vi.fn(),
  setShepherdBotRunning: vi.fn(),
  getShepherdBotStatus: vi.fn(() =>
    Object.assign(
      Promise.resolve({
        running: false,
        activeRun: null,
        pendingTriggerCount: 0,
        nextDueAt: null,
        history: [],
        stateMarkdown: '',
        statePath: '',
      }),
      { refresh: vi.fn() }
    )
  ),
}));

vi.mock('#lib/remote/review_thread_actions.remote.js', () => ({
  startFixPrThreads: mocks.startFixPrThreads,
  startPrCiFix: vi.fn(),
  startPrRebase: vi.fn(),
}));

vi.mock('#lib/remote/pr_decisions.remote.js', () => ({
  getStackDecisions: vi.fn(() => Object.assign(Promise.resolve([]), { refresh: vi.fn() })),
  startPrDecide: vi.fn(),
}));

vi.mock('#lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => mocks.sessionManager,
}));

import ShepherdPage from './+page.svelte';

function makePr(
  prNumber: number,
  options: { shepherded?: boolean; base?: string; head?: string; draft?: boolean } = {}
): ShepherdOpenPr {
  return {
    status: {
      pr_url: `https://github.com/example/repo/pull/${prNumber}`,
      owner: 'example',
      repo: 'repo',
      pr_number: prNumber,
      title: `PR number ${prNumber}`,
      state: 'open',
      draft: options.draft ? 1 : 0,
      base_branch: options.base ?? 'main',
      head_branch: options.head ?? `feature-${prNumber}`,
      merge_queue_enqueued_at: null,
      auto_merge_enabled_at: null,
      auto_merge_method: null,
    },
    evaluation: { status: options.draft ? 'paused' : 'waiting_review', attention: [] },
    approved: false,
    linkedPlans: [],
    projectId: 7,
    currentUserNeedsReviewRequest: false,
    shepherd: options.shepherded
      ? { source: 'auto', enrolledAt: '2026-01-01T00:00:00.000Z', botEnabled: false }
      : null,
    draftPreparation: null,
    canRequestDraftPreparation: false,
  };
}

function setPrs(prs: ShepherdOpenPr[], mergedPrs: ShepherdMergedPr[] = []): void {
  const data: ShepherdPrsData = { authored: prs, recentlyMerged: mergedPrs };
  shepherdPageTestState.value = data;
}

let unmount: (() => void) | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listeners.length = 0;
});

function emitPrUpdated(): void {
  for (const listener of mocks.listeners) {
    listener('pr:updated', { prUrls: [], projectIds: [7] });
  }
}

afterEach(() => {
  unmount?.();
  unmount = null;
});

describe('shepherd page', () => {
  test.each([
    ['Interactive', 'interactive'],
    ['Unattended', 'unattended'],
  ])('Fix stack starts a %s session from the root', async (label, mode) => {
    const root = makePr(1, { shepherded: true });
    const child = makePr(2, { base: 'feature-1' });
    child.evaluation.attention.push({
      kind: 'unresolved_threads',
      label: '1 unresolved thread',
      blocking: true,
    });
    setPrs([root, child]);
    mocks.startFixPrThreads.mockResolvedValue({ status: 'started' });

    unmount = render(ShepherdPage, {
      props: {
        data: {
          projectId: '7',
          projects: [],
          currentUsername: 'me',
          prFixExecutorOptions: [],
          tokenConfigured: true,
        },
      } as never,
    }).unmount;

    await page.getByRole('button', { name: 'Fix stack' }).click();

    await page.getByRole('menuitem', { name: label, exact: true }).click();

    expect(mocks.startFixPrThreads).toHaveBeenCalledExactlyOnceWith({
      projectId: 7,
      prNumber: 1,
      stack: true,
      mode,
    });
  });

  test('a PR moves out of the other PRs section after Watch', async () => {
    setPrs([makePr(1, { shepherded: true }), makePr(2)]);
    const others = Array.from({ length: 40 }, (_, i) => makePr(100 + i));
    setPrs([makePr(1, { shepherded: true }), makePr(2), ...others]);
    mocks.setPrShepherded.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      setPrs([makePr(1, { shepherded: true }), makePr(2, { shepherded: true }), ...others]);
      emitPrUpdated();
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { shepherded: true };
    });

    unmount = render(ShepherdPage, {
      props: {
        data: { projectId: '7', projects: [], currentUsername: 'me', prFixExecutorOptions: [] },
      } as never,
    }).unmount;

    await expect.element(page.getByText('Your other open PRs (41)')).toBeVisible();
    await page.getByText('Your other open PRs (41)').click();
    await page.getByRole('button', { name: 'Add PR #2 to the shepherd list' }).click();

    await expect.poll(() => mocks.setPrShepherded.mock.calls.length).toBe(1);
    await expect.element(page.getByText('Your other open PRs (40)')).toBeVisible();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await expect
      .element(page.getByRole('button', { name: 'Remove PR #2 from the shepherd list' }))
      .toBeVisible();
    expect(page.getByText('PR number 2').elements()).toHaveLength(1);
  });

  test('every PR row links to GitHub and Linear, whatever its status', async () => {
    // PR 1 is watched with no attention items, and PR 2 is not watched.
    setPrs([makePr(1, { shepherded: true }), makePr(2)]);

    unmount = render(ShepherdPage, {
      props: {
        data: { projectId: '7', projects: [], currentUsername: 'me', prFixExecutorOptions: [] },
      } as never,
    }).unmount;

    await page.getByText('Your other open PRs (1)').click();
    for (const prNumber of [1, 2]) {
      await expect
        .element(page.getByRole('link', { name: `View PR #${prNumber} in GitHub` }))
        .toHaveAttribute('href', `https://github.com/example/repo/pull/${prNumber}`);
      await expect
        .element(page.getByRole('link', { name: `View PR #${prNumber} in Linear` }))
        .toHaveAttribute('href', `linear://review/example/repo/pull/${prNumber}`);
    }
  });

  test('approved PRs show an Approved badge even when they cannot merge yet', async () => {
    const approve = (
      prNumber: number,
      status: ShepherdOpenPr['evaluation']['status']
    ): ShepherdOpenPr => ({
      ...makePr(prNumber, { shepherded: true }),
      approved: true,
      evaluation: { status, attention: [] },
    });
    const pending = approve(1, 'waiting_checks');
    const conflicting = approve(2, 'needs_attention');
    const ready = approve(3, 'ready');
    const unapproved = makePr(4, { shepherded: true });
    setPrs([pending, conflicting, ready, unapproved]);

    unmount = render(ShepherdPage, {
      props: {
        data: { projectId: '7', projects: [], currentUsername: 'me', prFixExecutorOptions: [] },
      } as never,
    }).unmount;

    await expect.element(page.getByText('Waiting for checks')).toBeVisible();
    await expect.element(page.getByText('Needs attention')).toBeVisible();
    await expect.element(page.getByText('Ready to merge')).toBeVisible();
    // The ready PR already says it is approved, and PR 4 has no approval.
    expect(page.getByText('Approved', { exact: true }).elements()).toHaveLength(2);
  });

  test('watching a stacked PR moves the whole stack out of the other PRs section', async () => {
    const stack = (watched: boolean) => [
      makePr(1, { shepherded: true }),
      makePr(2, { shepherded: watched, base: 'main', head: 'a' }),
      makePr(3, { base: 'a', head: 'b' }),
      makePr(4, { base: 'b', head: 'c' }),
    ];
    setPrs(stack(false));
    mocks.setPrShepherded.mockImplementation(async () => {
      setPrs(stack(true));
      return { shepherded: true };
    });

    unmount = render(ShepherdPage, {
      props: {
        data: { projectId: '7', projects: [], currentUsername: 'me', prFixExecutorOptions: [] },
      } as never,
    }).unmount;

    await page.getByText('Your other open PRs (3)').click();
    await page.getByRole('button', { name: 'Add PR #2 to the shepherd list' }).click();

    await expect.poll(() => mocks.setPrShepherded.mock.calls.length).toBe(1);
    await expect.element(page.getByText(/Your other open PRs/)).not.toBeInTheDocument();
    for (const prNumber of [2, 3, 4]) {
      expect(page.getByText(`PR number ${prNumber}`).elements()).toHaveLength(1);
    }

    // Stacked PRs indent one level at most, however deep the stack is.
    const indent = (prNumber: number): string | undefined =>
      page.getByText(`PR number ${prNumber}`).element().closest('li')?.style.paddingLeft;
    expect(indent(2)).toBe('0.75rem');
    expect(indent(3)).toBe('2rem');
    expect(indent(4)).toBe('2rem');
  });

  test('highlights Watch for unwatched ready PRs in a watched stack', async () => {
    setPrs([
      makePr(1, { shepherded: true, base: 'main', head: 'a' }),
      makePr(2, { base: 'a', head: 'b' }),
      makePr(3, { base: 'b', head: 'c', draft: true }),
      makePr(4),
    ]);

    unmount = render(ShepherdPage, {
      props: {
        data: { projectId: '7', projects: [], currentUsername: 'me', prFixExecutorOptions: [] },
      } as never,
    }).unmount;

    const watchButton = (prNumber: number) =>
      page.getByRole('button', { name: `Add PR #${prNumber} to the shepherd list` });
    await expect.element(watchButton(2)).toBeVisible();

    // PR 2 is ready for review and not watched, so its Watch button stands out.
    expect(watchButton(2).element().className).toContain('border-amber-200');
    // A draft PR in the stack is not ready for review.
    expect(watchButton(3).element().className).not.toContain('border-amber-200');

    // A PR that is not in a watched stack keeps the normal style.
    await page.getByText('Your other open PRs (1)').click();
    expect(watchButton(4).element().className).not.toContain('border-amber-200');
  });

  test('only draft PRs have a button to mark them ready for review', async () => {
    setPrs([
      makePr(1, { shepherded: true, draft: true }),
      makePr(2, { shepherded: true }),
      makePr(3, { draft: true }),
    ]);

    unmount = render(ShepherdPage, {
      props: {
        data: { projectId: '7', projects: [], currentUsername: 'me', prFixExecutorOptions: [] },
      } as never,
    }).unmount;

    const readyButton = (prNumber: number) =>
      page.getByRole('button', { name: `Mark PR #${prNumber} as ready for review` });
    await expect.element(readyButton(1)).toBeVisible();
    expect(readyButton(2).elements()).toHaveLength(0);

    // Draft PRs that are not watched have the button too.
    await page.getByText('Your other open PRs (1)').click();
    await expect.element(readyButton(3)).toBeVisible();
  });

  test('marking a draft PR ready calls the server and removes the button', async () => {
    setPrs([makePr(1, { shepherded: true, draft: true })]);
    mocks.markPrReadyForReview.mockImplementation(async () => {
      setPrs([makePr(1, { shepherded: true })]);
      emitPrUpdated();
      return { draft: false };
    });

    unmount = render(ShepherdPage, {
      props: {
        data: { projectId: '7', projects: [], currentUsername: 'me', prFixExecutorOptions: [] },
      } as never,
    }).unmount;

    const button = page.getByRole('button', { name: 'Mark PR #1 as ready for review' });
    await button.click();

    expect(mocks.markPrReadyForReview).toHaveBeenCalledWith({ projectId: 7, prNumber: 1 });
    await expect.element(button).not.toBeInTheDocument();
  });

  test('shows the error when a draft PR cannot be marked ready', async () => {
    setPrs([makePr(1, { shepherded: true, draft: true })]);
    mocks.markPrReadyForReview.mockRejectedValue(new Error('GitHub refused the change'));

    unmount = render(ShepherdPage, {
      props: {
        data: { projectId: '7', projects: [], currentUsername: 'me', prFixExecutorOptions: [] },
      } as never,
    }).unmount;

    const button = page.getByRole('button', { name: 'Mark PR #1 as ready for review' });
    await button.click();

    await expect.element(page.getByText('GitHub refused the change')).toBeVisible();
    await expect.element(button).toBeEnabled();
  });

  test('recently merged PRs show in a collapsed section grouped by day', async () => {
    const now = new Date();
    const at = (daysBack: number, hour: number): string =>
      new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysBack, hour).toISOString();
    const merged = (prNumber: number, mergedAt: string): ShepherdMergedPr => {
      const { projectId, status } = makePr(prNumber);
      return {
        projectId,
        status: {
          pr_number: status.pr_number,
          pr_url: status.pr_url,
          title: status.title,
          merged_at: mergedAt,
        },
      };
    };
    setPrs(
      [makePr(1, { shepherded: true })],
      [merged(50, at(0, 0)), merged(51, at(1, 10)), merged(52, at(1, 11))]
    );

    unmount = render(ShepherdPage, {
      props: {
        data: { projectId: '7', projects: [], currentUsername: 'me', prFixExecutorOptions: [] },
      } as never,
    }).unmount;

    const summary = page.getByText('Recently merged (3)');
    await expect.element(summary).toBeVisible();
    await expect.element(page.getByText('PR number 50')).not.toBeVisible();

    await summary.click();
    await expect.element(page.getByRole('heading', { name: 'Today' })).toBeVisible();
    await expect.element(page.getByRole('heading', { name: 'Yesterday' })).toBeVisible();
    await expect
      .element(page.getByRole('link', { name: '#50 PR number 50' }))
      .toHaveAttribute('href', '/projects/7/prs/50');
    await expect
      .element(page.getByRole('link', { name: 'View PR #51 in GitHub' }))
      .toHaveAttribute('href', 'https://github.com/example/repo/pull/51');

    const yesterdayRows = page
      .getByRole('heading', { name: 'Yesterday' })
      .element()
      .closest('section')
      ?.querySelectorAll('li');
    expect(
      Array.from(yesterdayRows ?? []).map((row) => row.textContent?.match(/#\d+/)?.[0])
    ).toEqual(['#52', '#51']);
  });

  test('the recently merged section is hidden when nothing merged recently', async () => {
    setPrs([makePr(1, { shepherded: true })]);

    unmount = render(ShepherdPage, {
      props: {
        data: { projectId: '7', projects: [], currentUsername: 'me', prFixExecutorOptions: [] },
      } as never,
    }).unmount;

    await expect.element(page.getByText('PR number 1')).toBeVisible();
    await expect.element(page.getByText(/Recently merged/)).not.toBeInTheDocument();
  });

  test('loads the PRs again when a session that records decisions ends', async () => {
    setPrs([makePr(1, { shepherded: true })]);
    unmount = render(ShepherdPage, {
      props: {
        data: { projectId: '7', projects: [], currentUsername: 'me', prFixExecutorOptions: [] },
      } as never,
    }).unmount;
    await expect.element(page.getByText('PR number 1')).toBeVisible();

    const version = shepherdPageTestState.version;
    const endSession = (command: string): void => {
      for (const listener of mocks.listeners) {
        listener('session:disconnect', { session: { sessionInfo: { command } } });
      }
    };
    endSession('agent');
    expect(shepherdPageTestState.version).toBe(version);
    endSession('pr-decide');
    expect(shepherdPageTestState.version).toBe(version + 1);
  });
});
