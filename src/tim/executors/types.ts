import type { SessionToolSet } from './shared/session_management_tools.js';
import type { PersistentThreadOptions } from './codex_cli/codex_runner.js';
import type { z } from 'zod/v4';
import type { TimWorkspaceCommandEnvironmentOptions } from '../../common/env.js';
import type { TimConfig } from '../configSchema';
import type {
  ClaudeAgentToolContext,
  ClaudePermissionPromptCoordinator,
} from './claude_code/claude_mcp_protocol.js';
import type { CodexDynamicToolProvider } from './codex_cli/app_server_dynamic_tools.js';
import type { DeferredAgentInputAdapter } from '../agent_messaging/agent_input_adapter.js';
import type { AgentEnvironmentIdentity } from '../agent_messaging/environment.js';
import type { OrchestratorInstructionMode } from './shared/orchestrator_instruction_mode.js';

/**
 * Shared options/state from the agent command, passed to the executor.
 */
export interface ExecutorCommonOptions {
  baseDir: string;
  model?: string;
  /**
   * Extra tools the caller wants to allow for this executor session.
   * This is intentionally shared so command-level flows can extend the allowlist
   * without reaching into executor-specific option schemas.
   */
  extraAllowedTools?: string[];
  /** When true, executor should avoid any user prompts (e.g., permissions MCP) */
  noninteractive?: boolean;
  /** When true, Claude Code executor accepts terminal follow-up input during execution */
  terminalInput?: boolean;
  /**
   * When false, keep terminal input open after the first Claude "result" message
   * and only close stdin when the user sends EOF (Ctrl+D) or process exit cleanup runs.
   * When true, a Codex session in the `planning` mode also ends after its first turn, where it
   * otherwise stays open while a web or terminal client can send input.
   */
  closeTerminalInputOnResult?: boolean;
  /**
   * When true, give the agent the `EndTimSession` tool (see `shared/end_session_tool.ts`),
   * so that it can end an interactive session after its current turn.
   */
  endSessionTool?: boolean;
  /**
   * When true, give the agent the `ShowImage` tool (see `shared/show_image_tool.ts`), so that it
   * can show image files to the user in the tim web UI.
   */
  showImageTool?: boolean;
  /**
   * Give the agent the session tools of this set (see `shared/session_management_tools.ts`). The
   * server still decides for each request if the session can use them.
   */
  sessionManagementTools?: SessionToolSet;
  /**
   * Keep a thread that a later process can resume, for a server-owned agent conversation. The Claude
   * Code executor and bare mode of the Codex executor support it.
   */
  persistentThread?: PersistentThreadOptions;
  /**
   * When true, executors should run in the streamlined implement → review flow.
   */
  simpleMode?: boolean;
  /** Code-quality profile selected for this run. */
  quality?: 'hobby' | 'production';
  /**
   * Root-session snapshot of the experimental agent-messaging setting.
   * Prompt and provider-tool activation consume this immutable value.
   */
  agentMessagingEnabled?: boolean;
  /** Root-session snapshot of experimental implementer-owned testing. */
  implementerTests?: boolean;
  /**
   * Optional override for which executor to use during external review phases.
   */
  reviewExecutor?: string;
  /**
   * Which executor to use for subagents when orchestrating (codex-cli, claude-code, or dynamic).
   * In dynamic mode, the orchestrator decides per-task.
   */
  subagentExecutor?: 'codex-cli' | 'claude-code' | 'dynamic';
  /**
   * Instructions for the orchestrator when choosing between claude-code and codex-cli
   * for subagent execution in dynamic mode.
   */
  dynamicSubagentInstructions?: string;
  /**
   * How prescriptive the orchestrator should be when instructing subagents.
   * `detailed` keeps the historical prompts; `delegated` points capable subagents at the
   * plan tasks and lets them work out the specifics.
   */
  orchestratorInstructionMode?: OrchestratorInstructionMode;
  /**
   * When true, disable all inactivity timers on the subprocess. Used for interactive
   * chat sessions where the user controls the pace of interaction.
   */
  disableInactivityTimeout?: boolean;
  /**
   * Project environment rendering options for executor subprocesses.
   * Explicit executor env values remain the final override layer.
   */
  timEnvironment?: TimWorkspaceCommandEnvironmentOptions;
  /** Trusted process identity applied to the root provider environment. */
  agentEnvironmentIdentity?: AgentEnvironmentIdentity;
  /** Trusted Claude agent-tool context installed for this execution, when enabled. */
  claudeAgentToolContext?: ClaudeAgentToolContext;
  /** Root-owned coordinator shared by Claude permission bridges in one session. */
  claudePermissionPromptCoordinator?: ClaudePermissionPromptCoordinator;
  /** Root-session Codex dynamic tools, installed only for orchestration modes. */
  codexDynamicToolProvider?: CodexDynamicToolProvider;
  /** Deferred root input bound by the active orchestrator provider turn. */
  orchestratorInputAdapter?: DeferredAgentInputAdapter;
  /** True while the collaborative session owns any nonterminal subagent. */
  hasActiveCollaborativeSubagents?: () => boolean;
}

/**
 * Plan information passed to the executor during execution.
 */
export interface ExecutePlanInfo {
  /** The plan ID */
  planId: string;
  /** The plan title */
  planTitle: string;
  /** The path to the plan file, when execution is associated with a real tim plan. */
  planFilePath?: string;
  /** Whether batch mode is enabled for processing multiple tasks */
  batchMode?: boolean;
  /**
   * When true, the standalone `--structural-only` review pass has already run for this
   * plan at its current completion state (`planData.structuralReviewAt` is set), so the
   * orchestrator must not run it again.
   */
  structuralReviewCompleted?: boolean;
  /**
   * Output capture mode:
   * - 'none': No output capture (default)
   * - 'all': Capture all output like the original boolean true behavior
   * - 'result': Capture only the final "result" block from the executor
   */
  captureOutput?: 'none' | 'all' | 'result';
  /**
   * Execution mode for the executor.
   * - 'normal': Full multi-agent orchestration (implementer → tester → reviewer)
   * - 'simple': Streamlined orchestration (implementer → reviewer)
   * - 'tdd': TDD orchestration (tdd-tests → implementer → tester/reviewer, or reviewer in simple mode)
   * - 'review': Review-only with JSON schema output for structured results
   * - 'planning': Single-shot execution for planning operations (no orchestration)
   * - 'bare': Single-shot execution for any operation (no orchestration, no workflow)
   */
  executionMode: 'normal' | 'simple' | 'tdd' | 'review' | 'planning' | 'bare';
  /**
   * When true, bare-mode executors should start a terminal-attached,
   * user-paced interactive session instead of a single-turn run.
   */
  interactiveSession?: boolean;
  /**
   * When true, the agent can read files but cannot change them, also when all tools are allowed.
   * Use it for prompts with untrusted text. Only bare mode of the Codex executor supports it.
   */
  readOnly?: boolean;
  /**
   * When true, the Claude Code executor may automatically send a single
   * "continue" follow-up if the first orchestrator turn finishes quickly
   * without any working copy changes.
   */
  retryFastNoopOrchestratorTurn?: boolean;
  /**
   * Optional follow-up prompts to send into the same session after the initial prompt completes.
   * Each follow-up is sent after the previous result message is received.
   * Currently only supported by the Claude Code executor; other executors should treat
   * follow-ups as unsupported unless handled explicitly by the caller.
   */
  followUpPrompts?: string[];
}

/**
 * Structured output from an executor when output capture is enabled.
 * This lets summary code format results without parsing ad-hoc strings.
 */
export interface ExecutorOutput {
  /** Primary textual content to display (if any). */
  content: string;
  structuredOutput?: object;
  /**
   * Optional structured steps to display. When present, summary functionality
   * should prefer rendering these over raw `content`.
   */
  steps?: Array<{ title: string; body: string }>;
  /** Optional structured metadata for rich summary formatting. */
  metadata?: Record<string, unknown>;
  /** Optional success indicator; defaults to true when absent for backward compatibility. */
  success?: boolean;
  /** Optional structured failure details when success === false. */
  failureDetails?: {
    requirements: string;
    problems: string;
    solutions?: string;
    /** Optional agent identifier/source of failure, e.g., implementer/tester/reviewer/fixer/orchestrator */
    sourceAgent?: string;
  };
}

export interface ExecutorFactory<E extends Executor, SCHEMA extends z.ZodType = z.ZodType> {
  new (
    executorOptions: z.infer<SCHEMA>,
    sharedOptions: ExecutorCommonOptions,
    timConfig: TimConfig
  ): E | Promise<E>;

  /** Unique name for the executor. */
  name: string;
  /** A brief description of what the executor does. */
  description: string;

  /** Indicates whether the executor supports orchestrating sub-agents. */
  supportsSubagents?: boolean;

  optionsSchema: SCHEMA;

  defaultModel?: {
    execution?: string;
    answerPr?: string;
    stepGeneration?: string;
  };
}

/**
 * Defines the structure for a tim executor.
 * @template ExecutorSpecificOptionsSchema - Zod schema for executor-specific options.
 */
export interface Executor {
  forceReviewCommentsMode?: 'inline-edits' | 'separate-context';
  todoDirections?: string;

  /** Indicates whether the executor can orchestrate sub-agent workflows. */
  supportsSubagents?: boolean;

  /**
   * Prefix to use when listing file paths in prompts.
   * For example, '@' for Claude Code to enable automatic file reading.
   */
  filePathPrefix?: string;

  /**
   * The asynchronous function that executes the generated context.
   * @param contextContent - The string content for execution (output from `rmfilter` or direct prompt).
   * Can be undefined for interactive bare-mode sessions that start without an initial message.
   * @param planInfo - Plan information containing planId, planTitle, and planFilePath.
   * @returns Promise<void> for normal execution, or Promise<ExecutorOutput> when captureOutput is 'all' or 'result'.
   */
  execute: (
    contextContent: string | undefined,
    planInfo: ExecutePlanInfo
  ) => Promise<ExecutorOutput | void>;
}
