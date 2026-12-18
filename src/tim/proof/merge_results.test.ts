import { describe, expect, test } from 'vitest';

import { mergeProofResults } from './merge_results.js';
import type { StoredProofCheck, StoredProofResult, StoredProofScenario } from './results_schema.js';
import { notAttemptedCheck } from './stored_result.js';

const FAIL: StoredProofCheck = { title: 'Order is stored', state: 'fail', observed: 'Absent.' };
const PASS: StoredProofCheck = { title: 'Order is stored', state: 'pass' };
const GAP: StoredProofCheck = {
  title: 'Order is stored',
  state: 'not_verified',
  reason: 'environment',
};
const CARRIED = {
  ...FAIL,
  carriedOver: {
    fromRunId: 'run-1',
    explanation: 'A later proof run did not confirm that this failure is fixed.',
  },
};

function scenario(
  id: string,
  checks: StoredProofCheck[],
  checkedByRunId?: string,
  source: StoredProofScenario['source'] = 'acceptance'
): StoredProofScenario {
  return { id, source, title: `Title ${id}`, expected: 'Expected', checks, checkedByRunId };
}

function absent(id: string): StoredProofScenario {
  return scenario(id, [notAttemptedCheck('Absent.')]);
}

function merge(
  earlier: StoredProofScenario[],
  current: StoredProofScenario[],
  options: {
    selected?: string[];
    current?: Partial<StoredProofResult>;
    earlier?: Partial<StoredProofResult>;
  } = {}
): StoredProofResult {
  return mergeProofResults({
    runId: 'run-2',
    current: { scenarios: current, ...options.current },
    earlier: { runId: 'run-1', result: { scenarios: earlier, ...options.earlier } },
    selectedScenarioIds: options.selected,
  });
}

describe('an earlier failure', () => {
  const earlier = [scenario('AS-1', [FAIL], 'run-1')];

  test('is decided by a pass with the same title, and goes to the history', () => {
    const history = [
      {
        scenarioId: 'AS-9',
        scenarioTitle: 'Old',
        check: FAIL,
        failedRunId: 'run-a',
        fixedRunId: 'run-b',
      },
    ];
    const current = scenario(
      'AS-1',
      [
        { ...PASS, title: ' order  is STORED' },
        { ...GAP, title: 'Other' },
      ],
      'run-2'
    );
    const result = merge(earlier, [current], { earlier: { fixedFailures: history } });
    expect(result.scenarios).toEqual([current]);
    expect(result.fixedFailures).toEqual([
      ...history,
      {
        scenarioId: 'AS-1',
        scenarioTitle: 'Title AS-1',
        check: FAIL,
        failedRunId: 'run-1',
        fixedRunId: 'run-2',
      },
    ]);
  });

  test('is decided by an outdated check, without an entry in the history', () => {
    const current = scenario('AS-1', [{ ...PASS, state: 'outdated' }], 'run-2');
    const result = merge(earlier, [current]);
    expect(result.scenarios).toEqual([current]);
    expect(result.fixedFailures).toBeUndefined();
  });

  test('is decided when all checks with other titles passed', () => {
    const current = scenario('AS-1', [{ ...PASS, title: 'New title' }], 'run-2');
    const result = merge(earlier, [current]);
    expect(result.scenarios).toEqual([current]);
    expect(result.fixedFailures).toHaveLength(1);
  });

  test('stays when a check with a different title is a gap', () => {
    const others = [
      { ...PASS, title: 'A' },
      { ...GAP, title: 'B' },
    ];
    const result = merge(earlier, [scenario('AS-1', others, 'run-2')]);
    expect(result.scenarios).toEqual([scenario('AS-1', [CARRIED, ...others], 'run-2')]);
  });

  test('replaces a gap with the same title', () => {
    const result = merge(earlier, [scenario('AS-1', [GAP], 'run-2')]);
    expect(result.scenarios[0].checks).toEqual([CARRIED]);
  });

  test('has no second copy when the run reports it again', () => {
    const current = scenario('AS-1', [{ ...FAIL, observed: 'Still absent.' }], 'run-2');
    expect(merge(earlier, [current]).scenarios).toEqual([current]);
  });

  test('stays when the scenario is absent, and keeps the run that found it', () => {
    const result = merge(earlier, [absent('AS-1')]);
    expect(result.scenarios).toEqual([scenario('AS-1', [CARRIED], 'run-1')]);

    const third = mergeProofResults({
      runId: 'run-3',
      current: { scenarios: [scenario('AS-1', [GAP], 'run-3')] },
      earlier: { runId: 'run-2', result },
    });
    expect(third.scenarios[0].checks).toEqual([CARRIED]);
  });

  test('stays when the executor failed, also after a pass', () => {
    const result = merge(earlier, [scenario('AS-1', [PASS], 'run-2')], {
      current: { runError: 'Stopped' },
    });
    expect(result.scenarios[0].checks).toEqual([CARRIED]);
    expect(result.runError).toBe('Stopped');
  });

  test('stays in an added scenario, but not in an acceptance scenario that left the plan', () => {
    const result = merge(
      [scenario('AS-1', [FAIL], 'run-1'), scenario('ADD-1', [FAIL, GAP], 'run-1', 'added')],
      [scenario('AS-2', [PASS], 'run-2')]
    );
    expect(result.scenarios).toEqual([
      scenario('AS-2', [PASS], 'run-2'),
      scenario('ADD-1', [CARRIED], 'run-1', 'added'),
    ]);
  });
});

describe('a complete run', () => {
  test('does not keep earlier passes', () => {
    const result = merge(
      [scenario('AS-1', [PASS], 'run-1'), scenario('ADD-1', [PASS], 'run-1', 'added')],
      [absent('AS-1')]
    );
    expect(result.scenarios).toEqual([absent('AS-1')]);
  });
});

describe('a selected run', () => {
  test('keeps the earlier result only for scenarios that were not necessary and did not run', () => {
    const result = merge(
      [
        scenario('AS-1', [PASS], 'run-1'),
        scenario('AS-2', [PASS], 'run-1'),
        scenario('AS-3', [PASS], 'run-1'),
        scenario('ADD-1', [PASS], 'run-1', 'added'),
        scenario('ADD-2', [PASS], 'run-1', 'added'),
      ],
      [absent('AS-1'), absent('AS-2'), scenario('AS-3', [GAP], 'run-2')],
      { selected: ['as-2', 'ADD-2'] }
    );
    expect(result.scenarios).toEqual([
      scenario('AS-1', [PASS], 'run-1'),
      absent('AS-2'),
      scenario('AS-3', [GAP], 'run-2'),
      scenario('ADD-1', [PASS], 'run-1', 'added'),
      scenario(
        'ADD-2',
        [notAttemptedCheck('The results file does not contain this scenario.')],
        undefined,
        'added'
      ),
    ]);
  });

  test('keeps a failure in a scenario that did not run', () => {
    const other = { ...PASS, title: 'Other' };
    const result = merge([scenario('AS-1', [FAIL, other], 'run-1')], [absent('AS-1')], {
      selected: [],
    });
    expect(result.scenarios).toEqual([scenario('AS-1', [CARRIED, other], 'run-1')]);
  });
});
