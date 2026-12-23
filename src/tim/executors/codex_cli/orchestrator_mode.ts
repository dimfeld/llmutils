import { getGitRoot, getUsingJj } from '../../../common/git.js';
import type { TimConfig } from '../../configSchema.js';
import {
  detectFailedLineAnywhere,
  inferFailedAgent,
  parseFailedReportAnywhere,
} from '../failure_detection.js';
import { CodexCliExecutorName, type CodexReasoningLevel } from '../schemas.js';
import type { ExecutorCommonOptions, ExecutePlanInfo, ExecutorOutput } from '../types.js';
import {
  wrapForExecutionMode,
  type OrchestrationExecutionMode,
} from '../shared/orchestration_wrapper.ts';
import type { OrchestrationOptions } from '../shared/orchestration_options.ts';
import { executeCodexStep } from './codex_runner.js';
import { resolveAdvisorConfiguration } from '../../subagents/advisor.js';

export async function executeOrchestratorMode(
  contextContent: string,
  planInfo: ExecutePlanInfo,
  baseDir: string,
  model: string | undefined,
  timConfig: TimConfig,
  sharedOptions: ExecutorCommonOptions,
  reasoningLevel?: CodexReasoningLevel
): Promise<void | ExecutorOutput> {
  const gitRoot = await getGitRoot(baseDir);
  const defaultReasoning: CodexReasoningLevel =
    reasoningLevel ?? timConfig.executors?.[CodexCliExecutorName]?.reasoning?.default ?? 'medium';

  let promptContent = contextContent;
  const planId = planInfo.planId;
  const planFilePath = planInfo.planFilePath ?? '';
  const planContextAvailable = planId.trim().length > 0 && planFilePath.trim().length > 0;

  if (planContextAvailable) {
    const useJj = await getUsingJj(baseDir);
    // Codex does not use Claude's `@` file-prefix semantics, so plan file references
    // must be passed as raw paths.
    const useAtPrefix = false;
    const simpleMode = sharedOptions.simpleMode === true;

    const orchestrationOptions: OrchestrationOptions = {
      orchestratorExecutor: 'codex-cli',
      batchMode: planInfo.batchMode,
      structuralReviewCompleted: planInfo.structuralReviewCompleted,
      planFilePath,
      reviewExecutor: sharedOptions.reviewExecutor,
      reviewerInstructionsPath: timConfig.agents?.reviewer?.instructions,
      simpleMode,
      agentMessagingEnabled: sharedOptions.agentMessagingEnabled,
      implementerTests: sharedOptions.implementerTests,
      subagentExecutor: sharedOptions.subagentExecutor,
      dynamicSubagentInstructions: sharedOptions.dynamicSubagentInstructions,
      orchestratorInstructionMode: sharedOptions.orchestratorInstructionMode,
      quality: sharedOptions.quality,
      advisor: resolveAdvisorConfiguration(timConfig),
      useJj,
      useAtPrefix,
    };

    let orchestrationMode: OrchestrationExecutionMode;
    if (planInfo.executionMode === 'tdd') {
      orchestrationMode = 'tdd';
    } else if (planInfo.executionMode === 'simple' || simpleMode) {
      // Preserve the old Codex routing semantics: normal execution with simple mode
      // enabled (via executor options or shared options) uses the simple wrapper.
      orchestrationMode = 'simple';
    } else {
      orchestrationMode = 'normal';
    }

    promptContent = wrapForExecutionMode(
      orchestrationMode,
      promptContent,
      planId,
      orchestrationOptions
    );
  }

  const output = await executeCodexStep(promptContent, gitRoot, timConfig, {
    model,
    reasoningLevel: defaultReasoning,
    appServerMode: 'single-turn-with-steering',
    terminalInput: sharedOptions.terminalInput,
    timEnvironment: sharedOptions.timEnvironment,
    agentEnvironmentIdentity: sharedOptions.agentEnvironmentIdentity,
    dynamicToolProvider: sharedOptions.codexDynamicToolProvider,
    orchestratorInputAdapter: sharedOptions.orchestratorInputAdapter,
  });

  const parsed = parseFailedReportAnywhere(output);
  if (parsed.failed) {
    const failedLine = detectFailedLineAnywhere(output);
    const sourceAgent = inferFailedAgent(
      failedLine.failed ? failedLine.summary : undefined,
      output
    );

    return {
      content: output,
      metadata: { phase: 'orchestrator' },
      success: false,
      failureDetails: parsed.details
        ? { ...parsed.details, sourceAgent }
        : {
            requirements: '',
            problems: parsed.summary || 'FAILED',
            sourceAgent,
          },
    };
  }

  if (planInfo.captureOutput === 'all' || planInfo.captureOutput === 'result') {
    return {
      content: output,
      metadata: { phase: 'orchestrator' },
    };
  }
}
