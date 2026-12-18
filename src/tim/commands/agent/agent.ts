// Command handler for 'tim agent' and 'tim run'
// Automatically executes steps in a plan YAML file

import chalk from 'chalk';
import * as path from 'path';
import * as fs from 'node:fs/promises';
import { promptConfirm } from '../../../common/input.js';
import {
  getCurrentBranchName,
  getGitRoot,
  getTrunkBranch,
  getUsingJj,
} from '../../../common/git.js';
import { getLogDir } from '../../../common/config_paths.js';
import { CleanupRegistry } from '../../../common/cleanup_registry.js';
import { getLoggerAdapter } from '../../../logging/adapter.js';
import { HeadlessAdapter } from '../../../logging/headless_adapter.js';
import {
  boldMarkdownHeaders,
  closeLogFile,
  error,
  log,
  openLogFile,
  sendStructured,
  warn,
} from '../../../logging.js';
import { executePostApplyCommand } from '../../actions.js';
import { loadEffectiveConfig, loadGlobalConfigForNotifications } from '../../configLoader.js';
import { getDefaultConfig, type TimConfig } from '../../configSchema.js';
import { getDatabase } from '../../db/database.js';
import { getPlanByUuid } from '../../db/plan.js';
import { retryOnSqliteBusy } from '../../db/sqlite_retry.js';
import { getProjectUuidForId, writePlanSetScalar } from '../../sync/write_router.js';
import { getCombinedTitleFromSummary } from '../../display_utils.js';
import {
  buildExecutorAndLog,
  DEFAULT_EXECUTOR,
  defaultModelForExecutor,
} from '../../executors/index.js';
import type { ClaudeCodeReasoningEffort, CodexReasoningLevel } from '../../executors/schemas.js';
import type { Executor, ExecutorCommonOptions } from '../../executors/types.js';
import { DEFAULT_ORCHESTRATOR_INSTRUCTION_MODE } from '../../executors/shared/orchestrator_instruction_mode.js';
import type { PlanSchema } from '../../planSchema.js';
import {
  readPlanFile,
  resolvePlanByNumericId,
  setPlanStatusById,
  writePlanToDb,
  writePlanFile,
} from '../../plans.js';
import {
  getCompletionStatus,
  isWorkComplete,
  isPlanComplete,
} from '../../plans/plan_state_utils.js';
import { findNextActionableItem } from '../../plans/find_next.js';
import { markStepDone, markTaskDone } from '../../plans/mark_done.js';
import { prepareNextStep } from '../../plans/prepare_step.js';
import { watchPlanFile } from '../../plan_file_watcher.js';
import { buildExecutionPromptWithoutSteps } from '../../prompt_builder.js';
import { tryMaterializeReferenceArtifactPathsForExecution } from '../../reference_artifacts.js';
import { buildDescriptionFromPlan } from '../../display_utils.js';
import { executeBatchMode } from './batch_mode.js';
import { runPlanDevelopmentMode } from './development_mode.js';
import { sendFailureReport, timestamp } from './agent_helpers.js';
import { loadPlansForBoardflowAncestor, moveIssuesToInProgressForAgentRun } from './issue_state.js';
import { markParentInProgress } from './parent_plans.js';
import { SummaryCollector } from '../../summary/collector.js';
import { writeOrDisplaySummary } from '../../summary/display.js';
import { autoClaimPlan, isAutoClaimEnabled } from '../../assignments/auto_claim.js';
import { runUpdateDocs } from '../update-docs.js';
import { handleReviewCommand } from '../review.js';
import { sendNotification } from '../../notifications.js';
import { isTunnelActive } from '../../../logging/tunnel_client.js';
import { runWithHeadlessAdapterIfEnabled, type HeadlessPlanSummary } from '../../headless.js';
import {
  getWorkspaceInfoByPath,
  patchWorkspaceInfo,
  touchWorkspaceInfo,
} from '../../workspace/workspace_info.js';
import { buildTimEnvironmentTemplateContext } from '../../environment.js';
import { setupWorkspace } from '../../workspace/workspace_setup.js';
import {
  materializePlansForExecution,
  prepareWorkspaceRoundTrip,
  runPostExecutionWorkspaceSync,
  runPreExecutionWorkspaceSync,
} from '../../workspace/workspace_roundtrip.js';
import { LifecycleManager } from '../../lifecycle.js';
import { getSignalExitCode, isShuttingDown, setDeferSignalExit } from '../../shutdown_state.js';
import { purgeArtifacts } from '../../artifacts/service.js';
import {
  findLatestPlanFromDb,
  findNextPlanFromDb,
  findNextReadyDependencyFromDb,
  toHeadlessPlanSummary,
} from '../plan_discovery.js';
import { clearTmpDir } from '../../batch_review_cache.js';
import { autoCreatePrForPlan, detectExistingPrUrl } from '../create_pr.js';
import { autoUploadArtifactsToPr } from '../upload_artifacts.js';
import { updateProofResultInPr } from '../../proof/pr_body_update.js';
import { runPrStacking } from '../../pr_stacking/runner.js';
import { requestDraftPreparation } from '../../draft_preparation/request.js';
import { withPlanAutoSync } from '../../plan_materialize.js';
import {
  CollaborativeAgentSession,
  isCollaborativeAgentExecutor,
} from './collaborative_session.js';

interface AgentCommandOptions {
  nextReady?: number;
  latest?: boolean;
  next?: boolean;
  current?: boolean;
  nonInteractive?: boolean;
  log?: boolean;
  workspace?: string;
  autoWorkspace?: boolean;
  newWorkspace?: boolean;
  requireWorkspace?: boolean;
  createBranch?: boolean;
  workspaceSync?: boolean;
  orchestrator?: string;
  model?: string;
  executor?: string;
  dynamicInstructions?: string;
  simple?: boolean;
  tdd?: boolean;
  terminalInput?: boolean;
  reviewExecutor?: string;
  effort?: string;
  updateDocs?: 'after-iteration' | 'after-completion' | 'after-review' | 'manual' | 'never';
  summary?: boolean;
  summaryFile?: string;
  serialTasks?: boolean;
  continuousBatches?: boolean;
  dryRun?: boolean;
  finalReview?: boolean;
  steps?: string;
  reviewThreadContext?: string;
}

function buildTaskForTasklessPlan(planData: PlanSchema): PlanSchema['tasks'][number] {
  const fallbackTitle =
    typeof planData.id === 'number' ? `Plan ${planData.id}` : (planData.uuid ?? 'Untitled Plan');
  const title = planData.title?.trim() || planData.goal?.trim() || fallbackTitle;

  return {
    title,
    done: false,
    description: 'Implement the work described in the plan text.',
  };
}

async function ensureTasklessPlanHasExecutableTask(
  planData: PlanSchema,
  planFilePath: string | null,
  baseDir: string,
  config: TimConfig
): Promise<boolean> {
  if (planData.tasks.length > 0) {
    return false;
  }

  planData.tasks = [buildTaskForTasklessPlan(planData)];
  planData.updatedAt = new Date().toISOString();
  await writePlanFile(planFilePath, planData, { cwdForIdentity: baseDir, config });
  return true;
}

export function scheduleOpportunisticArtifactPurge(config: TimConfig): void {
  void purgeArtifacts({
    olderThanDays: config.artifactRetentionDays,
    config,
  }).catch((err) => {
    warn(
      `Artifact purge during agent shutdown failed: ${err instanceof Error ? err.message : err}`
    );
  });
}

interface AgentGlobalCliOptions {
  config?: string;
}

type OrchestratorModelKey = 'claude' | 'codex';

function getOrchestratorModelKey(executorName: string): OrchestratorModelKey | undefined {
  if (executorName === 'claude-code' || executorName === 'claude') {
    return 'claude';
  }
  if (executorName === 'codex-cli' || executorName === 'codex') {
    return 'codex';
  }
  return undefined;
}

function resolveAgentExecutionModel(
  executorName: string,
  options: AgentCommandOptions,
  config: TimConfig
): string | undefined {
  const modelKey = getOrchestratorModelKey(executorName);
  const configuredOrchestratorModel = modelKey ? config.orchestrator?.model?.[modelKey] : undefined;

  return (
    options.model ||
    configuredOrchestratorModel ||
    config.models?.execution ||
    defaultModelForExecutor(executorName, 'execution')
  );
}

function buildOrchestratorExecutorOptions(
  executorName: string,
  options: AgentCommandOptions,
  config: TimConfig
): Record<string, unknown> | undefined {
  const modelKey = getOrchestratorModelKey(executorName);
  const configuredEffort = modelKey ? config.orchestrator?.effort?.[modelKey] : undefined;
  const configuredOrCliEffort = options.effort || configuredEffort;

  if (!configuredOrCliEffort) {
    return undefined;
  }

  if (modelKey === 'claude') {
    return { reasoningEffort: configuredOrCliEffort as ClaudeCodeReasoningEffort };
  }

  if (modelKey === 'codex') {
    const codexExecutorOptions = config.executors?.['codex-cli'];
    const existingReasoning =
      codexExecutorOptions && 'reasoning' in codexExecutorOptions
        ? codexExecutorOptions.reasoning
        : undefined;
    return {
      reasoning: {
        ...(existingReasoning &&
        typeof existingReasoning === 'object' &&
        !Array.isArray(existingReasoning)
          ? existingReasoning
          : {}),
        default: configuredOrCliEffort as CodexReasoningLevel,
      },
    };
  }

  return undefined;
}

async function updatePlanTimestampWithAutoSync(
  currentPlanFile: string,
  repoRoot: string,
  config: TimConfig,
  update: (plan: PlanSchema) => void
): Promise<void> {
  const initialPlan = await readPlanFile(currentPlanFile);
  const planId = initialPlan.id;
  if (typeof planId !== 'number') {
    update(initialPlan);
    await writePlanFile(currentPlanFile, initialPlan, { cwdForIdentity: repoRoot, config });
    return;
  }

  await withPlanAutoSync(planId, repoRoot, async () => {
    const updatedPlan = await readPlanFile(currentPlanFile);
    update(updatedPlan);
    await writePlanFile(currentPlanFile, updatedPlan, { cwdForIdentity: repoRoot, config });
  });
}

export async function handleAgentCommand(
  planId: number | undefined,
  options: AgentCommandOptions,
  globalCliOptions: AgentGlobalCliOptions
) {
  let config = getDefaultConfig();
  let resolvedPlanId: number | undefined;
  let headlessPlanSummary: HeadlessPlanSummary | undefined;
  let didInvokeAgent = false;
  let handledAgentError = false;
  let noPlanMessage: string | undefined;
  const notifyNoPlanFound = async (message: string): Promise<void> => {
    try {
      const cwd = await getGitRoot();
      await sendNotification(config, {
        command: 'agent',
        event: 'agent_done',
        status: 'success',
        message,
        cwd,
      });
    } catch (err) {
      warn(`Failed to send notification: ${err as Error}`);
    }
  };
  const notifyAgentError = async (message: string, errorMessage?: string): Promise<void> => {
    try {
      let cwd = process.cwd();
      try {
        cwd = await getGitRoot();
      } catch {
        // Fall back to process.cwd() when git root resolution fails.
      }
      await sendNotification(config, {
        command: 'agent',
        event: 'agent_done',
        status: 'error',
        message,
        errorMessage,
        cwd,
      });
    } catch (err) {
      warn(`Failed to send notification: ${err as Error}`);
    }
  };

  try {
    if (options.nextReady !== undefined) {
      // Find the next ready dependency of the specified parent plan
      const repoRoot = await getGitRoot();
      const result = await findNextReadyDependencyFromDb(options.nextReady, repoRoot, repoRoot);

      if (!result.plan) {
        noPlanMessage = result.message;
      } else {
        if (typeof result.plan.id === 'number' && result.plan.title) {
          sendStructured({
            type: 'plan_discovery',
            timestamp: timestamp(),
            planId: result.plan.id,
            title: result.plan.title,
          });
        } else {
          log(chalk.green(`Found ready plan: ${getCombinedTitleFromSummary(result.plan)}`));
        }
        resolvedPlanId = result.plan.id;
        headlessPlanSummary = toHeadlessPlanSummary(result.plan);
      }
    } else if (options.latest) {
      const repoRoot = await getGitRoot();
      const latestPlan = await findLatestPlanFromDb(repoRoot, repoRoot);

      if (!latestPlan) {
        noPlanMessage = 'No plans found in the database.';
      } else {
        if (typeof latestPlan.id === 'number') {
          sendStructured({
            type: 'plan_discovery',
            timestamp: timestamp(),
            planId: latestPlan.id,
            title: getCombinedTitleFromSummary(latestPlan),
          });
        } else {
          log(chalk.green(`Found latest plan: ${getCombinedTitleFromSummary(latestPlan)}`));
        }
        resolvedPlanId = latestPlan.id;
        headlessPlanSummary = toHeadlessPlanSummary(latestPlan);
      }
    } else if (options.next || options.current) {
      const repoRoot = await getGitRoot();
      const plan = await findNextPlanFromDb(repoRoot, repoRoot, {
        includePending: true,
        includeInProgress: options.current,
      });

      if (!plan) {
        noPlanMessage = options.current
          ? 'No current plans found. No plans are in progress or ready to be implemented.'
          : 'No ready plans found. All pending plans have incomplete dependencies.';
      } else {
        if (typeof plan.id === 'number') {
          sendStructured({
            type: 'plan_discovery',
            timestamp: timestamp(),
            planId: plan.id,
            title: getCombinedTitleFromSummary(plan),
          });
        } else {
          log(chalk.green(`Found plan: ${getCombinedTitleFromSummary(plan)}`));
        }
        resolvedPlanId = plan.id;
        headlessPlanSummary = toHeadlessPlanSummary(plan);
      }
    } else {
      if (!planId) {
        throw new Error(
          'A numeric plan ID is required, or use --next/--current/--next-ready/--latest to find a plan'
        );
      }
      resolvedPlanId = planId;
    }

    if (resolvedPlanId && !headlessPlanSummary) {
      try {
        const repoRoot = await getGitRoot();
        const { plan } = await resolvePlanByNumericId(resolvedPlanId, repoRoot);
        headlessPlanSummary = toHeadlessPlanSummary(plan);
      } catch {
        // No-op: missing plan metadata should not block execution.
      }
    }

    await runWithHeadlessAdapterIfEnabled({
      enabled: !isTunnelActive(),
      command: 'agent',
      interactive: options.nonInteractive !== true,
      plan: headlessPlanSummary,
      callback: async () => {
        try {
          try {
            config = await loadEffectiveConfig(globalCliOptions.config);
          } catch (err) {
            config = await loadGlobalConfigForNotifications(globalCliOptions.config);
            throw err;
          }

          if (noPlanMessage !== undefined) {
            log(noPlanMessage);
            await notifyNoPlanFound(`tim agent completed: ${noPlanMessage} (no work executed)`);
            return;
          }

          if (!resolvedPlanId) {
            throw new Error('No plan resolved for agent execution.');
          }

          didInvokeAgent = true;
          await timAgent(resolvedPlanId, options, globalCliOptions);
        } catch (err) {
          if (!didInvokeAgent) {
            const errorMessage = err instanceof Error ? err.message : String(err);
            await notifyAgentError(`tim agent failed: ${errorMessage}`, errorMessage);
            handledAgentError = true;
          }
          throw err;
        }
      },
    });
  } catch (err) {
    if (!didInvokeAgent && !handledAgentError) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      await notifyAgentError(`tim agent failed: ${errorMessage}`, errorMessage);
    }
    throw err;
  }
}

export async function timAgent(
  planId: number,
  options: AgentCommandOptions,
  globalCliOptions: AgentGlobalCliOptions
) {
  const cleanupRegistry = CleanupRegistry.getInstance();
  let currentPlanFile = '';
  let config = getDefaultConfig();
  let currentBaseDir = process.cwd();
  let originalBaseDir = currentBaseDir;
  let touchedWorkspacePath: string | null = null;
  let roundTripContext: Awaited<ReturnType<typeof prepareWorkspaceRoundTrip>> = null;
  let executionError: Error | undefined;
  let hadExecutionFailure = false;
  let postExecutionError: Error | undefined;
  let failureReason: Error | undefined;
  let lastKnownPlan: PlanSchema | undefined;
  let planExecutor: Executor | undefined;
  let recordedBranch: string | undefined;
  let proofResultStored = false;
  let proofFailuresRemain = false;
  let finalReviewSavedIssues = false;
  let finalReviewTasksRemain = false;
  let lifecycleManager: LifecycleManager | undefined;
  let unregisterLifecycleCleanup: (() => void) | undefined;
  let lifecycleShutdownError: Error | undefined;
  let summaryEnabled = false;
  let summaryFilePath: string | undefined;
  let summaryCollector!: SummaryCollector;
  let planWatcher: ReturnType<typeof watchPlanFile> | undefined;
  let unregisterAgentMessagingCleanup: (() => void) | undefined;
  let collaborativeAgentSession: CollaborativeAgentSession | undefined;
  let agentMessagingShutdownError: Error | undefined;
  const recordFailure = (err: unknown): void => {
    if (failureReason) return;
    if (err instanceof Error) {
      failureReason = err;
      return;
    }
    failureReason = new Error(typeof err === 'string' ? err : String(err));
  };

  try {
    // Enable deferred signal exit so lifecycle shutdown can run asynchronously
    // Must be inside try so the finally block always resets it
    setDeferSignalExit(true);
    config = await loadEffectiveConfig(globalCliOptions.config);
    const agentMessagingEnabled = config.experimental?.agentMessaging === true;
    if (agentMessagingEnabled) {
      log('Experimental agent messaging is enabled');
    }
    const executorName = options.orchestrator || config.defaultOrchestrator || DEFAULT_EXECUTOR;
    const collaborativeOrchestratorExecutor = isCollaborativeAgentExecutor(executorName)
      ? executorName
      : undefined;
    if (agentMessagingEnabled && collaborativeOrchestratorExecutor === undefined) {
      throw new Error(
        `Experimental agent messaging requires the Claude or Codex orchestrator executor; received ${executorName}`
      );
    }
    currentBaseDir = await getGitRoot();
    let initialResolvedPlan = await resolvePlanByNumericId(planId, currentBaseDir);
    let initialPlanData = initialResolvedPlan.plan;

    if (!isShuttingDown()) {
      const taskCreated = await ensureTasklessPlanHasExecutableTask(
        initialPlanData,
        initialResolvedPlan.planPath,
        currentBaseDir,
        config
      );
      if (taskCreated) {
        sendStructured({
          type: 'workflow_progress',
          timestamp: timestamp(),
          phase: 'plan-preparation',
          message: 'Created an execution task for taskless plan',
        });
        initialResolvedPlan = await resolvePlanByNumericId(planId, currentBaseDir);
        initialPlanData = initialResolvedPlan.plan;
      }
    }

    if (options.log !== false) {
      const logDir = getLogDir();
      await fs.mkdir(logDir, { recursive: true });
      const logFilePath = path.join(
        logDir,
        `plan-${initialPlanData.id ?? 'unknown'}-agent-output.md`
      );
      openLogFile(logFilePath);
    }

    const workspaceResult = await setupWorkspace(
      {
        workspace: options.workspace,
        autoWorkspace: options.autoWorkspace,
        newWorkspace: options.newWorkspace,
        nonInteractive: options.nonInteractive,
        requireWorkspace: options.requireWorkspace,
        createBranch: options.createBranch,
        planId: initialPlanData.id,
        planUuid: initialPlanData.uuid,
      },
      currentBaseDir,
      initialResolvedPlan.planPath ?? undefined,
      config,
      'tim agent'
    );

    originalBaseDir = currentBaseDir;
    currentBaseDir = workspaceResult.baseDir;
    currentPlanFile = workspaceResult.planFile;
    touchedWorkspacePath = currentBaseDir;

    await clearTmpDir(currentBaseDir);

    if (path.resolve(currentBaseDir) !== path.resolve(originalBaseDir)) {
      roundTripContext = await prepareWorkspaceRoundTrip({
        workspacePath: currentBaseDir,
        workspaceSyncEnabled: options.workspaceSync !== false,
        branchCreatedDuringSetup: workspaceResult.branchCreatedDuringSetup,
      });
    }

    if (roundTripContext) {
      await runPreExecutionWorkspaceSync(roundTripContext);

      const materializedPlanFile = await materializePlansForExecution(
        currentBaseDir,
        initialPlanData.id
      );
      if (materializedPlanFile) {
        currentPlanFile = materializedPlanFile;
      }
    }

    // Use the validated orchestrator selected before workspace setup.
    const agentExecutionModel = resolveAgentExecutionModel(executorName, options, config);

    // Determine subagent executor: CLI --executor flag -> config defaultSubagentExecutor -> 'dynamic'
    const subagentExecutor = (options.executor || config.defaultSubagentExecutor || 'dynamic') as
      | 'codex-cli'
      | 'claude-code'
      | 'dynamic';

    // Determine dynamic subagent instructions: CLI flag -> config -> default
    const dynamicSubagentInstructions =
      options.dynamicInstructions ||
      config.dynamicSubagentInstructions ||
      'Prefer claude-code for UI tasks, codex-cli for everything else. When you use one for the implementer, prefer to use the other for the tester.';

    // Determine how prescriptive the orchestrator should be with subagents.
    const orchestratorInstructionMode =
      config.orchestratorInstructionMode ?? DEFAULT_ORCHESTRATOR_INSTRUCTION_MODE;

    // Check if the plan needs preparation
    const planData = await readPlanFile(currentPlanFile);
    lastKnownPlan = planData;
    let projectIdForIssueTracker: number | undefined;
    if (planData.uuid) {
      const planRow = getPlanByUuid(getDatabase(), planData.uuid);
      projectIdForIssueTracker = planRow?.project_id;
    }

    if (!isShuttingDown()) {
      await moveIssuesToInProgressForAgentRun(planData, config, projectIdForIssueTracker, {
        plansById: loadPlansForBoardflowAncestor(config, projectIdForIssueTracker, planData),
      });
    }

    // Update workspace description from plan data (if running in a tracked workspace)
    if (!isShuttingDown()) {
      await updateWorkspaceDescriptionFromPlan(currentBaseDir, planData, config);
    }

    // Record the current branch on the plan so PR auto-linking can match it.
    // Only record non-trunk branches; skip if shutting down or plan has no UUID.
    if (!isShuttingDown() && planData.uuid) {
      try {
        const [currentBranch, trunkBranch] = await Promise.all([
          getCurrentBranchName(currentBaseDir),
          getTrunkBranch(currentBaseDir),
        ]);
        if (currentBranch && currentBranch !== trunkBranch) {
          const db = getDatabase();
          const planRow = getPlanByUuid(db, planData.uuid);
          if (planRow) {
            const projectUuid = getProjectUuidForId(db, planRow.project_id);
            await writePlanSetScalar(db, config, projectUuid, {
              planUuid: planData.uuid,
              field: 'branch',
              value: currentBranch,
              baseRevision: planRow.revision,
            });
            recordedBranch = currentBranch;
          }
        }
      } catch (err) {
        warn(`Failed to record branch on plan: ${err as Error}`);
      }
    }

    const workspaceInfo = getWorkspaceInfoByPath(currentBaseDir);
    const timEnvironment = {
      environment: config.environment,
      context: buildTimEnvironmentTemplateContext({
        repoPath: originalBaseDir,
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
          planId: planData.id,
          planUuid: planData.uuid,
          planFilePath: currentPlanFile,
          branch: planData.branch ?? recordedBranch,
        },
      }),
    };

    if (config.lifecycle?.commands && config.lifecycle.commands.length > 0 && !isShuttingDown()) {
      lifecycleManager = new LifecycleManager(
        config.lifecycle.commands,
        currentBaseDir,
        workspaceInfo?.workspaceType,
        'agent',
        undefined,
        {
          timEnvironment,
        }
      );
      unregisterLifecycleCleanup = cleanupRegistry.register(() => lifecycleManager?.killDaemons());
      await lifecycleManager.startup();
    }

    const loggerAdapter = getLoggerAdapter();
    if (currentPlanFile && loggerAdapter instanceof HeadlessAdapter) {
      planWatcher = watchPlanFile(currentPlanFile, ({ content, tasks }) => {
        loggerAdapter.sendPlanContent(content, tasks);
      });
    }

    // Check if plan has simple field set and respect it
    // CLI flags take precedence: explicit --simple or --no-simple override plan field
    const hasExplicitSimpleFlag = 'simple' in options && options.simple !== undefined;
    if (!hasExplicitSimpleFlag && planData.simple === true) {
      options.simple = true;
    }
    // Check if plan has tdd field set and respect it
    // CLI flags take precedence: explicit --tdd or --no-tdd override plan field
    const hasExplicitTddFlag = 'tdd' in options && options.tdd !== undefined;
    if (!hasExplicitTddFlag && planData.tdd === true) {
      options.tdd = true;
    }

    const executorConfigEntry =
      config.executors && executorName in config.executors
        ? (config.executors as Record<string, unknown>)[executorName]
        : undefined;
    const configSimpleMode =
      executorConfigEntry && typeof executorConfigEntry === 'object'
        ? (executorConfigEntry as { simpleMode?: unknown }).simpleMode
        : undefined;
    const simpleModeEnabled = options.simple === true || configSimpleMode === true;
    const tddModeEnabled = options.tdd === true;
    const noninteractive = options.nonInteractive === true;
    const terminalInputEnabled =
      !noninteractive &&
      process.stdin.isTTY === true &&
      options.terminalInput !== false &&
      config.terminalInput !== false;

    if (agentMessagingEnabled) {
      collaborativeAgentSession = await CollaborativeAgentSession.create({
        planId: planData.id ?? planId,
        repositoryRoot: currentBaseDir,
        configPath: globalCliOptions.config,
        orchestratorExecutor: collaborativeOrchestratorExecutor!,
        noninteractive,
      });
      unregisterAgentMessagingCleanup = cleanupRegistry.register(() =>
        collaborativeAgentSession?.close()
      );
    }

    const sharedExecutorOptions: ExecutorCommonOptions = {
      baseDir: currentBaseDir,
      model: agentExecutionModel,
      noninteractive: noninteractive ? true : undefined,
      terminalInput: terminalInputEnabled,
      simpleMode: simpleModeEnabled ? true : undefined,
      agentMessagingEnabled,
      implementerTests: config.experimental?.implementerTests === true,
      claudePermissionPromptCoordinator:
        collaborativeAgentSession?.claudePermissionPromptCoordinator,
      claudeAgentToolContext: collaborativeAgentSession?.claudeAgentToolContext,
      codexDynamicToolProvider: collaborativeAgentSession?.codexDynamicToolProvider,
      orchestratorInputAdapter: collaborativeAgentSession?.orchestratorInputAdapter,
      hasActiveCollaborativeSubagents: collaborativeAgentSession?.hasActiveSubagents,
      reviewExecutor: options.reviewExecutor,
      subagentExecutor,
      dynamicSubagentInstructions,
      orchestratorInstructionMode,
      quality: config.quality,
      timEnvironment,
      agentEnvironmentIdentity: collaborativeAgentSession?.orchestratorEnvironmentIdentity,
    };

    const orchestratorExecutorOptions = buildOrchestratorExecutorOptions(
      executorName,
      options,
      config
    );
    const executorOptions = options.simple
      ? { ...orchestratorExecutorOptions, simpleMode: true }
      : orchestratorExecutorOptions;
    const executor =
      executorOptions !== undefined
        ? buildExecutorAndLog(executorName, sharedExecutorOptions, config, executorOptions)
        : buildExecutorAndLog(executorName, sharedExecutorOptions, config);
    planExecutor = executor;
    const isNonInteractiveReview = !terminalInputEnabled;
    const executionMode: 'normal' | 'simple' | 'tdd' = tddModeEnabled
      ? 'tdd'
      : simpleModeEnabled
        ? 'simple'
        : 'normal';

    // Determine updateDocs mode: CLI option overrides config
    const updateDocsMode:
      | 'never'
      | 'after-iteration'
      | 'after-completion'
      | 'after-review'
      | 'manual' = options.updateDocs || config.updateDocs?.mode || 'never';

    if (isAutoClaimEnabled() && !isShuttingDown()) {
      if (planData.uuid) {
        try {
          await autoClaimPlan(
            { plan: planData, uuid: planData.uuid },
            { cwdForIdentity: currentBaseDir }
          );
        } catch (err) {
          const label = planData.id ?? planData.uuid;
          warn(`Failed to auto-claim plan ${label}: ${err as Error}`);
        }
      } else {
        warn(`Plan at ${currentPlanFile} is missing a UUID; skipping auto-claim.`);
      }
    }

    // Initialize execution summary collection
    // Default enabled unless explicitly disabled by CLI or env var
    // TIM_SUMMARY_ENABLED can be set to '0' or 'false' (case-insensitive) to disable by default
    const envSummary = process.env.TIM_SUMMARY_ENABLED;
    const envSummaryEnabled =
      envSummary == null ? true : !(envSummary.toLowerCase() === 'false' || envSummary === '0');
    summaryEnabled = options.summary === false ? false : envSummaryEnabled;
    summaryFilePath = options.summaryFile;
    summaryCollector = new SummaryCollector({
      planId: planData.id?.toString() ?? 'unknown',
      planTitle: planData.title ?? 'Untitled Plan',
      planFilePath: currentPlanFile,
      mode: options.serialTasks ? 'serial' : 'batch',
    });
    if (summaryEnabled) summaryCollector.recordExecutionStart(currentBaseDir);
    const runPostApplyCommands = async (): Promise<string | null> => {
      if (!config.postApplyCommands || config.postApplyCommands.length === 0) {
        return null;
      }

      sendStructured({
        type: 'workflow_progress',
        timestamp: timestamp(),
        phase: 'post-apply',
        message: 'Running post-apply commands',
      });
      for (const commandConfig of config.postApplyCommands) {
        if (isShuttingDown()) {
          return null;
        }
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

    const maxSteps = options.steps ? parseInt(options.steps, 10) : Infinity;

    // Check if batch mode is enabled (default is true, disabled by --serial-tasks)
    if (!options.serialTasks && !isShuttingDown()) {
      try {
        const batchResult = await executeBatchMode(
          {
            config,
            baseDir: currentBaseDir,
            currentPlanFile,
            executor,
            dryRun: options.dryRun,
            executorName,
            maxSteps,
            executionMode,
            updateDocsMode,
            finalReview: options.finalReview,
            configPath: globalCliOptions.config,
            terminalInput: terminalInputEnabled,
            reviewThreadContext: options.reviewThreadContext,
            continuousBatches: options.continuousBatches,
            timEnvironment,
          },
          summaryEnabled ? summaryCollector : undefined
        );
        proofResultStored = batchResult?.proofResultStored ?? false;
        proofFailuresRemain = batchResult?.proofFailuresRemain ?? false;
        finalReviewSavedIssues = batchResult?.finalReviewSavedIssues ?? false;
        finalReviewTasksRemain = batchResult?.finalReviewTasksRemain ?? false;
        return;
      } catch (err) {
        if (summaryEnabled) summaryCollector.addError(err);
        throw err;
      }
    }

    log('Starting agent to execute plan:', currentPlanFile);
    let hasError = false;

    // Reference artifacts are materialized lazily the first time a simple task
    // (which flows through buildExecutionPromptWithoutSteps) is executed. The
    // stepped path materializes independently inside prepareNextStep(), so we
    // avoid doing redundant work here for stepped plans.
    let referenceArtifactPaths: string[] = [];
    let referenceArtifactsMaterialized = false;
    const materializeReferenceArtifactsOnce = async (planId: number | undefined): Promise<void> => {
      if (referenceArtifactsMaterialized || typeof planId !== 'number') {
        return;
      }
      referenceArtifactsMaterialized = true;
      referenceArtifactPaths = await tryMaterializeReferenceArtifactPathsForExecution(
        currentBaseDir,
        planId
      );
    };

    let stepCount = 0;
    while (stepCount < maxSteps) {
      if (isShuttingDown()) {
        break;
      }

      stepCount++;

      const planData = await readPlanFile(currentPlanFile);
      lastKnownPlan = planData;
      let planFileNeedsUpdate = false;

      // Start or resume execution after the user requests a run.
      if (
        (planData.status === 'pending' ||
          planData.status === 'queued' ||
          planData.status === 'needs_attention') &&
        !isShuttingDown()
      ) {
        planData.status = 'in_progress';
        planData.updatedAt = new Date().toISOString();
        planFileNeedsUpdate = true;

        // If this plan has a parent, mark it as in_progress too
        if (planData.parent && !isShuttingDown()) {
          await markParentInProgress(planData.parent, config);
        }
      }

      if (planFileNeedsUpdate && !isShuttingDown()) {
        await writePlanFile(currentPlanFile, planData);
      }

      const actionableItem = findNextActionableItem(planData);
      if (!actionableItem) {
        sendStructured({
          type: 'task_completion',
          timestamp: timestamp(),
          planComplete: true,
        });
        break;
      }

      // Branch based on the type of actionable item
      if (actionableItem.type === 'task') {
        // Simple task without steps
        sendStructured({
          type: 'agent_iteration_start',
          timestamp: timestamp(),
          iterationNumber: stepCount,
          taskTitle: actionableItem.task.title,
          taskDescription: actionableItem.task.description,
        });

        await materializeReferenceArtifactsOnce(planData.id);

        // Build the prompt for the simple task using the unified function
        let taskPrompt = await buildExecutionPromptWithoutSteps({
          executor,
          planData,
          planFilePath: currentPlanFile,
          baseDir: currentBaseDir,
          config,
          task: {
            title: actionableItem.task.title,
            description: actionableItem.task.description,
          },
          filePathPrefix: executor.filePathPrefix,
          includeCurrentPlanContext: false, // Don't include current plan context since it's already in project context
          referenceArtifactPaths,
        });

        if (options.reviewThreadContext) {
          taskPrompt = options.reviewThreadContext + '\n\n' + taskPrompt;
        }

        if (options.dryRun) {
          log(boldMarkdownHeaders('\n## Dry Run - Generated Prompt\n'));
          log(taskPrompt);
          log('\n--dry-run mode: Would execute the above prompt');
          break;
        }

        if (isShuttingDown()) break;

        try {
          sendStructured({
            type: 'agent_step_start',
            timestamp: timestamp(),
            phase: 'execution',
            executor: executorName,
            stepNumber: stepCount,
          });
          const start = Date.now();
          const output = await executor.execute(taskPrompt, {
            planId: planData.id?.toString() ?? 'unknown',
            planTitle: planData.title ?? 'Untitled Plan',
            planFilePath: currentPlanFile,
            executionMode,
            captureOutput: summaryEnabled ? 'result' : 'none',
          });
          // Detect executor-declared failure and stop early
          const ok = output ? output.success !== false : true;
          if (!ok) {
            const fd = output?.failureDetails;
            sendFailureReport(fd?.problems || 'Executor reported failure.', {
              requirements: fd?.requirements,
              problems: fd?.problems,
              solutions: fd?.solutions,
              sourceAgent: fd?.sourceAgent,
            });
            hasError = true;
            recordFailure(fd?.problems || 'Executor reported failure.');
          }
          sendStructured({
            type: 'agent_step_end',
            timestamp: timestamp(),
            phase: 'execution',
            success: ok,
            summary: ok ? 'Task execution completed.' : 'Task execution failed.',
          });
          if (summaryEnabled) {
            const end = Date.now();
            summaryCollector.addStepResult({
              title: `Task ${actionableItem.taskIndex + 1}: ${actionableItem.task.title}`,
              executor: executorName,
              output: output ?? undefined,
              success: ok,
              startedAt: new Date(start).toISOString(),
              endedAt: new Date(end).toISOString(),
              durationMs: end - start,
            });
          }
          if (hasError) break;
        } catch (err) {
          error('Task execution failed:', err);
          hasError = true;
          recordFailure(err);
          if (summaryEnabled) {
            summaryCollector.addStepResult({
              title: `Task ${actionableItem.taskIndex + 1}: ${actionableItem.task.title}`,
              executor: executorName,
              success: false,
              errorMessage: String(err instanceof Error ? err.message : err),
            });
          }
          sendStructured({
            type: 'agent_step_end',
            timestamp: timestamp(),
            phase: 'execution',
            success: false,
            summary: `Task execution threw: ${String(err instanceof Error ? err.message : err)}`,
          });
          break;
        }

        if (isShuttingDown()) break;

        // Run post-apply commands if configured
        const failedPostApplyCommand = await runPostApplyCommands();
        if (failedPostApplyCommand) {
          error(`Agent stopping because required command "${failedPostApplyCommand}" failed.`);
          hasError = true;
          recordFailure(`Post-apply command failed: ${failedPostApplyCommand}`);
          if (summaryEnabled) summaryCollector.addError('Post-apply command failed');
          break;
        }

        // Update docs if configured for after-iteration mode
        if (updateDocsMode === 'after-iteration') {
          if (isShuttingDown()) break;

          try {
            await runUpdateDocs(planData, currentPlanFile, config, {
              executor: config.updateDocs?.executor,
              model: config.updateDocs?.model,
              baseDir: currentBaseDir,
              justCompletedTaskIndices: [actionableItem.taskIndex],
              nonInteractive: noninteractive,
              terminalInput: terminalInputEnabled,
            });
            await updatePlanTimestampWithAutoSync(
              currentPlanFile,
              currentBaseDir,
              config,
              (plan) => {
                plan.docsUpdatedAt = new Date().toISOString();
              }
            );
          } catch (err) {
            error('Failed to update documentation:', err);
            // Don't stop execution for documentation update failures
          }

          if (!isShuttingDown()) {
            const failedAfterDocsPostApplyCommand = await runPostApplyCommands();
            if (failedAfterDocsPostApplyCommand) {
              error(
                `Agent stopping because required command "${failedAfterDocsPostApplyCommand}" failed.`
              );
              hasError = true;
              recordFailure(`Post-apply command failed: ${failedAfterDocsPostApplyCommand}`);
              if (summaryEnabled) summaryCollector.addError('Post-apply command failed');
              break;
            }
          }
        }

        if (isShuttingDown()) break;

        // Mark the task as done
        try {
          log(boldMarkdownHeaders('\n## Marking task done\n'));
          const markResult = await markTaskDone(
            planData.id,
            actionableItem.taskIndex,
            { commit: true },
            currentBaseDir,
            config
          );
          // Defer file change tracking to the end for efficiency

          if (markResult.planComplete) {
            sendStructured({
              type: 'task_completion',
              timestamp: timestamp(),
              taskTitle: actionableItem.task.title,
              planComplete: true,
            });

            // Update docs if configured for after-completion mode
            if (updateDocsMode === 'after-completion') {
              if (isShuttingDown()) break;

              try {
                await runUpdateDocs(planData, currentPlanFile, config, {
                  executor: config.updateDocs?.executor,
                  model: config.updateDocs?.model,
                  baseDir: currentBaseDir,
                  nonInteractive: noninteractive,
                  terminalInput: terminalInputEnabled,
                });
                await updatePlanTimestampWithAutoSync(
                  currentPlanFile,
                  currentBaseDir,
                  config,
                  (plan) => {
                    plan.docsUpdatedAt = new Date().toISOString();
                  }
                );
              } catch (err) {
                error('Failed to update documentation:', err);
                // Don't stop execution for documentation update failures
              }

              if (!isShuttingDown()) {
                const failedAfterCompletionDocsPostApplyCommand = await runPostApplyCommands();
                if (failedAfterCompletionDocsPostApplyCommand) {
                  error(
                    `Agent stopping because required command "${failedAfterCompletionDocsPostApplyCommand}" failed.`
                  );
                  hasError = true;
                  recordFailure(
                    `Post-apply command failed: ${failedAfterCompletionDocsPostApplyCommand}`
                  );
                  if (summaryEnabled) summaryCollector.addError('Post-apply command failed');
                  break;
                }
              }
            }

            if (isShuttingDown()) break;

            // Run final review if enabled
            let planStillCompleteAfterReview = true;
            if (options.finalReview !== false) {
              sendStructured({
                type: 'workflow_progress',
                timestamp: timestamp(),
                phase: 'final-review',
                message: 'Running final review',
              });
              try {
                const reviewResult = await handleReviewCommand(
                  initialPlanData.id,
                  isNonInteractiveReview
                    ? { cwd: currentBaseDir, saveIssues: true, noAutofix: true }
                    : { cwd: currentBaseDir },
                  {
                    parent: { opts: () => ({ config: globalCliOptions.config }) },
                  }
                );

                if (isNonInteractiveReview && (reviewResult?.issuesSaved ?? 0) > 0) {
                  finalReviewSavedIssues = true;
                  const updatedPlanData = await readPlanFile(currentPlanFile);
                  if (typeof updatedPlanData.id === 'number') {
                    await setPlanStatusById(
                      updatedPlanData.id,
                      'needs_review',
                      currentBaseDir,
                      currentPlanFile
                    );
                  } else {
                    warn(
                      `Review issues saved but plan has no numeric ID — status not updated to needs_review`
                    );
                  }
                  planStillCompleteAfterReview = false;
                } else if (reviewResult?.tasksAppended && reviewResult.tasksAppended > 0) {
                  // If tasks were appended, ask if user wants to continue
                  // Read the updated plan to get the plan ID
                  const updatedPlanData = await readPlanFile(currentPlanFile);
                  const planIdStr = updatedPlanData.id ? ` ${updatedPlanData.id}` : '';
                  let shouldContinue = false;
                  if (!isShuttingDown()) {
                    shouldContinue = await promptConfirm({
                      message: `${reviewResult.tasksAppended} new task(s) added from review to plan${planIdStr}. You can edit the plan first if needed. Continue running?`,
                      default: true,
                    });
                  }

                  if (shouldContinue) {
                    continue; // Continue the loop to process new tasks
                  }

                  // New tasks were appended but execution is not continuing,
                  // so the plan is no longer complete.
                  planStillCompleteAfterReview = false;
                }
              } catch (err) {
                warn(`Final review failed: ${err as Error}`);
                // Don't fail the agent - plan execution succeeded
              }
            }

            if (isShuttingDown()) break;

            const shouldRunAfterReviewDocs =
              updateDocsMode === 'after-review' &&
              (planStillCompleteAfterReview || finalReviewSavedIssues);

            if (shouldRunAfterReviewDocs) {
              if (isShuttingDown()) break;

              try {
                await runUpdateDocs(planData, currentPlanFile, config, {
                  executor: config.updateDocs?.executor,
                  model: config.updateDocs?.model,
                  baseDir: currentBaseDir,
                  nonInteractive: noninteractive,
                  terminalInput: terminalInputEnabled,
                });
                await updatePlanTimestampWithAutoSync(
                  currentPlanFile,
                  currentBaseDir,
                  config,
                  (plan) => {
                    plan.docsUpdatedAt = new Date().toISOString();
                  }
                );
              } catch (err) {
                error('Failed to update documentation:', err);
                // Don't stop execution for documentation update failures
              }

              if (!isShuttingDown()) {
                const failedAfterReviewDocsPostApplyCommand = await runPostApplyCommands();
                if (failedAfterReviewDocsPostApplyCommand) {
                  error(
                    `Agent stopping because required command "${failedAfterReviewDocsPostApplyCommand}" failed.`
                  );
                  hasError = true;
                  recordFailure(
                    `Post-apply command failed: ${failedAfterReviewDocsPostApplyCommand}`
                  );
                  if (summaryEnabled) summaryCollector.addError('Post-apply command failed');
                  break;
                }
              }
            } else if (updateDocsMode === 'after-review') {
              log('Skipping documentation update because final review produced follow-up work.');
            }

            break;
          }
          sendStructured({
            type: 'task_completion',
            timestamp: timestamp(),
            taskTitle: actionableItem.task.title,
            planComplete: false,
          });
        } catch (err) {
          error('Failed to mark task as done:', err);
          hasError = true;
          recordFailure(err);
          if (summaryEnabled) summaryCollector.addError(err);
          break;
        }

        continue;
      }

      // Handle step execution (existing logic)
      const pendingTaskInfo = {
        taskIndex: actionableItem.taskIndex,
        task: actionableItem.task,
      };

      const stepPreparationResult = await prepareNextStep(
        config,
        currentPlanFile,
        {
          filePathPrefix: executor.filePathPrefix,
        },
        currentBaseDir
      ).catch((err) => {
        error('Failed to prepare next step:', err);
        hasError = true;
        recordFailure(err);
        if (summaryEnabled) summaryCollector.addError(err);
        return null;
      });

      if (!stepPreparationResult) {
        break;
      }

      sendStructured({
        type: 'agent_iteration_start',
        timestamp: timestamp(),
        iterationNumber: stepCount,
        taskTitle: pendingTaskInfo.task.title,
        taskDescription: pendingTaskInfo.task.description,
      });

      const { taskIndex } = stepPreparationResult;

      let contextContent: string;

      sendStructured({
        type: 'workflow_progress',
        timestamp: timestamp(),
        phase: 'context',
        message: 'Using direct prompt as context',
      });
      contextContent = stepPreparationResult.prompt;
      if (options.reviewThreadContext) {
        contextContent = options.reviewThreadContext + '\n\n' + contextContent;
      }
      log(contextContent);

      if (options.dryRun) {
        log('\n--dry-run mode: Would execute the above context');
        break;
      }

      if (isShuttingDown()) break;

      try {
        sendStructured({
          type: 'agent_step_start',
          timestamp: timestamp(),
          phase: 'execution',
          executor: executorName,
          stepNumber: stepCount,
        });
        const start = Date.now();
        const output = await executor.execute(contextContent, {
          planId: planData.id?.toString() ?? 'unknown',
          planTitle: planData.title ?? 'Untitled Plan',
          planFilePath: currentPlanFile,
          executionMode,
          captureOutput: summaryEnabled ? 'result' : 'none',
          retryFastNoopOrchestratorTurn: true,
        });
        const ok = output ? output.success !== false : true;
        if (!ok) {
          const fd = output?.failureDetails;
          sendFailureReport(fd?.problems || 'Executor reported failure.', {
            requirements: fd?.requirements,
            problems: fd?.problems,
            solutions: fd?.solutions,
            sourceAgent: fd?.sourceAgent,
          });
          hasError = true;
          recordFailure(fd?.problems || 'Executor reported failure.');
        }
        sendStructured({
          type: 'agent_step_end',
          timestamp: timestamp(),
          phase: 'execution',
          success: ok,
          summary: ok ? 'Step execution completed.' : 'Step execution failed.',
        });
        if (summaryEnabled) {
          const end = Date.now();
          summaryCollector.addStepResult({
            title: pendingTaskInfo.task.title,
            executor: executorName,
            success: ok,
            output: output ?? undefined,
            startedAt: new Date(start).toISOString(),
            endedAt: new Date(end).toISOString(),
            durationMs: end - start,
          });
        }
        if (hasError) break;
      } catch (err) {
        error('Execution step failed:', err);
        hasError = true;
        recordFailure(err);
        if (summaryEnabled) {
          summaryCollector.addStepResult({
            title: pendingTaskInfo.task.title,
            executor: executorName,
            success: false,
            errorMessage: String(err instanceof Error ? err.message : err),
          });
        }
        sendStructured({
          type: 'agent_step_end',
          timestamp: timestamp(),
          phase: 'execution',
          success: false,
          summary: `Step execution threw: ${String(err instanceof Error ? err.message : err)}`,
        });
        break;
      }

      if (isShuttingDown()) break;

      const failedPostApplyCommand = await runPostApplyCommands();
      if (failedPostApplyCommand) {
        error(`Agent stopping because required command "${failedPostApplyCommand}" failed.`);
        hasError = true;
        recordFailure(`Post-apply command failed: ${failedPostApplyCommand}`);
        if (summaryEnabled) summaryCollector.addError('Post-apply command failed');
        break;
      }

      // Update docs if configured for after-iteration mode
      if (updateDocsMode === 'after-iteration') {
        if (isShuttingDown()) break;

        try {
          await runUpdateDocs(planData, currentPlanFile, config, {
            executor: config.updateDocs?.executor,
            model: config.updateDocs?.model,
            baseDir: currentBaseDir,
            justCompletedTaskIndices: [taskIndex],
            nonInteractive: noninteractive,
            terminalInput: terminalInputEnabled,
          });
          await updatePlanTimestampWithAutoSync(currentPlanFile, currentBaseDir, config, (plan) => {
            plan.docsUpdatedAt = new Date().toISOString();
          });
        } catch (err) {
          error('Failed to update documentation:', err);
          // Don't stop execution for documentation update failures
        }

        if (!isShuttingDown()) {
          const failedAfterDocsPostApplyCommand = await runPostApplyCommands();
          if (failedAfterDocsPostApplyCommand) {
            error(
              `Agent stopping because required command "${failedAfterDocsPostApplyCommand}" failed.`
            );
            hasError = true;
            recordFailure(`Post-apply command failed: ${failedAfterDocsPostApplyCommand}`);
            if (summaryEnabled) summaryCollector.addError('Post-apply command failed');
            break;
          }
        }
      }

      if (isShuttingDown()) break;

      let markResult;
      try {
        log(boldMarkdownHeaders('\n## Marking done\n'));
        markResult = await markStepDone(
          planData.id,
          { commit: true },
          { taskIndex },
          currentBaseDir,
          config
        );
        // Defer file change tracking to the end for efficiency
        sendStructured({
          type: 'task_completion',
          timestamp: timestamp(),
          taskTitle: pendingTaskInfo.task.title,
          planComplete: markResult.planComplete,
        });
        if (markResult.planComplete) {
          // Update docs if configured for after-completion mode
          if (updateDocsMode === 'after-completion') {
            if (isShuttingDown()) break;

            try {
              await runUpdateDocs(planData, currentPlanFile, config, {
                executor: config.updateDocs?.executor,
                model: config.updateDocs?.model,
                baseDir: currentBaseDir,
                nonInteractive: noninteractive,
                terminalInput: terminalInputEnabled,
              });
              await updatePlanTimestampWithAutoSync(
                currentPlanFile,
                currentBaseDir,
                config,
                (plan) => {
                  plan.docsUpdatedAt = new Date().toISOString();
                }
              );
            } catch (err) {
              error('Failed to update documentation:', err);
              // Don't stop execution for documentation update failures
            }

            if (!isShuttingDown()) {
              const failedAfterCompletionDocsPostApplyCommand = await runPostApplyCommands();
              if (failedAfterCompletionDocsPostApplyCommand) {
                error(
                  `Agent stopping because required command "${failedAfterCompletionDocsPostApplyCommand}" failed.`
                );
                hasError = true;
                recordFailure(
                  `Post-apply command failed: ${failedAfterCompletionDocsPostApplyCommand}`
                );
                if (summaryEnabled) summaryCollector.addError('Post-apply command failed');
                break;
              }
            }
          }

          if (updateDocsMode === 'after-review') {
            if (isShuttingDown()) break;

            try {
              await runUpdateDocs(planData, currentPlanFile, config, {
                executor: config.updateDocs?.executor,
                model: config.updateDocs?.model,
                baseDir: currentBaseDir,
                nonInteractive: noninteractive,
                terminalInput: terminalInputEnabled,
              });
              await updatePlanTimestampWithAutoSync(
                currentPlanFile,
                currentBaseDir,
                config,
                (plan) => {
                  plan.docsUpdatedAt = new Date().toISOString();
                }
              );
            } catch (err) {
              error('Failed to update documentation:', err);
              // Don't stop execution for documentation update failures
            }

            if (!isShuttingDown()) {
              const failedAfterReviewDocsPostApplyCommand = await runPostApplyCommands();
              if (failedAfterReviewDocsPostApplyCommand) {
                error(
                  `Agent stopping because required command "${failedAfterReviewDocsPostApplyCommand}" failed.`
                );
                hasError = true;
                recordFailure(
                  `Post-apply command failed: ${failedAfterReviewDocsPostApplyCommand}`
                );
                if (summaryEnabled) summaryCollector.addError('Post-apply command failed');
                break;
              }
            }
          }

          break;
        }
      } catch (err) {
        error('Failed to mark step as done:', err);
        hasError = true;
        recordFailure(err);
        if (summaryEnabled) summaryCollector.addError(err);
        break;
      }
    }

    if (hasError) {
      throw new Error('Agent stopped due to error.');
    }
  } catch (err) {
    hadExecutionFailure = true;
    executionError = failureReason ?? (err instanceof Error ? err : new Error(String(err)));
    throw err;
  } finally {
    await planWatcher?.closeAndFlush();
    planWatcher = undefined;

    // Stop all collaborative agents before plan write-back, workspace sync,
    // artifact publication, or lifecycle daemon shutdown can observe or alter
    // the shared working directory.
    try {
      if (collaborativeAgentSession !== undefined) {
        await collaborativeAgentSession.close();
      }
    } catch (err) {
      agentMessagingShutdownError = err instanceof Error ? err : new Error(String(err));
      if (!executionError) {
        executionError = agentMessagingShutdownError;
      } else {
        error(`Agent messaging shutdown failed: ${agentMessagingShutdownError}`);
      }
    } finally {
      unregisterAgentMessagingCleanup?.();
      unregisterAgentMessagingCleanup = undefined;
    }

    let workspaceSyncError: Error | undefined;
    if (currentPlanFile && !isShuttingDown()) {
      try {
        const updatedPlan = await readPlanFile(currentPlanFile);
        // Preserve the branch recorded earlier — the plan file may not have it
        // if the branch was recorded after materialization on the first agent run.
        if (!updatedPlan.branch && recordedBranch) {
          updatedPlan.branch = recordedBranch;
        }
        if (hadExecutionFailure && !isWorkComplete(updatedPlan) && !isPlanComplete(updatedPlan)) {
          updatedPlan.status = 'needs_attention';
          updatedPlan.updatedAt = new Date().toISOString();
          await writePlanFile(currentPlanFile, updatedPlan, { skipDb: true });
        }
        lastKnownPlan = updatedPlan;
        await retryOnSqliteBusy(
          () =>
            writePlanToDb(updatedPlan, {
              cwdForIdentity: currentBaseDir,
              config,
            }),
          { label: 'post-execution plan sync' }
        );
      } catch (err) {
        const syncError = err instanceof Error ? err : new Error(String(err));
        if (!executionError) {
          executionError = syncError;
        } else {
          warn(`Plan sync failed after execution error: ${syncError}`);
        }
      }
    }

    if (roundTripContext && !isShuttingDown()) {
      try {
        const planTitle = lastKnownPlan?.title || path.parse(currentPlanFile).name;
        await runPostExecutionWorkspaceSync(roundTripContext, planTitle);
      } catch (err) {
        workspaceSyncError = err instanceof Error ? err : new Error(String(err));
        if (!executionError) {
          executionError = workspaceSyncError;
        } else {
          warn(`Workspace sync failed after execution error: ${workspaceSyncError}`);
        }
      }
    }

    if (
      !isShuttingDown() &&
      !executionError &&
      !options.dryRun &&
      config.developmentWorkflow === 'squash-rebase' &&
      lastKnownPlan &&
      (lastKnownPlan.status === 'done' || lastKnownPlan.status === 'needs_review') &&
      lastKnownPlan.tasks.every((task) => task.done)
    ) {
      try {
        const branch = lastKnownPlan.branch ?? recordedBranch;
        if (!branch) {
          throw new Error('Completed plan has no branch to squash and rebase.');
        }
        if (branch === 'main') {
          throw new Error('Completed plan branch is main; refusing to rewrite main.');
        }
        if (!planExecutor) {
          throw new Error('Completed plan has no executor for branch finalization.');
        }
        await runPlanDevelopmentMode({
          executor: planExecutor,
          planId: String(lastKnownPlan.id),
          planTitle: lastKnownPlan.title ?? 'Untitled Plan',
          planFilePath: currentPlanFile,
          branch,
          useJj: await getUsingJj(currentBaseDir),
        });
      } catch (err) {
        const finalizationError = err instanceof Error ? err : new Error(String(err));
        executionError = finalizationError;
        postExecutionError = finalizationError;
      }
    }

    // Auto-create PR if configured and plan completed successfully
    if (
      !isShuttingDown() &&
      !executionError &&
      lastKnownPlan &&
      config.developmentWorkflow !== 'squash-rebase'
    ) {
      let mainPrUrl: string | null = null;
      let splitPrUrls: string[] | null = null;
      const autoCreateSetting = config.prCreation?.autoCreatePr ?? 'never';
      const completionStatus = lastKnownPlan.status;
      // Proof failures set needs_review also when the plan has open tasks from the final review.
      const shouldAutoCreate =
        !finalReviewTasksRemain &&
        ((autoCreateSetting === 'always' &&
          (completionStatus === 'done' || completionStatus === 'needs_review')) ||
          (autoCreateSetting === 'done' &&
            (completionStatus === 'done' ||
              (completionStatus === 'needs_review' &&
                (finalReviewSavedIssues || proofFailuresRemain) &&
                getCompletionStatus(config) === 'done'))) ||
          (autoCreateSetting === 'needs_review' && completionStatus === 'needs_review'));

      if (shouldAutoCreate) {
        try {
          mainPrUrl = await autoCreatePrForPlan(lastKnownPlan, currentPlanFile || null, {
            baseDir: currentBaseDir,
            repoPath: originalBaseDir,
            config,
            terminalInput: false,
          });
        } catch (err) {
          // Include the stack so the log shows which step failed.
          warn(`Failed to auto-create PR: ${(err as Error)?.stack ?? String(err)}`);
        }
      }

      if (!isShuttingDown()) {
        await updateProofResultInPr(lastKnownPlan);
      }

      if (proofResultStored && lastKnownPlan.uuid) {
        try {
          await autoUploadArtifactsToPr({
            planUuid: lastKnownPlan.uuid,
            plan: lastKnownPlan,
            config,
            cwd: currentBaseDir,
          });
        } catch (err) {
          warn(`Failed to auto-upload proof artifacts: ${err as Error}`);
        }
      }

      if (
        config.prStacking?.autoStack === true &&
        config.prStacking.minChangedLines !== undefined &&
        lastKnownPlan.branch
      ) {
        try {
          mainPrUrl ??= await detectExistingPrUrl(lastKnownPlan.branch, currentBaseDir);
          if (!mainPrUrl) {
            log('Skipping PR split: no pull request exists for the plan branch.');
          } else {
            const stackingResult = await runPrStacking({
              plan: lastKnownPlan,
              planFilePath: currentPlanFile,
              mainPrUrl,
              baseDir: currentBaseDir,
              repoPath: originalBaseDir,
              config,
              terminalInput: false,
            });
            splitPrUrls = stackingResult.prUrls;
            if (stackingResult.ran && !isShuttingDown()) {
              // The split agent edits the PR bodies.
              await updateProofResultInPr(lastKnownPlan);
            }
          }
        } catch (err) {
          warn(`Failed to split pull request into a stack: ${err as Error}`);
        }
      }

      // After the split, so that the review and the fix session see the final branches.
      if (!isShuttingDown() && !finalReviewTasksRemain) {
        await requestDraftPreparation({
          plan: lastKnownPlan,
          prUrls: splitPrUrls ?? (mainPrUrl ? [mainPrUrl] : null),
          baseDir: currentBaseDir,
        });
      }
    }

    if (touchedWorkspacePath) {
      try {
        touchWorkspaceInfo(touchedWorkspacePath);
      } catch (err) {
        warn(`Failed to update workspace last used time: ${err as Error}`);
      }
    }

    try {
      await lifecycleManager?.shutdown();
    } catch (err) {
      lifecycleShutdownError = err instanceof Error ? err : new Error(String(err));
      if (!executionError) {
        executionError = lifecycleShutdownError;
      } else {
        error(
          `Lifecycle shutdown failed (cleanup commands may not have completed): ${lifecycleShutdownError}`
        );
      }
    } finally {
      unregisterLifecycleCleanup?.();
    }

    scheduleOpportunisticArtifactPurge(config);

    if (summaryEnabled && summaryCollector) {
      summaryCollector.recordExecutionEnd();
      await summaryCollector.trackFileChanges(currentBaseDir);
      await writeOrDisplaySummary(summaryCollector.getExecutionSummary(), summaryFilePath);
    }
    await closeLogFile();

    let planForNotification = lastKnownPlan;
    if (currentPlanFile) {
      try {
        planForNotification = await readPlanFile(currentPlanFile);
      } catch (err) {
        if (!planForNotification) {
          warn(`Failed to read plan for notification: ${err as Error}`);
        }
      }
    }

    const planSummary = planForNotification ? getCombinedTitleFromSummary(planForNotification) : '';
    const interrupted = isShuttingDown();
    const status = executionError ? 'error' : interrupted ? 'interrupted' : 'success';
    let message = `tim agent ${executionError ? 'failed' : interrupted ? 'interrupted' : 'completed'}`;
    if (planSummary) {
      message += `: ${planSummary}`;
    }
    if (executionError?.message) {
      message += ` (${executionError.message})`;
    }

    try {
      await sendNotification(config, {
        command: 'agent',
        event: 'agent_done',
        status,
        message,
        errorMessage: executionError?.message,
        cwd: currentBaseDir,
        plan: planForNotification,
        planFile: currentPlanFile,
      });
    } catch (err) {
      warn(`Failed to send notification: ${err as Error}`);
    }

    if (!hadExecutionFailure && workspaceSyncError) {
      postExecutionError = workspaceSyncError;
    }
    if (!hadExecutionFailure && !postExecutionError && lifecycleShutdownError) {
      postExecutionError = lifecycleShutdownError;
    }
    if (!hadExecutionFailure && !postExecutionError && agentMessagingShutdownError) {
      postExecutionError = agentMessagingShutdownError;
    }

    // Disable deferred exit — no more async cleanup to do
    setDeferSignalExit(false);

    if (isShuttingDown()) {
      process.exit(getSignalExitCode() ?? 1);
    }
  }

  if (postExecutionError) {
    throw postExecutionError;
  }
}

/**
 * Updates the workspace description from plan data.
 * Only updates if the current directory is a tracked workspace.
 * Failures are logged as warnings but do not abort the agent.
 */
async function updateWorkspaceDescriptionFromPlan(
  baseDir: string,
  planData: PlanSchema,
  _config: { paths?: { trackingFile?: string } }
): Promise<void> {
  try {
    // Check if the current directory is a tracked workspace
    const workspaceMetadata = getWorkspaceInfoByPath(baseDir);
    if (!workspaceMetadata) {
      // Not a tracked workspace, skip silently
      return;
    }

    // Build description from plan
    const description = buildDescriptionFromPlan(planData);
    const planId = planData.id ? String(planData.id) : '';
    const prefixedDescription = planId ? `${planId} - ${description}` : description;
    const planTitle = getCombinedTitleFromSummary(planData);

    // Update workspace metadata
    patchWorkspaceInfo(baseDir, {
      description: prefixedDescription,
      planId,
      planTitle: planTitle || '',
      issueUrls: planData.issue && planData.issue.length > 0 ? [...planData.issue] : [],
    });
  } catch (err) {
    // Warn but do not abort
    warn(`Failed to update workspace description: ${err as Error}`);
  }
}
