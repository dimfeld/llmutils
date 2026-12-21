// Command handlers for `tim follow-up add|done|remove` and the hidden aliases
// `tim add-task`, `tim set-task-done`, and `tim remove-task`.

import chalk from 'chalk';
import { getGitRoot } from '../../common/git.js';
import { log } from '../../logging.js';
import { loadEffectiveConfig } from '../configLoader.js';
import type { PlanRow } from '../db/plan.js';
import { resolveProjectContext, withPlanAutoSync } from '../plan_materialize.js';
import { resolveRepoRoot } from '../plan_repo_root.js';
import { resolvePlanByNumericId, resolvePlanByUuid, writePlanFile } from '../plans.js';
import type { PlanSchema } from '../planSchema.js';
import { setTaskDone } from '../plans/mark_done.js';
import { isReopenableCompletedStatus } from '../plans/plan_state_utils.js';
import { resolveWritablePath } from '../plans/resolve_writable_path.js';
import { clearStructuralReviewMarkerForTaskAdd } from '../plans/review_follow_up_title.js';
import { findTaskByTitle } from '../utils/task_operations.js';

export interface FollowUpGlobalOptions {
  config?: string;
}

export interface FollowUpAddOptions {
  description?: string;
  review?: boolean;
}

export interface FollowUpDoneOptions {
  title?: string;
  commit?: boolean;
}

export interface FollowUpRemoveOptions {
  title?: string;
}

type PlanTask = PlanSchema['tasks'][number];

export async function handleFollowUpAddCommand(
  planId: number,
  title: string | undefined,
  options: FollowUpAddOptions,
  globalOpts: FollowUpGlobalOptions
): Promise<void> {
  const trimmedTitle = title?.trim();
  if (!trimmedTitle) {
    throw new Error('A follow-up item title is required.');
  }
  const description = options.description?.trim() ?? '';

  const repoRoot = await resolveRepoRoot(globalOpts.config);
  const initialPlan = await resolvePlanByNumericId(planId, repoRoot);
  const resolvedPlanUuid = initialPlan.plan.uuid;

  await withPlanAutoSync(initialPlan.plan.id, repoRoot, async () => {
    const context = await resolveProjectContext(repoRoot);
    const target = resolvedPlanUuid
      ? await resolvePlanByUuid(resolvedPlanUuid, repoRoot, { context })
      : await resolvePlanByNumericId(planId, repoRoot, { context });
    const planRow = getRequiredPlanRow(context.rows, target.plan.id);
    const planPath = await resolveWritablePath(planRow, repoRoot);
    const tasks = Array.isArray(target.plan.tasks) ? target.plan.tasks : [];
    const newItem: PlanTask = { title: trimmedTitle, description, done: false };

    tasks.push(newItem);
    target.plan.tasks = tasks;
    clearStructuralReviewMarkerForTaskAdd(target.plan, {
      title: newItem.title,
      reviewFollowUp: options.review,
    });
    // A new open item means the work is not complete. Reopen a completed plan, but keep
    // cancelled and deferred plans as they are.
    const reopened = isReopenableCompletedStatus(target.plan.status);
    if (reopened) {
      target.plan.status = 'in_progress';
    }
    target.plan.updatedAt = new Date().toISOString();

    await writePlanFile(planPath, target.plan, { cwdForIdentity: repoRoot, context });

    log(chalk.green(`✓ Added follow-up item "${newItem.title}" to plan ${target.plan.id}`));
    if (reopened) {
      log(chalk.yellow(`Plan ${target.plan.id} reopened to in_progress.`));
    }
  });
}

export async function handleFollowUpDoneCommand(
  planId: number,
  options: FollowUpDoneOptions,
  globalOpts: FollowUpGlobalOptions
): Promise<void> {
  const title = options.title?.trim();
  if (!title) {
    throw new Error('Specify --title to choose the follow-up item to mark done.');
  }

  const gitRoot = (await getGitRoot()) || process.cwd();
  const config = await loadEffectiveConfig(globalOpts.config);
  await setTaskDone(planId, { title, commit: options.commit }, gitRoot, config, globalOpts.config);
}

export async function handleFollowUpRemoveCommand(
  planId: number,
  options: FollowUpRemoveOptions,
  globalOpts: FollowUpGlobalOptions
): Promise<void> {
  const title = options.title?.trim();
  if (!title) {
    throw new Error('Specify --title to choose the follow-up item to remove.');
  }

  const repoRoot = await resolveRepoRoot(globalOpts.config, process.cwd());
  const resolvedPlan = await resolvePlanByNumericId(planId, repoRoot);

  await withPlanAutoSync(resolvedPlan.plan.id, repoRoot, async () => {
    const planData = (await resolvePlanByNumericId(planId, repoRoot)).plan;
    if (!Array.isArray(planData.tasks) || planData.tasks.length === 0) {
      throw new Error('Plan has no follow-up items to remove.');
    }

    const index = findTaskByTitle(planData.tasks, title);
    if (index === -1) {
      throw new Error(`No follow-up item found with title containing "${title}".`);
    }

    const [removed] = planData.tasks.splice(index, 1);
    planData.updatedAt = new Date().toISOString();
    await writePlanFile(resolvedPlan.planPath, planData, { cwdForIdentity: repoRoot });

    log(chalk.green(`✓ Removed follow-up item "${removed.title}" from plan ${planData.id}`));
  });
}

function getRequiredPlanRow(rows: PlanRow[], planId: number): PlanRow {
  const row = rows.find((candidate) => candidate.plan_id === planId);
  if (!row) {
    throw new Error(`Plan ${planId} not found`);
  }
  return row;
}
