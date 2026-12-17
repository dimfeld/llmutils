import type {
  ProofCheckState,
  StoredProofCheck,
  StoredProofResult,
  StoredProofScenario,
} from './results_schema.js';

export type ProofOverallResult = 'failed' | 'not_verified' | 'passed_with_gaps' | 'passed';

export type ProofCheckCounts = Record<ProofCheckState, number>;

/** A `not_verified` check together with the scenario that contains it. */
export interface ProofGap {
  scenario: StoredProofScenario;
  check: StoredProofCheck;
}

export function countProofChecks(result: StoredProofResult): ProofCheckCounts {
  const counts: ProofCheckCounts = { pass: 0, fail: 0, not_verified: 0, outdated: 0 };
  for (const scenario of result.scenarios) {
    for (const check of scenario.checks) {
      counts[check.state] += 1;
    }
  }
  return counts;
}

/** Calculates the overall result. The agent never chooses it. */
export function getProofOverallResult(result: StoredProofResult): ProofOverallResult {
  const counts = countProofChecks(result);
  if (counts.fail > 0) {
    return 'failed';
  }
  // A run that ended with an error did not finish its work, so its passes are not sufficient.
  if (result.runError !== undefined || counts.pass === 0) {
    return 'not_verified';
  }
  return counts.not_verified > 0 ? 'passed_with_gaps' : 'passed';
}

export function listProofGaps(result: StoredProofResult): ProofGap[] {
  return result.scenarios.flatMap((scenario) =>
    scenario.checks
      .filter((check) => check.state === 'not_verified')
      .map((check) => ({ scenario, check }))
  );
}
