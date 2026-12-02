// Command handler for 'tim generate'
// Generates a plan using an interactive executor (Claude Code or Codex app-server)

import { projectUsesIssueTracker } from '../../common/issue_tracker/routing.js';
import chalk from 'chalk';
import * as path from 'node:path';
import { commitAll } from '../../common/process.js';
import { getLoggerAdapter } from '../../logging/adapter.js';
import { HeadlessAdapter } from '../../logging/headless_adapter.js';
import { log, warn, error } from '../../logging.js';
import { loadEffectiveConfig } from '../configLoader.js';
import {
  getChildPlans,
  resolvePlanByNumericId,
  setPlanStatusById,
  writePlanToDb,
  writePlanFile,
} from '../plans.js';
import { loadPlansFromDb } from '../plans_db.js';
import { resolvePlanPathContext } from '../path_resolver.js';
import { watchPlanFile } from '../plan_file_watcher.js';
import { readPlanFile } from '../plans.js';
import type { PlanSchema } from '../planSchema.js';
import {
  buildDescriptionFromPlan,
  getCombinedTitle,
  getCombinedTitleFromSummary,
} from '../display_utils.js';
import {
  buildExecutorAndLog,
  DEFAULT_EXECUTOR,
  defaultModelForExecutor,
} from '../executors/index.js';
import type { ExecutorCommonOptions } from '../executors/types.js';
import { autoClaimPlan, isAutoClaimEnabled } from '../assignments/auto_claim.js';
import { setupWorkspace } from '../workspace/workspace_setup.js';
import {
  getWorkspaceInfoByPath,
  patchWorkspaceInfo,
  touchWorkspaceInfo,
} from '../workspace/workspace_info.js';
import { buildPromptText } from './prompts.js';
import type { GenerateModeRegistrationContext } from '../mcp/generate_mode.js';
import { isTunnelActive } from '../../logging/tunnel_client.js';
import { runWithHeadlessAdapterIfEnabled } from '../headless.js';
import {
  materializePlansForExecution,
  prepareWorkspaceRoundTrip,
  runPostExecutionWorkspaceSync,
  runPreExecutionWorkspaceSync,
} from '../workspace/workspace_roundtrip.js';
import { findLatestPlanFromDb, findNextReadyDependencyFromDb } from './plan_discovery.js';
import { resolveProjectContext, withPlanAutoSync } from '../plan_materialize.js';
import { collectIssueDocuments, hasLinearIssueReferences } from './generate_issue_docs.js';
import { buildTimWorkspaceCommandEnvironmentOptionsForPath } from '../environment_options.js';
import { tryMaterializeReferenceArtifactPathsForExecution } from '../reference_artifacts.js';

interface GenerateCommandOptions {
  plan?: number;
  nextReady?: number;
  latest?: boolean;
  simple?: boolean;
  workspace?: string;
  autoWorkspace?: boolean;
  newWorkspace?: boolean;
  nonInteractive?: boolean;
  requireWorkspace?: boolean;
  createBranch?: boolean;
  workspaceSync?: boolean;
  terminalInput?: boolean;
  executor?: string;
  commit?: boolean;
  queue?: boolean;
}

interface GenerateCommandContext {
  parent: {
    opts: () => {
      config?: string;
    };
  };
}

async function updateWorkspaceDescriptionFromPlan(
  baseDir: string,
  planData: PlanSchema
): Promise<void> {
  try {
    const workspaceMetadata = getWorkspaceInfoByPath(baseDir);
    if (!workspaceMetadata) {
      return;
    }

    const description = buildDescriptionFromPlan(planData);
    const planId = planData.id ? String(planData.id) : '';
    const prefixedDescription = planId ? `${planId} - ${description}` : description;
    const planTitle = getCombinedTitleFromSummary(planData);

    patchWorkspaceInfo(baseDir, {
      description: prefixedDescription,
      planId,
      planTitle: planTitle || '',
      issueUrls: planData.issue && planData.issue.length > 0 ? [...planData.issue] : [],
    });
  } catch (err) {
    warn(`Failed to update workspace description: ${err as Error}`);
  }
}

export async function handleGenerateCommand(
  planId: number | undefined,
  options: GenerateCommandOptions,
  command: GenerateCommandContext
) {
  const globalOpts = command.parent.opts();
  const config = await loadEffectiveConfig(globalOpts.config);
  const shouldQueue = options.queue === true || config.generate?.queueWhenDone === true;
  const pathContext = await resolvePlanPathContext(config);
  const { gitRoot } = pathContext;

  // Validate input options - only one plan source allowed
  const planOptionsSet = [planId, options.plan, options.nextReady, options.latest].filter(
    (value) => value !== undefined && value !== false
  ).length;

  if (planOptionsSet !== 1) {
    throw new Error(
      'You must provide one and only one of [plan], --plan <planId>, --next-ready <planId>, or --latest'
    );
  }

  // Handle --next-ready option - find and operate on next ready dependency
  if (options.nextReady !== undefined) {
    const result = await findNextReadyDependencyFromDb(options.nextReady, gitRoot, gitRoot, true);

    if (!result.plan) {
      log(result.message);
      return;
    }

    log(chalk.green(`Found ready plan: ${result.plan.id} - ${result.plan.title}`));

    options.plan = result.plan.id;
    planId = undefined;
  } else if (options.latest) {
    const latestPlan = await findLatestPlanFromDb(gitRoot, gitRoot);

    if (!latestPlan) {
      log('No plans found in the database.');
      return;
    }

    const title = getCombinedTitle(latestPlan);
    const label =
      latestPlan.id !== undefined && latestPlan.id !== null
        ? `${latestPlan.id} - ${title}`
        : title || 'Untitled plan';

    log(chalk.green(`Found latest plan: ${label}`));

    options.plan = latestPlan.id;
    planId = undefined;
  }

  if (planId) {
    options.plan = planId;
  }

  // Resolve plan file
  if (!options.plan) {
    throw new Error('No plan specified.');
  }

  const resolvedPlan = await resolvePlanByNumericId(options.plan, gitRoot);
  const initialPlanFile = resolvedPlan.planPath;
  const parsedPlan: PlanSchema = resolvedPlan.plan;

  const isStubPlan = !parsedPlan.tasks || parsedPlan.tasks.length === 0;
  if (!isStubPlan) {
    log(
      chalk.yellow(
        'Plan already contains tasks. To regenerate, remove the tasks array from the YAML file.'
      )
    );
    return;
  }

  if (parsedPlan.status === 'done' || parsedPlan.status === 'needs_review') {
    warn(
      chalk.yellow(
        `⚠️  Warning: This plan is already marked as "${parsedPlan.status}". You may have typed the wrong plan ID.`
      )
    );
  }

  const currentPlanId = parsedPlan.id;

  // Check if plan has simple field set and respect it
  // CLI flags take precedence: explicit --simple or --no-simple override plan field
  const hasExplicitSimpleFlag = 'simple' in options && options.simple !== undefined;
  if (!hasExplicitSimpleFlag && parsedPlan.simple === true) {
    options.simple = true;
  }

  log(chalk.blue('🔄 Generating detailed tasks for:'), initialPlanFile ?? `plan ${parsedPlan.id}`);

  // Workspace setup
  let currentBaseDir = gitRoot;
  let currentPlanFile = initialPlanFile ?? '';
  let touchedWorkspacePath: string | null = null;
  let roundTripContext: Awaited<ReturnType<typeof prepareWorkspaceRoundTrip>> = null;
  let generationError: unknown;
  let planWatcher: ReturnType<typeof watchPlanFile> | undefined;

  await runWithHeadlessAdapterIfEnabled({
    enabled: !isTunnelActive(),
    command: 'generate',
    interactive: true,
    plan: {
      id: parsedPlan.id,
      uuid: parsedPlan.uuid,
      title: parsedPlan.title,
    },
    callback: async () => {
      try {
        const originalBaseDir = currentBaseDir;
        const workspaceResult = await setupWorkspace(
          {
            workspace: options.workspace,
            autoWorkspace: options.autoWorkspace,
            newWorkspace: options.newWorkspace,
            nonInteractive: options.nonInteractive,
            requireWorkspace: options.requireWorkspace,
            createBranch: options.createBranch,
            planId: parsedPlan.id,
            planUuid: parsedPlan.uuid,
            allowPrimaryWorkspaceWhenLocked: true,
          },
          currentBaseDir,
          currentPlanFile,
          config,
          'tim generate'
        );
        currentBaseDir = workspaceResult.baseDir;
        currentPlanFile = workspaceResult.planFile;
        touchedWorkspacePath = currentBaseDir;

        if (path.resolve(currentBaseDir) !== path.resolve(originalBaseDir)) {
          roundTripContext = await prepareWorkspaceRoundTrip({
            workspacePath: currentBaseDir,
            workspaceSyncEnabled: options.workspaceSync !== false,
            branchCreatedDuringSetup: workspaceResult.branchCreatedDuringSetup,
          });
        }

        if (roundTripContext) {
          await runPreExecutionWorkspaceSync(roundTripContext);
        }

        const materializedPlanFile = await materializePlansForExecution(
          currentBaseDir,
          parsedPlan.id
        );
        if (materializedPlanFile) {
          currentPlanFile = materializedPlanFile;
        }

        // Auto-claim the plan if enabled (before execution, matching agent pattern)
        if (isAutoClaimEnabled()) {
          if (parsedPlan.uuid) {
            try {
              await autoClaimPlan(
                { plan: parsedPlan, uuid: parsedPlan.uuid },
                { cwdForIdentity: currentBaseDir }
              );
            } catch (err) {
              const label = currentPlanId ?? parsedPlan.uuid;
              warn(`Failed to auto-claim plan ${label}: ${err as Error}`);
            }
          } else {
            warn(`Plan at ${currentPlanFile} is missing a UUID; skipping auto-claim.`);
          }
        }

        await updateWorkspaceDescriptionFromPlan(currentBaseDir, parsedPlan);

        // Compute terminal input and noninteractive options before any pre-generation
        // prompts so all interactive steps share the same behavior.
        const noninteractive = options.nonInteractive === true;
        const terminalInputEnabled =
          !noninteractive &&
          process.stdin.isTTY === true &&
          options.terminalInput !== false &&
          config.terminalInput !== false;

        let issueDocPaths: string[] | undefined;
        // Only projects that use Linear fetch issue documents. Gate the whole
        // block (including project-context resolution) so a GitHub-configured plan
        // that merely contains a Linear-looking URL skips the step entirely with no
        // side effects or misleading warnings.
        if (projectUsesIssueTracker(config, 'linear') && hasLinearIssueReferences(parsedPlan)) {
          let projectIdForIssueDocs: number | undefined;
          try {
            projectIdForIssueDocs = (await resolveProjectContext(currentBaseDir)).projectId;
          } catch (err) {
            warn(`Unable to resolve project context for Linear documents: ${err as Error}`);
          }

          issueDocPaths = await collectIssueDocuments({
            plan: parsedPlan,
            baseDir: currentBaseDir,
            config,
            projectId: projectIdForIssueDocs,
            interactive: terminalInputEnabled,
          });
        }

        const referenceArtifactPaths = await tryMaterializeReferenceArtifactPathsForExecution(
          currentBaseDir,
          parsedPlan.id
        );

        // Build the prompt using the new interactive prompt system
        // Use 'generate-plan-simple' for simple mode, 'generate-plan' for full interactive mode
        // loadResearchPrompt handles the simple flag check on the plan itself,
        // but we need to handle the --simple CLI flag explicitly
        const promptName = options.simple ? 'generate-plan-simple' : 'generate-plan';

        const context: GenerateModeRegistrationContext = {
          config,
          configPath: globalOpts.config,
          // Build the prompt against the execution workspace so writable plan paths
          // and relative file references point at the active workspace checkout.
          gitRoot: currentBaseDir,
          configBaseDir: pathContext.configBaseDir,
          issueDocPaths,
          referenceArtifactPaths,
        };

        const singlePrompt = await buildPromptText(
          promptName,
          {
            plan: String(parsedPlan.id),
            allowMultiplePlans: true,
          },
          context
        );

        // Build executor
        const executorName =
          options.executor ||
          config.generate?.executor ||
          config.defaultExecutor ||
          DEFAULT_EXECUTOR;
        const sharedExecutorOptions: ExecutorCommonOptions = {
          baseDir: currentBaseDir,
          model:
            (executorName === 'claude-code'
              ? config.generate?.model?.claude
              : config.generate?.model?.codex) ??
            defaultModelForExecutor(executorName, 'stepGeneration'),
          noninteractive: noninteractive ? true : undefined,
          terminalInput: terminalInputEnabled,
          closeTerminalInputOnResult: false,
          disableInactivityTimeout: true,
          timEnvironment: buildTimWorkspaceCommandEnvironmentOptionsForPath(
            config,
            currentBaseDir,
            {
              planId: currentPlanId,
              planUuid: parsedPlan.uuid,
              planFilePath: currentPlanFile,
              branch: parsedPlan.branch,
            },
            originalBaseDir
          ),
        };
        const executor = buildExecutorAndLog(executorName, sharedExecutorOptions, config);

        const loggerAdapter = getLoggerAdapter();
        if (currentPlanFile && loggerAdapter instanceof HeadlessAdapter) {
          planWatcher = watchPlanFile(currentPlanFile, ({ content, tasks }) => {
            loggerAdapter.sendPlanContent(content, tasks);
          });
        }

        // Execute the prompt
        await executor.execute(singlePrompt, {
          planId: String(currentPlanId ?? 'generate'),
          planTitle: parsedPlan.title || 'Generate Plan',
          planFilePath: currentPlanFile,
          executionMode: 'planning',
        });

        // Report generation result
        if (!currentPlanFile) {
          throw new Error('Plan file not materialized');
        }
        const updatedPlan = await readPlanFile(currentPlanFile);

        const hasTasks = updatedPlan.tasks && updatedPlan.tasks.length > 0;

        if (hasTasks) {
          log(
            chalk.green(
              `✓ Plan ${updatedPlan.id ?? String(currentPlanId ?? 'generate')} generated with ${updatedPlan.tasks.length} tasks`
            )
          );
        } else if (updatedPlan.epic) {
          log(chalk.green('✓ Plan was created as an epic'));
        } else {
          warn(
            chalk.yellow(
              '⚠️  No tasks were created. Please add tasks manually using `tim tools update-plan-tasks` as described in the using-tim skill'
            )
          );
        }

        if (options.commit && !options.queue) {
          const planTitle = parsedPlan.title || parsedPlan.goal || 'plan';
          await commitAll(`Add plan: ${planTitle}`, currentBaseDir);
          log(chalk.green('✓ Committed changes'));
        }

        await writePlanToDb(updatedPlan, {
          cwdForIdentity: currentBaseDir,
          config,
        });
      } catch (err) {
        generationError = err;
        error(err);
      } finally {
        await planWatcher?.closeAndFlush();
        planWatcher = undefined;

        let roundTripError: unknown;
        if (roundTripContext) {
          try {
            const planTitle = parsedPlan.title || parsedPlan.goal || 'plan';
            const planId = parsedPlan.id;
            await runPostExecutionWorkspaceSync(
              roundTripContext,
              `generate plan for ${planId}: ${planTitle}`
            );
          } catch (err) {
            roundTripError = err;
          }
        }

        if (touchedWorkspacePath) {
          try {
            touchWorkspaceInfo(touchedWorkspacePath);
          } catch (err) {
            warn(`Failed to update workspace last used time: ${err as Error}`);
          }
        }

        if (generationError) {
          if (roundTripError) {
            warn(`Workspace sync failed after generation error: ${roundTripError as Error}`);
          }
          throw generationError;
        }

        if (roundTripError) {
          throw roundTripError;
        }
      }
    },
  });

  if (shouldQueue) {
    const generatedPlan = await resolvePlanByNumericId(currentPlanId, currentBaseDir);
    let plansToQueue = [generatedPlan.plan];
    if (generatedPlan.plan.epic) {
      const projectContext = await resolveProjectContext(currentBaseDir);
      const allPlans = loadPlansFromDb(
        currentBaseDir,
        projectContext.repository.repositoryId
      ).plans;
      plansToQueue = getChildPlans(currentPlanId, allPlans)
        .filter((plan) => !plan.epic && plan.tasks?.some((task) => !task.done))
        .toSorted((a, b) => (a.id ?? 0) - (b.id ?? 0));
      if (plansToQueue.length === 0) {
        throw new Error('The generated epic has no child plans with unfinished tasks to queue.');
      }
    } else if (!generatedPlan.plan.tasks?.some((task) => !task.done)) {
      throw new Error('Only a generated plan with unfinished tasks can enter the automatic queue.');
    }
    const queuedPlanIds: number[] = [];
    for (const plan of plansToQueue) {
      if (plan.id == null) continue;
      const resolvedPlan = await resolvePlanByNumericId(plan.id, currentBaseDir);
      await writePlanFile(
        resolvedPlan.planPath,
        {
          ...resolvedPlan.plan,
          status: 'queued',
          updatedAt: new Date().toISOString(),
        },
        { cwdForIdentity: currentBaseDir, skipDb: true }
      );
      queuedPlanIds.push(plan.id);
    }
    if (options.commit) {
      const planTitle = parsedPlan.title || parsedPlan.goal || 'plan';
      const commitExitCode = await commitAll(`Add plan: ${planTitle}`, currentBaseDir);
      if (commitExitCode !== 0) {
        throw new Error(`Failed to commit queued plans for ${currentPlanId}.`);
      }
      log(chalk.green('✓ Committed changes'));
    }
    if (roundTripContext) {
      await runPostExecutionWorkspaceSync(
        roundTripContext,
        `Queue generated plan ${currentPlanId}`
      );
    }
    for (const planId of queuedPlanIds) {
      await withPlanAutoSync(planId, currentBaseDir, async (): Promise<void> => {
        await setPlanStatusById(planId, 'queued', currentBaseDir);
      });
    }
    log(
      chalk.green(
        `✓ Queued plan${queuedPlanIds.length === 1 ? '' : 's'} ${queuedPlanIds.join(', ')} for automatic execution`
      )
    );
  }
}
