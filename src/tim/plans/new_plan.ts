import type { Database } from 'bun:sqlite';

import type { TimConfig } from '../configSchema.js';
import { previewNextPlanId, reserveNextPlanId } from '../db/project.js';
import type { ProjectContext } from '../plan_materialize.js';
import type { PlanSchema } from '../planSchema.js';
import { preparePlanForWrite, writePlanFile } from '../plans.js';
import { resolveWriteMode, usesPlanIdReserve } from '../sync/write_mode.js';
import { ensureReferences } from '../utils/references.js';

/** Get the ID for a new plan, and make a plan object with the usual defaults. This writes no plan. */
export function createPlanStub(
  db: Database,
  config: TimConfig,
  projectContext: ProjectContext,
  fields: Partial<Omit<PlanSchema, 'id'>>
): PlanSchema {
  const { repository, maxNumericId } = projectContext;
  const getNextId = usesPlanIdReserve(resolveWriteMode(config))
    ? reserveNextPlanId
    : previewNextPlanId;
  const { startId } = getNextId(db, repository.repositoryId, maxNumericId, 1, repository.remoteUrl);
  const now = new Date().toISOString();
  return {
    id: startId,
    uuid: crypto.randomUUID(),
    title: '',
    goal: '',
    details: '',
    status: 'pending',
    priority: 'medium',
    temp: false,
    simple: false,
    epic: false,
    createdAt: now,
    updatedAt: now,
    tasks: [],
    tags: [],
    ...fields,
  };
}

/** Add the references of a new plan. The map also has the new plan. */
export function prepareNewPlan(
  plan: PlanSchema,
  projectContext: ProjectContext
): { plan: PlanSchema; planIdToUuid: Map<number, string> } {
  const planIdToUuid = new Map(projectContext.planIdToUuid).set(plan.id, plan.uuid!);
  return {
    plan: preparePlanForWrite(ensureReferences(plan, { planIdToUuid }).updatedPlan),
    planIdToUuid,
  };
}

/** Write a new plan that has no parent to the database, through the sync routing. */
export async function writeNewPlan(
  plan: PlanSchema,
  options: { config: TimConfig; repoRoot: string; projectContext: ProjectContext }
): Promise<void> {
  await writePlanFile(null, prepareNewPlan(plan, options.projectContext).plan, {
    cwdForIdentity: options.repoRoot,
    context: options.projectContext,
    config: options.config,
  });
}
