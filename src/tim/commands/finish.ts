import * as path from 'node:path';
import { executePostApplyCommand } from '../actions.js';
import { error, log, warn } from '../../logging.js';
import { loadEffectiveConfig } from '../configLoader.js';
import type { TimConfig } from '../configSchema.js';
import { runWithHeadlessAdapterIfEnabled } from '../headless.js';
import { resolvePlanByNumericId } from '../plans.js';
import { resolveRepoRoot } from '../plan_repo_root.js';
import type { PlanSchema } from '../planSchema.js';
import { writePlanFile } from '../plans.js';
import { materializePlan, withPlanAutoSync } from '../plan_materialize.js';
import { setPlanFieldAfterRun } from '../plan_run_save.js';
import { refreshBeforeRead } from '../plan_server/activation.js';
import { hasOpenFollowUpItems, isEpicWithoutOpenFollowUpItems } from '../plans/plan_state_utils.js';
import { isTunnelActive } from '../../logging/tunnel_client.js';
import { runUpdateDocs } from './update-docs.js';
import { runUpdateLessons } from './update-lessons.js';
import { setupWorkspace } from '../workspace/workspace_setup.js';
import { buildTimEnvironmentTemplateContext } from '../environment.js';
import { getWorkspaceInfoByPath } from '../workspace/workspace_info.js';
import {
  materializePlansForExecution,
  prepareWorkspaceRoundTrip,
  runPostExecutionWorkspaceSync,
  runPreExecutionWorkspaceSync,
} from '../workspace/workspace_roundtrip.js';

export interface FinishRequirements {
  needsDocs: boolean;
  needsLessons: boolean;
  needsExecutor: boolean;
}

export interface FinishCommandOptions {
  executor?: string;
  model?: string;
  workspace?: string;
  autoWorkspace?: boolean;
  newWorkspace?: boolean;
  workspaceSync?: boolean;
  nonInteractive?: boolean;
  terminalInput?: boolean;
  requireWorkspace?: boolean;
  applyLessons?: boolean;
}

export function getFinishRequirements(
  plan: Pick<PlanSchema, 'docsUpdatedAt' | 'lessonsAppliedAt'>,
  config: Pick<TimConfig, 'updateDocs'>,
  options: Pick<FinishCommandOptions, 'applyLessons'> = {}
): FinishRequirements {
  const docsMode = config.updateDocs?.mode ?? 'never';
  const applyLessons = options.applyLessons === true || config.updateDocs?.applyLessons === true;
  const needsDocs = !plan.docsUpdatedAt && docsMode !== 'never';
  const needsLessons = !plan.lessonsAppliedAt && applyLessons;

  return {
    needsDocs,
    needsLessons,
    needsExecutor: needsDocs || needsLessons,
  };
}

/**
 * Returns why a plan cannot be finished, or null when it is ready.
 * An epic with no open follow-up items is always ready. Other plans must be in needs_review or done
 * and have no open follow-up items.
 */
export function getFinishBlockReason(
  plan: Pick<PlanSchema, 'id' | 'status' | 'tasks' | 'epic'>
): string | null {
  if (isEpicWithoutOpenFollowUpItems(plan)) {
    return null;
  }

  if (hasOpenFollowUpItems(plan)) {
    return `Plan ${plan.id} has open follow-up items. Mark them done before you finish the plan.`;
  }

  if (plan.status === 'needs_review' || plan.status === 'done') {
    return null;
  }

  return (
    `Plan ${plan.id} is not ready to finish. Expected status needs_review or done ` +
    `(current status: ${plan.status ?? 'pending'}). Run \`tim mark-complete ${plan.id}\` to mark the work complete.`
  );
}

export function isPlanReadyToFinish(
  plan: Pick<PlanSchema, 'id' | 'status' | 'tasks' | 'epic'>
): boolean {
  return getFinishBlockReason(plan) === null;
}

type FinishTimestamps = Pick<PlanSchema, 'docsUpdatedAt' | 'lessonsAppliedAt'>;

/**
 * Stores the timestamps of the steps that succeeded. The steps can take minutes, so this writes only
 * these fields. A write of the plan from the start of the command would revert newer changes.
 */
async function saveFinishTimestamps(
  plan: PlanSchema,
  { docsUpdatedAt, lessonsAppliedAt }: FinishTimestamps,
  baseDir: string,
  config: TimConfig
): Promise<void> {
  const { id, uuid } = plan;
  if (typeof id !== 'number' || !uuid) {
    throw new Error(`Plan ${id} is missing an ID or a UUID`);
  }
  await refreshBeforeRead();
  // This also saves the edits that an agent made in the plan file.
  await withPlanAutoSync(id, baseDir, async () => {
    if (docsUpdatedAt) {
      await setPlanFieldAfterRun(uuid, 'docs_updated_at', docsUpdatedAt, config);
    }
    if (lessonsAppliedAt) {
      await setPlanFieldAfterRun(uuid, 'lessons_applied_at', lessonsAppliedAt, config);
    }
  });
}

async function persistPlan(
  plan: PlanSchema,
  planFile: string | null,
  repoRoot: string
): Promise<void> {
  plan.updatedAt = new Date().toISOString();
  await writePlanFile(planFile, plan, { cwdForIdentity: repoRoot });
}

export async function handleFinishCommand(
  planId: number | undefined,
  options: FinishCommandOptions,
  command: { parent: { opts: () => { config?: string } } }
): Promise<void> {
  if (!planId) {
    throw new Error('A numeric plan ID is required.');
  }

  const globalOpts = command.parent.opts();
  const repoRoot = await resolveRepoRoot(globalOpts.config, process.cwd());
  const config = await loadEffectiveConfig(globalOpts.config, { cwd: repoRoot });
  const resolvedPlan = await resolvePlanByNumericId(planId, repoRoot);
  const plan = resolvedPlan.plan;

  const blockReason = getFinishBlockReason(plan);
  if (blockReason) {
    throw new Error(blockReason);
  }

  const requirements = getFinishRequirements(plan, config, options);
  const initialPlanPath = resolvedPlan.planPath ?? null;
  const directFinish = isEpicWithoutOpenFollowUpItems(plan) || !requirements.needsExecutor;

  if (directFinish) {
    await persistPlan(plan, initialPlanPath, repoRoot);
    return;
  }

  let currentBaseDir = repoRoot;
  let currentPlanFile = initialPlanPath ?? '';
  let roundTripContext: Awaited<ReturnType<typeof prepareWorkspaceRoundTrip>> = null;

  await runWithHeadlessAdapterIfEnabled({
    enabled: !isTunnelActive(),
    command: 'update-docs',
    interactive: options.nonInteractive !== true,
    plan: {
      id: plan.id,
      uuid: plan.uuid,
      title: plan.title,
    },
    callback: async () => {
      const workspaceMode =
        options.workspace !== undefined ||
        options.autoWorkspace === true ||
        options.newWorkspace === true;

      if (workspaceMode) {
        const workspaceResult = await setupWorkspace(
          {
            workspace: options.workspace,
            autoWorkspace: options.autoWorkspace,
            newWorkspace: options.newWorkspace,
            nonInteractive: options.nonInteractive,
            requireWorkspace: options.requireWorkspace,
            planId: plan.id,
            planUuid: plan.uuid,
            allowPrimaryWorkspaceWhenLocked: true,
          },
          currentBaseDir,
          currentPlanFile || undefined,
          config,
          'tim update-docs'
        );

        currentBaseDir = workspaceResult.baseDir;
        currentPlanFile = workspaceResult.planFile;

        if (path.resolve(currentBaseDir) !== path.resolve(repoRoot)) {
          roundTripContext = await prepareWorkspaceRoundTrip({
            workspacePath: currentBaseDir,
            workspaceSyncEnabled: options.workspaceSync !== false,
            branchCreatedDuringSetup: workspaceResult.branchCreatedDuringSetup,
          });
        }

        if (roundTripContext) {
          await runPreExecutionWorkspaceSync(roundTripContext);

          const materializedPlanFile = await materializePlansForExecution(currentBaseDir, plan.id);
          if (materializedPlanFile) {
            currentPlanFile = materializedPlanFile;
          }
        }
      }

      // When there's no plan file (DB-only plan, no workspace), materialize from DB
      if (!currentPlanFile && plan.id != null) {
        currentPlanFile = await materializePlan(plan.id, currentBaseDir);
      }

      const nonInteractive = options.nonInteractive === true;
      const terminalInputEnabled =
        !nonInteractive &&
        process.stdin.isTTY &&
        options.terminalInput !== false &&
        config.terminalInput !== false;
      const runOptions = {
        executor: options.executor,
        model: options.model,
        baseDir: currentBaseDir,
        configPath: globalOpts.config,
        nonInteractive,
        terminalInput: terminalInputEnabled,
      };

      let executionError: unknown = null;
      try {
        const runPostApplyCommands = async (): Promise<string | null> => {
          if (!config.postApplyCommands || config.postApplyCommands.length === 0) {
            return null;
          }

          const workspaceInfo = getWorkspaceInfoByPath(currentBaseDir);
          const timEnvironment = {
            environment: config.environment,
            context: buildTimEnvironmentTemplateContext({
              repoPath: repoRoot,
              workspace: workspaceInfo
                ? {
                    workspaceId: workspaceInfo.taskId,
                    workspaceName: workspaceInfo.name,
                    workspacePath: workspaceInfo.workspacePath,
                  }
                : {
                    workspacePath: currentBaseDir,
                  },
              plan: {
                planId: plan.id,
                planUuid: plan.uuid,
                planFilePath: currentPlanFile,
                branch: plan.branch,
              },
            }),
          };

          for (const commandConfig of config.postApplyCommands) {
            const commandSucceeded = await executePostApplyCommand(
              commandConfig,
              currentBaseDir,
              true,
              {
                timEnvironment,
              }
            );
            if (!commandSucceeded) {
              return commandConfig.title;
            }
          }

          return null;
        };

        const timestamps: FinishTimestamps = {};
        let docsError: unknown = null;
        if (requirements.needsDocs) {
          try {
            await runUpdateDocs(plan, currentPlanFile, config, runOptions);
            timestamps.docsUpdatedAt = new Date().toISOString();
          } catch (error) {
            warn(
              `Documentation update failed for plan ${plan.id ?? planId}: ${error instanceof Error ? error.message : String(error)}`
            );
            docsError = error;
          }
        }

        let lessonsError: unknown = null;
        if (requirements.needsLessons) {
          try {
            const lessonsUpdateResult = await runUpdateLessons(
              plan,
              currentPlanFile,
              config,
              runOptions
            );
            if (lessonsUpdateResult === true || lessonsUpdateResult === 'skipped-no-lessons') {
              timestamps.lessonsAppliedAt = new Date().toISOString();
            }
          } catch (error) {
            warn(
              `Lessons update failed for plan ${plan.id ?? planId}: ${error instanceof Error ? error.message : String(error)}`
            );
            lessonsError = error;
          }
        }

        let postApplyCommandError: string | null = null;
        if (requirements.needsDocs || requirements.needsLessons) {
          postApplyCommandError = await runPostApplyCommands();
          if (postApplyCommandError) {
            error(
              `Post-apply command "${postApplyCommandError}" failed for plan ${plan.id ?? planId}.`
            );
          }
        }

        const failedSteps: string[] = [];
        if (docsError) {
          failedSteps.push('documentation update');
        }
        if (lessonsError) {
          failedSteps.push('lessons update');
        }
        if (postApplyCommandError) {
          failedSteps.push(`post-apply command "${postApplyCommandError}"`);
        }
        const hasFailures = failedSteps.length > 0;

        await saveFinishTimestamps(plan, timestamps, currentBaseDir, config);

        if (hasFailures) {
          executionError = new Error(
            `Failed to finalize plan ${plan.id ?? planId}: ${failedSteps.join(' and ')} failed.`
          );
        }
      } catch (error) {
        executionError = error;
      } finally {
        if (roundTripContext) {
          await runPostExecutionWorkspaceSync(roundTripContext, 'update docs finalization');
        }
      }

      if (executionError) {
        throw executionError;
      }
    },
  });

  log(`Updated docs for plan ${plan.id ?? planId}.`);
}
