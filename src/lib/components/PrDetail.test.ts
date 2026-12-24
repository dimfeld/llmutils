import { renderWithTooltipProvider } from '#lib/test-utils/render_with_tooltip_provider.js';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import type { EnrichedProjectPr } from '#lib/remote/project_prs.remote.js';
import { getPrContent } from '#lib/remote/project_prs.remote.js';
import { getPrDiff } from '#lib/remote/pr_diff.remote.js';
import { getPrReviews } from '#lib/remote/pr_reviews.remote.js';
import type { PrReviewThreadDetail } from '$tim/db/pr_status.js';
import PrDetail from './PrDetail.svelte';

const mockStartFixPrThreads = vi.fn();
const mockStartPrAutoreview = vi.fn();
const mockStartPrShell = vi.fn();
const mockStartPrCiFix = vi.fn();
const sessionManager = {
  sessions: new Map<
    string,
    { status: string; sessionInfo: { planUuid?: string; command?: string } }
  >(),
  hasActiveSessionForPr: vi.fn(
    (_url: string, _command?: string | string[]) =>
      ({ active: false }) as { active: boolean; connectionId?: string }
  ),
};

vi.mock(
  '#lib/remote/launch_state.remote.js',
  () => import('#lib/test-utils/launch_state_mock.svelte.js')
);
vi.mock('#lib/remote/project_prs.remote.js', async () => {
  const actual = await vi.importActual<typeof import('#lib/remote/project_prs.remote.js')>(
    '#lib/remote/project_prs.remote.js'
  );
  return {
    ...actual,
    getPrContent: vi.fn(async () => ({ body: null, reviewGuideComment: null })),
  };
});

vi.mock('#lib/remote/pr_diff.remote.js', () => ({
  getPrDiff: vi.fn(() => ({ current: undefined, error: undefined, loading: true })),
  setPrFileViewed: vi.fn(),
  openPrDraftReview: vi.fn(),
  getPrDraftReviews: vi.fn(() => ({ current: [], error: undefined, loading: false })),
}));

vi.mock('#lib/remote/pr_reviews.remote.js', async () => {
  const actual = await vi.importActual<typeof import('#lib/remote/pr_reviews.remote.js')>(
    '#lib/remote/pr_reviews.remote.js'
  );
  return {
    ...actual,
    getPrReviews: vi.fn(async () => []),
  };
});

vi.mock('#lib/remote/pr_decisions.remote.js', () => ({
  getPrFixItems: vi.fn(async () => null),
  getStackDecisions: vi.fn(() => ({ current: [], refresh: vi.fn() })),
  startPrDecide: vi.fn(),
}));

vi.mock('#lib/remote/review_thread_actions.remote.js', async () => {
  const actual = await vi.importActual<
    typeof import('#lib/remote/review_thread_actions.remote.js')
  >('#lib/remote/review_thread_actions.remote.js');
  return {
    ...actual,
    startPrAutoreview: (...args: unknown[]) => mockStartPrAutoreview(...args),
    startFixPrThreads: (...args: unknown[]) => mockStartFixPrThreads(...args),
    startPrCiFix: (...args: unknown[]) => mockStartPrCiFix(...args),
    startPrShell: (...args: unknown[]) => mockStartPrShell(...args),
  };
});

vi.mock('#lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => sessionManager,
}));

function createPr(): EnrichedProjectPr {
  return {
    projectId: 123,
    currentUserReviewRequestLabel: 'Review Requested',
    currentUserReviewRequestedAt: '2026-03-18T10:00:00.000Z',
    currentUserReviewRequestStacked: false,
    requiredCheckNames: [],
    status: {
      id: 1,
      pr_url: 'https://github.com/example/repo/pull/42',
      owner: 'example',
      repo: 'repo',
      pr_number: 42,
      author: 'alice',
      title: 'Add feature X',
      state: 'open',
      draft: 0,
      mergeable: 'MERGEABLE',
      head_sha: 'abc123',
      base_branch: 'main',
      head_branch: 'feature-x',
      requested_reviewers: '["dimfeld"]',
      review_decision: 'REVIEW_REQUIRED',
      check_rollup_state: 'success',
      merged_at: null,
      additions: null,
      deletions: null,
      changed_files: null,
      pr_updated_at: null,
      last_fetched_at: '2026-03-18T10:00:00.000Z',
      created_at: '2026-03-18T10:00:00.000Z',
      updated_at: '2026-03-18T10:00:00.000Z',
    },
    linkedPlans: [],
    checks: [],
    reviews: [],
    reviewRequests: [],
    labels: [],
  };
}

function createReviewThread(overrides: Partial<PrReviewThreadDetail> = {}): PrReviewThreadDetail {
  return {
    thread: {
      id: 1,
      pr_status_id: 1,
      thread_id: 'thread-1',
      path: 'src/example.ts',
      line: 42,
      original_line: 42,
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
        thread_id: 1,
        comment_id: 'comment-1',
        database_id: 1001,
        author: 'reviewer',
        body: 'Please fix this',
        diff_hunk: null,
        created_at: '2026-03-18T10:00:00.000Z',
        updated_at: '2026-03-18T10:00:00.000Z',
      },
    ],
    ...overrides,
  };
}

describe('PrDetail', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionManager.sessions.clear();
    sessionManager.hasActiveSessionForPr.mockReset();
    sessionManager.hasActiveSessionForPr.mockImplementation(
      (_url: string, _command?: string | string[]) => ({ active: false })
    );
  });

  test('renders the current user review-request label in the badge bar', async () => {
    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr: createPr(),
        projectId: '123',
      },
    });

    expect(body).toContain('Review Requested');
    expect(body).not.toContain('Review Required');
    expect(body).not.toContain('Open PR stack');
  });

  test('loads the diff only when its tab is open, and links threads to it', async () => {
    const pr = { ...createPr(), reviewThreads: [createReviewThread()] };
    pr.status.head_sha = 'a'.repeat(40);

    const overview = await renderWithTooltipProvider(PrDetail, { props: { pr, projectId: '123' } });
    expect(overview.body).toContain('href="?tab=diff"');
    expect(overview.body).toContain('href="?tab=diff&amp;thread=thread-1"');
    expect(getPrDiff).not.toHaveBeenCalled();

    const diff = await renderWithTooltipProvider(PrDetail, {
      props: { pr, projectId: '123', tab: 'diff' },
    });
    expect(diff.body).toContain('Loading diff...');
    expect(getPrDiff).toHaveBeenCalledWith({ prUrl: pr.status.pr_url, headSha: 'a'.repeat(40) });
  });

  test('does not render a Graphite link for the current PR', async () => {
    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr: createPr(),
        projectId: '123',
      },
    });

    expect(body).not.toContain('View in Graphite');
    expect(body).not.toContain('href="https://app.graphite.com/github/pr/example/repo/42"');
  });

  test('renders the PR description and the review guide comment', async () => {
    vi.mocked(getPrContent).mockResolvedValueOnce({
      body: 'This PR adds **feature X**.',
      reviewGuideComment: {
        body: '## Review Guide\n\nThe guide text.',
        url: 'https://github.com/example/repo/pull/42#issuecomment-7',
        updatedAt: '2026-03-18T10:00:00.000Z',
      },
    });

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr: createPr(),
        projectId: '123',
      },
    });

    expect(body).toMatch(/<summary[^>]*>\s*Description\s*<\/summary>/);
    expect(body).toContain('<strong>feature X</strong>');
    expect(body).toContain('Review Guide Comment');
    expect(body).toContain('The guide text.');
    expect(body).toContain('href="https://github.com/example/repo/pull/42#issuecomment-7"');
    expect(getPrContent).toHaveBeenCalledWith({
      prUrl: 'https://github.com/example/repo/pull/42',
    });
  });

  test('omits the description and guide comment sections when there is no content', async () => {
    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr: createPr(),
        projectId: '123',
      },
    });

    expect(body).not.toContain('Review Guide Comment');
    expect(body).not.toMatch(/<summary[^>]*>\s*Description\s*<\/summary>/);
  });

  test('renders the Linear review link without a Linear issue tracker', async () => {
    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr: createPr(),
        projectId: '123',
      },
    });

    expect(body).toContain('View in Linear');
    expect(body).toContain('href="linear://review/example/repo/pull/42"');
  });

  test('shows one review menu in place of the separate review and Watch buttons', async () => {
    const ownPr = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr: createPr(),
        projectId: '123',
        username: 'alice',
        tokenConfigured: true,
      },
    });

    expect(ownPr.body).toContain('Mark the PR ready, request reviewers, or request a tim review');
    expect(ownPr.body).not.toContain('Convert to draft');
    expect(ownPr.body).not.toContain('Request tim review');
    expect(ownPr.body).not.toContain('Watch this PR on the shepherd page');

    const noToken = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr: createPr(),
        projectId: '123',
        username: 'alice',
        tokenConfigured: false,
      },
    });

    expect(noToken.body).not.toContain(
      'Mark the PR ready, request reviewers, or request a tim review'
    );
  });

  test('shows Fix Unresolved for the authenticated author when unresolved threads exist', async () => {
    const pr = createPr();
    pr.linkedPlans = [{ planUuid: 'plan-42', planId: 42, title: 'Fix review comments' }];
    pr.reviewThreads = [createReviewThread()];

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
        username: 'alice',
      },
    });

    expect(body).toContain('Fix Unresolved');
    expect(body).toContain('aria-label="Fix all unresolved review threads"');
  });

  test('shows Address Requested Changes when changes are requested and no thread is unresolved', async () => {
    const pr = createPr();
    pr.status.review_decision = 'CHANGES_REQUESTED';
    pr.reviewThreads = [];

    const own = await renderWithTooltipProvider(PrDetail, {
      props: { pr, projectId: '123', username: 'alice' },
    });
    expect(own.body).toContain('Address Requested Changes');
    expect(own.body).toContain('aria-label="Start a session to address the requested changes"');

    const other = await renderWithTooltipProvider(PrDetail, {
      props: { pr, projectId: '123', username: 'bob' },
    });
    expect(other.body).not.toContain('Address Requested Changes');
  });

  test('shows only Fix Unresolved when changes are requested and threads are unresolved', async () => {
    const pr = createPr();
    pr.status.review_decision = 'CHANGES_REQUESTED';
    pr.reviewThreads = [createReviewThread()];

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: { pr, projectId: '123', username: 'alice' },
    });
    expect(body).toContain('Fix Unresolved');
    expect(body).not.toContain('Address Requested Changes');
  });

  test('hides Fix Unresolved when unresolved threads are on another author PR', async () => {
    const pr = createPr();
    pr.linkedPlans = [{ planUuid: 'plan-42', planId: 42, title: 'Fix review comments' }];
    pr.reviewThreads = [createReviewThread()];

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
        username: 'bob',
      },
    });

    expect(body).not.toContain('Fix Unresolved');
    expect(body).toContain('(1 unresolved)');
  });

  test('shows Fix Unresolved for an own PR with unresolved threads even when no plan is linked', async () => {
    const pr = createPr();
    pr.linkedPlans = [];
    pr.reviewThreads = [createReviewThread()];

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
        username: 'alice',
      },
    });

    expect(body).toContain('Fix Unresolved');
    expect(body).toContain('(1 unresolved)');
  });

  test('shows Session Active on the fix button when hasActiveSessionForPr returns active', async () => {
    sessionManager.hasActiveSessionForPr.mockReturnValueOnce({ active: true });
    const pr = createPr();
    pr.linkedPlans = [];
    pr.reviewThreads = [createReviewThread()];

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
        username: 'alice',
      },
    });

    expect(body).toContain('Session Active');
    expect(body).toMatch(
      /<button[^>]*\sdisabled=""[^>]*aria-label="Fix all unresolved review threads"/
    );
  });

  test('links Session Active on the fix button to the active session', async () => {
    sessionManager.hasActiveSessionForPr.mockReturnValue({ active: true, connectionId: 'conn-pr' });
    const pr = createPr();
    pr.linkedPlans = [];
    pr.reviewThreads = [createReviewThread()];

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
        username: 'alice',
      },
    });

    expect(body).toMatch(/<a href="\/projects\/123\/sessions\/conn-pr"[^>]*>.*Session Active/s);
    expect(body).not.toContain('aria-label="Fix all unresolved review threads"');
  });

  test('shows Fix Conflicts button for an open PR with merge conflicts', async () => {
    const pr = createPr();
    pr.status.mergeable = 'CONFLICTING';

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: { pr, projectId: '123', username: 'alice' },
    });

    expect(body).toContain('aria-label="Fix merge conflicts"');
    expect(body).toContain('Fix Conflicts');
  });

  test('hides Fix Conflicts button when the PR has no conflicts', async () => {
    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: { pr: createPr(), projectId: '123', username: 'alice' },
    });

    expect(body).not.toContain('aria-label="Fix merge conflicts"');
  });

  test('hides Fix Conflicts button when a conflicting PR is closed', async () => {
    const pr = createPr();
    pr.status.mergeable = 'CONFLICTING';
    pr.status.state = 'closed';

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: { pr, projectId: '123', username: 'alice' },
    });

    expect(body).not.toContain('aria-label="Fix merge conflicts"');
  });

  test('links Session Active on the Fix Conflicts button to the pr-rebase session', async () => {
    sessionManager.hasActiveSessionForPr.mockImplementation(
      (_url: string, command?: string | string[]) =>
        command === 'pr-rebase' ? { active: true, connectionId: 'conn-rebase' } : { active: false }
    );
    const pr = createPr();
    pr.status.mergeable = 'CONFLICTING';

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: { pr, projectId: '123', username: 'alice' },
    });

    expect(body).toMatch(/<a href="\/projects\/123\/sessions\/conn-rebase"[^>]*>.*Session Active/s);
    expect(body).not.toContain('aria-label="Fix merge conflicts"');
  });

  test('links Session Active on the Fix CI button to the ci-fix session', async () => {
    sessionManager.hasActiveSessionForPr.mockImplementation(
      (_url: string, command?: string | string[]) =>
        command === 'ci-fix' ? { active: true, connectionId: 'conn-ci' } : { active: false }
    );
    const pr = createPr();
    pr.status.check_rollup_state = 'failure';
    pr.checks = [
      {
        id: 1,
        pr_status_id: 1,
        name: 'CI / build',
        source: 'check_run',
        status: 'completed',
        conclusion: 'failure',
        details_url: 'https://github.com/example/repo/actions/runs/1',
        started_at: '2026-03-18T10:00:00.000Z',
        completed_at: '2026-03-18T10:01:00.000Z',
      },
    ];

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
        username: 'alice',
      },
    });

    expect(body).toMatch(/<a href="\/projects\/123\/sessions\/conn-ci"[^>]*>.*Session Active/s);
    expect(body).not.toContain('aria-label="Fix failing CI checks"');
  });

  test('does not show Convert to Follow-up in the review thread list when no plan is linked', async () => {
    const pr = createPr();
    pr.linkedPlans = [];
    pr.reviewThreads = [createReviewThread()];

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
        username: 'alice',
      },
    });

    expect(body).toContain('Fix Unresolved');
    expect(body).not.toContain('Convert to Follow-up');
  });

  test('shows Convert to Follow-up in review thread list when a plan is linked', async () => {
    const pr = createPr();
    pr.linkedPlans = [{ planUuid: 'plan-42', planId: 42, title: 'Fix comments' }];
    pr.reviewThreads = [createReviewThread()];

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
        username: 'alice',
      },
    });

    expect(body).toContain('Fix Unresolved');
    expect(body).toContain('Convert to Follow-up');
  });

  test('renders full diff stats when additions, deletions, and changed_files are available', async () => {
    const pr = createPr();
    pr.status.additions = 42;
    pr.status.deletions = 17;
    pr.status.changed_files = 3;

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
      },
    });

    expect(body).toContain('3 files changed');
    expect(body).toContain('+42');
    expect(body).toContain('-17');
  });

  test('does not render diff stats when changed_files is null', async () => {
    const pr = createPr();
    pr.status.additions = 42;
    pr.status.deletions = 17;
    pr.status.changed_files = null;

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
      },
    });

    expect(body).not.toContain('files changed');
    expect(body).not.toContain('text-green-600');
    expect(body).not.toContain('text-red-600');
  });

  test('does not render diff stats when additions and deletions are null', async () => {
    const pr = createPr();
    // additions, deletions, changed_files are already null in createPr()

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
      },
    });

    expect(body).not.toContain('files changed');
    expect(body).not.toContain('text-green-600');
    expect(body).not.toContain('text-red-600');
  });

  test('renders Draft and Open badges for applicable PR stack entries', async () => {
    const pr = createPr();
    pr.currentUserReviewRequestLabel = null;
    pr.status.base_branch = 'feature-draft';

    const draftPr = createPr();
    draftPr.currentUserReviewRequestLabel = null;
    draftPr.status.pr_number = 41;
    draftPr.status.title = 'Draft PR';
    draftPr.status.head_branch = 'feature-draft';
    draftPr.status.draft = 1;

    const openPr = createPr();
    openPr.currentUserReviewRequestLabel = null;
    openPr.status.pr_number = 43;
    openPr.status.title = 'Open PR';
    openPr.status.base_branch = 'feature-x';
    openPr.status.head_branch = 'feature-open';

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
        allPrs: [draftPr, openPr],
      },
    });

    expect(body).toContain('Draft');
    expect(body).toContain('Open PR stack');
    expect(body).toContain('2/3');
    expect(body).toContain('bg-gray-100');
    expect(body).toContain('Open');
    expect(body).toContain('bg-yellow-100');
  });

  test('renders the No reviewer badge for PR stack entries that need a reviewer', async () => {
    const pr = createPr();
    pr.currentUserReviewRequestLabel = null;

    const childPr = createPr();
    childPr.currentUserReviewRequestLabel = null;
    childPr.currentUserNeedsReviewRequest = true;
    childPr.status.pr_number = 43;
    childPr.status.title = 'Needs reviewer PR';
    childPr.status.base_branch = 'feature-x';
    childPr.status.head_branch = 'feature-needs-reviewer';

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
        allPrs: [childPr],
      },
    });

    expect(body).toContain('Needs reviewer PR');
    expect(body).toContain('No reviewer');
  });

  test('keeps the Approved badge for approved PR stack entries', async () => {
    const pr = createPr();
    pr.currentUserReviewRequestLabel = null;
    pr.status.base_branch = 'feature-approved';

    const approvedPr = createPr();
    approvedPr.currentUserReviewRequestLabel = null;
    approvedPr.status.pr_number = 41;
    approvedPr.status.title = 'Approved PR';
    approvedPr.status.head_branch = 'feature-approved';
    approvedPr.status.review_decision = 'APPROVED';
    approvedPr.reviews = [
      {
        id: 30,
        pr_status_id: 2,
        author: 'bob',
        state: 'APPROVED',
        body: null,
        submitted_at: '2026-03-18T11:00:00.000Z',
      },
    ];

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
        allPrs: [approvedPr],
      },
    });

    expect(body).toMatch(/bg-green-100[^>]*>\s*Approved\s*</);
  });

  test('shows unresolved review thread counts on PR stack entries', async () => {
    const pr = createPr();
    pr.status.base_branch = 'feature-parent';

    const parentPr = createPr();
    parentPr.status.pr_number = 41;
    parentPr.status.title = 'Parent PR';
    parentPr.status.head_branch = 'feature-parent';
    parentPr.reviewThreads = [
      createReviewThread(),
      createReviewThread({ thread: { ...createReviewThread().thread, id: 2, thread_id: 't2' } }),
      createReviewThread({
        thread: { ...createReviewThread().thread, id: 3, thread_id: 't3', is_resolved: 1 },
      }),
    ];

    const childPr = createPr();
    childPr.status.pr_number = 43;
    childPr.status.title = 'Child PR';
    childPr.status.base_branch = 'feature-x';
    childPr.status.head_branch = 'feature-child';
    childPr.reviewThreads = [
      createReviewThread({ thread: { ...createReviewThread().thread, is_resolved: 1 } }),
    ];

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
        allPrs: [parentPr, pr, childPr],
      },
    });

    expect(body).toContain('2 unresolved review threads');
    expect(body).toContain('>2 unresolved<');
    expect(body).not.toContain('>1 unresolved<');
    expect(body).not.toContain('>0 unresolved<');
  });

  test('does not show Approved for stack entries approved only by bots', async () => {
    const pr = createPr();
    pr.currentUserReviewRequestLabel = null;
    pr.status.base_branch = 'feature-approved';

    const approvedPr = createPr();
    approvedPr.currentUserReviewRequestLabel = null;
    approvedPr.status.pr_number = 41;
    approvedPr.status.title = 'Bot reviewed PR';
    approvedPr.status.head_branch = 'feature-approved';
    approvedPr.status.review_decision = 'APPROVED';
    approvedPr.reviews = [
      {
        id: 31,
        pr_status_id: 2,
        author: 'df-reviewflow[bot]',
        state: 'APPROVED',
        body: null,
        submitted_at: '2026-03-18T11:00:00.000Z',
      },
    ];

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
        allPrs: [approvedPr],
      },
    });

    expect(body).not.toMatch(/>\s*Approved\s*</);
  });

  test('does not show Approved for stack entries when GitHub does not report approval', async () => {
    const pr = createPr();
    pr.currentUserReviewRequestLabel = null;
    pr.status.base_branch = 'feature-approved';

    const approvedPr = createPr();
    approvedPr.status.pr_number = 41;
    approvedPr.status.title = 'Human reviewed PR';
    approvedPr.status.head_branch = 'feature-approved';
    approvedPr.status.review_decision = null;
    approvedPr.currentUserReviewRequestLabel = 'Review Requested';
    approvedPr.reviews = [
      {
        id: 31,
        pr_status_id: 2,
        author: 'bob',
        state: 'APPROVED',
        body: null,
        submitted_at: '2026-03-18T11:00:00.000Z',
      },
    ];

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
        allPrs: [approvedPr],
      },
    });

    expect(body).not.toMatch(/>\s*Approved\s*</);
    expect(body).toContain('Review Requested');
  });

  test('does not show Approved for stack entries with only non-approving reviews', async () => {
    const pr = createPr();
    pr.currentUserReviewRequestLabel = null;
    pr.status.base_branch = 'feature-commented';

    const commentedPr = createPr();
    commentedPr.currentUserReviewRequestLabel = null;
    commentedPr.status.pr_number = 41;
    commentedPr.status.title = 'Commented PR';
    commentedPr.status.head_branch = 'feature-commented';
    commentedPr.status.review_decision = null;
    commentedPr.reviews = [
      {
        id: 32,
        pr_status_id: 2,
        author: 'bob',
        state: 'COMMENTED',
        body: null,
        submitted_at: '2026-03-18T11:00:00.000Z',
      },
    ];

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
        allPrs: [commentedPr],
      },
    });

    expect(body).not.toContain('Approved');
    expect(body).toContain('Open');
  });

  test('renders requested reviewers who have not reviewed yet', async () => {
    const pr = createPr();
    pr.status.requested_reviewers = '["dimfeld","bob"]';
    pr.reviews = [
      {
        id: 11,
        pr_status_id: 1,
        author: 'bob',
        state: 'APPROVED',
        body: null,
        submitted_at: '2026-03-18T11:00:00.000Z',
      },
    ];

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
      },
    });

    expect(body).toContain('1 review');
    expect(body).toContain('1 requested');
    expect(body).toContain('Requested');
    expect(body).toContain('dimfeld');
    expect(body).not.toContain('@dimfeld');
    expect(body).not.toContain('@bob');
  });

  test('renders active requested reviewers from review request history', async () => {
    const pr = createPr();
    pr.status.requested_reviewers = null;
    pr.reviewRequests = [
      {
        id: 21,
        pr_status_id: 1,
        reviewer: 'carol',
        requested_at: '2026-03-18T10:00:00.000Z',
        removed_at: null,
        notified_at: null,
        last_event_at: '2026-03-18T10:00:00.000Z',
        request_version: 1,
      },
      {
        id: 22,
        pr_status_id: 1,
        reviewer: 'dave',
        requested_at: '2026-03-18T10:00:00.000Z',
        removed_at: '2026-03-18T11:00:00.000Z',
        notified_at: null,
        last_event_at: '2026-03-18T11:00:00.000Z',
        request_version: 1,
      },
    ];

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
      },
    });

    expect(body).toContain('0 reviews');
    expect(body).toContain('1 requested');
    expect(body).toContain('carol');
    expect(body).not.toContain('@dave');
  });

  test('sorts linked plans by plan number', async () => {
    const pr = createPr();
    pr.linkedPlans = [
      { planUuid: 'plan-30', planId: 30, title: 'Plan thirty' },
      { planUuid: 'plan-10', planId: 10, title: 'Plan ten' },
      { planUuid: 'plan-20', planId: 20, title: 'Plan twenty' },
    ];

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
      },
    });

    const plan10 = body.indexOf('href="/projects/123/plans/plan-10"');
    const plan20 = body.indexOf('href="/projects/123/plans/plan-20"');
    const plan30 = body.indexOf('href="/projects/123/plans/plan-30"');

    expect(plan10).toBeGreaterThanOrEqual(0);
    expect(plan20).toBeGreaterThanOrEqual(0);
    expect(plan30).toBeGreaterThanOrEqual(0);
    expect(plan10).toBeLessThan(plan20);
    expect(plan20).toBeLessThan(plan30);
  });

  test('loads and links plan-only review guides for linked plans', async () => {
    vi.mocked(getPrReviews).mockResolvedValueOnce([
      {
        id: 501,
        project_id: 123,
        pr_status_id: null,
        pr_url: null,
        branch: null,
        base_branch: 'main',
        reviewed_sha: 'abc123',
        review_guide: '# Plan guide',
        status: 'complete',
        error_message: null,
        created_at: '2026-03-18T10:00:00.000Z',
        updated_at: '2026-03-18T10:00:00.000Z',
        plan_uuid: 'plan-10',
        issue_count: 2,
        unresolved_count: 1,
      },
    ]);
    const pr = createPr();
    pr.linkedPlans = [{ planUuid: 'plan-10', planId: 10, title: 'Plan ten' }];

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
      },
    });

    expect(getPrReviews).toHaveBeenLastCalledWith({
      prUrl: 'https://github.com/example/repo/pull/42',
      linkedPlanUuids: ['plan-10'],
    });
    expect(body).toContain('href="/projects/123/plans/plan-10/reviews/501"');
  });

  test('shows Fix CI button for an own PR with failing checks', async () => {
    const pr = createPr();
    pr.status.check_rollup_state = 'failure';
    pr.checks = [
      {
        id: 1,
        pr_status_id: 1,
        name: 'CI / build',
        source: 'check_run',
        status: 'completed',
        conclusion: 'failure',
        details_url: 'https://github.com/example/repo/actions/runs/1',
        started_at: '2026-03-18T10:00:00.000Z',
        completed_at: '2026-03-18T10:01:00.000Z',
      },
    ];

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
        username: 'alice',
      },
    });

    expect(body).toContain('Fix CI');
    expect(body).toContain('aria-label="Fix failing CI checks"');
  });

  test('shows Fix CI from the failing rollup when check-run rows are missing', async () => {
    const pr = createPr();
    pr.status.check_rollup_state = 'failure';

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
        username: 'alice',
      },
    });

    expect(body).toContain('Fix CI');
    expect(body).toContain('No check runs are recorded.');
  });

  test('hides Fix CI when no viewer username is available', async () => {
    const pr = createPr();
    pr.status.check_rollup_state = 'failure';
    pr.checks = [
      {
        id: 1,
        pr_status_id: 1,
        name: 'CI / build',
        source: 'check_run',
        status: 'completed',
        conclusion: 'failure',
        details_url: 'https://github.com/example/repo/actions/runs/1',
        started_at: '2026-03-18T10:00:00.000Z',
        completed_at: '2026-03-18T10:01:00.000Z',
      },
    ];

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
      },
    });

    expect(body).not.toContain('Fix CI');
    expect(body).not.toContain('aria-label="Fix failing CI checks"');
  });

  test('hides Fix CI button when check rollup is not failing', async () => {
    const pr = createPr();
    pr.status.check_rollup_state = 'success';
    pr.checks = [
      {
        id: 1,
        pr_status_id: 1,
        name: 'CI / build',
        source: 'check_run',
        status: 'completed',
        conclusion: 'success',
        details_url: 'https://github.com/example/repo/actions/runs/1',
        started_at: '2026-03-18T10:00:00.000Z',
        completed_at: '2026-03-18T10:01:00.000Z',
      },
    ];

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
        username: 'alice',
      },
    });

    expect(body).not.toContain('Fix CI');
    expect(body).not.toContain('aria-label="Fix failing CI checks"');
  });

  test('hides Fix CI button when PR is not authored by the viewer', async () => {
    const pr = createPr();
    pr.status.check_rollup_state = 'failure';
    pr.checks = [
      {
        id: 1,
        pr_status_id: 1,
        name: 'CI / build',
        source: 'check_run',
        status: 'completed',
        conclusion: 'failure',
        details_url: 'https://github.com/example/repo/actions/runs/1',
        started_at: '2026-03-18T10:00:00.000Z',
        completed_at: '2026-03-18T10:01:00.000Z',
      },
    ];

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
        username: 'bob',
      },
    });

    expect(body).not.toContain('Fix CI');
  });

  test('shows Session Active on Fix CI button when a ci-fix session is active', async () => {
    sessionManager.hasActiveSessionForPr.mockImplementation(
      (_url: string, command?: string | string[]) => {
        if (command === 'ci-fix') {
          return { active: true };
        }
        return { active: true };
      }
    );

    const pr = createPr();
    pr.status.check_rollup_state = 'failure';
    pr.checks = [
      {
        id: 1,
        pr_status_id: 1,
        name: 'CI / build',
        source: 'check_run',
        status: 'completed',
        conclusion: 'failure',
        details_url: 'https://github.com/example/repo/actions/runs/1',
        started_at: '2026-03-18T10:00:00.000Z',
        completed_at: '2026-03-18T10:01:00.000Z',
      },
    ];

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
        username: 'alice',
      },
    });

    expect(body).toContain('Session Active');
    expect(body).toContain('aria-label="Fix failing CI checks"');
  });

  test('does not show Session Active for an active non-CI PR session', async () => {
    sessionManager.hasActiveSessionForPr.mockImplementation(
      (_url: string, command?: string | string[]) => ({
        active: command == null,
      })
    );

    const pr = createPr();
    pr.status.check_rollup_state = 'failure';
    pr.checks = [
      {
        id: 1,
        pr_status_id: 1,
        name: 'CI / build',
        source: 'check_run',
        status: 'completed',
        conclusion: 'failure',
        details_url: 'https://github.com/example/repo/actions/runs/1',
        started_at: '2026-03-18T10:00:00.000Z',
        completed_at: '2026-03-18T10:01:00.000Z',
      },
    ];

    const { body } = await renderWithTooltipProvider(PrDetail, {
      props: {
        pr,
        projectId: '123',
        username: 'alice',
      },
    });

    expect(body).toContain('Fix CI');
    expect(body).not.toContain('Session Active');
  });
});
