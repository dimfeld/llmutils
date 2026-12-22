import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import type { ProofDisplayResult } from '$tim/proof/outcome.js';
import { summarizeProofRun, type ProofResultSummary } from '$tim/proof/summary.js';
import ProofResultLabel from './ProofResultLabel.svelte';
import ProofSummaryLine from './ProofSummaryLine.svelte';

function resultSummary(overall: ProofDisplayResult, manualChecks = 0): ProofResultSummary {
  return {
    kind: 'result',
    runId: 'run-1',
    overall,
    counts: { pass: 2, fail: 1, not_verified: 0, outdated: 0 },
    createdAt: new Date().toISOString(),
    fixSessions: 0,
    fixableFailures: 0,
    manualChecks,
    openFailures: 0,
    openGaps: 0,
  };
}

describe('ProofResultLabel (browser)', () => {
  test.each([
    ['failed', 'Proof: Failed', 'bg-red-100'],
    ['not_verified', 'Proof: Not verified', 'bg-gray-100'],
    ['passed_with_gaps', 'Proof: Passed with gaps', 'bg-amber-100'],
    ['passed', 'Proof: Passed', 'bg-green-100'],
  ] as const)('shows the %s state with its own color', async (overall, text, colorClass) => {
    render(ProofResultLabel, { props: { summary: resultSummary(overall) } });

    const label = page.getByTestId('proof-result-label');
    await expect.element(label).toHaveTextContent(text);
    await expect.element(label).toHaveClass(colorClass);
    expect(label.element().tagName).toBe('SPAN');
  });

  test('shows a result that the user accepted by hand, and the number of manual checks', async () => {
    render(ProofResultLabel, { props: { summary: resultSummary('accepted_by_hand', 2) } });

    const label = page.getByTestId('proof-result-label');
    await expect.element(label).toHaveTextContent('Proof: Accepted by hand · 2 by hand');
    await expect.element(label).toHaveClass('bg-blue-100');
  });

  test.each([
    [true, 'Proof: Failures dismissed', 'bg-amber-100'],
    [false, 'Proof: Failed', 'bg-red-100'],
  ] as const)(
    'uses the dismissal badge when all failures have reasons (%s)',
    async (all, text, color) => {
      const summary = summarizeProofRun({
        runId: 'run-1',
        createdAt: new Date().toISOString(),
        result: {
          scenarios: [
            {
              id: 'AS-1',
              source: 'acceptance',
              title: 'Save a draft',
              checks: [
                {
                  title: 'Save button',
                  state: 'fail',
                  notDefectReason: 'The button is disabled for an empty draft.',
                },
                {
                  title: 'Save status',
                  state: 'fail',
                  notDefectReason: all ? 'The status appears after saving.' : undefined,
                },
              ],
            },
          ],
        },
      });

      expect(summary.overall).toBe('failed');
      render(ProofResultLabel, { props: { summary } });
      const label = page.getByTestId('proof-result-label');
      await expect.element(label).toHaveTextContent(text);
      await expect.element(label).toHaveClass(color);
    }
  );

  test('shows the manual checks of a result with gaps, and not a pass', async () => {
    render(ProofResultLabel, { props: { summary: resultSummary('passed_with_gaps', 1) } });

    const label = page.getByTestId('proof-result-label');
    await expect.element(label).toHaveTextContent('Proof: Passed with gaps · 1 by hand');
    await expect.element(label).toHaveClass('bg-amber-100');
  });

  test('is a link to the proof page when it has an href', async () => {
    render(ProofResultLabel, {
      props: { summary: resultSummary('passed'), href: '/projects/1/plans/p/artifacts' },
    });

    await expect
      .element(page.getByRole('link', { name: 'Proof: Passed' }))
      .toHaveAttribute('href', '/projects/1/plans/p/artifacts');
  });

  test('shows a result that tim cannot read', async () => {
    render(ProofResultLabel, {
      props: { summary: { kind: 'unreadable', runId: 'run-1', createdAt: '2026-01-01T00:00:00Z' } },
    });

    await expect
      .element(page.getByTestId('proof-result-label'))
      .toHaveTextContent('Proof: Result not readable');
  });
});

describe('ProofSummaryLine (browser)', () => {
  test('shows the counts, the run time, and the failure sentence', async () => {
    render(ProofSummaryLine, {
      props: {
        summary: { ...resultSummary('failed'), failureSentence: '1 check failed.' },
      },
    });

    await expect
      .element(page.getByTestId('proof-result-details'))
      .toHaveTextContent('1 failed, 2 passed');
    await expect.element(page.getByTestId('proof-result-details')).toHaveTextContent('just now');
    await expect
      .element(page.getByTestId('proof-failure-sentence'))
      .toHaveTextContent('1 check failed.');
  });

  test('shows only "No structured result" for old proof artifacts', async () => {
    render(ProofSummaryLine, { props: { summary: { kind: 'old_artifacts' } } });

    await expect
      .element(page.getByTestId('proof-result-label'))
      .toHaveTextContent('Proof: No structured result');
    await expect.element(page.getByTestId('proof-result-details')).not.toBeInTheDocument();
  });
});
