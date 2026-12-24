import type { ChatExecutorOption } from '../../tim/configSchema.js';
import type { AgentModelChoice } from '../../tim/db/agent_conversation.js';
import { ClaudeCodeExecutorName } from '../../tim/executors/schemas.js';

export function agentModelKey({ provider, model }: AgentModelChoice): string {
  return `${provider}:${model ?? ''}`;
}

export function agentModelLabel({ provider, model }: AgentModelChoice): string {
  return `${provider === 'claude' ? 'Claude' : 'Codex'}: ${model ?? 'default model'}`;
}

/** The choices without duplicates, in order. */
export function uniqueAgentModelChoices(choices: AgentModelChoice[]): AgentModelChoice[] {
  return [...new Map(choices.map((choice) => [agentModelKey(choice), choice])).values()];
}

/** The configured chat choices. Each agent is always offered with its default model. */
export function agentModelChoices(options: ChatExecutorOption[]): AgentModelChoice[] {
  return uniqueAgentModelChoices([
    { provider: 'codex', model: null },
    { provider: 'claude', model: null },
    ...options.map(
      (option): AgentModelChoice => ({
        provider: option.executor === ClaudeCodeExecutorName ? 'claude' : 'codex',
        model: option.model ?? null,
      })
    ),
  ]);
}
