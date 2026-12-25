import * as z from 'zod/v4';

import type { AgentConversationProvider } from '../db/agent_conversation.js';

// The web client imports this module, so it must have no server-only imports.

/** Project setting key. The value is synced like the other project settings. */
export const PROJECT_AGENT_SETTING_KEY = 'projectAgent';

/** The events that the user can select for a project agent. */
export const PROJECT_AGENT_EVENTS = [
  { id: 'prReadyToMerge', label: 'PR ready to merge' },
  { id: 'prReviewFeedback', label: 'PR review comments and requested changes' },
  { id: 'prMergeConflicts', label: 'PR merge conflicts' },
  { id: 'prCiStatus', label: 'PR CI failures and recoveries' },
  { id: 'inboxItems', label: 'New inbox items' },
  { id: 'sessions', label: 'Sessions finished, failed, or waiting for input' },
  { id: 'scheduledTasks', label: 'Scheduled tasks' },
  { id: 'failedLaunches', label: 'Failed queued launches' },
] as const;

export type ProjectAgentEvent = (typeof PROJECT_AGENT_EVENTS)[number]['id'];

const eventShape = Object.fromEntries(
  PROJECT_AGENT_EVENTS.map(({ id }) => [id, z.boolean().optional()])
) as Record<ProjectAgentEvent, z.ZodOptional<z.ZodBoolean>>;

/** The model is checked only on a write, so a stored value stays readable. */
export const projectAgentSettingSchema = z.object({
  enabled: z.boolean(),
  provider: z
    .enum(['codex', 'claude'] as const satisfies readonly AgentConversationProvider[])
    .optional(),
  /** Null or absent: the default model of the provider. */
  model: z.string().max(200).nullable().optional(),
  events: z.object(eventShape).optional(),
});

export type ProjectAgentSetting = z.infer<typeof projectAgentSettingSchema>;

export interface ProjectAgentSettings {
  enabled: boolean;
  provider: AgentConversationProvider;
  model: string | null;
  events: Record<ProjectAgentEvent, boolean>;
}

/**
 * The stored project setting with the defaults. With a missing or invalid value, the agent is
 * disabled, and every event is selected.
 */
export function parseProjectAgentSetting(value: unknown): ProjectAgentSettings {
  const result = projectAgentSettingSchema.safeParse(value);
  const setting: ProjectAgentSetting = result.success ? result.data : { enabled: false };
  return {
    enabled: setting.enabled,
    provider: setting.provider ?? 'codex',
    model: setting.model || null,
    events: Object.fromEntries(
      PROJECT_AGENT_EVENTS.map(({ id }) => [id, setting.events?.[id] ?? true])
    ) as Record<ProjectAgentEvent, boolean>,
  };
}
