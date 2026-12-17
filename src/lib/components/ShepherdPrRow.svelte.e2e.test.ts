import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import type {
  EnrichedProjectPr,
  PrDraftPreparationSummary,
} from '$lib/remote/project_prs.remote.js';

const mocks = vi.hoisted(() => ({ retryPrDraftPreparation: vi.fn() }));

vi.mock('$lib/remote/pr_shepherd.remote.js', () => ({
  addPrStackToShepherdBot: vi.fn(),
  markPrReadyForReview: vi.fn(),
  removePrStackFromShepherdBot: vi.fn(),
  rerunCancelledPrChecks: vi.fn(),
  retryPrDraftPreparation: mocks.retryPrDraftPreparation,
  setPrShepherded: vi.fn(),
  updateShepherdedPrBranch: vi.fn(),
}));
vi.mock('$lib/remote/review_thread_actions.remote.js', () => ({
  startFixPrThreads: vi.fn(),
  startPrCiFix: vi.fn(),
  startPrRebase: vi.fn(),
}));
vi.mock('$lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => ({ hasActiveSessionForPr: () => ({ active: false }) }),
}));

import ShepherdPrRow from './ShepherdPrRow.svelte';

function makePr(draftPreparation: PrDraftPreparationSummary | null): EnrichedProjectPr {
  return {
    projectId: 7,
    status: {
      pr_url: 'https://github.com/example/repo/pull/1',
      pr_number: 1,
      owner: 'example',
      repo: 'repo',
      title: 'Draft PR',
      state: 'open',
      draft: 1,
      mergeable: 'MERGEABLE',
      check_rollup_state: 'success',
      head_branch: null,
    },
    checks: [],
    reviews: [],
    reviewThreads: [],
    requiredCheckNames: [],
    linkedPlans: [],
    ignoredCheckPatterns: [],
    shepherd: { source: 'auto', enrolledAt: '', botEnabled: false },
    draftPreparation,
  } as unknown as EnrichedProjectPr;
}

function preparation(
  state: PrDraftPreparationSummary['state'],
  overrides: Partial<PrDraftPreparationSummary> = {}
): PrDraftPreparationSummary {
  return { state, error: null, openDecisionCount: 0, ...overrides };
}

describe('ShepherdPrRow draft preparation', () => {
  const row = page.getByRole('listitem');
  const retry = page.getByRole('button', { name: 'Retry the preparation of PR #1' });
  const markReady = page.getByRole('button', { name: 'Mark PR #1 as ready for review' });
  const draftBadge = page.getByText('Draft', { exact: true });

  beforeEach(() => {
    mocks.retryPrDraftPreparation.mockReset();
  });

  test.each([
    ['requested', 'Preparation queued'],
    ['reviewing', 'Reviewing'],
    ['fixing', 'Fixing'],
    ['prepared', 'Prepared'],
    ['failed', 'Preparation failed'],
  ] as const)('shows the state %s instead of Draft', async (state, label) => {
    render(ShepherdPrRow, { pr: makePr(preparation(state)) });
    await expect.element(page.getByText(label, { exact: true })).toBeVisible();
    await expect.element(draftBadge).not.toBeInTheDocument();
    await expect.element(row).not.toHaveTextContent(/decision|CI|checks/);
    expect(retry.elements()).toHaveLength(state === 'failed' ? 1 : 0);
    expect(markReady.element().classList.contains('bg-green-600')).toBe(state === 'prepared');
  });

  test('a draft without a preparation shows Draft', async () => {
    render(ShepherdPrRow, { pr: makePr(null) });
    await expect.element(draftBadge).toBeVisible();
    await expect.element(retry).not.toBeInTheDocument();
    expect(markReady.element().classList.contains('bg-green-600')).toBe(false);
  });

  test('links the number of open decisions to the Decisions section', async () => {
    render(ShepherdPrRow, { pr: makePr(preparation('prepared', { openDecisionCount: 2 })) });
    await expect
      .element(page.getByRole('link', { name: '2 open decisions' }))
      .toHaveAttribute('href', '#decisions');
  });

  test('shows the error and retries a failed preparation', async () => {
    mocks.retryPrDraftPreparation.mockRejectedValueOnce(new Error('It is not failed'));
    render(ShepherdPrRow, { pr: makePr(preparation('failed', { error: 'No GitHub App' })) });
    await expect.element(page.getByText('No GitHub App')).toBeVisible();

    await retry.click();
    expect(mocks.retryPrDraftPreparation).toHaveBeenCalledWith({ projectId: 7, prNumber: 1 });
    await expect.element(page.getByText('It is not failed')).toBeVisible();

    await retry.click();
    await expect.element(page.getByText('It is not failed')).not.toBeInTheDocument();
    expect(mocks.retryPrDraftPreparation).toHaveBeenCalledTimes(2);
  });
});
