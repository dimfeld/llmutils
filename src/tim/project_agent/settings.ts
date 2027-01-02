import * as z from 'zod/v4';

import { agentEventsSchema, resolveAgentEvents, type AgentEventSettings } from '../agent_events.js';
import type { AgentConversationProvider } from '../db/agent_conversation.js';

// The web client imports this module, so it must have no server-only imports.

/** Project setting key. The value is synced like the other project settings. */
export const PROJECT_AGENT_SETTING_KEY = 'projectAgent';

/** The Codex model used when a project agent has no model configured. */
export const DEFAULT_PROJECT_AGENT_MODEL = 'gpt-6-luna:high';

/** The model is checked only on a write, so a stored value stays readable. */
export const projectAgentSettingSchema = z.object({
  enabled: z.boolean(),
  provider: z
    .enum(['codex', 'claude'] as const satisfies readonly AgentConversationProvider[])
    .optional(),
  /** Null or absent: the default project agent model for the provider. */
  model: z.string().max(200).nullable().optional(),
  events: agentEventsSchema.optional(),
});

export type ProjectAgentSetting = z.infer<typeof projectAgentSettingSchema>;

export interface ProjectAgentSettings {
  enabled: boolean;
  provider: AgentConversationProvider;
  model: string | null;
  events: AgentEventSettings;
}

/**
 * The stored project setting with the defaults. With a missing or invalid value, the agent is
 * disabled, and every event is selected.
 */
export function parseProjectAgentSetting(value: unknown): ProjectAgentSettings {
  const result = projectAgentSettingSchema.safeParse(value);
  const setting: ProjectAgentSetting = result.success ? result.data : { enabled: false };
  const provider = setting.provider ?? 'codex';
  return {
    enabled: setting.enabled,
    provider,
    model: setting.model || (provider === 'codex' ? DEFAULT_PROJECT_AGENT_MODEL : null),
    events: resolveAgentEvents(setting.events),
  };
}
