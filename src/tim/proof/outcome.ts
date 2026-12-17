import type {
  ProofCheckState,
  ProofFixStopReason,
  StoredProofCheck,
  StoredProofResult,
  StoredProofScenario,
} from './results_schema.js';

export type ProofOverallResult = 'failed' | 'not_verified' | 'passed_with_gaps' | 'passed';

export const PROOF_OVERALL_LABELS: Record<ProofOverallResult, string> = {
  failed: 'Failed',
  not_verified: 'Not verified',
  passed_with_gaps: 'Passed with gaps',
  passed: 'Passed',
};

export type ProofCheckCounts = Record<ProofCheckState, number>;

/** A `not_verified` check together with the scenario that contains it. */
export interface ProofGap {
  scenario: StoredProofScenario;
  check: StoredProofCheck;
}

/** A `fail` check together with the scenario that contains it. */
export type ProofFailure = ProofGap;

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
  // A run that ended with an error or without a valid file did not finish its work, so passes are
  // not sufficient. They can also come from an earlier run.
  if (result.runError !== undefined || result.validationError !== undefined || counts.pass === 0) {
    return 'not_verified';
  }
  return counts.not_verified > 0 ? 'passed_with_gaps' : 'passed';
}

/** For example "1 failed, 2 not verified, 3 passed". */
export function formatProofCheckCounts(counts: ProofCheckCounts): string {
  const parts = [
    [counts.fail, 'failed'],
    [counts.not_verified, 'not verified'],
    [counts.pass, 'passed'],
    [counts.outdated, 'outdated'],
  ] as const;
  const text = parts.filter(([count]) => count > 0).map(([count, label]) => `${count} ${label}`);
  return text.length > 0 ? text.join(', ') : 'no checks';
}

export function listProofFailures(result: StoredProofResult): ProofFailure[] {
  return result.scenarios.flatMap((scenario) =>
    scenario.checks.filter((check) => check.state === 'fail').map((check) => ({ scenario, check }))
  );
}

/** The failures that a fix session can work on: the fix agent did not say that they are not defects. */
export function listFixableProofFailures(result: StoredProofResult): ProofFailure[] {
  return listProofFailures(result).filter(({ check }) => !check.notDefectReason);
}

const FIX_STOP_TEXT: Partial<Record<ProofFixStopReason, string>> = {
  limit: 'the limit for fix sessions was reached',
  not_a_defect: 'the fix agent says that the remaining failures are not defects',
  no_change: 'the last fix session changed no code',
  fix_error: 'the last fix session ended with an error',
  post_apply_failed: 'a required command failed after the last fix session',
  proof_error: 'the proof run after the last fix session did not finish correctly',
  shutdown: 'the run was interrupted',
};

/**
 * Says what occurred to the failures of a result, for the report, the plan note, the PR, and the
 * web page. Returns undefined when no check failed.
 */
export function getProofFailureSentence(result: StoredProofResult): string | undefined {
  if (listProofFailures(result).length === 0) {
    return undefined;
  }
  if (!result.fixLoop) {
    return 'Proof found failures.';
  }
  const { sessions, stopReason } = result.fixLoop;
  const reason = FIX_STOP_TEXT[stopReason];
  return `tim was not able to fix all failures that proof found. It ran ${sessions} fix ${sessions === 1 ? 'session' : 'sessions'}${reason ? `, and stopped because ${reason}` : ''}.`;
}

/** The line that the CLI prints after a run. */
export function formatProofResultLine(result: StoredProofResult): string {
  return `Proof result: ${PROOF_OVERALL_LABELS[getProofOverallResult(result)]} (${formatProofCheckCounts(countProofChecks(result))})`;
}

/** True when the check ran, or when the agent found out why it cannot run. */
export function isProofCheckFinished(check: StoredProofCheck): boolean {
  return check.state !== 'not_verified' || check.reason !== 'not_attempted';
}

export function listProofGaps(result: StoredProofResult): ProofGap[] {
  return result.scenarios.flatMap((scenario) =>
    scenario.checks
      .filter((check) => check.state === 'not_verified')
      .map((check) => ({ scenario, check }))
  );
}
