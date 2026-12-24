import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { SvelteMap } from 'svelte/reactivity';
import { launchStateMock, mockHost } from '#lib/test-utils/launch_state_mock.svelte.js';
import {
  cancelManagedLaunch,
  managedLaunchMock,
  mockLaunchView,
} from '#lib/test-utils/managed_launch_mock.svelte.js';
import type { EnrichedProjectPr } from '#lib/remote/project_prs.remote.js';
import type { PrReviewThreadDetail } from '$tim/db/pr_status.js';
import type { PrDiff } from '#lib/remote/pr_diff.remote.js';

const mocks = vi.hoisted(() => ({
  goto: vi.fn(),
  getPrDiff: vi.fn(),
  getProjectPrs: vi.fn(),
  getPrReviewThreads: vi.fn(),
  prepareDraftPr: vi.fn(),
  startPrDecide: vi.fn(),
  startChatOnHost: vi.fn(),
  openWindow: vi.fn(),
  stacks: { current: [] as unknown[] },
}));
vi.mock(
  '#lib/remote/launch_state.remote.js',
  () => import('#lib/test-utils/launch_state_mock.svelte.js')
);
vi.mock('#lib/remote/pr_decisions.remote.js', () => ({
  getPrFixItems: vi.fn(async () => null),
  getStackDecisions: vi.fn(() => ({ current: mocks.stacks.current, refresh: vi.fn() })),
  startPrDecide: mocks.startPrDecide,
}));
vi.mock(
  '#lib/remote/managed_launches.remote.js',
  () => import('#lib/test-utils/managed_launch_mock.svelte.js')
);
vi.mock('#lib/remote/chat_launch.remote.js', () => ({
  getChatLaunchOptions: vi.fn(),
  startChatOnHost: mocks.startChatOnHost,
  listHostDirectories: vi.fn(),
  getRecentDirectories: vi.fn(),
}));
vi.mock('#lib/stores/session_windows.svelte.js', () => ({
  useSessionWindows: () => ({ open: mocks.openWindow }),
}));

// SvelteKit's client runtime also imports `afterNavigate`.
vi.mock('$app/navigation', () => ({
  goto: mocks.goto,
  refreshAll: vi.fn(),
  afterNavigate: vi.fn(),
}));
vi.mock('$app/state', async () => {
  const { SvelteURL } = await import('svelte/reactivity');
  return { page: { url: new SvelteURL('http://localhost/projects/1/prs/1?tab=diff'), params: {} } };
});
const testSessions = new SvelteMap<string, unknown>();
vi.mock('#lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => ({
    sessions: testSessions,
    onEvent: () => () => {},
    hasActiveSessionForPr: () => ({ active: false }),
  }),
}));
vi.mock('#lib/remote/project_prs.remote.js', () => ({
  getProjectPrs: mocks.getProjectPrs,
  getPrReviewThreads: mocks.getPrReviewThreads,
  getPrContent: vi.fn(async () => ({ body: null, reviewGuideComment: null })),
}));
vi.mock('#lib/remote/pr_shepherd.remote.js', () => ({
  prepareDraftPr: mocks.prepareDraftPr,
}));
vi.mock('#lib/remote/pr_diff.remote.js', () => ({
  getPrDiff: mocks.getPrDiff,
  getPrDraftReviews: vi.fn(() => ({ current: [] })),
  openPrDraftReview: vi.fn(),
  setPrFileViewed: vi.fn(),
}));
vi.mock('#lib/remote/pr_reviews.remote.js', () => ({ getPrReviews: vi.fn(async () => []) }));
vi.mock('#lib/remote/pr_status.remote.js', () => ({ refreshSinglePrStatus: vi.fn() }));
vi.mock('#lib/remote/plan_actions.remote.js', () => ({ startChat: vi.fn(), startProof: vi.fn() }));
vi.mock('#lib/remote/proof_currency.remote.js', () => ({
  getProofStatus: vi.fn(() => ({ current: null })),
  getProofChanges: vi.fn(),
}));
vi.mock('#lib/remote/trunk_chat_actions.remote.js', () => ({ startTrunkChat: vi.fn() }));
vi.mock('#lib/remote/pr_review_submission.remote.js', () => ({
  createReviewIssue: vi.fn(),
  getSubmissionPartition: vi.fn(),
  submitReviewToGitHub: vi.fn(),
  updateReviewIssueFields: vi.fn(),
}));
vi.mock('#lib/remote/review_issue_actions.remote.js', () => ({ deleteReviewIssue: vi.fn() }));
// A component that shows nothing.
vi.mock('#lib/components/PrReviewActionsMenu.svelte', () => ({ default: () => {} }));
vi.mock('#lib/remote/review_thread_actions.remote.js', () => ({
  convertThreadToTask: vi.fn(),
  replyToThread: vi.fn(),
  resolveThread: vi.fn(),
  startFixPrThreads: vi.fn(),
  startPrAutoreview: vi.fn(),
  startPrChat: vi.fn(),
  startPrCiFix: vi.fn(),
  startPrRebase: vi.fn(),
  startPrReviewGuide: vi.fn(),
  startPrShell: vi.fn(),
}));

import { page as appPage } from '$app/state';
import TooltipProviderHarness from '#lib/test-utils/TooltipProviderHarness.svelte';
import PrPage from '../../routes/projects/[projectId]/prs/[prNumber]/+page.svelte';

function makePr(prNumber: number): EnrichedProjectPr {
  return {
    projectId: 1,
    currentUserReviewRequestLabel: null,
    currentUserReviewRequestedAt: null,
    currentUserReviewRequestStacked: false,
    requiredCheckNames: [],
    status: {
      id: prNumber,
      pr_url: `https://github.com/example/repo/pull/${prNumber}`,
      owner: 'example',
      repo: 'repo',
      pr_number: prNumber,
      author: 'alice',
      title: `PR ${prNumber}`,
      state: 'open',
      draft: 0,
      mergeable: null,
      head_sha: String(prNumber).repeat(40),
      base_branch: 'main',
      head_branch: `branch-${prNumber}`,
      requested_reviewers: null,
      review_decision: null,
      check_rollup_state: null,
      merged_at: null,
      additions: null,
      deletions: null,
      changed_files: null,
      pr_updated_at: null,
      last_fetched_at: '',
      created_at: '',
      updated_at: '',
    },
    linkedPlans: [],
    checks: [],
    reviews: [],
    reviewRequests: [],
    labels: [],
  } as EnrichedProjectPr;
}

const diff: PrDiff = {
  headSha: '1'.repeat(40),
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

// The harness has a prop with the name `props`. `rerender` takes that name as its old call format,
// so give it the harness props inside one more `props`.
function pageProps(prNumber: string | undefined): Record<string, unknown> {
  return {
    props: { component: PrPage, props: { params: { projectId: '1', prNumber }, data: {} } },
  };
}

const thread = {
  thread: {
    id: 1,
    pr_status_id: 1,
    thread_id: 'T1',
    path: 'src/a.ts',
    line: 1,
    original_line: 1,
    original_start_line: null,
    start_line: null,
    diff_side: 'RIGHT',
    start_diff_side: null,
    is_resolved: 0,
    is_outdated: 0,
    subject_type: 'LINE',
  },
  comments: [
    {
      id: 1,
      review_thread_id: 1,
      comment_id: 'C1',
      database_id: 1,
      author: 'bob',
      body: 'A comment',
      diff_hunk: null,
      state: null,
      created_at: null,
      reply_to_comment_id: null,
    },
  ],
} satisfies PrReviewThreadDetail;

const shownFiles = (): number => document.querySelectorAll('section[data-file-path]').length;
const shownThreads = (): number => document.querySelectorAll('[data-review-thread]').length;

describe('PR Diff tab navigation', () => {
  afterEach(async () => {
    localStorage.removeItem('tim.reviewGuide.diffStyle');
    await page.viewport(414, 896);
  });
  beforeEach(() => {
    appPage.url.search = '?tab=diff';
    mocks.getProjectPrs.mockImplementation(async () => ({
      authored: [makePr(1), makePr(2)],
      reviewing: [],
      recentlyMerged: { authored: [], reviewing: [] },
      username: 'bob',
      tokenConfigured: true,
    }));
    mocks.getPrReviewThreads.mockImplementation(async () => {
      // Like a request to the server. Without a wait the old view goes away too soon to fail.
      await new Promise((resolve) => setTimeout(resolve, 50));
      return [structuredClone(thread)];
    });
    // Only the first PR has its diff.
    mocks.getPrDiff.mockImplementation(({ headSha }: { headSha: string }) => ({
      current: headSha === diff.headSha ? diff : undefined,
    }));
  });

  // A route change clears the route params before it removes the page.
  test('removes the diff when the PR goes away', async () => {
    const view = render(TooltipProviderHarness, pageProps('1'));
    await expect.poll(shownThreads, { timeout: 10_000 }).toBe(1);
    // A route change sets the URL and the params in one update.
    appPage.url.search = '';
    await view.rerender(pageProps(undefined));
    await expect.poll(shownFiles).toBe(0);
  });

  test('removes the diff when the next PR has no diff yet', async () => {
    const view = render(TooltipProviderHarness, pageProps('1'));
    await expect.poll(shownThreads, { timeout: 10_000 }).toBe(1);
    appPage.url.search = '';
    await view.rerender(pageProps('2'));
    await expect.element(page.getByRole('heading', { name: 'PR 2' })).toBeInTheDocument();
    expect(shownFiles()).toBe(0);
  });

  test('prepares a draft from its PR page', async () => {
    const pr = makePr(1);
    pr.status.draft = 1;
    pr.canRequestDraftPreparation = true;
    mocks.getProjectPrs.mockResolvedValueOnce({
      authored: [pr],
      reviewing: [],
      recentlyMerged: { authored: [], reviewing: [] },
      username: 'alice',
      tokenConfigured: true,
    });
    mocks.prepareDraftPr.mockResolvedValueOnce(undefined);
    appPage.url.search = '';
    render(TooltipProviderHarness, pageProps('1'));

    await page.getByRole('button', { name: 'Prepare Draft' }).click();
    expect(mocks.prepareDraftPr).toHaveBeenCalledWith({ projectId: 1, prNumber: 1 });
  });

  test('Alt+D changes between the overview and the diff', async () => {
    mocks.goto.mockImplementation((href: string) => {
      appPage.url.search = href;
    });
    render(TooltipProviderHarness, pageProps('1'));
    await expect.poll(shownThreads, { timeout: 10_000 }).toBe(1);
    const diffTab = page.getByRole('link', { name: 'Diff', exact: true });
    await userEvent.keyboard('{Alt>}d{/Alt}');
    await expect.element(diffTab).not.toHaveAttribute('aria-current');
    await userEvent.keyboard('{Alt>}d{/Alt}');
    await expect.element(diffTab).toHaveAttribute('aria-current', 'page');
  });

  test('gives the diff space on a narrow screen and lets the user open the PR header', async () => {
    await page.viewport(390, 650);
    localStorage.setItem('tim.reviewGuide.diffStyle', 'split');
    render(TooltipProviderHarness, pageProps('1'));
    await expect.poll(shownFiles, { timeout: 10_000 }).toBe(1);
    const header = page.getByRole('button', { name: '#1 PR 1' });
    await expect.element(header).toHaveAttribute('aria-expanded', 'false');
    await expect
      .element(page.getByRole('button', { name: 'Stacked' }))
      .toHaveAttribute('aria-pressed', 'true');
    await header.click();
    await expect.element(header).toHaveAttribute('aria-expanded', 'true');
    await expect.element(page.getByRole('link', { name: 'View PR #1 in GitHub' })).toBeVisible();
  });
});

describe('PR page with a managed machine', () => {
  const hostSelect = page.getByRole('combobox', { name: 'Host' }).first();

  beforeEach(() => {
    vi.clearAllMocks();
    testSessions.clear();
    managedLaunchMock.reset();
    appPage.url.search = '';
    mocks.getProjectPrs.mockImplementation(async () => ({
      authored: [makePr(1)],
      reviewing: [],
      recentlyMerged: { authored: [], reviewing: [] },
      username: 'bob',
      tokenConfigured: true,
    }));
    mocks.getPrReviewThreads.mockImplementation(async () => []);
    mocks.getPrDiff.mockImplementation(() => ({ current: undefined }));
    launchStateMock.options = {
      hosts: [mockHost('server', { name: 'Server', kind: 'server' })],
      policy: { mode: 'any' },
      providers: [
        {
          provider: 'sprites',
          label: 'Sprites 2',
          projectAvailable: true,
          limits: { idleMinutes: 5, sleepRetentionHours: 24, maxActiveMachines: 3 },
        },
      ],
      preselected: { kind: 'host', hostId: 'server' },
      project: null,
    };
    mocks.stacks.current = [];
  });
  afterEach(() => {
    launchStateMock.reset();
    mocks.stacks.current = [];
  });

  test('Decide sends nothing with a provider and shows the reason', async () => {
    const prUrl = makePr(1).status.pr_url;
    mocks.stacks.current = [
      {
        projectId: 1,
        stackPrUrls: [prUrl],
        prs: [
          {
            prUrl,
            prNumber: 1,
            title: 'PR 1',
            branch: 'branch-1',
            decisions: [],
            scopeCount: 1,
            scopePrNumbers: [1],
            stacked: false,
          },
        ],
      },
    ];
    render(TooltipProviderHarness, pageProps('1'));
    await hostSelect.selectOptions('provider:sprites');
    await page.getByRole('button', { name: /^Decide/ }).click();
    const dialog = page.getByRole('dialog', { name: 'Decide review items' });
    await expect
      .element(dialog.getByText('Managed machines cannot run this action. Choose a host for it.'))
      .toBeVisible();
    await expect.element(dialog.getByRole('button', { name: 'Start session' })).toBeDisabled();
    await userEvent.keyboard('{Control>}{Enter}{/Control}');
    expect(mocks.startPrDecide).not.toHaveBeenCalled();
  });

  test('starts a queued PR chat, cancels it, and opens the window of a started one', async () => {
    mocks.startChatOnHost.mockResolvedValue({ status: 'queued', chatId: 'chat-1', hostId: null });
    managedLaunchMock.views.set(
      'chat-1',
      mockLaunchView({ requestId: 'chat-1', kind: 'chat', action: null, prNumber: 1 })
    );
    render(TooltipProviderHarness, pageProps('1'));
    await hostSelect.selectOptions('provider:sprites');
    await page.getByRole('button', { name: /^Chat/ }).click();
    await page
      .getByRole('button', { name: /Claude Code/ })
      .first()
      .click();
    expect(mocks.startChatOnHost).toHaveBeenCalledWith(
      expect.objectContaining({ hostId: null, provider: 'sprites', projectId: 1, prNumber: 1 })
    );

    await expect.element(page.getByText(/Position 1 in the queue/)).toBeVisible();
    await page.getByRole('button', { name: 'Cancel launch' }).click();
    expect(cancelManagedLaunch).toHaveBeenCalledWith({ requestId: 'chat-1' });
    expect(mocks.openWindow).not.toHaveBeenCalled();

    testSessions.set('c1', {
      connectionId: 'c1',
      status: 'active',
      sessionInfo: { command: 'chat', projectChatId: 'chat-1' },
    });
    await expect.poll(() => mocks.openWindow.mock.calls).toEqual([['c1']]);
  });
});
