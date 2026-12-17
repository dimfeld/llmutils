import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import type { StoredProofResult } from '$tim/proof/results_schema.js';
import { summarizeProofRun } from '$tim/proof/summary.js';
import ProofResultView from './ProofResultView.svelte';

const result: StoredProofResult = {
  scenarios: [
    {
      id: 'AS-1',
      source: 'acceptance',
      title: 'Save a draft',
      expected: 'The draft is **saved**.',
      checks: [
        { title: 'Draft passes', state: 'pass', simulated: ['payment gateway'] },
        {
          title: 'Draft fails',
          state: 'fail',
          observed: 'Nothing happened.',
          reproduction: 'Click Save.',
          evidence: ['save.png', 'gone.png', 'notes.txt'],
          missingEvidence: ['notes.txt'],
          carriedOver: { fromRunId: 'run-0', explanation: 'This failure is from the last run.' },
        },
      ],
    },
    {
      id: 'AS-2',
      source: 'acceptance',
      title: 'Send to Slack',
      checks: [
        {
          title: 'Message arrives',
          state: 'not_verified',
          reason: 'external_service',
          service: 'Slack',
          unblock: 'Connect a test workspace.',
        },
      ],
    },
    {
      id: 'AS-3',
      source: 'added',
      title: 'Old layout',
      checks: [
        {
          title: 'Layout check',
          state: 'outdated',
          decision: 'We removed the sidebar.',
          stateChange: { from: 'fail', explanation: 'The check was a failure in the last run.' },
        },
        {
          title: 'Not a bug',
          state: 'fail',
          notDefectReason: 'The spec asks for this.',
        },
      ],
    },
  ],
  runError: 'The executor stopped.',
  validationError: 'Line 3 is not valid JSON.',
  fixLoop: { sessions: 2, stopReason: 'limit' },
  fixedFailures: [
    {
      scenarioId: 'AS-4',
      scenarioTitle: 'Delete a draft',
      check: { title: 'Delete works', state: 'fail' },
      failedRunId: 'run-0',
      fixedRunId: 'run-1',
    },
  ],
};

function renderView(): void {
  render(ProofResultView, {
    props: {
      result,
      summary: summarizeProofRun({ runId: 'run-1', result, createdAt: new Date().toISOString() }),
      artifacts: [{ filename: 'save.png', url: '/artifacts/save.png', viewKind: 'image' }],
    },
  });
}

describe('ProofResultView (browser)', () => {
  test('shows the sections in order: failures, gaps, passes, outdated', async () => {
    renderView();

    await expect.element(page.getByTestId('proof-section-fail')).toBeInTheDocument();
    const order = [...document.querySelectorAll('[data-testid^="proof-section-"]')].map((el) =>
      el.getAttribute('data-testid')
    );
    expect(order).toEqual([
      'proof-section-fail',
      'proof-section-not_verified',
      'proof-section-pass',
      'proof-section-outdated',
      'proof-section-fixed',
    ]);
    await expect.element(page.getByTestId('proof-result-label')).toHaveTextContent('Proof: Failed');
  });

  test('shows the failure details, evidence, and explanations', async () => {
    renderView();

    const failures = page.getByTestId('proof-section-fail');
    await expect.element(failures).toHaveTextContent('AS-1: Save a draft');
    await expect.element(failures.getByText('saved')).toBeInTheDocument();
    await expect.element(failures).toHaveTextContent('Nothing happened.');
    await expect.element(failures).toHaveTextContent('Click Save.');
    await expect.element(failures).toHaveTextContent('This failure is from the last run.');
    await expect
      .element(failures.getByRole('link', { name: 'save.png' }))
      .toHaveAttribute('href', '/artifacts/save.png');
    await expect.element(failures).toHaveTextContent('gone.png (not available)');
    await expect.element(failures).toHaveTextContent('notes.txt (not available)');
    expect(failures.getByRole('link').elements()).toHaveLength(1);
    await expect.element(failures).toHaveTextContent('The spec asks for this.');
  });

  test('shows the gap reason, service, and unblock action, and the stand-ins of passes', async () => {
    renderView();

    const gaps = page.getByTestId('proof-section-not_verified');
    await expect.element(gaps).toHaveTextContent('External service: Slack');
    await expect.element(gaps).toHaveTextContent('Connect a test workspace.');
    await expect
      .element(page.getByTestId('proof-section-pass'))
      .toHaveTextContent('(simulated: payment gateway)');
    await expect
      .element(page.getByTestId('proof-section-outdated'))
      .toHaveTextContent('The check was a failure in the last run.');
  });

  test('shows the fix history and the errors', async () => {
    renderView();

    await expect
      .element(page.getByTestId('proof-fix-history'))
      .toHaveTextContent('tim ran 2 fix sessions for this result.');
    await expect
      .element(page.getByTestId('proof-section-fixed'))
      .toHaveTextContent('AS-4: Delete a draft — Delete works');
    await expect.element(page.getByText('The executor stopped.')).toBeInTheDocument();
    await expect.element(page.getByText('Line 3 is not valid JSON.')).toBeInTheDocument();
  });
});
