import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import type { StoredProofResult } from '$tim/proof/results_schema.js';
import type { ManualCheckInfo } from '$tim/proof/manual_checks.js';
import { summarizeProofRun } from '$tim/proof/summary.js';
import ProofResultView, { type ManualCheckActions } from './ProofResultView.svelte';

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

  test('shows the plans and the tips of an epic, and no scope for an ordinary plan', async () => {
    const view = render(ProofResultView, {
      props: {
        result,
        summary: summarizeProofRun({ runId: 'run-1', result, createdAt: new Date().toISOString() }),
        artifacts: [],
      },
    });
    expect(page.getByTestId('proof-scope').elements()).toHaveLength(0);

    await view.rerender({
      result: {
        ...result,
        scope: {
          plans: [
            { id: 2, title: 'Lower' },
            { id: 3, title: 'Upper' },
          ],
          tips: [{ id: 3, title: 'Upper', branch: 'main', commit: 'a'.repeat(40), merged: true }],
        },
      },
    });
    const scope = page.getByTestId('proof-scope');
    await expect.element(scope).toHaveTextContent('Epic with 2 plans: #2, #3');
    await expect.element(scope).toHaveTextContent('#3 Upper (main, aaaaaaaaaaaa, merged)');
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

describe('ProofResultView manual checks (browser)', () => {
  function makeActions(): ManualCheckActions & {
    add: ReturnType<typeof vi.fn>;
    remove: ReturnType<typeof vi.fn>;
  } {
    return { add: vi.fn(async () => {}), remove: vi.fn(async () => {}) };
  }

  function renderWith(
    shown: StoredProofResult,
    actions: ManualCheckActions,
    manualChecks: ManualCheckInfo[] = []
  ): void {
    render(ProofResultView, {
      props: {
        result: shown,
        summary: summarizeProofRun({
          runId: 'run-1',
          result: shown,
          createdAt: new Date().toISOString(),
        }),
        artifacts: [],
        manualChecks,
        actions,
      },
    });
  }

  test('accepts a failure with a note, and does not send an empty note', async () => {
    const actions = makeActions();
    renderWith(result, actions);

    const failures = page.getByTestId('proof-section-fail');
    await failures.getByRole('button', { name: 'Accept failure…' }).first().click();
    const note = page.getByLabelText('Why is this failure acceptable?');
    await expect.element(note).toBeInTheDocument();

    await page.getByRole('button', { name: 'Accept failure', exact: true }).click();
    expect(actions.add).not.toHaveBeenCalled();

    await note.fill('The design changed.');
    await page.getByRole('button', { name: 'Accept failure', exact: true }).click();
    await vi.waitFor(() =>
      expect(actions.add).toHaveBeenCalledWith({
        scenarioId: 'AS-1',
        checkTitle: 'Draft fails',
        kind: 'accepted',
        note: 'The design changed.',
      })
    );
    await expect.element(note).not.toBeInTheDocument();
  });

  test('checks a gap by hand, and shows an error from the server', async () => {
    const actions = makeActions();
    actions.add.mockRejectedValueOnce(
      new Error('The newest proof result has no gap with this title')
    );
    renderWith(result, actions);

    await page.getByRole('button', { name: 'Checked by hand…' }).click();
    await page.getByLabelText('How did you check this by hand?').fill('I sent a message.');
    await page.getByRole('button', { name: 'Save manual check' }).click();

    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent('The newest proof result has no gap with this title');
    expect(actions.add).toHaveBeenCalledWith({
      scenarioId: 'AS-2',
      checkTitle: 'Message arrives',
      kind: 'checked',
      note: 'I sent a message.',
    });
  });

  test('shows an active manual check with its note, and removes it', async () => {
    const actions = makeActions();
    const accepted: StoredProofResult = {
      scenarios: [
        {
          id: 'AS-1',
          source: 'acceptance',
          title: 'Save a draft',
          checks: [
            {
              title: 'Draft fails',
              state: 'fail',
              observed: 'Nothing happened.',
              manualCheck: {
                kind: 'accepted',
                note: 'The design changed.',
                createdAt: new Date().toISOString(),
              },
            },
          ],
        },
      ],
    };
    renderWith(accepted, actions);

    await expect
      .element(page.getByTestId('proof-result-label'))
      .toHaveTextContent('Proof: Accepted by hand');
    const mark = page.getByTestId('proof-manual-check');
    await expect.element(mark).toHaveTextContent('Accepted by hand');
    await expect.element(mark).toHaveTextContent('The design changed.');
    await expect
      .element(page.getByRole('button', { name: 'Accept failure…' }))
      .not.toBeInTheDocument();

    await mark.getByRole('button', { name: 'Remove' }).click();
    expect(actions.remove).toHaveBeenCalledWith({ scenarioId: 'AS-1', checkTitle: 'Draft fails' });
  });

  test('lists the manual checks that no longer apply', async () => {
    const actions = makeActions();
    renderWith(result, actions, [
      {
        scenarioId: 'AS-1',
        checkTitle: 'Draft fails',
        kind: 'accepted',
        note: 'Old note.',
        createdAt: '2026-01-01T00:00:00Z',
        status: 'stale',
        reason: 'The code changed after the manual check: src/a.ts',
      },
    ]);

    const inactive = page.getByTestId('proof-manual-checks-inactive');
    await expect.element(inactive).toHaveTextContent('Accepted by hand: AS-1 — Draft fails');
    await expect.element(inactive).toHaveTextContent('The code changed after the manual check');
    await expect.element(inactive).toHaveTextContent('Note: Old note.');
    await inactive.getByRole('button', { name: 'Remove' }).click();
    expect(actions.remove).toHaveBeenCalledWith({ scenarioId: 'AS-1', checkTitle: 'Draft fails' });
  });
});
