import { describe, expect, test } from 'vitest';

import {
  countProofChecks,
  formatProofCheckCounts,
  getProofOverallResult,
  listProofGaps,
} from './outcome.js';
import type { ProofCheckState, StoredProofResult } from './results_schema.js';

function resultWith(...states: ProofCheckState[]): StoredProofResult {
  return {
    scenarios: states.map((state, index) => ({
      id: `AS-${index + 1}`,
      source: 'acceptance',
      title: `Scenario ${index + 1}`,
      checks: [{ title: 'Check', state }],
    })),
  };
}

describe('getProofOverallResult', () => {
  test.each<[string, ProofCheckState[]]>([
    ['failed', ['pass', 'fail', 'not_verified', 'outdated']],
    ['failed', ['fail', 'not_verified']],
    ['not_verified', []],
    ['not_verified', ['not_verified', 'outdated']],
    ['not_verified', ['outdated']],
    ['passed_with_gaps', ['pass', 'not_verified', 'outdated']],
    ['passed', ['pass', 'outdated']],
    ['passed', ['pass']],
  ])('gives %s for %j', (expected, states) => {
    expect(getProofOverallResult(resultWith(...states))).toBe(expected);
  });

  test('a run or validation error never gives a pass and keeps a failure', () => {
    const runError = 'Executor stopped';
    expect(getProofOverallResult({ ...resultWith('pass'), runError })).toBe('not_verified');
    expect(getProofOverallResult({ ...resultWith('pass', 'not_verified'), runError })).toBe(
      'not_verified'
    );
    expect(getProofOverallResult({ ...resultWith('pass', 'fail'), runError })).toBe('failed');
    expect(getProofOverallResult({ ...resultWith('pass'), validationError: 'Bad file' })).toBe(
      'not_verified'
    );
  });
});

test('counts checks and lists gaps with their scenarios', () => {
  const result = resultWith('pass', 'not_verified', 'not_verified', 'outdated');
  expect(countProofChecks(result)).toEqual({ pass: 1, fail: 0, not_verified: 2, outdated: 1 });
  expect(formatProofCheckCounts(countProofChecks(result))).toBe(
    '2 not verified, 1 passed, 1 outdated'
  );
  expect(formatProofCheckCounts(countProofChecks(resultWith()))).toBe('no checks');
  expect(listProofGaps(result)).toEqual([
    { scenario: result.scenarios[1], check: result.scenarios[1].checks[0] },
    { scenario: result.scenarios[2], check: result.scenarios[2].checks[0] },
  ]);
});
