import chalk from 'chalk';
import {
  getChangedFilesOnBranch,
  getGitRoot,
  type GetChangedFilesOptions,
} from '../../common/git.js';
import { commitAll } from '../../common/process.js';
import { boldMarkdownHeaders, log, warn } from '../../logging.js';
import type { TimConfig } from '../configSchema.js';
import {
  resolveProjectContext,
  withPlanAutoSync,
  type ProjectContext,
} from '../plan_materialize.js';
import { resolveRepoRoot } from '../plan_repo_root.js';
import { resolvePlanByNumericId, resolvePlanByUuid, writePlanFile } from '../plans.js';
import { checkAndMarkParentDone as checkAndMarkParentDoneShared } from './parent_cascade.js';
import type { PlanSchema } from '../planSchema.js';
import { type PendingTaskResult, findPendingTask, findNextActionableItem } from './find_next.js';
import { resolveWritablePath } from './resolve_writable_path.js';
import { getCompletionStatus, isWorkComplete, isWorkCompleteStatus } from './plan_state_utils.js';

export type MarkDoneResult = {
  planComplete: boolean;
  message: string;
  status?: PlanSchema['status'];
};

export async function markStepDone(
  planId: number,
  options: { commit?: boolean },
  currentTask?: { taskIndex: number },
  baseDir?: string,
  config?: TimConfig,
  configPath?: string
): Promise<MarkDoneResult> {
  const repoRoot = await resolveRepoRoot(configPath, (await getGitRoot(baseDir)) || baseDir);
  const initialPlan = await resolvePlanByNumericId(planId, repoRoot);
  const resolvedPlanUuid = initialPlan.plan.uuid;

  return withPlanAutoSync(initialPlan.plan.id, repoRoot, async () => {
    const context = await resolveProjectContext(repoRoot);
    const target = resolvedPlanUuid
      ? await resolvePlanByUuid(resolvedPlanUuid, repoRoot, { context })
      : await resolvePlanByNumericId(planId, repoRoot, { context });
    const planData = target.plan;
    const outputPath = await resolveWritablePathForPlan(context, planData.id, repoRoot);

    let pending: PendingTaskResult | null = null;
    if (currentTask) {
      const { taskIndex } = currentTask;
      if (taskIndex >= 0 && taskIndex < planData.tasks.length) {
        pending = {
          taskIndex,
          task: planData.tasks[taskIndex],
        };
      } else {
        throw new Error('Invalid currentTask index');
      }
    } else {
      pending = findPendingTask(planData);
    }

    if (!pending) {
      if (shouldFinalizeCompletedPlan(planData)) {
        const message = await finalizeTaskMutation(
          planData,
          outputPath,
          repoRoot,
          options,
          config,
          ['All tasks in the plan are already done.']
        );
        return {
          planComplete: isWorkComplete(planData),
          message,
          status: planData.status,
        };
      }

      if (planData.tasks.length === 0) {
        return {
          planComplete: false,
          message: 'Plan has no tasks.',
          status: planData.status,
        };
      }

      return {
        planComplete: true,
        message: 'All tasks in the plan are already done.',
        status: planData.status,
      };
    }

    const { task } = pending;
    task.done = true;
    log(chalk.bold(`Marked task done\n`));

    const message = await finalizeTaskMutation(planData, outputPath, repoRoot, options, config, [
      task.title,
      ...(task.description ? [`\n${task.description}`] : []),
    ]);
    return {
      planComplete: isWorkComplete(planData),
      message,
      status: planData.status,
    };
  });
}

export async function markTaskDone(
  planId: number,
  taskIndex: number,
  options: { commit?: boolean } = {},
  baseDir?: string,
  config?: TimConfig,
  configPath?: string
): Promise<MarkDoneResult> {
  const repoRoot = await resolveRepoRoot(configPath, (await getGitRoot(baseDir)) || baseDir);
  const initialPlan = await resolvePlanByNumericId(planId, repoRoot);
  const resolvedPlanUuid = initialPlan.plan.uuid;

  return withPlanAutoSync(initialPlan.plan.id, repoRoot, async () => {
    const context = await resolveProjectContext(repoRoot);
    const target = resolvedPlanUuid
      ? await resolvePlanByUuid(resolvedPlanUuid, repoRoot, { context })
      : await resolvePlanByNumericId(planId, repoRoot, { context });
    const planData = target.plan;
    const outputPath = await resolveWritablePathForPlan(context, planData.id, repoRoot);

    if (taskIndex < 0 || taskIndex >= planData.tasks.length) {
      throw new Error(`Invalid task index: ${taskIndex}. Plan has ${planData.tasks.length} tasks.`);
    }

    const task = planData.tasks[taskIndex];
    if (task.done) {
      if (shouldFinalizeCompletedPlan(planData)) {
        const message = await finalizeTaskMutation(
          planData,
          outputPath,
          repoRoot,
          options,
          config,
          [task.title, ...(task.description ? [`\n${task.description}`] : [])]
        );
        return {
          planComplete: isWorkComplete(planData),
          message,
          status: planData.status,
        };
      }

      return {
        planComplete: false,
        message: `Task "${task.title}" is already marked as done.`,
        status: planData.status,
      };
    }

    task.done = true;
    log(chalk.bold(`Marked task "${task.title}" as done\n`));

    const message = await finalizeTaskMutation(planData, outputPath, repoRoot, options, config, [
      task.title,
      ...(task.description ? [`\n${task.description}`] : []),
    ]);
    return {
      planComplete: isWorkComplete(planData),
      message,
      status: planData.status,
    };
  });
}

export async function setTaskDone(
  planId: number,
  options: { title: string; commit?: boolean },
  baseDir?: string,
  config?: TimConfig,
  configPath?: string
): Promise<MarkDoneResult> {
  const repoRoot = await resolveRepoRoot(configPath, (await getGitRoot(baseDir)) || baseDir);
  const initialPlan = await resolvePlanByNumericId(planId, repoRoot);
  const resolvedPlanUuid = initialPlan.plan.uuid;

  return withPlanAutoSync(initialPlan.plan.id, repoRoot, async () => {
    const context = await resolveProjectContext(repoRoot);
    const target = resolvedPlanUuid
      ? await resolvePlanByUuid(resolvedPlanUuid, repoRoot, { context })
      : await resolvePlanByNumericId(planId, repoRoot, { context });
    const planData = target.plan;
    const outputPath = await resolveWritablePathForPlan(context, planData.id, repoRoot);

    const task = planData.tasks[findFollowUpItemIndexByTitle(planData.tasks, options.title)];

    if (task.done) {
      if (shouldFinalizeCompletedPlan(planData)) {
        const message = await finalizeTaskMutation(
          planData,
          outputPath,
          repoRoot,
          options,
          config,
          [task.title, ...(task.description ? [`\n${task.description}`] : [])]
        );
        return {
          planComplete: isWorkComplete(planData),
          message,
          status: planData.status,
        };
      }

      return {
        planComplete: false,
        message: `Follow-up item "${task.title}" is already marked as done.`,
        status: planData.status,
      };
    }

    task.done = true;
    log(chalk.bold(`Marked follow-up item "${task.title}" as done\n`));

    const message = await finalizeTaskMutation(planData, outputPath, repoRoot, options, config, [
      task.title,
      ...(task.description ? [`\n${task.description}`] : []),
    ]);
    return {
      planComplete: isWorkComplete(planData),
      message,
      status: planData.status,
    };
  });
}

/**
 * Find a follow-up item by title. An exact match wins. Otherwise a unique prefix match is used.
 * Throws when no item matches or when several items match the prefix.
 */
function findFollowUpItemIndexByTitle(tasks: PlanSchema['tasks'], title: string): number {
  const exactIndex = tasks.findIndex((candidate) => candidate.title === title);
  if (exactIndex !== -1) {
    return exactIndex;
  }

  const prefixMatches: { index: number; title: string }[] = [];
  for (let i = 0; i < tasks.length; i++) {
    if (tasks[i].title.startsWith(title)) {
      prefixMatches.push({ index: i, title: tasks[i].title });
    }
  }

  if (prefixMatches.length === 1) {
    return prefixMatches[0].index;
  }
  if (prefixMatches.length > 1) {
    const matchList = prefixMatches.map((match) => `  - "${match.title}"`).join('\n');
    throw new Error(
      `Multiple follow-up items match prefix "${title}":\n${matchList}\nPlease provide a more specific title.`
    );
  }
  throw new Error(`Follow-up item with title "${title}" not found in plan`);
}

export async function markPlanComplete(
  planId: number,
  options: { commit?: boolean } = {},
  baseDir?: string,
  config?: TimConfig,
  configPath?: string
): Promise<MarkDoneResult> {
  const repoRoot = await resolveRepoRoot(configPath, (await getGitRoot(baseDir)) || baseDir);
  const initialPlan = await resolvePlanByNumericId(planId, repoRoot);
  const resolvedPlanUuid = initialPlan.plan.uuid;

  return withPlanAutoSync(initialPlan.plan.id, repoRoot, async () => {
    const context = await resolveProjectContext(repoRoot);
    const target = resolvedPlanUuid
      ? await resolvePlanByUuid(resolvedPlanUuid, repoRoot, { context })
      : await resolvePlanByNumericId(planId, repoRoot, { context });
    const planData = target.plan;

    const openItems = (planData.tasks ?? []).filter((task) => task.done !== true);
    if (openItems.length > 0) {
      const itemList = openItems.map((task) => `  - "${task.title}"`).join('\n');
      throw new Error(
        `Plan ${planData.id} has ${openItems.length} open follow-up item${openItems.length === 1 ? '' : 's'}:\n${itemList}\n` +
          'Mark them done with `tim follow-up done` or remove them with `tim follow-up remove` first.'
      );
    }

    if (isWorkComplete(planData)) {
      const message = `Plan ${planData.id} is already complete (status: ${planData.status}).`;
      log(message);
      return { planComplete: true, message, status: planData.status };
    }

    const outputPath = await resolveWritablePathForPlan(context, planData.id, repoRoot);
    const status = getCompletionStatus(config ?? {});
    const title = planData.title ? ` "${planData.title}"` : '';
    const message = await completePlanWork(
      planData,
      outputPath,
      repoRoot,
      options,
      config,
      `Plan ${planData.id}${title} marked ${status}`
    );
    return { planComplete: true, message, status: planData.status };
  });
}

function shouldFinalizeCompletedPlan(planData: PlanSchema): boolean {
  return (
    planData.tasks.length > 0 && !findNextActionableItem(planData) && !isWorkComplete(planData)
  );
}

async function finalizeTaskMutation(
  planData: PlanSchema,
  outputPath: string | null,
  repoRoot: string,
  options: { commit?: boolean },
  config: TimConfig | undefined,
  output: string[]
): Promise<string> {
  const message = output.join('\n');
  const planComplete = planData.tasks.length > 0 && !findNextActionableItem(planData);
  if (planComplete) {
    return completePlanWork(planData, outputPath, repoRoot, options, config, message);
  }

  planData.updatedAt = new Date().toISOString();
  await refreshChangedFiles(planData, repoRoot);
  await writePlanFile(outputPath, planData, { cwdForIdentity: repoRoot });

  log(boldMarkdownHeaders(message));
  if (options.commit) {
    log('');
    await commitAll(message, repoRoot);
  }

  return message;
}

/** Update `changedFiles` from the branch diff. Warns on failure and keeps the old list when empty. */
async function refreshChangedFiles(planData: PlanSchema, repoRoot: string): Promise<void> {
  try {
    const gitOptions: GetChangedFilesOptions = {
      baseBranch: planData.baseBranch,
    };
    const changedFiles = await getChangedFilesOnBranch(repoRoot, gitOptions);
    if (changedFiles.length > 0) {
      planData.changedFiles = changedFiles;
    }
  } catch (err) {
    warn(`Failed to get changed files: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Set the plan's completion status, refresh changed files, write the plan, optionally commit,
 * and run the parent cascade. Shared by "last follow-up item done" and `tim mark-complete`.
 */
async function completePlanWork(
  planData: PlanSchema,
  outputPath: string | null,
  repoRoot: string,
  options: { commit?: boolean },
  config: TimConfig | undefined,
  message: string
): Promise<string> {
  planData.updatedAt = new Date().toISOString();
  await refreshChangedFiles(planData, repoRoot);
  planData.status = getCompletionStatus(config ?? {});

  await writePlanFile(outputPath, planData, { cwdForIdentity: repoRoot });

  log(boldMarkdownHeaders(message));
  if (options.commit) {
    log('');
    await commitAll(message, repoRoot);
  }

  if (planData.parent && config) {
    try {
      const parentPlan = await checkAndMarkParentDone(planData.parent, config, repoRoot);
      if (parentPlan && isWorkCompleteStatus(parentPlan.status) && options.commit) {
        const title = parentPlan.title ? ` "${parentPlan.title}"` : '';
        await commitAll(
          `Mark plan${title} as ${parentPlan.status} (ID: ${parentPlan.id})`,
          repoRoot
        );
      }
    } catch (err) {
      warn(`Failed to check parent plan: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return message;
}

async function checkAndMarkParentDone(
  parentId: number,
  config: TimConfig,
  baseDir?: string
): Promise<PlanSchema | undefined> {
  return checkAndMarkParentDoneShared(parentId, config, {
    baseDir,
    onParentMarkedDone(parentPlan) {
      log(
        chalk.green(`✓ Parent plan "${parentPlan.title}" marked as complete (all children done)`)
      );
    },
  });
}

async function resolveWritablePathForPlan(
  context: ProjectContext,
  planId: number,
  repoRoot: string
): Promise<string | null> {
  const row = context.rows.find((candidate) => candidate.plan_id === planId);
  return resolveWritablePath(row, repoRoot);
}
