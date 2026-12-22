// The remote mode of the write router: sends plan writes to the tim server, and then puts the new
// state in the local copy. The router imports this module, so do not import `write_router.ts` here.

import type { Database } from 'bun:sqlite';

import { warn } from '../../logging.js';
import { getPlanCopyProject } from '../db/plan_copy.js';
import type { ApplyOperationOptions, ApplyOperationResult } from '../sync/apply_types.js';
import { SyncWriteConflictError } from '../sync/errors.js';
import type { SyncOperationBatchEnvelope } from '../sync/types.js';
import type { PlanServerClient, PlanWriteAnswer } from './client.js';
import { mergePlanWriteResponse, refreshPlanData } from './refresh.js';

/**
 * Applies a batch on the server and updates the copy. Returns one result for each operation. If
 * the server does not save the batch, the copy keeps its state. But after a conflict, the copy gets
 * the current server data, so that the user sees the change that caused the conflict.
 */
export async function sendPlanWrite(
  db: Database,
  client: PlanServerClient,
  batch: SyncOperationBatchEnvelope,
  applyOptions?: ApplyOperationOptions
): Promise<ApplyOperationResult[]> {
  const { projectUuid } = batch.operations[0];
  const { generation } = getPlanCopyProject(db, projectUuid);

  let answer: PlanWriteAnswer;
  try {
    answer = await client.writePlans({ batch, applyOptions });
  } catch (err) {
    if (err instanceof SyncWriteConflictError) {
      await refreshProject(db, projectUuid, 'The write had a conflict');
    }
    throw err;
  }

  await mergePlanWriteResponse(db, answer.response, generation);
  if (answer.attempts > 1) {
    // An earlier attempt can have saved the change. The response then does not contain the other
    // plans that changed, for example the parent of a new plan.
    await refreshProject(db, projectUuid, 'The change was saved');
  }
  return answer.response.results;
}

/** A failure gives only a warning, because the result of the write is already known. */
async function refreshProject(db: Database, projectUuid: string, result: string): Promise<void> {
  try {
    await refreshPlanData(db, { projects: [{ projectUuid }] });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    warn(`${result}, but the refresh of the local copy failed: ${reason}`);
  }
}
