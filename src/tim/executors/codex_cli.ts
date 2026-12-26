import * as z from 'zod/v4';
import type { Executor, ExecutorCommonOptions, ExecutePlanInfo, ExecutorOutput } from './types';
import type { TimConfig } from '../configSchema';
import { CodexCliExecutorName, codexCliOptionsSchema } from './schemas.js';
import { executeReviewMode } from './codex_cli/review_mode';
import { executeBareMode } from './codex_cli/bare_mode';
import { executeOrchestratorMode } from './codex_cli/orchestrator_mode';
import { parseReviewerVerdict } from './codex_cli/verdict_parser';
import { parseCodexModel } from './codex_cli/model.js';

export type CodexCliExecutorOptions = z.infer<typeof codexCliOptionsSchema>;

/**
 * Executor that runs the tim-generated context through the OpenAI Codex CLI.
 * For plan-backed normal/simple/TDD execution it sends one orchestration prompt to a
 * single Codex process, which coordinates the work by delegating to `tim subagent` and
 * `tim review` commands. Review, planning, and bare modes use their dedicated paths.
 */
export class CodexCliExecutor implements Executor {
  static name = CodexCliExecutorName;
  static description = 'Executes the plan using the OpenAI Codex CLI app-server';
  static optionsSchema = codexCliOptionsSchema;
  static defaultModel = {
    execution: 'gpt-6.2-sol',
    answerPr: 'gpt-6-luna',
    stepGeneration: 'gpt-6.2-sol',
  };
  static supportsSubagents = true;
  readonly supportsSubagents = true;

  constructor(
    public options: CodexCliExecutorOptions,
    public sharedOptions: ExecutorCommonOptions,
    public timConfig: TimConfig
  ) {}

  async execute(
    contextContent: string | undefined,
    planInfo: ExecutePlanInfo
  ): Promise<void | ExecutorOutput> {
    if (contextContent == null) {
      throw new Error('Prompt content is required for codex-cli executor');
    }

    const parsedModel = parseCodexModel(this.sharedOptions.model);

    if (planInfo.executionMode === 'review') {
      return executeReviewMode(
        contextContent,
        planInfo,
        this.sharedOptions.baseDir,
        parsedModel.model,
        this.timConfig,
        {
          timEnvironment: this.sharedOptions.timEnvironment,
          reasoningLevel: parsedModel.reasoningLevel,
        }
      );
    }

    // Route both 'bare' and 'planning' to bare mode handler
    // This fixes the bug where 'planning' was falling through to normal mode
    if (planInfo.executionMode === 'bare' || planInfo.executionMode === 'planning') {
      return executeBareMode(
        contextContent,
        planInfo,
        this.sharedOptions.baseDir,
        parsedModel.model,
        this.timConfig,
        {
          appServerMode:
            planInfo.interactiveSession === true ||
            planInfo.planId === 'chat' ||
            (planInfo.executionMode === 'planning' &&
              this.sharedOptions.closeTerminalInputOnResult !== true)
              ? 'chat-session'
              : 'single-turn',
          terminalInput: this.sharedOptions.terminalInput,
          noninteractive: this.sharedOptions.noninteractive,
          timEnvironment: this.sharedOptions.timEnvironment,
          endSessionTool: this.sharedOptions.endSessionTool,
          showImageTool: this.sharedOptions.showImageTool,
          sessionManagementTools: this.sharedOptions.sessionManagementTools,
          readOnly: planInfo.readOnly,
          persistentThread: this.sharedOptions.persistentThread,
          dynamicToolProvider: this.sharedOptions.codexDynamicToolProvider,
          orchestratorInputAdapter: this.sharedOptions.orchestratorInputAdapter,
          reasoningLevel:
            planInfo.executionMode === 'planning'
              ? (parsedModel.reasoningLevel ??
                this.options.reasoning?.default ??
                this.timConfig.executors?.[CodexCliExecutorName]?.reasoning?.generate ??
                'high')
              : parsedModel.reasoningLevel,
        }
      );
    }

    const orchestratorSharedOptions =
      this.options.simpleMode === true && this.sharedOptions.simpleMode !== true
        ? { ...this.sharedOptions, simpleMode: true }
        : this.sharedOptions;

    // Resolve the orchestrator reasoning level. The orchestrator effort override
    // (config.orchestrator.effort.codex) is merged into the executor options by
    // agent.ts, so it lives on this.options.reasoning.default — prefer that over the
    // raw config default.
    const reasoningLevel =
      parsedModel.reasoningLevel ??
      this.options.reasoning?.default ??
      this.timConfig.executors?.[CodexCliExecutorName]?.reasoning?.default ??
      'medium';

    return executeOrchestratorMode(
      contextContent,
      planInfo,
      this.sharedOptions.baseDir,
      parsedModel.model,
      this.timConfig,
      orchestratorSharedOptions,
      reasoningLevel
    );
  }
}

// Re-export the verdict parser for backward compatibility
export { parseReviewerVerdict };
export { parseCodexModel } from './codex_cli/model.js';
