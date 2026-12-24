import {
  AGENT_CONVERSATION_PROVIDERS,
  type AgentConversationProvider,
  type AgentModelChoice,
} from './db/agent_conversation.js';
import { isRecognizedClaudeModel, parseClaudeModel } from './executors/claude_code/model.js';
import { parseCodexModel } from './executors/codex_cli/model.js';
import { resolveChatModel } from './model_aliases.js';

/**
 * Check a provider and model that the user selected for an agent. Returns the choice to store: an
 * empty model is null, which means the default model of the provider.
 */
export function validateAgentModelChoice(choice: AgentModelChoice): AgentModelChoice {
  const { provider } = choice;
  if (!AGENT_CONVERSATION_PROVIDERS.includes(provider)) {
    throw new Error(`Invalid agent provider: ${String(provider)}`);
  }
  const model = choice.model?.trim() || null;
  if (model === null) return { provider, model };

  if (provider === 'claude') {
    if (!isRecognizedClaudeModel(parseClaudeModel(model).model)) {
      throw new Error(`Not a Claude model: ${model}`);
    }
    return { provider, model };
  }

  const resolved = resolveChatModel(model)!;
  if (isRecognizedClaudeModel(parseCodexModel(resolved).model)) {
    throw new Error(`Not a Codex model: ${model}`);
  }
  return { provider, model: resolved };
}

/**
 * The model to keep for a conversation: the one that the provider reported, with the reasoning
 * effort of the selected one. Null when the provider reported none.
 */
export function effectiveAgentModel(
  provider: AgentConversationProvider,
  selected: string | null,
  reported: string | undefined
): string | null {
  if (!reported) return null;
  if (selected === null) return reported;
  const effort =
    provider === 'claude'
      ? parseClaudeModel(selected).reasoningEffort
      : parseCodexModel(selected).reasoningLevel;
  return effort ? `${reported}:${effort}` : reported;
}
