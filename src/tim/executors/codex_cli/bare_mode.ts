import type { SessionToolSet } from '../shared/session_management_tools.js';
import type { ExecutePlanInfo, ExecutorOutput } from '../types.js';
import type { TimConfig } from '../../configSchema.js';
import type { TimWorkspaceCommandEnvironmentOptions } from '../../../common/env.js';
import { CodexCliExecutorName, type CodexReasoningLevel } from '../schemas.js';
import { getGitRoot } from '../../../common/git.js';
import { parseFailedReport } from '../failure_detection.js';
import {
  executeCodexStep,
  type CodexAppServerMode,
  type PersistentThreadOptions,
} from './codex_runner.js';
import type { CodexDynamicToolProvider } from './app_server_dynamic_tools.js';
import type { DeferredAgentInputAdapter } from '../../agent_messaging/agent_input_adapter.js';

/**
 * Execute bare mode: single prompt with no orchestration or subagents.
 * This mode runs the provided prompt directly without any additional workflow.
 * Includes failure detection for consistency with other modes.
 */
export async function executeBareMode(
  contextContent: string,
  planInfo: ExecutePlanInfo,
  baseDir: string,
  model: string | undefined,
  timConfig: TimConfig,
  options?: {
    appServerMode?: CodexAppServerMode;
    terminalInput?: boolean;
    /** Decline permission requests, because no one can answer them. */
    noninteractive?: boolean;
    reasoningLevel?: CodexReasoningLevel;
    timEnvironment?: TimWorkspaceCommandEnvironmentOptions;
    /** Offer the EndTimSession tool. Ignored unless app-server chat-session input stays open. */
    endSessionTool?: boolean;
    /** Offer the ShowImage tool. */
    showImageTool?: boolean;
    /** Offer the session management tools of this set. */
    sessionManagementTools?: SessionToolSet;
    /** Run in the read-only sandbox, and decline all approval requests. */
    readOnly?: boolean;
    persistentThread?: PersistentThreadOptions;
    /** Agent tools of the root, and the input for the messages of its subagents. */
    dynamicToolProvider?: CodexDynamicToolProvider;
    orchestratorInputAdapter?: DeferredAgentInputAdapter;
  }
): Promise<void | ExecutorOutput> {
  // The directory of an agent conversation can be inside an unrelated repository.
  const cwd = options?.persistentThread ? baseDir : await getGitRoot(baseDir);

  // Get default reasoning level from config
  const codexOptions = timConfig.executors?.[CodexCliExecutorName];
  const defaultReasoningLevel: CodexReasoningLevel =
    options?.reasoningLevel ?? codexOptions?.reasoning?.default ?? 'medium';

  const codexStepOptions = {
    model,
    reasoningLevel: defaultReasoningLevel,
    timEnvironment: options?.timEnvironment,
    ...(options?.appServerMode ? { appServerMode: options.appServerMode } : {}),
    ...(options?.terminalInput !== undefined ? { terminalInput: options.terminalInput } : {}),
    ...(options?.noninteractive === true ? { noninteractive: true } : {}),
    // The app-server runner offers the tool only in an interactive chat session.
    ...(options?.endSessionTool === true ? { endSessionTool: true } : {}),
    ...(options?.showImageTool === true ? { showImageTool: true } : {}),
    ...(options?.sessionManagementTools
      ? { sessionManagementTools: options.sessionManagementTools }
      : {}),
    ...(options?.readOnly === true ? { readOnly: true } : {}),
    ...(options?.persistentThread ? { persistentThread: options.persistentThread } : {}),
    ...(options?.dynamicToolProvider ? { dynamicToolProvider: options.dynamicToolProvider } : {}),
    ...(options?.orchestratorInputAdapter
      ? { orchestratorInputAdapter: options.orchestratorInputAdapter }
      : {}),
  } as const;

  const output = await executeCodexStep(contextContent, cwd, timConfig, codexStepOptions);

  // Parse for failures (included for consistency with other modes)
  const parsed = parseFailedReport(output);

  // Handle output capture
  if (planInfo.captureOutput === 'all' || planInfo.captureOutput === 'result') {
    const result: ExecutorOutput = {
      content: output,
      metadata: { phase: 'bare' },
    };

    if (parsed.failed) {
      result.success = false;
      result.failureDetails = parsed.details
        ? { ...parsed.details, sourceAgent: 'bare' }
        : {
            requirements: '',
            problems: parsed.summary || 'FAILED',
            sourceAgent: 'bare',
          };
    }

    return result;
  }
}
