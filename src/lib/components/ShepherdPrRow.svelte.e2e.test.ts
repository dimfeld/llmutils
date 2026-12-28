import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import type { PrDraftPreparationSummary, ShepherdOpenPr } from '#lib/remote/project_prs.remote.js';
import type { ProofResultSummary } from '$tim/proof/summary.js';

const mocks = vi.hoisted(() => ({
  getProofStatus: vi.fn(),
  prepareDraftPr: vi.fn(),
  retryPrDraftPreparation: vi.fn(),
}));

vi.mock('#lib/remote/proof_currency.remote.js', () => ({ getProofStatus: mocks.getProofStatus }));

vi.mock(
  '#lib/remote/launch_state.remote.js',
  () => import('#lib/test-utils/launch_state_mock.svelte.js')
);
vi.mock('#lib/remote/pr_shepherd.remote.js', () => ({
  addPrStackToShepherdBot: vi.fn(),
  markPrReadyForReview: vi.fn(),
  removePrStackFromShepherdBot: vi.fn(),
  rerunCancelledPrChecks: vi.fn(),
  prepareDraftPr: mocks.prepareDraftPr,
  retryPrDraftPreparation: mocks.retryPrDraftPreparation,
  setPrShepherded: vi.fn(),
  updateShepherdedPrBranch: vi.fn(),
}));
vi.mock('#lib/remote/review_thread_actions.remote.js', () => ({
  startFixPrThreads: vi.fn(),
  startPrCiFix: vi.fn(),
  startPrRebase: vi.fn(),
}));
vi.mock('#lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => ({ hasActiveSessionForPr: () => ({ active: false }) }),
}));

import ShepherdPrRow from './ShepherdPrRow.svelte';

function makePr(
  draftPreparation: PrDraftPreparationSummary | null,
  proof?: ProofResultSummary
): ShepherdOpenPr {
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
      base_branch: 'main',
      head_branch: null,
      merge_queue_enqueued_at: null,
      auto_merge_enabled_at: null,
      auto_merge_method: null,
    },
    evaluation: { status: 'paused', attention: [] },
    approved: false,
    linkedPlans: proof ? [{ planUuid: 'plan-uuid', planId: 12, title: 'Plan', proof }] : [],
    currentUserNeedsReviewRequest: false,
    canRequestDraftPreparation: false,
    shepherd: { source: 'auto', enrolledAt: '', botEnabled: false },
    draftPreparation,
  };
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
    mocks.getProofStatus.mockReset().mockReturnValue({ current: null });
    mocks.retryPrDraftPreparation.mockReset();
  });

  test('queues preparation for an eligible draft', async () => {
    const pr = { ...makePr(null), canRequestDraftPreparation: true };
    mocks.prepareDraftPr.mockResolvedValueOnce(undefined);
    render(ShepherdPrRow, { pr });

    await page.getByRole('button', { name: 'Prepare PR #1' }).click();
    expect(mocks.prepareDraftPr).toHaveBeenCalledWith({ projectId: 7, prNumber: 1 });
  });

  test.each([
    ['requested', 'Preparation queued'],
    ['reviewing', 'Reviewing'],
    ['fixing', 'Fixing'],
    ['proving', 'Running proof'],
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

  test('shows the proof result, its age, its currency, and the open gaps', async () => {
    const compared: ProofResultSummary = {
      kind: 'result',
      runId: 'run-1',
      overall: 'accepted_by_hand',
      counts: { pass: 1, fail: 1, not_verified: 2, outdated: 0 },
      createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      fixSessions: 0,
      fixableFailures: 0,
      manualChecks: 1,
      openFailures: 0,
      openGaps: 2,
      currency: { state: 'stale', changedFiles: ['src/a.ts'], baseMoved: 0, reason: '' },
    };
    const refresh = vi.fn();
    mocks.getProofStatus.mockReturnValue({ current: compared, refresh });
    const pr = makePr(preparation('proving'), { ...compared, currency: undefined, openGaps: 3 });
    const target = document.createElement('ul');
    target.style.marginTop = '200vh';
    document.body.append(target);
    const { rerender } = render(ShepherdPrRow, { target, props: { pr } });
    await expect.element(page.getByTestId('shepherd-proof')).toHaveTextContent('3 open gaps');
    expect(mocks.getProofStatus).not.toHaveBeenCalled();
    target.style.marginTop = '0';

    await expect.element(page.getByText('Running proof', { exact: true })).toBeVisible();
    const proof = page.getByTestId('shepherd-proof');
    await expect
      .element(proof.getByRole('link', { name: 'Proof: Accepted by hand · 1 by hand · stale' }))
      .toHaveAttribute('href', '/projects/7/plans/plan-uuid/artifacts');
    await expect.element(proof).toHaveTextContent('2 hours ago');
    await expect.element(proof).toHaveTextContent('2 open gaps');
    await expect.element(page.getByTestId('proof-stale-files')).toHaveTextContent('(1 changed)');
    expect(refresh).not.toHaveBeenCalled();
    await rerender({ pr: { ...pr, linkedPlans: [...pr.linkedPlans] } });
    expect(refresh).toHaveBeenCalledOnce();
    target.remove();
  });

  test('shows no proof line for a PR without a proof result', async () => {
    render(ShepherdPrRow, { pr: makePr(null) });
    await expect.element(page.getByTestId('shepherd-proof')).not.toBeInTheDocument();
  });
});
