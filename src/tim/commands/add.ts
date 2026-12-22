// Command handler for 'tim add'
// Creates a new plan stub in the database and optionally opens it for editing

import * as fs from 'node:fs/promises';
import chalk from 'chalk';
import { getGitRoot } from '../../common/git.js';
import { log } from '../../logging.js';
import { needArrayOrUndefined } from '../../common/cli.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { getDefaultConfig } from '../configSchema.js';
import { getDatabase } from '../db/database.js';
import {
  getMaterializedPlanPath,
  materializePlan,
  resolveOrCreateProjectContext,
  resolveProjectContext,
  syncMaterializedPlan,
} from '../plan_materialize.js';
import { resolveRepoRoot } from '../plan_repo_root.js';
import { updatePlanProperties } from '../planPropertiesUpdater.js';
import { prioritySchema, statusSchema, type PlanSchema } from '../planSchema.js';
import {
  applyPlanWritePostCommitUpdates,
  preparePlanForWrite,
  resolvePlanByNumericId,
  routePlanWriteIntoBatch,
} from '../plans.js';
import {
  createPlanStub,
  getCreatedPlanId,
  prepareNewPlan,
  writeNewPlan,
} from '../plans/new_plan.js';
import { isReopenableCompletedStatus } from '../plans/plan_state_utils.js';
import { beginSyncBatch } from '../sync/write_router.js';
import { generatePlanTitle } from '../title_generation.js';
import { ensureReferences } from '../utils/references.js';
import { editMaterializedPlan } from './materialized_edit.js';

type AddCommandOptions = {
  discoveredFrom?: number;
  cleanup?: number;
  edit?: boolean;
  priority?: PlanSchema['priority'];
  status?: PlanSchema['status'];
  temp?: boolean;
  simple?: boolean;
  planned?: boolean;
  epic?: boolean;
  dependsOn?: number[];
  parent?: number;
  basePlan?: number;
  issue?: string[];
  doc?: string[];
  assign?: string;
  tag?: string[];
  details?: string;
  detailsFile?: string;
  editorDetails?: boolean;
  editor?: string;
};

interface AddCommandContext {
  parent: {
    opts: () => {
      config?: string;
    };
  };
}

export async function handleAddCommand(
  title: string[],
  options: AddCommandOptions,
  command: AddCommandContext
) {
  const globalOpts = command.parent.opts();
  const config = (await loadEffectiveConfig(globalOpts.config)) ?? getDefaultConfig();
  const repoRoot = await resolveRepoRoot(globalOpts.config, (await getGitRoot()) || process.cwd());
  const projectContext = await resolveOrCreateProjectContext(repoRoot);
  const db = getDatabase();

  let planTitle = title.join(' ').trim();
  let referencedPlan: PlanSchema | null = null;

  if (options.discoveredFrom !== undefined) {
    if (typeof options.discoveredFrom !== 'number' || Number.isNaN(options.discoveredFrom)) {
      throw new Error('--discovered-from option requires a numeric plan ID');
    }
    const discoveredFromPlanId = options.discoveredFrom;
    if (!Number.isInteger(discoveredFromPlanId) || discoveredFromPlanId <= 0) {
      throw new Error('--discovered-from option requires a positive integer plan ID');
    }
    if (!projectContext.planIdToUuid.has(discoveredFromPlanId)) {
      throw new Error(`Plan with ID ${discoveredFromPlanId} not found`);
    }
    options.discoveredFrom = discoveredFromPlanId;
  }

  if (options.cleanup !== undefined) {
    if (typeof options.cleanup !== 'number') {
      throw new Error('--cleanup option requires a numeric plan ID');
    }
    if (options.cleanup <= 0) {
      throw new Error('--cleanup option requires a positive plan ID');
    }
    referencedPlan = (
      await resolvePlanByNumericId(options.cleanup, repoRoot, { context: projectContext })
    ).plan;
    planTitle ||= `${referencedPlan.title} - Cleanup`;
  } else if (
    !planTitle &&
    !options.edit &&
    !options.details &&
    !options.detailsFile &&
    !options.editorDetails
  ) {
    throw new Error('Plan title is required when there are no plan details to make a title from');
  }

  if (options.priority) {
    const validPriorities = prioritySchema.options;
    if (!validPriorities.includes(options.priority)) {
      throw new Error(
        `Invalid priority level: ${options.priority}. Must be one of: ${validPriorities.join(', ')}`
      );
    }
  }

  if (options.status) {
    if (options.status === 'queued') {
      if (options.epic || !(options.planned || options.simple)) {
        throw new Error(
          'Generate the plan or use --planned or --simple before setting a new plan to queued.'
        );
      }
    }
    const validStatuses = statusSchema.options;
    if (!validStatuses.includes(options.status)) {
      throw new Error(
        `Invalid status: ${options.status}. Must be one of: ${validStatuses.join(', ')}`
      );
    }
  }

  const plan = await createPlanStub(db, projectContext, {
    title: planTitle,
    status: options.status || 'pending',
    priority: (options.priority as 'low' | 'medium' | 'high' | 'urgent') || 'medium',
    temp: options.temp || false,
    simple: options.simple || false,
    planGeneratedAt: options.planned ? new Date().toISOString() : undefined,
    epic: options.epic || false,
    dependencies: needArrayOrUndefined(options.dependsOn),
    parent: referencedPlan ? referencedPlan.id : options.parent,
    basePlan: options.basePlan,
    discoveredFrom: options.discoveredFrom,
  });
  const planId = plan.id;

  if (options.basePlan !== undefined) {
    if (options.basePlan === planId) {
      throw new Error(`basePlan cannot refer to the plan being created (${planId})`);
    }
    if (!projectContext.planIdToUuid.has(options.basePlan)) {
      throw new Error(`Base plan ${options.basePlan} not found`);
    }
  }

  for (const dependencyId of plan.dependencies ?? []) {
    if (!projectContext.planIdToUuid.has(dependencyId)) {
      throw new Error(`Dependency plan ${dependencyId} not found`);
    }
  }

  updatePlanProperties(
    plan,
    {
      issue: options.issue,
      doc: options.doc,
      assign: options.assign,
      tag: options.tag,
    },
    config
  );

  if (options.details) {
    plan.details = options.details;
  } else if (options.detailsFile) {
    if (options.detailsFile === '-') {
      const { readStdin } = await import('../utils/editor.js');
      plan.details = await readStdin();
    } else {
      plan.details = await fs.readFile(options.detailsFile, 'utf-8');
    }
  } else if (options.editorDetails) {
    const { openEditorForInput } = await import('../utils/editor.js');
    plan.details = await openEditorForInput('Enter plan details (markdown):');
  }

  const parentPlanId = referencedPlan ? referencedPlan.id : options.parent;
  let parentPlan =
    parentPlanId === undefined
      ? undefined
      : (await resolvePlanByNumericId(parentPlanId, repoRoot, { context: projectContext })).plan;

  const needsTitle = !plan.title;
  if (needsTitle) {
    plan.title = (await generatePlanTitle(plan, config)) ?? '';
    if (!plan.title && !options.edit) {
      throw new Error('Plan title is required when the plan details are empty');
    }
  }

  let parentMaterializedExists = false;
  let parentNeedsDependencyLog = false;
  if (parentPlan) {
    const parentMaterializedPath = getMaterializedPlanPath(repoRoot, parentPlan.id);
    parentMaterializedExists = await Bun.file(parentMaterializedPath)
      .stat()
      .then((stats) => stats.isFile())
      .catch(() => false);
    if (parentMaterializedExists) {
      await syncMaterializedPlan(parentPlan.id, repoRoot, { context: projectContext });
      parentPlan = (await resolvePlanByNumericId(parentPlan.id, repoRoot)).plan;
    }
  }

  if (parentPlan) {
    const { plan: updatedNewPlan, planIdToUuid: idToUuid } = prepareNewPlan(plan, projectContext);
    const parentNeedsDependency = !(parentPlan.dependencies ?? []).includes(planId);
    parentNeedsDependencyLog = parentNeedsDependency;
    const parentNeedsStatus = isReopenableCompletedStatus(parentPlan.status);

    let referencedParent: PlanSchema | null = null;
    if (parentNeedsDependency || parentNeedsStatus) {
      const updatedParent: PlanSchema = {
        ...parentPlan,
        dependencies: parentNeedsDependency
          ? [...(parentPlan.dependencies ?? []), planId]
          : parentPlan.dependencies,
        updatedAt: new Date().toISOString(),
        status: parentNeedsStatus ? 'in_progress' : parentPlan.status,
      };
      referencedParent = preparePlanForWrite(
        ensureReferences(updatedParent, {
          planIdToUuid: idToUuid,
        }).updatedPlan
      );
    }

    const routedPlans = [updatedNewPlan, ...(referencedParent ? [referencedParent] : [])];
    const batch = await beginSyncBatch(db, config);
    const postCommitUpdates = routedPlans.flatMap((routedPlan) =>
      routePlanWriteIntoBatch(batch, db, config, projectContext.projectId, routedPlan, idToUuid)
    );
    await batch.commit();
    applyPlanWritePostCommitUpdates(db, postCommitUpdates);

    if (parentMaterializedExists) {
      const freshContext = await resolveProjectContext(repoRoot);
      await materializePlan(parentPlan.id, repoRoot, { context: freshContext });
    }
  } else {
    await writeNewPlan(plan, { config, repoRoot, projectContext });
  }

  const createdPlanId = getCreatedPlanId(db, plan.uuid!);

  log(chalk.green('\u2713 Created plan stub:'), `plan ${createdPlanId}`);
  if (needsTitle && plan.title) {
    log(`  Generated title: ${plan.title}`);
  }
  log(`  Next step: Add plan detail and run the generate process.`);
  log(
    chalk.gray(
      `  Tip: Use ${chalk.white(`tim materialize ${createdPlanId}`)} to write this plan to a file for editing`
    )
  );

  if (parentPlan) {
    if (parentNeedsDependencyLog) {
      log(
        chalk.gray(
          `  Updated parent plan ${parentPlan.id} to include dependency on ${createdPlanId}`
        )
      );
    }
    if (isReopenableCompletedStatus(parentPlan.status)) {
      log(chalk.yellow(`  Parent plan "${parentPlan.title}" marked as in_progress`));
    }
  }

  if (options.edit) {
    await editMaterializedPlan(createdPlanId, repoRoot, options.editor);
  }
}
