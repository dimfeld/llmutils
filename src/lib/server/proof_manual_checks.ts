import type { Database } from 'bun:sqlite';

import { updatePlanMetadataFromWeb } from '$lib/server/plan_metadata.js';
import { getPlanByUuid, type PlanRow } from '$tim/db/plan.js';
import {
  deleteProofManualCheck,
  upsertProofManualCheck,
  type ProofManualCheckKind,
} from '$tim/db/proof_manual_check.js';
import { readLatestProofRun, type ProofRun } from '$tim/db/proof_run.js';
import { planRowToSchemaInput } from '$tim/plans_db.js';
import { computeTargetPatch, findProofComparisonTarget } from '$tim/proof/comparison_target.js';
import { loadProofDisplay } from '$tim/proof/display.js';
import { findProofCheck, MANUAL_CHECK_STATE } from '$tim/proof/manual_checks.js';
import { buildProofNoteText, setProofNoteBlock } from '$tim/proof/plan_note.js';
import { updateProofResultInPr } from '$tim/proof/pr_body_update.js';

/** An error with an HTTP status for the remote commands. */
export class ProofManualCheckError extends Error {
  constructor(
    readonly status: 400 | 404,
    message: string
  ) {
    super(message);
    this.name = 'ProofManualCheckError';
  }
}

function requirePlan(db: Database, planUuid: string): PlanRow {
  const plan = getPlanByUuid(db, planUuid);
  if (!plan) {
    throw new ProofManualCheckError(404, 'Plan not found');
  }
  return plan;
}

function requireRun(db: Database, planUuid: string): ProofRun {
  const read = readLatestProofRun(db, planUuid);
  if (!read || !('run' in read)) {
    throw new ProofManualCheckError(400, 'The plan has no readable proof result');
  }
  return read.run;
}

/**
 * Makes the plan note and the PR description agree with the result and the manual checks. An error
 * is only a warning, because the manual check is already saved.
 */
async function updateNoteAndPr(db: Database, planUuid: string): Promise<void> {
  try {
    const display = await loadProofDisplay(db, { planUuid });
    const plan = getPlanByUuid(db, planUuid);
    if (display && plan) {
      const note = plan.note ?? '';
      const nextNote = setProofNoteBlock(note, buildProofNoteText(display.result));
      if (nextNote !== note) {
        await updatePlanMetadataFromWeb(db, {
          projectId: plan.project_id,
          planUuid,
          note: nextNote,
        });
      }
    }
  } catch (err) {
    console.warn(`[proof] Could not update the plan note of ${planUuid}:`, err);
  }

  try {
    const plan = getPlanByUuid(db, planUuid);
    if (plan) {
      await updateProofResultInPr(planRowToSchemaInput(plan, [], [], []));
    }
  } catch (err) {
    console.warn(`[proof] Could not update the PR description of ${planUuid}:`, err);
  }
}

export interface AddProofManualCheckInput {
  planUuid: string;
  scenarioId: string;
  checkTitle: string;
  kind: ProofManualCheckKind;
  note: string;
}

/**
 * Records that the user checked a gap by hand, or accepted a failure. The check must be in the
 * newest result with the matching state. The checked patch is the code that the plan page compares
 * with. It is null when tim cannot make it, and the manual check then does not apply.
 */
export async function addProofManualCheck(
  db: Database,
  input: AddProofManualCheckInput
): Promise<void> {
  const plan = requirePlan(db, input.planUuid);
  const run = requireRun(db, input.planUuid);
  const note = input.note.trim();
  if (!note) {
    throw new ProofManualCheckError(400, 'A note is necessary');
  }
  const found = findProofCheck(run.result, input.scenarioId, input.checkTitle);
  if (!found || found.check.state !== MANUAL_CHECK_STATE[input.kind]) {
    throw new ProofManualCheckError(
      400,
      input.kind === 'accepted'
        ? 'The newest proof result has no failed check with this title'
        : 'The newest proof result has no gap with this title'
    );
  }

  const lookup = await findProofComparisonTarget(db, { planUuid: input.planUuid });
  const patch = lookup && 'target' in lookup ? await computeTargetPatch(lookup.target) : null;
  upsertProofManualCheck(db, {
    planUuid: input.planUuid,
    projectId: plan.project_id,
    scenarioId: found.scenario.id,
    checkTitle: found.check.title,
    kind: input.kind,
    note,
    runId: run.runId,
    scenarioCheckedByRunId: found.scenario.checkedByRunId ?? null,
    headCommit: patch?.headCommit ?? null,
    baseCommit: patch?.baseCommit ?? null,
    patchFiles: patch?.patchFiles ?? null,
  });
  await updateNoteAndPr(db, input.planUuid);
}

export async function removeProofManualCheck(
  db: Database,
  input: { planUuid: string; scenarioId: string; checkTitle: string }
): Promise<void> {
  requirePlan(db, input.planUuid);
  if (!deleteProofManualCheck(db, input.planUuid, input.scenarioId, input.checkTitle)) {
    throw new ProofManualCheckError(404, 'The manual check does not exist');
  }
  await updateNoteAndPr(db, input.planUuid);
}
