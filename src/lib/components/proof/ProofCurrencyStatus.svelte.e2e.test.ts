import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import type { ProofCurrency } from '$tim/proof/currency.js';
import type { ProofResultSummary } from '$tim/proof/summary.js';

const mocks = vi.hoisted(() => ({
  getProofStatus: vi.fn(),
  startProof: vi.fn(),
}));

vi.mock(
  '#lib/remote/launch_state.remote.js',
  () => import('#lib/test-utils/launch_state_mock.svelte.js')
);
vi.mock('#lib/remote/proof_currency.remote.js', () => ({
  getProofStatus: mocks.getProofStatus,
  getProofChanges: vi.fn(),
}));
vi.mock('#lib/remote/plan_actions.remote.js', () => ({ startProof: mocks.startProof }));
// SvelteKit's client runtime also imports `afterNavigate`.
vi.mock('$app/navigation', () => ({ refreshAll: vi.fn(), afterNavigate: vi.fn() }));
vi.mock('#lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => ({ sessions: new Map(), onEvent: () => () => {} }),
}));

import ProofCurrencyStatus from './ProofCurrencyStatus.svelte';

const summary: ProofResultSummary = {
  kind: 'result',
  runId: 'run-1',
  overall: 'passed',
  counts: { pass: 2, fail: 0, not_verified: 0, outdated: 0 },
  createdAt: new Date().toISOString(),
  fixSessions: 0,
  fixableFailures: 0,
  manualChecks: 0,
  openFailures: 0,
  openGaps: 0,
};

function renderStatus(currency: ProofCurrency | null, canRunProof = true): void {
  mocks.getProofStatus.mockReturnValue({ current: currency ? { ...summary, currency } : null });
  render(ProofCurrencyStatus, {
    props: { planUuid: 'plan-1', projectId: 1, summary, prUrl: 'https://x/pull/1', canRunProof },
  });
}

describe('ProofCurrencyStatus (browser)', () => {
  beforeEach(() => {
    mocks.getProofStatus.mockReset();
    mocks.startProof.mockReset();
  });

  test('a current result has no button', async () => {
    renderStatus({ state: 'current', changedFiles: [], baseMoved: 2, reason: 'Same patch.' });
    await expect
      .element(page.getByTestId('proof-result-label'))
      .toHaveTextContent('Proof: Passed · current');
    await expect
      .element(page.getByTestId('proof-base-moved'))
      .toHaveTextContent('The base moved 2 commits after proof.');
    await expect
      .element(page.getByRole('button', { name: 'Run proof again' }))
      .not.toBeInTheDocument();
    expect(mocks.getProofStatus).toHaveBeenCalledWith({
      planUuid: 'plan-1',
      prUrl: 'https://x/pull/1',
    });
  });

  test('a stale result shows the changed file count and can run proof again', async () => {
    mocks.startProof.mockResolvedValue({ status: 'started', planId: 4 });
    renderStatus({
      state: 'stale',
      changedFiles: ['src/a.ts', 'bun.lock'],
      baseMoved: 0,
      reason: 'Relevant files changed after proof.',
    });
    const label = page.getByTestId('proof-result-label');
    await expect.element(label).toHaveTextContent('Proof: Passed · stale');
    await expect.element(label).toHaveClass('border-dashed');
    await expect.element(page.getByTestId('proof-stale-files')).toHaveTextContent('(2 changed)');

    await page.getByRole('button', { name: 'Run proof again' }).click();
    expect(mocks.startProof).toHaveBeenCalledWith({ planUuid: 'plan-1' });
    await expect.element(page.getByRole('status')).toHaveTextContent('Starting Proof…');
  });

  test('an unknown result shows the reason, and an error from startProof', async () => {
    mocks.startProof.mockRejectedValue(new Error('Plan is not eligible for proof generation'));
    renderStatus({
      state: 'unknown',
      changedFiles: [],
      baseMoved: null,
      reason: 'The plan has no open PR and no branch to compare with.',
    });
    await expect
      .element(page.getByTestId('proof-result-label'))
      .toHaveTextContent('Proof: Passed · currency unknown');
    await expect
      .element(page.getByTestId('proof-currency-reason'))
      .toHaveTextContent('The plan has no open PR and no branch to compare with.');
    await page.getByRole('button', { name: 'Run proof again' }).click();
    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent('Plan is not eligible for proof generation');
  });

  test('summarizes a long file list and shows all files in a popover', async () => {
    renderStatus({
      state: 'stale',
      changedFiles: ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'],
      baseMoved: 0,
      reason: 'Relevant files changed after proof.',
    });
    const files = page.getByTestId('proof-stale-files');
    await expect.element(files).toHaveTextContent('(5 changed)');
    await expect.element(files).not.toHaveTextContent('d.ts');
    await page.getByRole('button', { name: '5 changed files after proof' }).click();
    await expect.element(page.getByRole('list')).toHaveTextContent('a.ts');
    await expect.element(page.getByRole('list')).toHaveTextContent('e.ts');
  });

  test('shows the plain label while the state loads, and no button when proof cannot run', async () => {
    renderStatus(null);
    await expect
      .element(page.getByTestId('proof-result-label'))
      .toHaveTextContent(/^Proof: Passed$/);
    await expect.element(page.getByRole('button')).not.toBeInTheDocument();
  });

  test('hides the button when the plan cannot run proof', async () => {
    renderStatus({ state: 'stale', changedFiles: ['src/a.ts'], baseMoved: 0, reason: '' }, false);
    await expect.element(page.getByTestId('proof-stale-files')).toBeInTheDocument();
    await expect
      .element(page.getByRole('button', { name: 'Run proof again' }))
      .not.toBeInTheDocument();
  });
});
