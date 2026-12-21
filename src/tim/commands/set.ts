import { getGitRoot } from '../../common/git.js';
import { log } from '../../logging.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { getDatabase } from '../db/database.js';
import { getPlanByPlanId, type PlanRow } from '../db/plan.js';
import {
  getMaterializedPlanPath,
  materializePlan,
  requireExistingProjectContext,
  resolveProjectContext,
  syncMaterializedPlan,
  withPlanAutoSync,
  type ProjectContext,
} from '../plan_materialize.js';
import { updatePlanProperties } from '../planPropertiesUpdater.js';
import type { PlanSchema, Priority } from '../planSchema.js';
import { resolveRepoRoot } from '../plan_repo_root.js';
import {
  applyPlanWritePostCommitUpdates,
  preparePlanForWrite,
  resolvePlanByNumericId,
  resolvePlanByUuid,
  routePlanWriteIntoBatch,
  writePlanFile,
} from '../plans.js';
import { invertPlanIdToUuidMap, planRowForTransaction } from '../plans_db.js';
import { checkAndMarkParentDone } from '../plans/parent_cascade.js';
import { isPlanRunnable, isWorkComplete } from '../plans/plan_state_utils.js';
import { resolveWritablePath } from '../plans/resolve_writable_path.js';
import { ensureReferences } from '../utils/references.js';
import { findPlanFileOnDiskAsync } from '../plans/find_plan_file.js';
import { generateBranchNameFromPlan } from './branch.js';
import { beginSyncBatch } from '../sync/write_router.js';

export interface SetOptions {
  priority?: Priority;
  status?: PlanSchema['status'];
  dependsOn?: number[];
  noDependsOn?: number[];
  parent?: number;
  noParent?: boolean;
  basePlan?: number;
  noBasePlan?: boolean;
  discoveredFrom?: number;
  noDiscoveredFrom?: boolean;
  note?: string;
  issue?: string[];
  noIssue?: string[];
  doc?: string[];
  noDoc?: string[];
  assign?: string;
  noAssign?: boolean;
  tag?: string[];
  noTag?: string[];
  epic?: boolean;
  noEpic?: boolean;
  simple?: boolean;
  planned?: boolean;
  details?: string;
  baseBranch?: string;
  noBaseBranch?: boolean;
  baseCommit?: string;
  noBaseCommit?: boolean;
  baseChangeId?: string;
  noBaseChangeId?: boolean;
}

/** Returns why a plan cannot enter the automatic queue, or null when it can. */
function getQueueBlockReason(plan: PlanSchema): string | null {
  if (plan.epic) {
    return 'it is an epic';
  }
  if (isWorkComplete(plan)) {
    return `its status is ${plan.status}`;
  }
  if (!isPlanRunnable(plan)) {
    return 'it is not planned or simple';
  }
  return null;
}

export async function handleSetCommand(
  planId: number,
  options: SetOptions,
  globalOpts: any
): Promise<void> {
  const config = await loadEffectiveConfig(globalOpts?.config);
  const repoRoot = await resolveRepoRoot(globalOpts?.config, (await getGitRoot()) || process.cwd());
  const initialPlan = await resolvePlanByNumericId(planId, repoRoot);
  const resolvedPlanUuid = initialPlan.plan.uuid;

  await withPlanAutoSync(initialPlan.plan.id, repoRoot, async () => {
    let context = requireExistingProjectContext(await resolveProjectContext(repoRoot));
    const target = resolvedPlanUuid
      ? await resolvePlanByUuid(resolvedPlanUuid, repoRoot, { context })
      : await resolvePlanByNumericId(planId, repoRoot, { context });
    const planRow = getRequiredPlanRow(context, target.plan.id);
    const outputPath = await resolveWritablePath(planRow, repoRoot);

    const plan = target.plan;
    let modified = false;
    let oldParentIdToUpdate: number | undefined;
    let newParentIdToUpdate: number | undefined;

    if (options.priority) {
      plan.priority = options.priority;
      modified = true;
      log(`Updated priority to ${options.priority}`);
    }

    if (options.dependsOn?.length) {
      const dependencies = new Set(plan.dependencies ?? []);
      for (const dep of options.dependsOn) {
        if (!context.planIdToUuid.has(dep)) {
          throw new Error(`Dependency plan ${dep} not found`);
        }
        if (!dependencies.has(dep)) {
          dependencies.add(dep);
          modified = true;
          log(`Added dependency: ${dep}`);
        } else {
          log(`Dependency already exists: ${dep}`);
        }
      }
      plan.dependencies = [...dependencies];
    }

    if (options.noDependsOn?.length && plan.dependencies?.length) {
      const originalLength = plan.dependencies.length;
      plan.dependencies = plan.dependencies.filter((dep) => !options.noDependsOn!.includes(dep));
      if (plan.dependencies.length < originalLength) {
        modified = true;
        log(`Removed ${originalLength - plan.dependencies.length} dependencies`);
      }
    }

    if (options.parent !== undefined || options.noParent) {
      const currentPlanId = plan.id;
      const currentParentId = plan.parent;

      if (options.parent !== undefined) {
        if (!context.planIdToUuid.has(options.parent)) {
          throw new Error(`Parent plan with ID ${options.parent} not found`);
        }
        await syncIfMaterialized(options.parent, repoRoot);
        if (currentParentId !== undefined && currentParentId !== options.parent) {
          await syncIfMaterialized(currentParentId, repoRoot);
        }

        context = requireExistingProjectContext(await resolveProjectContext(repoRoot));
        if (wouldCreateParentCycle(context, options.parent, currentPlanId)) {
          throw new Error(`Setting parent ${options.parent} would create a circular dependency`);
        }

        if (currentParentId !== undefined && currentParentId !== options.parent) {
          oldParentIdToUpdate = currentParentId;
          log(`Removed ${currentPlanId} from old parent ${currentParentId}'s dependencies`);
        }

        if (currentParentId !== options.parent) {
          newParentIdToUpdate = options.parent;
          plan.parent = options.parent;
          modified = true;
          log(`Set parent to ${options.parent}`);
          log(`Updated parent plan ${options.parent} to include dependency on ${currentPlanId}`);
        }
      }

      if (options.noParent) {
        if (plan.parent !== undefined) {
          await syncIfMaterialized(plan.parent, repoRoot);
          oldParentIdToUpdate = plan.parent;
          delete plan.parent;
          modified = true;
          log('Removed parent');
        } else {
          log('No parent to remove');
        }
      }
    }

    if (options.discoveredFrom !== undefined) {
      if (!context.planIdToUuid.has(options.discoveredFrom)) {
        throw new Error(`DiscoveredFrom plan ${options.discoveredFrom} not found`);
      }
      plan.discoveredFrom = options.discoveredFrom;
      modified = true;
      log(`Set discoveredFrom to ${options.discoveredFrom}`);
    } else if (options.noDiscoveredFrom) {
      if (plan.discoveredFrom !== undefined) {
        delete plan.discoveredFrom;
        modified = true;
        log('Removed discoveredFrom');
      } else {
        log('No discoveredFrom to remove');
      }
    }

    if (options.basePlan !== undefined) {
      const currentPlanId = plan.id;
      if (options.basePlan === currentPlanId) {
        throw new Error(`basePlan cannot refer to the current plan (${currentPlanId})`);
      }
      if (!context.planIdToUuid.has(options.basePlan)) {
        throw new Error(`Base plan ${options.basePlan} not found`);
      }
      if (plan.basePlan !== options.basePlan) {
        plan.basePlan = options.basePlan;
        modified = true;
        log(`Set basePlan to ${options.basePlan}`);
      } else {
        log(`basePlan is already ${options.basePlan}`);
      }
    } else if (options.noBasePlan) {
      if (plan.basePlan !== undefined) {
        delete plan.basePlan;
        modified = true;
        log('Removed basePlan');
      } else {
        log('No basePlan to remove');
      }
    }

    const needsTagConfig = Boolean(
      (options.tag && options.tag.length > 0) || (options.noTag && options.noTag.length > 0)
    );
    const propertiesModified = updatePlanProperties(
      plan,
      {
        issue: options.issue,
        doc: options.doc,
        assign: options.assign,
        tag: options.tag,
        noTag: options.noTag,
      },
      needsTagConfig ? config : undefined
    );
    if (propertiesModified) {
      modified = true;
    }

    if (options.noIssue?.length && plan.issue) {
      const originalLength = plan.issue.length;
      plan.issue = plan.issue.filter((url) => !options.noIssue!.includes(url));
      if (plan.issue.length < originalLength) {
        modified = true;
        log(`Removed ${originalLength - plan.issue.length} issue URLs`);
      }
    }

    if (options.noDoc?.length && plan.docs) {
      const originalLength = plan.docs.length;
      plan.docs = plan.docs.filter((doc) => !options.noDoc!.includes(doc));
      if (plan.docs.length < originalLength) {
        modified = true;
        log(`Removed ${originalLength - plan.docs.length} documentation paths`);
      }
    }

    if (options.noAssign) {
      if (plan.assignedTo !== undefined) {
        delete plan.assignedTo;
        modified = true;
        log('Removed assignedTo');
      } else {
        log('No assignedTo to remove');
      }
    }

    if (options.epic !== undefined) {
      plan.epic = options.epic;
      modified = true;
      log(`Set epic to ${options.epic}`);
    }

    if (options.noEpic) {
      if (plan.epic !== false) {
        plan.epic = false;
        modified = true;
        log('Set epic to false');
      } else {
        log('Epic is already false');
      }
    }

    if (options.simple !== undefined) {
      plan.simple = options.simple;
      modified = true;
      log(`Set simple to ${options.simple}`);
    }

    if (options.planned !== undefined) {
      if (options.planned) {
        plan.planGeneratedAt = new Date().toISOString();
        modified = true;
        log('Marked plan as planned');
      } else {
        if (plan.planGeneratedAt !== undefined) {
          delete plan.planGeneratedAt;
          modified = true;
        }
        log('Cleared the planned mark');
        if (plan.tasks?.length) {
          log('This plan still counts as planned because it has tasks.');
        }
      }
    }

    if (options.status === 'queued') {
      const queueBlockReason = getQueueBlockReason(plan);
      if (queueBlockReason) {
        throw new Error(`Plan ${plan.id} cannot be queued: ${queueBlockReason}.`);
      }
    }

    if (options.status) {
      plan.status = options.status;
      modified = true;
      log(`Updated status to ${options.status}`);
    }

    if (options.details !== undefined) {
      plan.details = options.details;
      modified = true;
      log(`Updated details`);
    }

    if (options.note !== undefined) {
      plan.note = options.note;
      modified = true;
      log(`Updated note`);
    }

    if (options.baseBranch !== undefined) {
      const effectiveBranch = plan.branch ?? generateBranchNameFromPlan(plan);
      if (options.baseBranch === effectiveBranch) {
        throw new Error(
          `Base branch "${options.baseBranch}" is the same as the plan's own branch. A plan cannot use its own branch as its base.`
        );
      }
      if (plan.baseBranch !== options.baseBranch) {
        // Clear stale tracking data since it refers to the merge-base with the old branch
        delete plan.baseCommit;
        delete plan.baseChangeId;
      }
      plan.baseBranch = options.baseBranch;
      modified = true;
      log(`Set baseBranch to ${options.baseBranch}`);
    }

    if (options.noBaseBranch) {
      if (
        plan.baseBranch !== undefined ||
        plan.baseCommit !== undefined ||
        plan.baseChangeId !== undefined
      ) {
        delete plan.baseBranch;
        delete plan.baseCommit;
        delete plan.baseChangeId;
        modified = true;
        log('Removed baseBranch and all base tracking fields');
      } else {
        log('No baseBranch to remove');
      }
    }

    if (options.baseCommit !== undefined) {
      plan.baseCommit = options.baseCommit;
      modified = true;
      log(`Set baseCommit to ${options.baseCommit}`);
    }

    if (options.noBaseCommit) {
      if (plan.baseCommit !== undefined) {
        delete plan.baseCommit;
        modified = true;
        log('Removed baseCommit');
      } else {
        log('No baseCommit to remove');
      }
    }

    if (options.baseChangeId !== undefined) {
      plan.baseChangeId = options.baseChangeId;
      modified = true;
      log(`Set baseChangeId to ${options.baseChangeId}`);
    }

    if (options.noBaseChangeId) {
      if (plan.baseChangeId !== undefined) {
        delete plan.baseChangeId;
        modified = true;
        log('Removed baseChangeId');
      } else {
        log('No baseChangeId to remove');
      }
    }

    if (!modified) {
      log('No changes made');
      return;
    }

    const parentIds = [oldParentIdToUpdate, newParentIdToUpdate];
    const parentMaterializedIds = await collectMaterializedIds(repoRoot, parentIds);
    const parentFileWrites = await collectLegacyFileWrites(context, repoRoot, parentIds);

    plan.updatedAt = new Date().toISOString();
    const db = getDatabase();
    const idToUuid = new Map(context.planIdToUuid);

    const childRow = getPlanByPlanId(db, context.projectId, plan.id);
    if (!childRow) {
      throw new Error(`Plan ${plan.id} not found`);
    }
    const { updatedPlan } = ensureReferences(plan, { planIdToUuid: idToUuid });
    // applyPlanSetParent updates plan_dependency for both parents and bumps
    // their updated_at, so parent plans only need explicit routing when an
    // additional edit is needed, such as flipping the new parent's status.
    const routedPlans: PlanSchema[] = [preparePlanForWrite(updatedPlan)];
    const routeOptions = new Map<
      string,
      { existingRow?: PlanRow | null; currentPlan?: PlanSchema }
    >();

    if (oldParentIdToUpdate !== undefined) {
      const oldParentRow = getPlanByPlanId(db, context.projectId, oldParentIdToUpdate);
      if (!oldParentRow) {
        throw new Error(`Plan ${oldParentIdToUpdate} not found`);
      }
    }

    if (newParentIdToUpdate !== undefined) {
      const newParentRow = getPlanByPlanId(db, context.projectId, newParentIdToUpdate);
      if (!newParentRow) {
        throw new Error(`Plan ${newParentIdToUpdate} not found`);
      }
      const newParentPlan = planRowForTransaction(newParentRow, invertPlanIdToUuidMap(idToUuid));
      const dependencies = new Set(newParentPlan.dependencies ?? []);
      dependencies.add(plan.id);
      newParentPlan.dependencies = [...dependencies];
      newParentPlan.updatedAt = new Date().toISOString();
      if (
        newParentPlan.status === 'done' ||
        newParentPlan.status === 'needs_review' ||
        newParentPlan.status === 'review_deferred' ||
        newParentPlan.status === 'reviewed'
      ) {
        newParentPlan.status = 'in_progress';
        const { updatedPlan: updatedNewParent } = ensureReferences(newParentPlan, {
          planIdToUuid: idToUuid,
        });
        const preparedNewParent = preparePlanForWrite(updatedNewParent);
        routedPlans.push(preparedNewParent);
        routeOptions.set(preparedNewParent.uuid!, {
          existingRow: newParentRow,
          currentPlan: {
            ...planRowForTransaction(newParentRow, invertPlanIdToUuidMap(idToUuid)),
            dependencies: [...dependencies],
          },
        });
      }
    }

    const batch = await beginSyncBatch(db, config);
    const postCommitUpdates = routedPlans.flatMap((routedPlan) =>
      routePlanWriteIntoBatch(
        batch,
        db,
        config,
        context.projectId,
        routedPlan,
        idToUuid,
        routeOptions.get(routedPlan.uuid!) ?? {}
      )
    );
    await batch.commit();
    applyPlanWritePostCommitUpdates(db, postCommitUpdates);

    const freshContext = await resolveProjectContext(repoRoot);
    const refreshedPlan = (
      plan.uuid
        ? await resolvePlanByUuid(plan.uuid, repoRoot, { context: freshContext })
        : await resolvePlanByNumericId(plan.id, repoRoot, { context: freshContext })
    ).plan;

    const { updatedPlan: refreshedPlanWithReferences } = ensureReferences(refreshedPlan, {
      planIdToUuid: freshContext.planIdToUuid,
    });

    if (
      outputPath &&
      outputPath !== getMaterializedPlanPath(repoRoot, refreshedPlanWithReferences.id)
    ) {
      await writePlanFile(outputPath, refreshedPlanWithReferences, {
        cwdForIdentity: repoRoot,
        context: freshContext,
        skipDb: true,
        skipUpdatedAt: true,
      });
    }

    for (const [parentId, filePath] of parentFileWrites) {
      const refreshedParent = (
        await resolvePlanByNumericId(parentId, repoRoot, {
          context: freshContext,
        })
      ).plan;
      const { updatedPlan: refreshedParentWithReferences } = ensureReferences(refreshedParent, {
        planIdToUuid: freshContext.planIdToUuid,
      });
      await writePlanFile(filePath, refreshedParentWithReferences, {
        cwdForIdentity: repoRoot,
        context: freshContext,
        skipDb: true,
        skipUpdatedAt: true,
      });
    }

    for (const parentId of parentMaterializedIds) {
      await materializePlan(parentId, repoRoot, { context: freshContext });
    }

    log(
      `Plan ${refreshedPlanWithReferences.id} (${refreshedPlanWithReferences.title || 'Untitled plan'}) updated successfully`
    );

    const shouldCheckParentCompletion =
      Boolean(refreshedPlanWithReferences.parent) &&
      (refreshedPlanWithReferences.status === 'done' ||
        refreshedPlanWithReferences.status === 'needs_review' ||
        refreshedPlanWithReferences.status === 'review_deferred' ||
        refreshedPlanWithReferences.status === 'reviewed' ||
        refreshedPlanWithReferences.status === 'cancelled');
    if (shouldCheckParentCompletion && refreshedPlanWithReferences.parent) {
      await checkAndMarkParentDone(refreshedPlanWithReferences.parent, config, {
        baseDir: repoRoot,
      });
    }
  });
}

function getRequiredPlanRow(context: ProjectContext, planId: number): PlanRow {
  const row = context.rows.find((candidate) => candidate.plan_id === planId);
  if (!row) {
    throw new Error(`Plan ${planId} not found`);
  }
  return row;
}

function wouldCreateParentCycle(
  context: ProjectContext,
  candidateParentId: number,
  planId: number
): boolean {
  let currentId: number | undefined = candidateParentId;
  while (currentId !== undefined) {
    if (currentId === planId) {
      return true;
    }
    const row = context.rows.find((candidate) => candidate.plan_id === currentId);
    if (!row?.parent_uuid) {
      return false;
    }
    currentId = context.uuidToPlanId.get(row.parent_uuid);
  }
  return false;
}

async function syncIfMaterialized(planId: number, repoRoot: string): Promise<void> {
  const filePath = getMaterializedPlanPath(repoRoot, planId);
  const exists = await Bun.file(filePath)
    .stat()
    .then((stats) => stats.isFile())
    .catch(() => false);
  if (exists) {
    await syncMaterializedPlan(planId, repoRoot);
  }
}

async function collectMaterializedIds(
  repoRoot: string,
  planIds: Array<number | undefined>
): Promise<Set<number>> {
  const result = new Set<number>();
  for (const planId of planIds) {
    if (planId === undefined) {
      continue;
    }
    const filePath = getMaterializedPlanPath(repoRoot, planId);
    const exists = await Bun.file(filePath)
      .stat()
      .then((stats) => stats.isFile())
      .catch(() => false);
    if (exists) {
      result.add(planId);
    }
  }
  return result;
}

async function collectLegacyFileWrites(
  context: ProjectContext,
  repoRoot: string,
  planIds: Array<number | undefined>
): Promise<Map<number, string>> {
  const result = new Map<number, string>();
  for (const planId of planIds) {
    if (planId === undefined) {
      continue;
    }
    const candidatePaths = [];
    const resolvedPath = await findPlanFileOnDiskAsync(planId, repoRoot);
    if (resolvedPath) {
      candidatePaths.push(resolvedPath);
    }
    for (const candidatePath of candidatePaths) {
      const exists = await Bun.file(candidatePath)
        .stat()
        .then((stats) => stats.isFile())
        .catch(() => false);
      if (exists) {
        result.set(planId, candidatePath);
        break;
      }
    }
  }
  return result;
}
