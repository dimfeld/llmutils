import { withPlanAutoSync } from '../plan_materialize.js';
import { resolvePlanByUuid, writePlanFile } from '../plans.js';
import { getProofFailureSentence, listProofFailures } from './outcome.js';
import { scenarioLabel } from './report.js';
import type { StoredProofResult } from './results_schema.js';

export const PROOF_NOTE_START = '<!-- tim:proof-failures:start -->';
export const PROOF_NOTE_END = '<!-- tim:proof-failures:end -->';

const SEPARATOR = '\n\n';

/** The text of the note block, or undefined when the result has no failure. */
export function buildProofNoteText(result: StoredProofResult): string | undefined {
  const sentence = getProofFailureSentence(result);
  if (!sentence) {
    return undefined;
  }
  const scenarios = new Set(
    listProofFailures(result).map(({ scenario }) => scenarioLabel(scenario))
  );
  return [
    `**Proof result: Failed.** ${sentence}`,
    `Failed scenarios:\n\n${[...scenarios].map((label) => `- ${label}`).join('\n')}`,
  ].join('\n\n');
}

/** Returns the note without the block. A marker without its partner is text of the user. */
function removeProofNoteBlock(note: string): string {
  let end = note.indexOf(PROOF_NOTE_END);
  while (end !== -1) {
    const start = note.lastIndexOf(PROOF_NOTE_START, end);
    if (start !== -1) {
      const before = note.slice(0, start);
      const after = note.slice(end + PROOF_NOTE_END.length);
      // tim adds the separator only between the block at the start and the text of the user.
      return before === '' && after.startsWith(SEPARATOR)
        ? after.slice(SEPARATOR.length)
        : before + after;
    }
    end = note.indexOf(PROOF_NOTE_END, end + PROOF_NOTE_END.length);
  }
  return note;
}

/**
 * Puts the block at the start of the note, replaces it, or removes it when `text` is undefined. The
 * other text of the note does not change.
 */
export function setProofNoteBlock(note: string, text: string | undefined): string {
  const userText = removeProofNoteBlock(note);
  if (text === undefined) {
    return userText;
  }
  const block = `${PROOF_NOTE_START}\n${text}\n${PROOF_NOTE_END}`;
  return userText ? `${block}${SEPARATOR}${userText}` : block;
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
