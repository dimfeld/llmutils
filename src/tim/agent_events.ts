import * as z from 'zod/v4';

// The web client imports this module, so it must have no server-only imports.

/** The event categories that the user can select for the overseer and for each project agent. */
export const AGENT_EVENTS = [
  { id: 'prReadyToMerge', label: 'PR ready to merge' },
  { id: 'prReviewFeedback', label: 'PR reviews, comments, and requested changes' },
  { id: 'prMergeConflicts', label: 'PR merge conflicts' },
  { id: 'prCiStatus', label: 'PR CI failures and recoveries' },
  { id: 'boardflow', label: 'Boardflow questions and inbox items' },
  { id: 'inboxItems', label: 'Other new inbox items' },
  { id: 'correctReports', label: 'Repeated review mistake reports' },
  { id: 'proposals', label: 'New proposals that wait for a decision' },
  { id: 'sessions', label: 'Sessions finished, failed, or waiting for input' },
  { id: 'scheduledTasks', label: 'Scheduled task results and failed runs' },
  { id: 'failedLaunches', label: 'Failed queued launches' },
] as const;

export type AgentEvent = (typeof AGENT_EVENTS)[number]['id'];

export type AgentEventSettings = Record<AgentEvent, boolean>;

export const agentEventsSchema = z.object(
  Object.fromEntries(AGENT_EVENTS.map(({ id }) => [id, z.boolean().optional()])) as Record<
    AgentEvent,
    z.ZodOptional<z.ZodBoolean>
  >
);

/** The stored selection with the defaults: a category that has no value is selected. */
export function resolveAgentEvents(value: unknown): AgentEventSettings {
  const result = agentEventsSchema.safeParse(value);
  const stored = result.success ? result.data : {};
  return Object.fromEntries(
    AGENT_EVENTS.map(({ id }) => [id, stored[id] ?? true])
  ) as AgentEventSettings;
}
