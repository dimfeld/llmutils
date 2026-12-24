import { LATEST_GPT5_MODEL, LATEST_GPT5_MINI_MODEL } from './constants.js';

const MODEL_ALIASES = new Map<string, string>([
  ['gpt5', LATEST_GPT5_MODEL],
  ['mini', LATEST_GPT5_MINI_MODEL],
  ['spark', 'gpt-5.3-codex-spark'],
]);

/** The model that a short name in a chat model option stands for. */
export function resolveChatModel(model: string | undefined): string | undefined {
  return model ? (MODEL_ALIASES.get(model.trim().toLowerCase()) ?? model) : undefined;
}
