/** Why an epic needs a proof run. */
export type EpicProofReason = 'no_result' | 'stale' | 'failed' | 'not_verified';

export const EPIC_PROOF_REASON_LABELS: Record<EpicProofReason, string> = {
  no_result: 'No proof yet',
  stale: 'Proof is stale',
  failed: 'Proof failed',
  not_verified: 'Proof not verified',
};

/** An epic whose child plans are all implemented and reviewed, and that needs a proof run. */
export interface EpicReadyForProof {
  planUuid: string;
  planId: number;
  title: string | null;
  projectId: number;
  reason: EpicProofReason;
  /** The number of plans that the proof run covers. */
  planCount: number;
  /** All work is merged, so `tim proof --fix` is not possible. */
  merged: boolean;
  /** Information about the open PRs of the child plans. It does not block the proof run. */
  hints: {
    unresolvedThreads: number;
    failingPrs: number;
    unapprovedPrs: number;
  };
}

/** The hints as short texts, without the hints that do not apply. */
export function getEpicProofHints(epic: Pick<EpicReadyForProof, 'merged' | 'hints'>): string[] {
  const { unresolvedThreads, failingPrs, unapprovedPrs } = epic.hints;
  const plural = (count: number, noun: string): string =>
    `${count} ${noun}${count === 1 ? '' : 's'}`;
  return [
    ...(epic.merged ? ['Already merged'] : []),
    ...(unresolvedThreads > 0 ? [plural(unresolvedThreads, 'unresolved thread')] : []),
    ...(failingPrs > 0 ? [`CI failing on ${plural(failingPrs, 'PR')}`] : []),
    ...(unapprovedPrs > 0 ? [`${plural(unapprovedPrs, 'PR')} not approved`] : []),
  ];
}
