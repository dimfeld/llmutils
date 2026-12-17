import { describe, expect, test } from 'vitest';

import type { ProofManualCheck } from '../db/proof_manual_check.js';
import type { ProofCurrency } from './currency.js';
import {
  applyManualChecks,
  getManualCheckReplacement,
  resolveManualCheckViews,
  type ManualCheckView,
} from './manual_checks.js';
import {
  countManualChecks,
  getProofDisplayResult,
  getProofFailureSentence,
  listFixableProofFailures,
} from './outcome.js';
import { buildProofNoteText } from './plan_note.js';
import { setProofBlocks } from './pr_body.js';
import type { StoredProofResult } from './results_schema.js';
import { summarizeProofRun } from './summary.js';

const result: StoredProofResult = {
  scenarios: [
    {
      id: 'AS-1',
      source: 'acceptance',
      title: 'Save',
      checkedByRunId: 'run-1',
      checks: [
        { title: 'Saves', state: 'pass' },
        { title: 'Shows a toast', state: 'fail', observed: 'No toast.' },
      ],
    },
    {
      id: 'AS-2',
      source: 'acceptance',
      title: 'Slack',
      checkedByRunId: 'run-1',
      checks: [{ title: 'Message arrives', state: 'not_verified', reason: 'external_service' }],
    },
  ],
};

let nextId = 1;
function manualCheck(overrides: Partial<ProofManualCheck>): ProofManualCheck {
  return {
    id: nextId++,
    planUuid: 'plan-1',
    projectId: 1,
    scenarioId: 'AS-1',
    checkTitle: 'Shows a toast',
    kind: 'accepted',
    note: 'The toast is not in this release.',
    runId: 'run-1',
    scenarioCheckedByRunId: 'run-1',
    headCommit: 'a'.repeat(40),
    baseCommit: 'b'.repeat(40),
    patchFiles: {},
    createdAt: '2026-12-17T10:00:00.000Z',
    ...overrides,
  };
}

const CURRENT: ProofCurrency = { state: 'current', changedFiles: [], baseMoved: 0, reason: '' };

function views(checks: ProofManualCheck[], currency: ProofCurrency = CURRENT): ManualCheckView[] {
  return resolveManualCheckViews(result, checks, new Map(checks.map((c) => [c.id, currency])));
}

describe('display result', () => {
  test('without manual checks, nothing changes', () => {
    expect(applyManualChecks(result, [])).toBe(result);
    expect(getProofDisplayResult(result)).toBe('failed');
  });

  test('accepting each failure gives Accepted by hand, never Passed', () => {
    const shown = applyManualChecks(result, views([manualCheck({})]));
    expect(getProofDisplayResult(shown)).toBe('accepted_by_hand');
    expect(listFixableProofFailures(shown)).toEqual([]);
    expect(getProofFailureSentence(shown)).toBeUndefined();
    expect(buildProofNoteText(shown)).toBeUndefined();
    expect(countManualChecks(shown)).toBe(1);
    // The stored result does not change.
    expect(result.scenarios[0]!.checks[1]!.manualCheck).toBeUndefined();
  });

  test('a failure that is not accepted keeps the result Failed', () => {
    const twoFailures: StoredProofResult = {
      scenarios: [
        {
          ...result.scenarios[0]!,
          checks: [...result.scenarios[0]!.checks, { title: 'Logs', state: 'fail' }],
        },
      ],
    };
    const accepted = manualCheck({});
    const shown = applyManualChecks(
      twoFailures,
      resolveManualCheckViews(twoFailures, [accepted], new Map([[accepted.id, CURRENT]]))
    );
    expect(getProofDisplayResult(shown)).toBe('failed');
    expect(listFixableProofFailures(shown).map(({ check }) => check.title)).toEqual(['Logs']);
  });

  test('a gap checked by hand stays Passed with gaps, with the number of manual checks', () => {
    const passedWithGap: StoredProofResult = {
      scenarios: [
        result.scenarios[1]!,
        {
          id: 'AS-3',
          source: 'acceptance',
          title: 'Other',
          checks: [{ title: 'Works', state: 'pass' }],
        },
      ],
    };
    const checked = manualCheck({
      scenarioId: 'AS-2',
      checkTitle: 'Message arrives',
      kind: 'checked',
    });
    const shown = applyManualChecks(
      passedWithGap,
      resolveManualCheckViews(passedWithGap, [checked], new Map([[checked.id, CURRENT]]))
    );
    const summary = summarizeProofRun({ runId: 'run-1', result: shown, createdAt: 'now' });
    expect(summary).toMatchObject({ overall: 'passed_with_gaps', manualChecks: 1 });
  });

  test('the PR body shows Accepted by hand with the note, and no failure block', () => {
    const shown = applyManualChecks(result, views([manualCheck({})]));
    const body = setProofBlocks('Intro', shown);
    expect(body).toContain('**Accepted by hand**');
    expect(body).toContain('Accepted by hand: Shows a toast — The toast is not in this release.');
    expect(body).not.toContain('tim:proof-failures:start');
  });
});

describe('validity', () => {
  test('a later run of the scenario replaces the manual check', () => {
    const check = manualCheck({});
    const rerun: StoredProofResult = {
      scenarios: [{ ...result.scenarios[0]!, checkedByRunId: 'run-2' }, result.scenarios[1]!],
    };
    expect(getManualCheckReplacement(rerun, check)).toContain('later proof run');
    const [view] = resolveManualCheckViews(rerun, [check], new Map([[check.id, CURRENT]]));
    expect(view).toMatchObject({ status: 'replaced' });
    expect(getProofDisplayResult(applyManualChecks(rerun, [view!]))).toBe('failed');
  });

  test('a check with another state or a missing check is replaced', () => {
    expect(getManualCheckReplacement(result, manualCheck({ kind: 'checked' }))).toBeDefined();
    expect(getManualCheckReplacement(result, manualCheck({ checkTitle: 'Gone' }))).toBeDefined();
    expect(getManualCheckReplacement(result, manualCheck({ scenarioId: 'as-1' }))).toBeUndefined();
  });

  test('a stale or unknown patch does not apply', () => {
    const stale = views([manualCheck({})], {
      state: 'stale',
      changedFiles: ['src/a.ts'],
      baseMoved: 0,
      reason: '',
    });
    expect(stale[0]).toMatchObject({
      status: 'stale',
      reason: expect.stringContaining('src/a.ts'),
    });
    expect(getProofDisplayResult(applyManualChecks(result, stale))).toBe('failed');

    const check = manualCheck({});
    expect(resolveManualCheckViews(result, [check], new Map())[0]).toMatchObject({
      status: 'unknown',
    });
  });
});
