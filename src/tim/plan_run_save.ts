import { copyFile, mkdir } from 'node:fs/promises';
import * as path from 'node:path';
import { getTimDataDir } from '../common/config_paths.js';
import type { TimConfig } from './configSchema.js';
import { getDatabase } from './db/database.js';
import { getPlanByUuid } from './db/plan.js';
import { retryOnSqliteBusy } from './db/sqlite_retry.js';
import {
  getMaterializedPlanPath,
  getShadowPlanPath,
  syncMaterializedPlan,
} from './plan_materialize.js';
import type { PlanSchema } from './planSchema.js';
import { resolvePlanByNumericId } from './plans.js';
import { SyncWriteConflictError } from './sync/errors.js';
import type { SyncPlanSetScalarPayload } from './sync/types.js';
import { getProjectUuidForId, writePlanSetScalar } from './sync/write_router.js';

/**
 * Saves the materialized plan file after a coding agent worked on it, and returns the plan from
 * the database. Only the edits of the file are written, so changes that were made elsewhere during
 * the run stay. Callers must use the returned plan and not the file.
 *
 * When the save fails, this copies the plan file and its shadow file to the tim data directory,
 * because the workspace cleanup deletes them. The error gives the location of the copies.
 */
export async function savePlanFileAfterRun(
  planId: number,
  repoRoot: string,
  options: { config: TimConfig }
): Promise<PlanSchema> {
  try {
    await retryOnSqliteBusy(
      () => syncMaterializedPlan(planId, repoRoot, { config: options.config }),
      { label: 'post-execution plan sync' }
    );
  } catch (err) {
    const copies = await copyUnsavedPlanFiles(planId, repoRoot);
    throw new Error(unsavedPlanMessage(planId, err, copies), { cause: err });
  }

  return (await resolvePlanByNumericId(planId, repoRoot)).plan;
}

/** Writes one single-value field of a plan to the database. This does not change the plan file. */
export async function setPlanFieldAfterRun(
  planUuid: string,
  field: SyncPlanSetScalarPayload['field'],
  value: SyncPlanSetScalarPayload['value'],
  config: TimConfig
): Promise<void> {
  const db = getDatabase();
  const planRow = getPlanByUuid(db, planUuid);
  if (!planRow) {
    throw new Error(`Plan ${planUuid} was not found in the database`);
  }
  await writePlanSetScalar(db, config, getProjectUuidForId(db, planRow.project_id), {
    planUuid,
    field,
    value,
    baseRevision: planRow.revision,
  });
}

type UnsavedPlanCopies = {
  planFile: string | null;
  beforeEditsFile: string | null;
};

async function copyUnsavedPlanFiles(planId: number, repoRoot: string): Promise<UnsavedPlanCopies> {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const directory = path.join(getTimDataDir(), 'unsaved-plans', `${planId}-${timestamp}`);

  return {
    planFile: await copyIfExists(
      getMaterializedPlanPath(repoRoot, planId),
      path.join(directory, `${planId}.plan.md`)
    ),
    beforeEditsFile: await copyIfExists(
      getShadowPlanPath(repoRoot, planId),
      path.join(directory, `${planId}.before-edits.plan.md`)
    ),
  };
}

async function copyIfExists(source: string, target: string): Promise<string | null> {
  if (!(await Bun.file(source).exists())) {
    return null;
  }
  await mkdir(path.dirname(target), { recursive: true });
  await copyFile(source, target);
  return target;
}

function unsavedPlanMessage(planId: number, err: unknown, copies: UnsavedPlanCopies): string {
  // The outer message of a conflict tells the user to edit the workspace files, which the
  // workspace cleanup deletes. The engine error in `cause` has only the reason.
  const source = err instanceof SyncWriteConflictError && err.cause ? err.cause : err;
  const reason = source instanceof Error ? source.message : String(source);

  const lines = [`The edits in the file of plan ${planId} were not saved: ${reason}`];
  if (copies.planFile) {
    lines.push(`Copy of the plan file with the edits: ${copies.planFile}`);
    if (copies.beforeEditsFile) {
      lines.push(
        `Copy of the text before the edits: ${copies.beforeEditsFile}`,
        'The difference between the two copies is the edits of the run.'
      );
    }
    lines.push(
      `To apply the edits, run \`tim materialize ${planId}\`, make the edits from the copy in the ` +
        `materialized file, and run \`tim sync ${planId}\`.`
    );
  }
  lines.push('The code changes of the run are not affected.');
  return lines.join('\n');
}
