/** The executors of a scheduled task. Browser code imports this module. */
import { ClaudeCodeExecutorName, CodexCliExecutorName } from '../executors/schemas.js';

export const SCHEDULED_TASK_EXECUTORS = [ClaudeCodeExecutorName, CodexCliExecutorName] as const;
export const DEFAULT_SCHEDULED_TASK_EXECUTOR = ClaudeCodeExecutorName;

const DEFAULT_MODELS: Readonly<Record<string, string>> = { [ClaudeCodeExecutorName]: 'opus' };

/** Null selects the default model of the executor itself. */
export function getDefaultModel(executor: string): string | null {
  return DEFAULT_MODELS[executor] ?? null;
}
