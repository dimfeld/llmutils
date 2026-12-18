import { withPlanAutoSync } from '../plan_materialize.js';
import { resolvePlanByUuid, writePlanFile } from '../plans.js';
import { PROOF_FAILURE_MARKERS, removeMarkedBlock, setMarkedBlockAtStart } from './marked_block.js';
import { getProofFailureSentence, listOpenProofFailures } from './outcome.js';
import { scenarioLabel } from './report.js';
import type { StoredProofResult } from './results_schema.js';

/**
 * The text of the note block, or undefined when the result has no open failure. A failure that the
 * user accepted by hand is not open.
 */
export function buildProofNoteText(result: StoredProofResult): string | undefined {
  const sentence = getProofFailureSentence(result);
  if (!sentence) {
    return undefined;
  }
  const scenarios = new Set(
    listOpenProofFailures(result).map(({ scenario }) => scenarioLabel(scenario))
  );
  return [
    `**Proof result: Failed.** ${sentence}`,
    `Failed scenarios:\n\n${[...scenarios].map((label) => `- ${label}`).join('\n')}`,
  ].join('\n\n');
}

/**
 * Puts the block at the start of the note, replaces it, or removes it when `text` is undefined. The
 * other text of the note does not change.
 */
export function setProofNoteBlock(note: string, text: string | undefined): string {
  return text === undefined
    ? removeMarkedBlock(note, PROOF_FAILURE_MARKERS)
    : setMarkedBlockAtStart(note, PROOF_FAILURE_MARKERS, text);
}

/** Makes the plan note agree with the proof result. Does not write the plan without a change. */
export async function updatePlanProofNote(
  planUuid: string,
  repoRoot: string,
  result: StoredProofResult
): Promise<void> {
  const { plan } = await resolvePlanByUuid(planUuid, repoRoot);
  await withPlanAutoSync(plan.id, repoRoot, async () => {
    // Read again, because the sync can bring in a note from the plan file.
    const current = await resolvePlanByUuid(planUuid, repoRoot);
    const note = current.plan.note ?? '';
    const nextNote = setProofNoteBlock(note, buildProofNoteText(result));
    if (nextNote === note) {
      return;
    }
    await writePlanFile(
      current.planPath,
      { ...current.plan, note: nextNote, updatedAt: new Date().toISOString() },
      { cwdForIdentity: repoRoot }
    );
  });
}
