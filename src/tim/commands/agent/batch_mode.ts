import { commitAll } from '../../../common/process.js';
import { getWorkingCopyStatus, type WorkingCopyStatus } from '../../../common/git.js';
import { promptConfirm } from '../../../common/input.js';
import { getLoggerAdapter } from '../../../logging/adapter.js';
import { ConsoleAdapter } from '../../../logging/console.js';
import { boldMarkdownHeaders, error, log, sendStructured, warn } from '../../../logging.js';
import { executePostApplyCommand } from '../../actions.js';
import type { TimWorkspaceCommandEnvironmentOptions } from '../../../common/env.js';
import { type TimConfig } from '../../configSchema.js';
import { getDatabase } from '../../db/database.js';
import type { Executor, ExecutorOutput } from '../../executors/types.js';
import type { PlanSchema } from '../../planSchema.js';
import { refreshBeforeRead } from '../../plan_server/activation.js';
import { getPlanServer } from '../../plan_server/mode.js';
import { setPlanFieldAfterRun } from '../../plan_run_save.js';
import { readPlanFile, resolvePlanByNumericId, setPlanStatusById } from '../../plans.js';
import { getAllIncompleteTasks, type IncompleteTaskResult } from '../../plans/find_next.js';
import { buildExecutionPromptWithoutSteps } from '../../prompt_builder.js';
import { tryMaterializeReferenceArtifactPathsForExecution } from '../../reference_artifacts.js';
import { checkAndMarkParentDone, markParentInProgress } from './parent_plans.js';
import { sendFailureReport, timestamp } from './agent_helpers.js';
import type { SummaryCollector } from '../../summary/collector.js';
import { runSimplify } from '../simplify.js';
import { runUpdateDocs } from '../update-docs.js';
import { handleReviewCommand } from '../review.js';
import { runProofWithFixes } from '../../proof/fix_loop.js';
import { formatProofResultLine, getProofFailureSentence } from '../../proof/outcome.js';
import {
  decideAutomaticProof,
  isProofConfigured,
  type AutomaticProofDecision,
} from '../../proof/runner.js';
import { isShuttingDown } from '../../shutdown_state.js';
import { syncMaterializedPlan, withPlanAutoSync } from '../../plan_materialize.js';
import { isReopenableCompletedStatus } from '../../plans/plan_state_utils.js';

const FAST_NOOP_BATCH_RETRY_MS = 5 * 60 * 1000;
const MAX_CONSECUTIVE_FAST_NOOP_BATCH_ITERATIONS = 3;
const SESSION_LIMIT_MESSAGE = "You've hit your session limit";

/**
 * Sets the plan status. This first saves the edits of the plan file, and then updates the plan file
 * and its shadow file from the database.
 */
async function setPlanStatusWithAutoSync(
  planId: number,
  status: PlanSchema['status'],
  repoRoot: string
): Promise<void> {
  await withPlanAutoSync(planId, repoRoot, () => setPlanStatusById(planId, status, repoRoot));
}

async function setDocsUpdatedAtWithAutoSync(
  planId: number,
  repoRoot: string,
  config: TimConfig
): Promise<void> {
  await withPlanAutoSync(planId, repoRoot, async () => {
    const { plan } = await resolvePlanByNumericId(planId, repoRoot);
    if (!plan.uuid) {
      throw new Error(`Plan ${planId} is missing a UUID`);
    }
    await setPlanFieldAfterRun(plan.uuid, 'docs_updated_at', new Date().toISOString(), config);
  });
}

/**
 * On a remote host, puts the changes of the server in the plan file, for example a completion in the
 * web interface. This also saves the edits of the file, and throws when they have a conflict.
 */
async function syncServerChangesToPlanFile(planId: number, repoRoot: string): Promise<void> {
  if (!getPlanServer(getDatabase())) return;
  await refreshBeforeRead();
  await syncMaterializedPlan(planId, repoRoot);
}

function workingCopyStatusesMatch(
  beforeStatus: WorkingCopyStatus,
  afterStatus: WorkingCopyStatus
): boolean {
  if (beforeStatus.checkFailed || afterStatus.checkFailed) {
    return false;
  }

  if (beforeStatus.hasChanges !== afterStatus.hasChanges) {
    return false;
  }

  if (!beforeStatus.hasChanges) {
    return true;
  }

  if (beforeStatus.diffHash && afterStatus.diffHash) {
    return beforeStatus.diffHash === afterStatus.diffHash;
  }

  return beforeStatus.output === afterStatus.output;
}

function executorOutputContainsSessionLimit(output: ExecutorOutput | void): boolean {
  return typeof output?.content === 'string' && output.content.includes(SESSION_LIMIT_MESSAGE);
}

/**
 * Builds the work description for one whole-plan orchestrator iteration.
 *
 * The orchestrator works on the whole plan. Open follow-up items (review findings and items
 * that a user added) are listed so that the orchestrator addresses them together with the plan
 * work. The orchestrator signals completion with `tim mark-complete`.
 */
export function buildPlanIterationInstructions(
  planId: number,
  openItems: IncompleteTaskResult[],
  isContinuation: boolean
): string {
  const sections: string[] = [];

  if (isContinuation) {
    sections.push(
      'A previous iteration did not finish this plan. Read the `## Current Progress` section and the plan, then continue the remaining work.'
    );
  } else {
    sections.push(
      'Implement the whole plan as described in the plan file and its details. Work through the implementation guide in the order that makes sense, and split the work into subagent assignments as needed. If the plan has a `## Current Progress` section, earlier work exists; continue from there.'
    );
  }

  if (openItems.length > 0) {
    const itemList = openItems
      .map(({ task }) => {
        const description = task.description?.trim();
        if (!description) {
          return `- ${task.title}`;
        }
        const indented = description
          .split('\n')
          .map((line) => `  ${line}`)
          .join('\n');
        return `- ${task.title}\n${indented}`;
      })
      .join('\n');
    sections.push(
      `Open follow-up items in this plan:\n\n${itemList}\n\nAddress each open follow-up item together with the plan work. After an item is implemented, tested, and reviewed, mark it done with \`tim follow-up done ${planId} --title "<title>"\`.`
    );
  }

  sections.push(
    'Keep the `## Current Progress` section in the plan file up to date as you work.',
    `When all the work in the plan is done, verified, and reviewed, and no open follow-up items remain, run \`tim mark-complete ${planId}\`. Do not run it when work remains, or when you filed new follow-up items in this plan during this run; the next iteration addresses them.`
  );

  return sections.join('\n\n');
}

export interface BatchModeResult {
  /** This run stored a proof result, also when proof failed or ended with an error. */
  proofResultStored: boolean;
  /** Proof has failures that the fix sessions did not correct. The plan status is `needs_review`. */
  proofFailuresRemain: boolean;
  finalReviewSavedIssues: boolean;
  /**
   * The final review added follow-up items, and the user stopped. The plan is not complete, also
   * when `proofFailuresRemain` sets its status to `needs_review`.
   */
  finalReviewFollowUpsRemain: boolean;
}

/**
 * Runs the whole-plan iteration loop.
 *
 * Each iteration is one orchestrator run on the whole plan (the executor `batchMode` flag means a
 * whole-plan orchestrator run). The orchestrator completes the plan with `tim mark-complete`, or by
 * marking the last open follow-up item done. After each iteration the loop reads the plan status:
 * a work-complete status ends the loop and runs the post-completion steps; any other status
 * starts another iteration, up to `maxSteps`.
 */
export async function executeBatchMode(
  {
    currentPlanFile,
    config,
    executor,
    baseDir,
    dryRun = false,
    maxSteps = Infinity,
    executorName,
    executionMode = 'normal',
    updateDocsMode = 'never',
    finalReview,
    configPath,
    terminalInput,
    reviewThreadContext,
    timEnvironment,
  }: {
    currentPlanFile: string;
    config: TimConfig;
    executor: Executor;
    baseDir: string;
    dryRun?: boolean;
    maxSteps?: number;
    executorName?: string;
    executionMode?: 'normal' | 'simple' | 'tdd';
    updateDocsMode?: 'never' | 'after-iteration' | 'after-completion' | 'after-review' | 'manual';
    finalReview?: boolean;
    configPath?: string;
    terminalInput?: boolean;
    reviewThreadContext?: string;
    timEnvironment?: TimWorkspaceCommandEnvironmentOptions;
  },
  summaryCollector?: SummaryCollector
): Promise<BatchModeResult> {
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
      const commandSucceeded = await executePostApplyCommand(commandConfig, baseDir, true, {
        timEnvironment,
      });
      if (!commandSucceeded) {
        return commandConfig.title;
      }
    }

    return null;
  };

  sendStructured({
    type: 'workflow_progress',
    timestamp: timestamp(),
    phase: 'batch',
    message: `Starting plan execution: ${currentPlanFile}`,
  });
  try {
    let hasError = false;
    let iteration = 0;
    let consecutiveFastNoopBatchIterations = 0;
    let proofResultStored = false;
    let proofFailuresRemain = false;
    let proofFixChangedCode = false;
    let finalReviewSavedIssues = false;
    let finalReviewFollowUpsRemain = false;
    let planFinished = false;

    // Track initial state to determine whether to skip simplify and the final review.
    // We skip them if we started with no done follow-up items and finished in a single iteration:
    // the orchestrator already ran the full-plan review sequence in that run.
    const initialPlanData = await readPlanFile(currentPlanFile);
    const planId = initialPlanData.id;
    if (typeof planId !== 'number') {
      throw new Error(`Plan is missing a numeric ID: ${currentPlanFile}`);
    }
    const initialDoneFollowUpCount = initialPlanData.tasks.filter((task) => task.done).length;
    const referenceArtifactPaths = await tryMaterializeReferenceArtifactPathsForExecution(
      baseDir,
      planId
    );

    // Run iterations until the plan has a work-complete status
    while (iteration < maxSteps) {
      if (isShuttingDown()) {
        break;
      }

      // Sync plan file to DB and rematerialize from DB to pick up any changes
      // (e.g. user edits made between iterations while at a prompt)
      await refreshBeforeRead();
      await syncMaterializedPlan(planId, baseDir);

      // Read the (potentially rematerialized) plan file to get updated state
      let planData = await readPlanFile(currentPlanFile);

      if (planData.status === 'cancelled' || planData.status === 'deferred') {
        log(`Plan ${planId} is ${planData.status}; not running the agent.`);
        break;
      }

      const openItems = getAllIncompleteTasks(planData);

      if (isReopenableCompletedStatus(planData.status) && openItems.length === 0) {
        log(`Plan ${planId} is already complete.`);
        sendStructured({
          type: 'task_completion',
          timestamp: timestamp(),
          taskTitle: planData.title,
          planComplete: true,
        });
        break;
      }

      // Start or resume execution after the user requests a run. A work-complete plan with open
      // follow-up items is reopened, so that the status after the iteration shows whether the
      // orchestrator completed the plan again.
      if (
        (planData.status === 'pending' ||
          planData.status === 'queued' ||
          planData.status === 'needs_attention' ||
          isReopenableCompletedStatus(planData.status)) &&
        !isShuttingDown()
      ) {
        await setPlanStatusWithAutoSync(planId, 'in_progress', baseDir);
        planData = await readPlanFile(currentPlanFile);

        // If this plan has a parent, mark it as in_progress too
        if (planData.parent && !isShuttingDown()) {
          await markParentInProgress(planData.parent, config);
        }
      }

      sendStructured({
        type: 'agent_iteration_start',
        timestamp: timestamp(),
        iterationNumber: iteration + 1,
        taskTitle: planData.title ?? `Plan ${planId}`,
        taskDescription:
          openItems.length > 0
            ? openItems.map((item) => item.task.title).join(', ')
            : 'Implement the plan',
      });

      const iterationPrompt = await buildExecutionPromptWithoutSteps({
        executor,
        planData,
        planFilePath: currentPlanFile,
        baseDir,
        config,
        task: {
          title: 'Plan Execution',
          description: buildPlanIterationInstructions(planId, openItems, iteration > 0),
          files: [], // Files will be included via plan context
        },
        filePathPrefix: executor.filePathPrefix,
        includeCurrentPlanContext: true,
        referenceArtifactPaths,
      });

      let finalPrompt = iterationPrompt;
      if (reviewThreadContext) {
        finalPrompt = reviewThreadContext + '\n\n' + finalPrompt;
      }

      if (dryRun) {
        log(boldMarkdownHeaders('\n## Dry Run - Generated Prompt\n'));
        log(finalPrompt);
        log('\n--dry-run mode: Would execute the above prompt');
        break;
      }

      if (isShuttingDown()) {
        break;
      }

      const workingCopyStatusBeforeRun = await getWorkingCopyStatus(baseDir);
      let executionDurationMs = 0;

      try {
        sendStructured({
          type: 'agent_step_start',
          timestamp: timestamp(),
          phase: 'execution',
          executor: executorName,
          stepNumber: iteration + 1,
        });
        const start = Date.now();
        const output = await executor.execute(finalPrompt, {
          planId: planData.id?.toString() ?? 'unknown',
          planTitle: planData.title ?? 'Untitled Plan',
          planFilePath: currentPlanFile,
          batchMode: true,
          structuralReviewCompleted: planData.structuralReviewAt != null,
          executionMode,
          captureOutput: 'result',
          retryFastNoopOrchestratorTurn: true,
        });
        iteration += 1;
        const sessionLimitReached = executorOutputContainsSessionLimit(output);
        const ok = sessionLimitReached ? false : output ? (output as any).success !== false : true;
        if (!ok) {
          const fd = output?.failureDetails;
          const problems = sessionLimitReached
            ? `Plan iteration stopped: ${SESSION_LIMIT_MESSAGE}.`
            : fd?.problems || 'Executor reported failure.';
          sendFailureReport(problems, {
            requirements: fd?.requirements,
            problems,
            solutions: fd?.solutions,
            sourceAgent: fd?.sourceAgent,
          });
        }
        sendStructured({
          type: 'agent_step_end',
          timestamp: timestamp(),
          phase: 'execution',
          success: ok,
          summary: ok ? 'Plan iteration completed.' : 'Plan iteration failed.',
        });
        if (summaryCollector) {
          const end = Date.now();
          executionDurationMs = end - start;
          // Coerce executor output to normalized shape for predictable summaries
          const normalizedOutput =
            typeof output === 'string' ? { content: output } : ((output as any) ?? undefined);
          summaryCollector.addStepResult({
            title: `Iteration ${iteration}`,
            executor: executorName ?? 'executor',
            success: ok,
            output: normalizedOutput,
            startedAt: new Date(start).toISOString(),
            endedAt: new Date(end).toISOString(),
            durationMs: end - start,
            iteration,
          });
        } else {
          executionDurationMs = Date.now() - start;
        }
        if (!ok) {
          hasError = true;
          if (summaryCollector) {
            await summaryCollector.trackFileChanges(baseDir);
            summaryCollector.setBatchIterations(iteration);
          }
          break;
        }
      } catch (err) {
        error('Plan iteration failed:', err);
        hasError = true;
        iteration += 1;
        if (summaryCollector) {
          summaryCollector.addStepResult({
            title: `Iteration ${iteration}`,
            executor: executorName ?? 'executor',
            success: false,
            errorMessage: String(err instanceof Error ? err.message : err),
            iteration,
          });
          summaryCollector.addError(err);
        }
        sendStructured({
          type: 'agent_step_end',
          timestamp: timestamp(),
          phase: 'execution',
          success: false,
          summary: `Plan iteration threw: ${String(err instanceof Error ? err.message : err)}`,
        });
        break;
      }

      if (isShuttingDown()) {
        break;
      }

      await syncServerChangesToPlanFile(planId, baseDir);

      // After execution, re-read the plan file to get the updated state
      let updatedPlanData = await readPlanFile(currentPlanFile);
      const workingCopyStatusAfterRun = await getWorkingCopyStatus(baseDir);
      // A plan that the orchestrator completed is not a no-op, also when the working copy did
      // not change.
      const shouldRetryImmediately =
        !isReopenableCompletedStatus(updatedPlanData.status) &&
        executionDurationMs < FAST_NOOP_BATCH_RETRY_MS &&
        workingCopyStatusesMatch(workingCopyStatusBeforeRun, workingCopyStatusAfterRun);

      log(`Plan iteration complete. Plan status: ${updatedPlanData.status}`);

      if (shouldRetryImmediately) {
        consecutiveFastNoopBatchIterations += 1;
        if (consecutiveFastNoopBatchIterations >= MAX_CONSECUTIVE_FAST_NOOP_BATCH_ITERATIONS) {
          const failureMessage =
            'Agent stopped after three consecutive plan iterations made no working copy changes and finished in under 5 minutes.';
          error(failureMessage);
          sendFailureReport(failureMessage, {
            problems: failureMessage,
            sourceAgent: 'orchestrator',
          });
          hasError = true;
          if (summaryCollector) {
            await summaryCollector.trackFileChanges(baseDir);
            summaryCollector.addError(failureMessage);
            summaryCollector.setBatchIterations(iteration);
          }
          break;
        }
        log(
          'Plan iteration made no working copy changes and finished in under 5 minutes; retrying.'
        );
        sendStructured({
          type: 'workflow_progress',
          timestamp: timestamp(),
          phase: 'batch',
          message:
            'Plan iteration made no working copy changes and finished in under 5 minutes; retrying.',
        });
        continue;
      }

      consecutiveFastNoopBatchIterations = 0;

      // Update docs if configured for after-iteration mode. This runs before the iteration
      // commit, so the uncommitted changes are the changes of this iteration.
      if (updateDocsMode === 'after-iteration') {
        if (isShuttingDown()) {
          break;
        }

        try {
          await runUpdateDocs(planData, currentPlanFile, config, {
            executor: config.updateDocs?.executor,
            model: config.updateDocs?.model,
            baseDir,
            iterationChanges: true,
            terminalInput,
          });
          await setDocsUpdatedAtWithAutoSync(planId, baseDir, config);
        } catch (err) {
          error('Failed to update documentation:', err);
          // Don't stop execution for documentation update failures
        }
      }

      if (isShuttingDown()) {
        break;
      }

      // Run post-apply commands if configured
      const failedPostApplyCommand = await runPostApplyCommands();
      if (failedPostApplyCommand) {
        error(`Agent stopping because required command "${failedPostApplyCommand}" failed.`);
        hasError = true;
        if (summaryCollector) summaryCollector.addError('Post-apply command failed');
        break;
      }

      // The orchestrator completes the plan with `tim mark-complete` (or by marking the last
      // open follow-up item done). That command already set the completion status and ran the
      // parent cascade, so the harness only reads the status here.
      const finished = isReopenableCompletedStatus(updatedPlanData.status);
      if (finished) {
        planFinished = true;
        sendStructured({
          type: 'task_completion',
          timestamp: timestamp(),
          taskTitle: updatedPlanData.title ?? planData.title,
          planComplete: true,
        });

        if (isShuttingDown()) {
          break;
        }

        // Update docs if configured for after-completion mode
        if (updateDocsMode === 'after-completion') {
          if (isShuttingDown()) {
            break;
          }

          try {
            await runUpdateDocs(planData, currentPlanFile, config, {
              executor: config.updateDocs?.executor,
              model: config.updateDocs?.model,
              baseDir,
              terminalInput,
            });
            await setDocsUpdatedAtWithAutoSync(planId, baseDir, config);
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
              if (summaryCollector) summaryCollector.addError('Post-apply command failed');
              break;
            }
          }
        }

        if (isShuttingDown()) {
          break;
        }

        const simplifyMode = config.simplify?.mode ?? 'after-completion';
        // Skip simplify if we did everything in a single run. This implies that the plan itself was already fairly
        // simple. The standalone structural review also covers this pass.
        const structuralReviewCompleted = updatedPlanData.structuralReviewAt != null;
        const skippedForInitialCompletion = initialDoneFollowUpCount === 0 && iteration === 1;
        const shouldSkipSimplify =
          simplifyMode === 'never' || skippedForInitialCompletion || structuralReviewCompleted;
        if (structuralReviewCompleted && simplifyMode !== 'never' && !skippedForInitialCompletion) {
          log(
            'Skipping simplify pass because the structural review has already run for this plan.'
          );
        }
        if (!shouldSkipSimplify && !isShuttingDown()) {
          sendStructured({
            type: 'workflow_progress',
            timestamp: timestamp(),
            phase: 'simplify',
            message: 'Running simplify pass',
          });
          let simplifySucceeded = false;
          try {
            await runSimplify(planData, currentPlanFile, config, {
              executor: config.simplify?.executor,
              model: config.simplify?.model,
              baseDir,
              terminalInput,
            });
            simplifySucceeded = true;
          } catch (err) {
            warn(`Simplify pass failed: ${err as Error}`);
          }

          if (simplifySucceeded && !isShuttingDown()) {
            const failedAfterSimplifyPostApplyCommand = await runPostApplyCommands();
            if (failedAfterSimplifyPostApplyCommand) {
              error(
                `Agent stopping because required command "${failedAfterSimplifyPostApplyCommand}" failed.`
              );
              hasError = true;
              if (summaryCollector) summaryCollector.addError('Post-apply command failed');
              break;
            }
          }
        }

        if (isShuttingDown()) {
          break;
        }

        // Run proof before the final review, so that the review sees the code of the proof fixes.
        proofFailuresRemain = false;
        if (config.proofGeneration?.mode === 'after-completion') {
          let proofDecision: AutomaticProofDecision | undefined;
          if (!updatedPlanData.uuid) {
            warn(`Proof generation failed: the plan is missing a UUID: ${currentPlanFile}`);
          } else if (!isProofConfigured(config)) {
            log('Skipping proof generation: proofGeneration.instructions is not set.');
          } else {
            // Commit first, because the decision compares the stored result with the committed code.
            await syncMaterializedPlan(planId, baseDir);
            await commitAll(`Plan complete: ${planData.title}`, baseDir);
            proofDecision = await decideAutomaticProof({
              planUuid: updatedPlanData.uuid,
              gitRoot: baseDir,
              config,
            });
          }
          if (proofDecision?.skip) {
            log(`Skipping proof generation: ${proofDecision.reason}.`);
          } else if (proofDecision && updatedPlanData.uuid) {
            log(`Running proof generation: ${proofDecision.reason}.`);
            sendStructured({
              type: 'workflow_progress',
              timestamp: timestamp(),
              phase: 'proof',
              message: 'Running proof generation',
            });

            let failedProofPostApplyCommand: string | undefined;
            try {
              const proof = await runProofWithFixes({
                planUuid: updatedPlanData.uuid,
                gitRoot: baseDir,
                workspacePath: baseDir,
                config,
                logger: getLoggerAdapter() ?? new ConsoleAdapter(),
                terminalInput,
                fix: { runPostApplyCommands, isShuttingDown },
              });
              proofResultStored = true;
              proofFailuresRemain = proof.run.overall === 'failed';
              proofFixChangedCode ||= proof.codeChanged;
              failedProofPostApplyCommand = proof.failedPostApplyCommand;

              log(formatProofResultLine(proof.run.result));
              const failureSentence = getProofFailureSentence(proof.run.result);
              if (failureSentence) {
                warn(failureSentence);
              }
              if (proof.error) {
                warn(`Proof generation failed: ${proof.error.message}`);
              }
              if (proofFailuresRemain) {
                await setPlanStatusWithAutoSync(planId, 'needs_review', baseDir);
              }
              if (proof.fixSessions > 0) {
                updatedPlanData = await readPlanFile(currentPlanFile);
                planData = updatedPlanData;
              }
            } catch (err) {
              warn(`Proof generation failed: ${err as Error}`);
            }

            if (failedProofPostApplyCommand) {
              error(
                `Agent stopping because required command "${failedProofPostApplyCommand}" failed.`
              );
              hasError = true;
              if (summaryCollector) summaryCollector.addError('Post-apply command failed');
              break;
            }
          }
        }

        if (isShuttingDown()) {
          break;
        }

        // Run final review if enabled
        // Skip if we started with no done follow-up items and finished in a single iteration,
        // unless a proof fix session changed the code. No reviewer saw that code.
        const shouldSkipFinalReview =
          finalReview === false ||
          (initialDoneFollowUpCount === 0 && iteration === 1 && !proofFixChangedCode);
        let planStillCompleteAfterReview = true;
        if (!shouldSkipFinalReview) {
          const isNonInteractiveReview = terminalInput === false;
          sendStructured({
            type: 'workflow_progress',
            timestamp: timestamp(),
            phase: 'final-review',
            message: 'Running final review',
          });
          try {
            // The review writes its findings to the plan file from the database, so save the edits
            // of the file first.
            await syncMaterializedPlan(planId, baseDir);

            // blockingIssuesOnlyAppendTasks keeps cosmetic findings from becoming follow-up items
            // that re-enter the iteration loop. It is inert on the non-interactive path, which reaches no
            // append action at all and saves every finding through saveIssues instead; it is
            // passed there for uniformity, not because the gate is enforced on that path.
            const reviewResult = await handleReviewCommand(
              planId,
              isNonInteractiveReview
                ? {
                    cwd: baseDir,
                    saveIssues: true,
                    noAutofix: true,
                    blockingIssuesOnlyAppendTasks: true,
                  }
                : { cwd: baseDir, blockingIssuesOnlyAppendTasks: true },
              {
                parent: { opts: () => ({ config: configPath }) },
              }
            );

            if (isNonInteractiveReview && (reviewResult?.issuesSaved ?? 0) > 0) {
              finalReviewSavedIssues = true;
              planStillCompleteAfterReview = false;
              await setPlanStatusWithAutoSync(planId, 'needs_review', baseDir);
            } else if (reviewResult?.tasksAppended && reviewResult.tasksAppended > 0) {
              // If follow-up items were appended, ask if user wants to continue

              // The user may edit the plan file during the prompt below, so give them the current plan.
              await syncMaterializedPlan(planId, baseDir);

              let shouldContinue = false;
              if (!isShuttingDown()) {
                shouldContinue = await promptConfirm({
                  message: `${reviewResult.tasksAppended} new follow-up item(s) added from review to plan ${planId}. You can edit the plan first if needed. Continue running?`,
                  default: true,
                });
              }

              // Save the edits that the user made while the prompt was open.
              await syncMaterializedPlan(planId, baseDir);

              if (shouldContinue) {
                // Run another iteration that addresses the new follow-up items.
                planFinished = false;
                continue;
              }

              // New follow-up items were appended but execution is not continuing,
              // so the plan is no longer complete.
              planStillCompleteAfterReview = false;
              finalReviewFollowUpsRemain = true;
              await setPlanStatusWithAutoSync(planId, 'in_progress', baseDir);
            }
          } catch (err) {
            warn(`Final review failed: ${err as Error}`);
            // Don't fail the agent - plan execution succeeded
          }
        }

        if (proofFailuresRemain && !shouldSkipFinalReview) {
          // The review can set a different status, for example when it adds follow-up items.
          await setPlanStatusWithAutoSync(planId, 'needs_review', baseDir);
        }

        if (isShuttingDown()) {
          break;
        }

        const shouldRunAfterReviewDocs =
          updateDocsMode === 'after-review' &&
          (planStillCompleteAfterReview || finalReviewSavedIssues);

        if (shouldRunAfterReviewDocs) {
          if (isShuttingDown()) {
            break;
          }

          try {
            await runUpdateDocs(planData, currentPlanFile, config, {
              executor: config.updateDocs?.executor,
              model: config.updateDocs?.model,
              baseDir,
              terminalInput,
            });
            await setDocsUpdatedAtWithAutoSync(planId, baseDir, config);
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
              if (summaryCollector) summaryCollector.addError('Post-apply command failed');
              break;
            }
          }
        } else if (updateDocsMode === 'after-review') {
          log('Skipping documentation update because final review produced follow-up work.');
        }

        if (isShuttingDown()) {
          break;
        }

        // Handle parent plan updates similar to existing logic
        if (
          updatedPlanData.parent &&
          !isShuttingDown() &&
          planStillCompleteAfterReview &&
          !proofFailuresRemain
        ) {
          await checkAndMarkParentDone(updatedPlanData.parent, config, baseDir);
        }

        if (isShuttingDown()) {
          break;
        }

        // Sync plan file changes to DB before committing
        await syncMaterializedPlan(planId, baseDir);

        await commitAll(`Plan complete: ${planData.title}`, baseDir);
        if (summaryCollector) {
          await summaryCollector.trackFileChanges(baseDir);
          summaryCollector.setBatchIterations(iteration);
        }
        break;
      } else {
        if (isShuttingDown()) {
          break;
        }

        // Sync plan file changes to DB before committing
        await syncMaterializedPlan(planId, baseDir);

        await commitAll('Plan iteration', baseDir);
        if (summaryCollector) {
          await summaryCollector.trackFileChanges(baseDir);
          summaryCollector.setBatchIterations(iteration);
        }
      }
    }

    if (hasError) {
      throw new Error('Agent stopped due to error.');
    }

    if (!planFinished && !dryRun && !isShuttingDown() && iteration >= maxSteps) {
      log(`Step limit of ${maxSteps} reached; the plan is not complete.`);
    }

    return {
      proofResultStored,
      proofFailuresRemain,
      finalReviewSavedIssues,
      finalReviewFollowUpsRemain,
    };
  } finally {
    // Logging lifecycle is managed by the caller (timAgent)
  }
}
