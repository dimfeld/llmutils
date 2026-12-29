import { ClaudeCodeExecutorName, CodexCliExecutorName } from './executors/schemas.js';

const AGENT_SESSION_MODELS = {
  opus: { executor: ClaudeCodeExecutorName, model: 'claude-opus-5-5', effort: 'medium' },
  sonnet: { executor: ClaudeCodeExecutorName, model: 'sonnet', effort: 'medium' },
  luna: { executor: CodexCliExecutorName, model: 'gpt-6-luna', effort: 'high' },
  terra: { executor: CodexCliExecutorName, model: 'gpt-6.1-terra', effort: 'medium' },
  sol: { executor: CodexCliExecutorName, model: 'gpt-6.2-sol', effort: 'medium' },
  astra: { executor: CodexCliExecutorName, model: 'gpt-6.3-astra', effort: 'low' },
} as const;

/** Resolve the names offered to agent conversations. Other model names keep their existing meaning. */
export function resolveAgentSessionModel(
  value: string | undefined
): { executor: typeof ClaudeCodeExecutorName | typeof CodexCliExecutorName; model: string } | null {
  if (!value) return null;
  const [inputName, effort, ...extra] = value.toLowerCase().split(':');
  const name = (Object.keys(AGENT_SESSION_MODELS) as Array<keyof typeof AGENT_SESSION_MODELS>).find(
    (key) => key === inputName || AGENT_SESSION_MODELS[key].model === inputName
  );
  if (!name) return null;
  const choice = AGENT_SESSION_MODELS[name];
  const selectedEffort = effort ?? choice.effort;
  if (
    extra.length > 0 ||
    !['low', 'medium', 'high', ...(name === 'astra' ? ['persistent'] : [])].includes(selectedEffort)
  ) {
    throw new Error(
      `Invalid effort for ${name}. Use low, medium, high${name === 'astra' ? ', or persistent' : ''}.`
    );
  }
  return { executor: choice.executor, model: `${choice.model}:${selectedEffort}` };
}
