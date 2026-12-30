import type Anthropic from '@anthropic-ai/sdk';
import yaml from 'yaml';
import { summarizeToolResultWithImages } from '../../../common/tool_result_images.ts';
import { debugLog } from '../../../logging.ts';
import * as diff from 'diff';
import { detectFailedLineAnywhere } from '../failure_detection.ts';
import type { StructuredMessage, TodoUpdateStatus } from '../../../logging/structured_messages.ts';
import { formatStructuredMessage } from '../../../logging/console_formatter.ts';
import {
  buildCommandResult,
  buildParseErrorStatus,
  buildSessionStart,
  buildTodoUpdate,
  buildUnknownStatus,
  normalizeTodoStatus,
} from '../shared/structured_message_builders.ts';

// Represents the top-level message object
export type Message =
  // An assistant message
  | {
      type: 'assistant';
      message: Anthropic.Message;
      session_id: string;
    }

  // A user message
  | {
      type: 'user';
      message: Anthropic.MessageParam;
      session_id: string;
    }

  // Emitted as the last message
  | {
      type: 'result';
      subtype: 'success';
      total_cost_usd: number;
      duration_ms: number;
      duration_api_ms: number;
      is_error: boolean;
      num_turns: number;
      result: string;
      session_id: string;
      structured_output?: unknown;
    }

  // Emitted as the last message, when we've reached the maximum number of turns
  | {
      type: 'result';
      subtype: 'error_max_turns';
      total_cost_usd: number;
      duration_ms: number;
      duration_api_ms: number;
      is_error: boolean;
      num_turns: number;
      session_id: string;
    }

  // Emitted when a turn or the start of the process fails, for example a resume of a lost session
  | {
      type: 'result';
      subtype:
        | 'error_during_execution'
        | 'error_max_budget_usd'
        | 'error_max_structured_output_retries';
      total_cost_usd?: number;
      duration_ms?: number;
      is_error: boolean;
      num_turns?: number;
      session_id: string;
      errors?: string[];
      /** Set when the process did not start a session. */
      startup_failure_reason?: string;
    }

  // Emitted as the first message at the start of a conversation, and again for later turns
  | {
      type: 'system';
      subtype: 'init';
      session_id: string;
      model?: string;
      tools: string[];
      mcp_servers: {
        name: string;
        status: string;
      }[];
    }
  | {
      type: 'system';
      subtype: 'hook_started' | 'hook_progress' | 'dev_intent';
    }
  | {
      type: 'system';
      subtype: 'hook_response';
      hook_name?: string;
      outcome?: string;
      exit_code?: number;
      output?: string;
      stdout?: string;
      stderr?: string;
    }

  // Notification about a background task completing
  | {
      type: 'system';
      subtype: 'task_notification';
      task_id: string;
      tool_use_id?: string;
      status: string;
      output_file: string;
      summary: string;
      session_id: string;
    }

  // Notification about a background task starting
  | {
      type: 'system';
      subtype: 'task_started';
      task_id: string;
      tool_use_id?: string;
      description: string;
      task_type: string;
      uuid: string;
      session_id: string;
    }

  // Progress update for a background task
  | {
      type: 'system';
      subtype: 'task_progress';
      task_id: string;
      tool_use_id: string;
      description: string;
      usage?: {
        total_tokens?: number;
        tool_uses?: number;
        duration_ms?: number;
      };
      last_tool_name?: string;
      uuid: string;
      session_id: string;
    }

  // State update for a background task
  | {
      type: 'system';
      subtype: 'task_updated';
      task_id: string;
      patch: {
        is_backgrounded?: boolean;
        status?: string;
        description?: string;
        end_time?: number;
      };
      uuid: string;
      session_id: string;
    }

  // Authoritative list of currently running background tasks
  | {
      type: 'system';
      subtype: 'background_tasks_changed';
      tasks: unknown[];
      uuid: string;
      session_id: string;
    }

  // Status update (e.g., compacting)
  | {
      type: 'system';
      subtype: 'status';
      status: string | null;
      session_id: string;
    }

  // Thinking token usage update
  | {
      type: 'system';
      subtype: 'thinking_tokens';
      estimated_tokens?: number;
      estimated_tokens_delta?: number;
      uuid?: string;
      session_id: string;
    }

  // Compact boundary marker
  | {
      type: 'system';
      subtype: 'compact_boundary';
      session_id: string;
      compact_metadata: {
        trigger: string;
        pre_tokens: number;
      };
    }

  // Periodic progress for a tool call that is still running
  | {
      type: 'tool_progress';
      tool_use_id: string;
      tool_name: string;
      parent_tool_use_id?: string | null;
      elapsed_time_seconds: number;
      task_id?: string;
      heartbeat?: boolean;
      uuid?: string;
      session_id: string;
    }

  // Rate limit warning/info event
  | {
      type: 'rate_limit_event';
      rate_limit_info: {
        status: string;
        resetsAt?: number;
        rateLimitType?: string;
        utilization?: number;
        isUsingOverage?: boolean;
        surpassedThreshold?: number;
      };
      uuid: string;
      session_id: string;
    };

// Concrete parsed facts extracted from the stream. Turn-reset semantics (treating
// an assistant/user message as activity) are NOT encoded here — that classification
// lives at the lifecycle boundary in terminal_input_lifecycle.ts.
export type BackgroundActivitySignal = {
  kind: 'background_tasks_changed';
  hasRunningTasks: boolean;
};

export interface FormattedClaudeMessage {
  structured?: StructuredMessage | StructuredMessage[];
  message?: string;
  rawMessage?: string;
  resultText?: string;
  structuredOutput?: unknown;
  type: string;
  filePaths?: string[];
  resultInfo?: {
    durationMs: number;
    turns: number;
    success: boolean;
  };
  /** The `errors` of a result with an error subtype. */
  errorText?: string;
  /** The result reports that the process did not start a session. */
  startupFailure?: boolean;
  // Failure detection for assistant messages
  failed?: boolean;
  failedSummary?: string;
  backgroundActivity?: BackgroundActivitySignal;
}

interface ClaudeTaskItem {
  subject: string;
  description?: string;
  status: TodoUpdateStatus;
}

interface PendingTaskCreate {
  sessionId: string;
  subject: string;
  description?: string;
}

export function applyTaskUpdateToList(
  list: Map<string, ClaudeTaskItem>,
  taskId: string,
  status: string
): boolean {
  const task = list.get(taskId);
  if (!task) {
    return false;
  }

  task.status = normalizeTodoStatus(status);
  return true;
}

function timestamp(): string {
  return new Date().toISOString();
}

function truncateString(result: string, maxLines = 15): string {
  let lines = result.split('\n');
  if (lines.length > maxLines) {
    lines = lines.slice(0, maxLines);
    lines.push('(truncated long output...)');
  }

  return lines.join('\n');
}

function formatPercent(value: number): string {
  return `${(value * 100).toFixed(1).replace(/\.0$/, '')}%`;
}

/** Returns a one-line label for a tool call: its `description` input, or else the first line of its `command`. */
function describeToolInput(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') {
    return undefined;
  }
  const record = input as Record<string, unknown>;
  if (typeof record.description === 'string' && record.description.trim()) {
    return record.description.trim();
  }
  if (typeof record.command === 'string' && record.command.trim()) {
    const firstLine = record.command.trim().split('\n')[0];
    return firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine;
  }
  return undefined;
}

function formatElapsedSeconds(seconds: unknown): string | undefined {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
    return undefined;
  }
  const total = Math.round(seconds);
  const minutes = Math.floor(total / 60);
  const secs = total % 60;
  return minutes > 0 ? `${minutes}m ${secs}s` : `${secs}s`;
}

function formatResetAtUnix(seconds: number): string | undefined {
  if (!Number.isFinite(seconds)) {
    return undefined;
  }

  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) {
    return undefined;
  }

  return date.toISOString();
}

function formatValue(value: unknown): string {
  if (typeof value === 'string') {
    return value.trim();
  }
  return yaml.stringify(value).trim();
}

function toArray(
  message: StructuredMessage | StructuredMessage[] | undefined
): StructuredMessage[] {
  if (message == null) {
    return [];
  }
  return Array.isArray(message) ? message : [message];
}

function buildTaskListUpdate(
  timestamp: string,
  list: Map<string, ClaudeTaskItem>
): StructuredMessage {
  return buildTodoUpdate(
    'claude',
    timestamp,
    Array.from(list.values()).map((task) => ({
      label: task.subject,
      detail: task.description,
      status: task.status,
    }))
  );
}

function extractToolResultText(result: unknown): string | undefined {
  if (typeof result === 'string') {
    return result;
  }

  if (!Array.isArray(result)) {
    return undefined;
  }

  const textParts = result
    .map((item) => {
      if (
        item &&
        typeof item === 'object' &&
        'type' in item &&
        item.type === 'text' &&
        'text' in item &&
        typeof item.text === 'string'
      ) {
        return item.text;
      }
      return undefined;
    })
    .filter((text): text is string => text !== undefined);

  return textParts.length > 0 ? textParts.join('\n') : undefined;
}

export function extractStructuredMessages(
  formattedResults: FormattedClaudeMessage[]
): StructuredMessage[] {
  return formattedResults.flatMap((result) => toArray(result.structured));
}

/**
 * Incremental stream batches must pass and reuse one ClaudeMessageFormatter;
 * the default formatter is intended only for one complete batch.
 */
export function extractStructuredMessagesFromLines(
  lines: string[],
  formatter: ClaudeMessageFormatter = createClaudeMessageFormatter()
): StructuredMessage[] {
  return extractStructuredMessages(lines.map((line) => formatter.formatJsonMessage(line)));
}

function withMessage(result: Omit<FormattedClaudeMessage, 'message'>): FormattedClaudeMessage {
  const structuredMessages = toArray(result.structured);
  if (structuredMessages.length === 0) {
    return result;
  }

  return {
    ...result,
    message: structuredMessages
      .map((structuredMessage) => formatStructuredMessage(structuredMessage))
      .filter((line) => line.length > 0)
      .join('\n\n'),
  };
}

export class ClaudeMessageFormatter {
  // Cache for tool use IDs mapped to their names.
  private readonly toolUseCache = new Map<string, string>();
  // Short descriptions of tool calls and background tasks, used to label tool_progress messages.
  private readonly toolUseDescriptions = new Map<string, string>();
  private readonly taskDescriptions = new Map<string, string>();
  private readonly taskIdsByToolUseId = new Map<string, string>();
  private readonly sessionTaskLists: Map<string, Map<string, ClaudeTaskItem>> = new Map();
  private readonly pendingTaskCreates: Map<string, PendingTaskCreate> = new Map();
  private readonly appliedTaskUpdates: Map<
    string,
    {
      sessionId: string;
      taskId: string;
      previousStatus: TodoUpdateStatus;
      appliedStatus: TodoUpdateStatus;
    }
  > = new Map();

  /** Clears only this execution's formatter state. */
  public reset(): void {
    this.toolUseCache.clear();
    this.toolUseDescriptions.clear();
    this.taskDescriptions.clear();
    this.taskIdsByToolUseId.clear();
    this.sessionTaskLists.clear();
    this.pendingTaskCreates.clear();
    this.appliedTaskUpdates.clear();
  }

  /** Returns "Task <id> (<description>)", or "Task <id>" when no description is known. */
  private taskSubject(taskId: string): string {
    const description = this.taskDescriptions.get(taskId);
    return description ? `Task ${taskId} (${description})` : `Task ${taskId}`;
  }

  /** Removes the tool_progress labels of a background task that has finished. */
  private forgetTask(taskId: string, toolUseId?: string): void {
    this.taskDescriptions.delete(taskId);
    for (const [mappedToolUseId, mappedTaskId] of this.taskIdsByToolUseId) {
      if (mappedTaskId === taskId) {
        this.taskIdsByToolUseId.delete(mappedToolUseId);
        this.toolUseDescriptions.delete(mappedToolUseId);
      }
    }
    if (toolUseId) {
      this.taskIdsByToolUseId.delete(toolUseId);
      this.toolUseDescriptions.delete(toolUseId);
    }
  }

  public formatJsonMessage(input: string, model?: string): FormattedClaudeMessage {
    debugLog(input);

    if (input.startsWith('[DEBUG]')) {
      return { type: '' };
    }

    const filePaths: string[] = [];
    let message: Message;
    try {
      message = JSON.parse(input) as Message;
    } catch (err) {
      debugLog('Failed to parse Claude JSON line:', input, err);
      return withMessage({
        type: 'parse_error',
        structured: buildParseErrorStatus('claude', timestamp(), input),
      });
    }

    if (message.type === 'result') {
      if (message.subtype === 'success' || message.subtype === 'error_max_turns') {
        return withMessage({
          type: message.type,
          resultText:
            message.subtype === 'success' && typeof message.result === 'string'
              ? message.result
              : undefined,
          resultInfo: {
            durationMs: message.duration_ms,
            turns: message.num_turns,
            success: message.subtype === 'success' && !message.is_error,
          },
          structured: {
            type: 'agent_session_end',
            timestamp: timestamp(),
            success: message.subtype === 'success' && !message.is_error,
            sessionId: message.session_id,
            durationMs: message.duration_ms,
            costUsd: message.total_cost_usd,
            turns: message.num_turns,
            summary: message.subtype === 'error_max_turns' ? 'Maximum turns reached' : undefined,
          },
          structuredOutput: 'structured_output' in message ? message.structured_output : undefined,
        });
      }

      if (message.subtype.startsWith('error')) {
        const errorText = message.errors?.join('\n') || message.subtype;
        const resultInfo = {
          durationMs: message.duration_ms ?? 0,
          turns: message.num_turns ?? 0,
          success: false,
        };
        // No agent ran, so there is no agent session that ends.
        if (message.startup_failure_reason) {
          return { type: message.type, resultInfo, errorText, startupFailure: true };
        }
        return withMessage({
          type: message.type,
          resultInfo,
          errorText,
          structured: {
            type: 'agent_session_end',
            timestamp: timestamp(),
            success: false,
            sessionId: message.session_id,
            durationMs: message.duration_ms,
            costUsd: message.total_cost_usd,
            turns: message.num_turns,
            summary: errorText,
          },
        });
      }
    } else if (message.type === 'system' && message.subtype === 'init') {
      return withMessage({
        type: message.type,
        structured: buildSessionStart(timestamp(), 'claude', {
          sessionId: message.session_id,
          model: model ?? message.model,
          tools: message.tools,
          mcpServers: message.mcp_servers.map((server) => `${server.name} (${server.status})`),
        }),
      });
    } else if (
      message.type === 'system' &&
      (message.subtype === 'hook_started' ||
        message.subtype === 'hook_progress' ||
        message.subtype === 'dev_intent')
    ) {
      return { type: '' };
    } else if (message.type === 'system' && message.subtype === 'hook_response') {
      if ((message.outcome === 'success' || !message.outcome) && (message.exit_code ?? 0) === 0) {
        return { type: '' };
      }
      const details = [
        ...new Set([message.output, message.stdout, message.stderr].filter(Boolean)),
      ];
      return withMessage({
        type: message.type,
        structured: {
          type: 'workflow_progress',
          timestamp: timestamp(),
          phase: 'hook_failed',
          message: [
            `Hook ${message.hook_name ?? 'unknown'} failed${message.outcome ? ` (${message.outcome})` : ''}${message.exit_code != null ? ` (exit code ${message.exit_code})` : ''}`,
            ...details,
          ].join('\n'),
        },
      });
    } else if (message.type === 'system' && message.subtype === 'task_notification') {
      const subject = this.taskSubject(message.task_id);
      this.forgetTask(message.task_id, message.tool_use_id);
      const summarySuffix = message.summary ? `\n${message.summary}` : '';
      return withMessage({
        type: message.type,
        structured: {
          type: 'workflow_progress',
          timestamp: timestamp(),
          phase: 'task_notification',
          message: `${subject}: ${message.status}${summarySuffix}`,
        },
      });
    } else if (message.type === 'system' && message.subtype === 'task_started') {
      if (message.description) {
        this.taskDescriptions.set(message.task_id, message.description);
      }
      if (message.tool_use_id) {
        this.taskIdsByToolUseId.set(message.tool_use_id, message.task_id);
      }
      return withMessage({
        type: message.type,
        structured: {
          type: 'workflow_progress',
          timestamp: timestamp(),
          phase: 'task_started',
          message: `Task ${message.task_id} (${message.task_type}): ${message.description}`,
        },
      });
    } else if (message.type === 'system' && message.subtype === 'task_updated') {
      const isTerminalUpdate = message.patch?.end_time != null;
      if (message.patch?.description) {
        this.taskDescriptions.set(message.task_id, message.patch.description);
      }
      const subject = this.taskSubject(message.task_id);
      if (isTerminalUpdate) {
        this.forgetTask(message.task_id);
      }
      const updateMessage =
        message.patch?.is_backgrounded === true && !isTerminalUpdate
          ? `${subject}: moved to background`
          : `${subject}: ${message.patch?.status ?? 'updated'}`;

      return withMessage({
        type: message.type,
        structured: {
          type: 'workflow_progress',
          timestamp: timestamp(),
          phase: 'task_updated',
          message: updateMessage,
        },
      });
    } else if (message.type === 'system' && message.subtype === 'task_progress') {
      const durationSuffix =
        message.usage?.duration_ms != null ? ` (${message.usage.duration_ms}ms)` : '';

      return withMessage({
        type: message.type,
        structured: {
          type: 'workflow_progress',
          timestamp: timestamp(),
          phase: 'task_progress',
          message: `Task In Progress: ${message.description}${durationSuffix}`,
        },
      });
    } else if (message.type === 'system' && message.subtype === 'background_tasks_changed') {
      return {
        type: message.type,
        backgroundActivity: {
          kind: 'background_tasks_changed',
          hasRunningTasks: message.tasks.length > 0,
        },
      };
    } else if (message.type === 'system' && message.subtype === 'status') {
      // Ignore status messages with null status
      if (message.status === null) {
        return { type: '' };
      }

      return withMessage({
        type: message.type,
        structured: {
          type: 'llm_status',
          timestamp: timestamp(),
          status: message.status,
        },
      });
    } else if (message.type === 'system' && message.subtype === 'thinking_tokens') {
      const tokens = message.estimated_tokens;
      return withMessage({
        type: message.type,
        structured: {
          type: 'llm_status',
          timestamp: timestamp(),
          status: tokens != null ? `Thinking... (${tokens} tokens)` : 'Thinking...',
        },
      });
    } else if (message.type === 'system' && message.subtype === 'compact_boundary') {
      return withMessage({
        type: message.type,
        structured: {
          type: 'llm_status',
          timestamp: timestamp(),
          status: `Compacting (${message.compact_metadata.trigger})`,
          detail: `${message.compact_metadata.pre_tokens} tokens before compact`,
        },
      });
    } else if (message.type === 'tool_progress') {
      const elapsed = formatElapsedSeconds(message.elapsed_time_seconds);
      const parentToolUseId = message.parent_tool_use_id ?? undefined;
      const taskId =
        message.task_id ??
        (parentToolUseId ? this.taskIdsByToolUseId.get(parentToolUseId) : undefined);
      const description =
        (taskId ? this.taskDescriptions.get(taskId) : undefined) ??
        (parentToolUseId ? this.toolUseDescriptions.get(parentToolUseId) : undefined);
      const subject = taskId ? `Task ${taskId} (${message.tool_name})` : message.tool_name;
      const elapsedSuffix = elapsed ? ` (${elapsed})` : '';
      const descriptionSuffix = description ? `: ${description}` : '';
      return withMessage({
        type: message.type,
        structured: {
          type: 'llm_status',
          timestamp: timestamp(),
          source: 'claude',
          status: `${subject} still running${elapsedSuffix}${descriptionSuffix}`,
        },
      });
    } else if (message.type === 'rate_limit_event') {
      const info = message.rate_limit_info;
      const statusPrefix = info.status === 'allowed_warning' ? 'Rate limit warning' : 'Rate limit';
      const status = info.rateLimitType
        ? `${statusPrefix} (${info.rateLimitType})`
        : `${statusPrefix}: ${info.status}`;
      const resetAt = info.resetsAt != null ? formatResetAtUnix(info.resetsAt) : undefined;
      const detailLines = [
        info.utilization != null ? `Utilization: ${formatPercent(info.utilization)}` : undefined,
        info.surpassedThreshold != null
          ? `Threshold: ${formatPercent(info.surpassedThreshold)}`
          : undefined,
        info.isUsingOverage != null
          ? `Using overage: ${info.isUsingOverage ? 'yes' : 'no'}`
          : undefined,
        resetAt ? `Resets at: ${resetAt}` : undefined,
      ].filter((line): line is string => line !== undefined);

      return withMessage({
        type: message.type,
        structured: {
          type: 'llm_status',
          timestamp: timestamp(),
          source: 'claude',
          status,
          detail: detailLines.length > 0 ? detailLines.join('\n') : undefined,
          rateLimitInfo: {
            utilization: info.utilization,
            rateLimitType: info.rateLimitType,
            resetsAt: info.resetsAt,
            isUsingOverage: info.isUsingOverage,
            surpassedThreshold: info.surpassedThreshold,
          },
        },
      });
    } else if (message.type === 'assistant' || message.type === 'user') {
      const m = message.message;

      const structuredMessages: StructuredMessage[] = [];
      const rawMessage: string[] = [];

      for (const content of m.content) {
        const ts = timestamp();

        if (typeof content === 'string') {
          rawMessage.push(content);
          structuredMessages.push({
            type: 'llm_response',
            timestamp: ts,
            text: content,
            isUserRequest: message.type === 'user',
          });
          continue;
        }

        if (content.type === 'thinking') {
          structuredMessages.push({
            type: 'llm_thinking',
            timestamp: ts,
            text: content.thinking,
          });
          continue;
        }

        if (content.type === 'text') {
          rawMessage.push(content.text);
          structuredMessages.push({
            type: 'llm_response',
            timestamp: ts,
            text: content.text,
            isUserRequest: message.type === 'user',
          });
          continue;
        }

        if (content.type === 'tool_use') {
          // Store tool use ID mapping
          if ('id' in content) {
            this.toolUseCache.set(content.id, content.name);
            const description = describeToolInput(content.input);
            if (description) {
              this.toolUseDescriptions.set(content.id, description);
            }
          }

          // Special handling for Write tool to show file_path and line count
          if (
            content.name === 'Write' &&
            content.input &&
            typeof content.input === 'object' &&
            'file_path' in content.input &&
            'content' in content.input
          ) {
            const filePath = content.input.file_path as string;
            filePaths.push(filePath);
            const fileContent = content.input.content as string;
            const lineCount = fileContent.split('\n').length;
            structuredMessages.push({
              type: 'file_write',
              timestamp: ts,
              path: filePath,
              lineCount,
            });
            continue;
          }

          if (
            content.name === 'Edit' &&
            content.input &&
            typeof content.input === 'object' &&
            'file_path' in content.input &&
            'old_string' in content.input &&
            'new_string' in content.input
          ) {
            const { old_string, new_string, file_path } = content.input as {
              old_string: string;
              new_string: string;
              file_path: string;
            };

            filePaths.push(file_path);

            // Create a diff between the old and new strings
            const diffText = diff.createTwoFilesPatch('old', 'new', old_string, new_string);

            structuredMessages.push({
              type: 'file_edit',
              timestamp: ts,
              path: file_path,
              diff: diffText,
            });
            continue;
          }

          if (
            content.name === 'MultiEdit' &&
            content.input &&
            typeof content.input === 'object' &&
            'file_path' in content.input
          ) {
            const filePath = content.input.file_path as string;
            filePaths.push(filePath);
          }

          if (
            content.name === 'TodoWrite' &&
            content.input &&
            typeof content.input === 'object' &&
            'todos' in content.input
          ) {
            const todos = content.input.todos;
            if (!Array.isArray(todos)) {
              structuredMessages.push({
                type: 'llm_tool_use',
                timestamp: ts,
                toolName: content.name,
                inputSummary: formatValue(content.input ?? {}),
                input: content.input,
              });
              continue;
            }

            structuredMessages.push(
              buildTodoUpdate(
                'claude',
                ts,
                todos.map((todo) => ({
                  label:
                    todo &&
                    typeof todo === 'object' &&
                    'content' in todo &&
                    typeof todo.content === 'string'
                      ? todo.content
                      : '',
                  status:
                    todo &&
                    typeof todo === 'object' &&
                    'status' in todo &&
                    typeof todo.status === 'string'
                      ? todo.status
                      : undefined,
                }))
              )
            );
            continue;
          }

          if (
            content.name === 'TaskCreate' &&
            content.input &&
            typeof content.input === 'object' &&
            'subject' in content.input &&
            typeof content.input.subject === 'string' &&
            typeof content.id === 'string'
          ) {
            this.pendingTaskCreates.set(content.id, {
              sessionId: message.session_id,
              subject: content.input.subject,
              ...('description' in content.input && typeof content.input.description === 'string'
                ? { description: content.input.description }
                : {}),
            });
            continue;
          }

          if (
            content.name === 'TaskUpdate' &&
            content.input &&
            typeof content.input === 'object' &&
            'taskId' in content.input &&
            typeof content.input.taskId === 'string' &&
            'status' in content.input &&
            typeof content.input.status === 'string'
          ) {
            const taskList = this.sessionTaskLists.get(message.session_id);
            if (!taskList) {
              debugLog(`TaskUpdate for unknown session: ${message.session_id}`);
            } else {
              const task = taskList.get(content.input.taskId);
              if (!task) {
                debugLog(`TaskUpdate for unknown task: ${content.input.taskId}`);
              } else {
                const previousStatus = task.status;
                applyTaskUpdateToList(taskList, content.input.taskId, content.input.status);
                this.appliedTaskUpdates.set(content.id, {
                  sessionId: message.session_id,
                  taskId: content.input.taskId,
                  previousStatus,
                  appliedStatus: task.status,
                });
                structuredMessages.push(buildTaskListUpdate(ts, taskList));
                continue;
              }
            }
          }

          structuredMessages.push({
            type: 'llm_tool_use',
            timestamp: ts,
            toolName: content.name,
            inputSummary: formatValue(content.input ?? {}),
            input: content.input,
          });
          continue;
        }

        if (content.type === 'tool_result') {
          // Get the tool name if we have it cached
          let toolName = '';
          if (this.toolUseCache.has(content.tool_use_id)) {
            toolName = this.toolUseCache.get(content.tool_use_id) ?? '';
          }

          // Check if this is a file operation (read/write) and simplify output
          const result = content.content;
          const isError = 'is_error' in content && content.is_error === true;

          if (toolName === 'TaskCreate') {
            const resultText = extractToolResultText(result);
            const taskId = resultText?.match(/Task #(\d+) created successfully/)?.[1];
            const pendingCreate = this.pendingTaskCreates.get(content.tool_use_id);

            if (isError) {
              debugLog('TaskCreate returned an error result');
            } else if (!taskId) {
              debugLog('TaskCreate result did not include a parseable task id:', resultText);
            } else if (!pendingCreate) {
              debugLog('TaskCreate result did not match a pending create:', content.tool_use_id);
            } else {
              let taskList = this.sessionTaskLists.get(pendingCreate.sessionId);
              if (!taskList) {
                taskList = new Map<string, ClaudeTaskItem>();
                this.sessionTaskLists.set(pendingCreate.sessionId, taskList);
              }

              taskList.set(taskId, {
                subject: pendingCreate.subject,
                description: pendingCreate.description,
                status: 'pending',
              });
              this.pendingTaskCreates.delete(content.tool_use_id);
              structuredMessages.push(buildTaskListUpdate(ts, taskList));
              continue;
            }
          }

          if (toolName === 'TaskUpdate') {
            const appliedUpdate = this.appliedTaskUpdates.get(content.tool_use_id);
            if (appliedUpdate) {
              this.appliedTaskUpdates.delete(content.tool_use_id);

              if (!isError) {
                continue;
              }

              const taskList = this.sessionTaskLists.get(appliedUpdate.sessionId);
              const task = taskList?.get(appliedUpdate.taskId);
              if (taskList && task && task.status === appliedUpdate.appliedStatus) {
                task.status = appliedUpdate.previousStatus;
                structuredMessages.push(buildTaskListUpdate(ts, taskList));
              }
            }
          }

          if (toolName === 'Read' && typeof result === 'string') {
            structuredMessages.push({
              type: 'llm_tool_result',
              timestamp: ts,
              toolName,
              resultSummary: `Lines: ${result.split('\n').length}`,
              result,
            });
            continue;
          }

          if (
            toolName === 'Bash' &&
            typeof result === 'object' &&
            result !== null &&
            ('stdout' in result || 'stderr' in result)
          ) {
            const stdout = typeof (result as any).stdout === 'string' ? (result as any).stdout : '';
            const stderr = typeof (result as any).stderr === 'string' ? (result as any).stderr : '';
            const exitCode =
              typeof (result as any).exit_code === 'number'
                ? (result as any).exit_code
                : typeof (result as any).exitCode === 'number'
                  ? (result as any).exitCode
                  : stderr
                    ? 1
                    : 0;

            structuredMessages.push(
              buildCommandResult(ts, {
                command: typeof (result as any).command === 'string' ? (result as any).command : '',
                exitCode,
                stdout,
                stderr,
              })
            );
            continue;
          }

          let formattedResult: string;
          if (
            toolName === 'Edit' &&
            typeof result === 'string' &&
            result.includes('has been updated.')
          ) {
            formattedResult = truncateString(result);
          } else if ((toolName === 'LS' || toolName === 'Glob') && typeof result === 'string') {
            // This tends to have a lot of files listed and isn't useful to the user.
            formattedResult = truncateString(result, 10);
          } else if (
            typeof result === 'object' &&
            result !== null &&
            'file_path' in result &&
            'content' in result
          ) {
            const filePath = (result as any).file_path;
            const fileContent = (result as any).content as string;
            const lineCount = fileContent.split('\n').length;
            formattedResult = `File: ${filePath}\nLines: ${lineCount}`;
          } else {
            // Keep base64 image data out of the summary. The UI shows the images from `result`.
            formattedResult = summarizeToolResultWithImages(result) ?? formatValue(result);
          }

          structuredMessages.push({
            type: 'llm_tool_result',
            timestamp: ts,
            toolName,
            resultSummary: formattedResult,
            result,
          });
          continue;
        }

        debugLog('Unknown message type:', content.type);
        structuredMessages.push(
          buildUnknownStatus('claude', ts, formatValue(content), 'unknown_content')
        );
      }

      const rawCombined = rawMessage.filter(Boolean).join('\n');
      // Detect FAILED anywhere in the assistant message (not only first non-empty line)
      const failure =
        message.type === 'assistant' ? detectFailedLineAnywhere(rawCombined) : { failed: false };

      return withMessage({
        type: message.type,
        structured: structuredMessages,
        rawMessage: rawCombined,
        structuredOutput: 'structured_output' in message ? message.structured_output : undefined,
        filePaths: filePaths.length > 0 ? filePaths : undefined,
        failed: failure.failed || undefined,
        failedSummary: failure.failed ? failure.summary : undefined,
      });
    }

    return withMessage({
      type: (message as Record<string, unknown>)?.type as string,
      structured: buildUnknownStatus(
        'claude',
        timestamp(),
        `Unknown message: ${JSON.stringify(message)}`,
        'unknown_message'
      ),
    });
  }
}

export function createClaudeMessageFormatter(): ClaudeMessageFormatter {
  return new ClaudeMessageFormatter();
}
