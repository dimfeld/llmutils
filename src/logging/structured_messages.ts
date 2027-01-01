import type { ReviewOutput } from '../tim/formatters/review_output_schema.js';
import type { ExecutionSummary } from '../tim/summary/types.js';

export interface StructuredMessageBase {
  timestamp: string;
  /** Transport-level source marker used for terminal rendering behavior. */
  transportSource?: 'tunnel';
}

/**
 * Plan ID representation note for GUI/headless consumers:
 * - Top-level structured message fields named `planId` are numeric when present.
 * - `execution_summary.summary.planId` comes from `ExecutionSummary` and remains a string.
 * Consumers should handle both numeric and string representations depending on
 * message family until a dedicated normalization cleanup is completed.
 * This mismatch is intentional for backward compatibility with summary formatting/types.
 */
export interface AgentSessionStartMessage extends StructuredMessageBase {
  type: 'agent_session_start';
  executor?: string;
  model?: string;
  mode?: string;
  planId?: number;
  sessionId?: string;
  threadId?: string;
  tools?: string[];
  mcpServers?: string[];
}

export interface AgentSessionEndMessage extends StructuredMessageBase {
  type: 'agent_session_end';
  success: boolean;
  sessionId?: string;
  threadId?: string;
  durationMs?: number;
  costUsd?: number;
  turns?: number;
  summary?: string;
}

export interface AgentIterationStartMessage extends StructuredMessageBase {
  type: 'agent_iteration_start';
  iterationNumber: number;
  taskTitle?: string;
  taskDescription?: string;
}

export interface AgentStepStartMessage extends StructuredMessageBase {
  type: 'agent_step_start';
  phase: string;
  executor?: string;
  stepNumber?: number;
  attempt?: number;
  message?: string;
}

export interface AgentStepEndMessage extends StructuredMessageBase {
  type: 'agent_step_end';
  phase: string;
  success: boolean;
  summary?: string;
}

export interface LlmThinkingMessage extends StructuredMessageBase {
  type: 'llm_thinking';
  text: string;
}

export interface LlmResponseMessage extends StructuredMessageBase {
  type: 'llm_response';
  text: string;
  isUserRequest?: boolean;
}

export interface LlmToolUseMessage extends StructuredMessageBase {
  type: 'llm_tool_use';
  toolName: string;
  inputSummary?: string;
  /** Optional raw tool input payload. Must be JSON-serializable for transport. */
  input?: unknown;
}

export interface LlmToolResultMessage extends StructuredMessageBase {
  type: 'llm_tool_result';
  toolName: string;
  resultSummary?: string;
  /** Optional raw tool result payload. Must be JSON-serializable for transport. */
  result?: unknown;
}

export interface LlmStatusMessage extends StructuredMessageBase {
  type: 'llm_status';
  status: string;
  detail?: string;
  source?: 'codex' | 'claude';
  rateLimitInfo?: {
    utilization?: number;
    rateLimitType?: string;
    resetsAt?: number;
    isUsingOverage?: boolean;
    surpassedThreshold?: number;
  };
}

export type TodoUpdateStatus = 'pending' | 'in_progress' | 'completed' | 'blocked' | 'unknown';

export interface TodoUpdateItem {
  label: string;
  status: TodoUpdateStatus;
  detail?: string;
}

export interface TodoUpdateMessage extends StructuredMessageBase {
  type: 'todo_update';
  items: TodoUpdateItem[];
  source?: 'codex' | 'claude';
  turnId?: string;
  explanation?: string;
}

export interface FileWriteMessage extends StructuredMessageBase {
  type: 'file_write';
  path: string;
  lineCount: number;
}

export interface FileEditMessage extends StructuredMessageBase {
  type: 'file_edit';
  path: string;
  diff: string;
}

export type FileChangeKind = 'added' | 'updated' | 'removed';

export interface FileChangeItem {
  path: string;
  kind: FileChangeKind;
  diff?: string;
}

export type FileChangeStatus = 'in_progress' | 'completed' | 'failed' | 'declined';

export interface FileChangeSummaryMessage extends StructuredMessageBase {
  type: 'file_change_summary';
  changes: FileChangeItem[];
  id?: string;
  status?: FileChangeStatus;
}

export interface CommandExecMessage extends StructuredMessageBase {
  type: 'command_exec';
  command: string;
  cwd?: string;
}

export interface CommandResultMessage extends StructuredMessageBase {
  type: 'command_result';
  command?: string;
  cwd?: string;
  exitCode: number;
  stdout?: string;
  stderr?: string;
}

export interface ReviewStartMessage extends StructuredMessageBase {
  type: 'review_start';
  executor?: string;
  planId?: number;
}

export interface ReviewResultMessage extends StructuredMessageBase {
  type: 'review_result';
  verdict: ReviewVerdict;
  fixInstructions?: string;
  issues: ReviewOutput['issues'];
  recommendations: string[];
  actionItems: string[];
  /** Advisor-authored remediation plan, when the review generated one. */
  remediationPlan?: string;
}

export type ReviewVerdict = 'ACCEPTABLE' | 'NEEDS_FIXES' | 'UNKNOWN';

export interface WorkflowProgressMessage extends StructuredMessageBase {
  type: 'workflow_progress';
  message: string;
  phase?: string;
}

export interface FailureReportMessage extends StructuredMessageBase {
  type: 'failure_report';
  summary: string;
  requirements?: string;
  problems?: string;
  solutions?: string;
  sourceAgent?: string;
}

export interface TaskCompletionMessage extends StructuredMessageBase {
  type: 'task_completion';
  taskTitle?: string;
  planComplete: boolean;
}

export interface ExecutionSummaryMessage extends StructuredMessageBase {
  type: 'execution_summary';
  summary: ExecutionSummary;
}

export interface TokenUsageMessage extends StructuredMessageBase {
  type: 'token_usage';
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  rateLimits?: Record<string, unknown>;
}

export interface InputRequiredMessage extends StructuredMessageBase {
  type: 'input_required';
  prompt?: string;
}

export interface UserTerminalInputMessage extends StructuredMessageBase {
  type: 'user_terminal_input';
  content: string;
  /** `session` is text from another session. The initial prompt of a chat has no source. */
  source?: 'terminal' | 'gui' | 'session';
  /** The name of the other session, with the source `session`. */
  sourceName?: string;
}

export type PromptType = 'input' | 'confirm' | 'select' | 'checkbox' | 'prefix_select';

export interface PromptChoiceConfig {
  name: string;
  value: string | number | boolean;
  description?: string;
  checked?: boolean;
}

export interface PromptConfig {
  message: string;
  /** Optional short label for the prompt context (e.g. "Trigger point"). */
  header?: string;
  /** Optional detailed question text shown by rich prompt UIs. */
  question?: string;
  default?: string | number | boolean;
  choices?: PromptChoiceConfig[];
  pageSize?: number;
  /** Raw command shown by prefix-select prompts */
  command?: string;
  /** Human-readable description of validation rules (validation runs on the receiving end) */
  validationHint?: string;
  /** An agent is stuck and asks for help. Only these prompts can be answered by another agent. */
  helpRequest?: boolean;
}

export interface PromptRequestMessage extends StructuredMessageBase {
  type: 'prompt_request';
  requestId: string;
  promptType: PromptType;
  promptConfig: PromptConfig;
  timeoutMs?: number;
}

export interface PromptAnsweredMessage extends StructuredMessageBase {
  type: 'prompt_answered';
  requestId: string;
  promptType: PromptType;
  value?: unknown;
  source: 'terminal' | 'websocket';
}

export interface PromptCancelledMessage extends StructuredMessageBase {
  type: 'prompt_cancelled';
  requestId: string;
}

export interface PlanDiscoveryMessage extends StructuredMessageBase {
  type: 'plan_discovery';
  planId: number;
  title: string;
}

export interface WorkspaceInfoMessage extends StructuredMessageBase {
  type: 'workspace_info';
  workspaceId?: string;
  path: string;
  planFile?: string;
}

/** An image that the agent shows to the user with the `ShowImage` tool. */
export interface ShowImageMessage extends StructuredMessageBase {
  type: 'show_image';
  /** ID of the copy in the session image cache (`<uuid>.<ext>`). */
  imageId: string;
  /** Absolute path of the original file that the agent gave. */
  sourcePath: string;
  mimeType: string;
  sizeBytes: number;
  caption?: string;
}

/** The number of research subagents of an agent conversation changed. */
export interface ResearchAgentsMessage extends StructuredMessageBase {
  type: 'research_agents';
  active: number;
}

export type StructuredMessage =
  | AgentSessionStartMessage
  | AgentSessionEndMessage
  | AgentIterationStartMessage
  | AgentStepStartMessage
  | AgentStepEndMessage
  | LlmThinkingMessage
  | LlmResponseMessage
  | LlmToolUseMessage
  | LlmToolResultMessage
  | LlmStatusMessage
  | TodoUpdateMessage
  | FileWriteMessage
  | FileEditMessage
  | FileChangeSummaryMessage
  | CommandExecMessage
  | CommandResultMessage
  | ReviewStartMessage
  | ReviewResultMessage
  | WorkflowProgressMessage
  | FailureReportMessage
  | TaskCompletionMessage
  | ExecutionSummaryMessage
  | TokenUsageMessage
  | InputRequiredMessage
  | ResearchAgentsMessage
  | UserTerminalInputMessage
  | PromptRequestMessage
  | PromptAnsweredMessage
  | PromptCancelledMessage
  | PlanDiscoveryMessage
  | WorkspaceInfoMessage
  | ShowImageMessage;

export const structuredMessageTypeList = [
  'agent_session_start',
  'agent_session_end',
  'agent_iteration_start',
  'agent_step_start',
  'agent_step_end',
  'llm_thinking',
  'llm_response',
  'llm_tool_use',
  'llm_tool_result',
  'llm_status',
  'todo_update',
  'file_write',
  'file_edit',
  'file_change_summary',
  'command_exec',
  'command_result',
  'review_start',
  'review_result',
  'workflow_progress',
  'failure_report',
  'task_completion',
  'execution_summary',
  'token_usage',
  'input_required',
  'research_agents',
  'user_terminal_input',
  'prompt_request',
  'prompt_answered',
  'prompt_cancelled',
  'plan_discovery',
  'workspace_info',
  'show_image',
] as const satisfies readonly StructuredMessage['type'][];
