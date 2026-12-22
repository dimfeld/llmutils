import type { ProofRun, ProofRunReadResult } from '../db/proof_run.js';
import type { ProofCurrency } from './currency.js';
import {
  countProofChecks,
  getProofFailureSentence,
  countManualChecks,
  countOpenProofGaps,
  getProofDisplayResult,
  isProofScopeFixable,
  listFixableProofFailures,
  listOpenProofFailures,
  listProofFailures,
  type ProofCheckCounts,
  type ProofDisplayResult,
} from './outcome.js';

/** The newest proof result of a plan, for the plan and PR pages. */
export interface ProofResultSummary {
  kind: 'result';
  runId: string;
  /** The result with the valid manual checks, when the caller applied them. */
  overall: ProofDisplayResult;
  counts: ProofCheckCounts;
  /** The time of the run. */
  createdAt: string;
  /** The number of fix sessions for this result. */
  fixSessions: number;
  /** What occurred to the failures. Absent when no check failed. */
  failureSentence?: string;
  /** True when the fix agent gave a not-a-defect reason for each failed check. */
  allFailuresDismissed?: true;
  /** The failures that a fix session can work on. 0 when tim cannot fix the code of an epic. */
  fixableFailures: number;
  /** The failures that the user did not accept by hand. */
  openFailures: number;
  /** The gaps that the user did not check by hand. */
  openGaps: number;
  /** The number of valid manual checks. */
  manualChecks: number;
  /** Is the result valid for the current code? Absent until the web server compared it. */
  currency?: ProofCurrency;
}

/** The newest run has a stored result that tim cannot read. */
export interface ProofUnreadableSummary {
  kind: 'unreadable';
  runId: string;
  createdAt: string;
}

/** The plan has proof artifacts from before tim stored structured results. */
export interface ProofOldArtifactsSummary {
  kind: 'old_artifacts';
}

export type ProofSummary = ProofResultSummary | ProofUnreadableSummary | ProofOldArtifactsSummary;

export function summarizeProofRun(
  run: Pick<ProofRun, 'runId' | 'result' | 'createdAt'>
): ProofResultSummary {
  const failureSentence = getProofFailureSentence(run.result);
  const overall = getProofDisplayResult(run.result);
  const allFailuresDismissed =
    overall === 'failed' &&
    listProofFailures(run.result).every(({ check }) => Boolean(check.notDefectReason));
  return {
    kind: 'result',
    runId: run.runId,
    overall,
    counts: countProofChecks(run.result),
    createdAt: run.createdAt,
    fixSessions: run.result.fixLoop?.sessions ?? 0,
    ...(failureSentence ? { failureSentence } : {}),
    ...(allFailuresDismissed ? { allFailuresDismissed } : {}),
    fixableFailures: isProofScopeFixable(run.result.scope)
      ? listFixableProofFailures(run.result).length
      : 0,
    openFailures: listOpenProofFailures(run.result).length,
    openGaps: countOpenProofGaps(run.result),
    manualChecks: countManualChecks(run.result),
  };
}

/** Returns undefined when the plan has no proof run and no proof artifact. */
export function buildProofSummary(
  read: ProofRunReadResult | null | undefined,
  hasProofArtifacts: boolean
): ProofSummary | undefined {
  if (read && 'run' in read) {
    return summarizeProofRun(read.run);
  }
  if (read) {
    return { kind: 'unreadable', runId: read.runId, createdAt: read.createdAt };
  }
  return hasProofArtifacts ? { kind: 'old_artifacts' } : undefined;
}
