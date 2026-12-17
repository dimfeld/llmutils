import type { CorrectClassRow } from '../db/correct.js';
import {
  defectsAfter,
  defectsInRange,
  evidencePrs,
  MIN_EVIDENCE_PRS,
  type RankFinding,
} from './rank.js';

/**
 * - `proposed`: waits for the first decision of the user.
 * - `accepted`: a plan exists, so the class needs no decision.
 * - `returned`: new evidence appeared after the check was added.
 * - `shown-again`: the user rejected the class, and it has sufficient new evidence.
 * - `hidden`: rejected or completed, without sufficient new evidence.
 */
export type ClassVisibilityStatus = 'proposed' | 'accepted' | 'returned' | 'shown-again' | 'hidden';

export interface ClassVisibility {
  status: ClassVisibilityStatus;
  /** For a rejected or completed class, the PRs that became evidence after that time. */
  newEvidence: string[];
}

/** PRs with new defects after a time, without the PRs that were evidence before it. */
function newEvidencePrs(
  findings: readonly RankFinding[],
  kind: CorrectClassRow['kind'],
  after: Date
): string[] {
  // The end of a range is exclusive, and a finding at the time of the decision is not new.
  const before = defectsInRange(findings, {
    since: new Date(0),
    until: new Date(after.getTime() + 1),
  });
  const known = new Set(evidencePrs(before, kind));
  return evidencePrs(defectsAfter(findings, after), kind).filter((pr) => !known.has(pr));
}

/**
 * Decide if the user must see a class. `findings` are all stored findings of the class, not only
 * those in the time range of a run. New evidence uses the kind that the user decided on.
 */
export function getClassVisibility(
  item: Pick<CorrectClassRow, 'state' | 'kind' | 'permanent' | 'decided_at' | 'completed_at'>,
  findings: readonly RankFinding[]
): ClassVisibility {
  if (item.state === 'proposed' || item.state === 'accepted') {
    return { status: item.state, newEvidence: [] };
  }
  // The commands that set these states also set the time.
  const after = item.state === 'completed' ? item.completed_at : item.decided_at;
  if (after === null || (item.state === 'rejected' && item.permanent)) {
    return { status: 'hidden', newEvidence: [] };
  }
  const newEvidence = newEvidencePrs(findings, item.kind, new Date(after));
  if (item.state === 'completed') {
    return { status: newEvidence.length > 0 ? 'returned' : 'hidden', newEvidence };
  }
  const isShown = newEvidence.length >= MIN_EVIDENCE_PRS;
  return { status: isShown ? 'shown-again' : 'hidden', newEvidence };
}
