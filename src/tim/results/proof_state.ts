// Gets the proof state owned by the server before a remote host reads it.

import type { Database } from 'bun:sqlite';

import { warn } from '../../logging.js';
import { getDatabase } from '../db/database.js';
import { getPlanByUuid } from '../db/plan.js';
import { replaceProofManualChecks } from '../db/proof_manual_check.js';
import { storeServerProofRun } from '../db/proof_run.js';
import type { ProofStateResponse } from '../plan_server/api_schema.js';
import { getPlanServer } from '../plan_server/mode.js';
import { getPendingResult } from './pending.js';
import { sendPendingResults } from './send.js';

const warned = new WeakMap<Database, boolean>();

function warnOnce(db: Database, error: unknown): void {
  if (warned.get(db)) return;
  warned.set(db, true);
  const message = error instanceof Error ? error.message : String(error);
  warn(`Could not get proof state from the tim server: ${message}. Using local proof data.`);
}

/** Refreshes the server-owned proof state. A failure keeps the local rows and never stops proof. */
export async function refreshProofState(planUuid: string): Promise<void> {
  let db: Database | null = null;
  try {
    const currentDb = getDatabase();
    db = currentDb;
    const server = getPlanServer(currentDb);
    if (!server) return;

    await sendPendingResults(currentDb, { kinds: ['proof-run'], retry: false });
    const state = await server.getProofState({ planUuid });
    currentDb.transaction(() => storeProofState(currentDb, planUuid, state)).immediate();
    warned.set(currentDb, false);
  } catch (err) {
    if (db) warnOnce(db, err);
    else {
      warn(
        `Could not get proof state from the tim server: ${String(err)}. Using local proof data.`
      );
    }
  }
}

function storeProofState(db: Database, planUuid: string, state: ProofStateResponse): void {
  const plan = getPlanByUuid(db, planUuid);
  if (!plan) return;

  if (state.run && !getPendingResult(db, 'proof-run', state.run.runId)) {
    const stored = storeServerProofRun(db, {
      runId: state.run.runId,
      planUuid,
      projectId: plan.project_id,
      overall: state.run.overall,
      result: state.run.result,
      runError: state.run.runError,
      checkedCommit: state.run.checkedCommit,
      baseCommit: state.run.baseCommit,
      patchFiles: state.run.patchFiles,
      createdAt: state.run.createdAt,
    });
    if (!stored) throw new Error(`Proof run ${state.run.runId} belongs to a different plan.`);
  }

  const updateTime = db.prepare(
    `UPDATE proof_run SET created_at = ?
     WHERE run_id = ? AND plan_uuid = ?
       AND NOT EXISTS (
         SELECT 1 FROM pending_result
         WHERE kind = 'proof-run' AND record_uuid = proof_run.run_id
       )`
  );
  for (const { runId, createdAt } of state.runTimes) {
    updateTime.run(createdAt, runId, planUuid);
  }

  replaceProofManualChecks(db, planUuid, plan.project_id, state.manualChecks);
}
