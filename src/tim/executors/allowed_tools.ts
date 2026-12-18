import type { TimConfig } from '../configSchema.js';
import { ClaudeCodeExecutorName } from './schemas.js';

/** Executor options that add allowed tools to the configured ones. Only Claude Code has this list. */
export function buildAllowedToolsOptions(
  executorName: string,
  config: TimConfig,
  tools: readonly string[]
): { allowedTools?: string[] } {
  if (executorName !== ClaudeCodeExecutorName) {
    return {};
  }
  const configured = config.executors?.[ClaudeCodeExecutorName]?.allowedTools ?? [];
  return { allowedTools: [...new Set([...configured, ...tools])] };
}
