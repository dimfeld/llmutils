import type { AgentUnreadReport } from '#lib/types/agent_conversation.js';

/**
 * The unread agent reports, for the indicators. Only `initAgentNotifications` writes it, in the
 * browser, so it is always empty during server rendering.
 */
export const agentUnread = $state<{ reports: AgentUnreadReport[] }>({ reports: [] });

/** The first unread report of the overseer (null) or of a project agent, main first. */
export function findAgentUnread(projectId: number | null): AgentUnreadReport | undefined {
  return agentUnread.reports.find((report) => report.projectId === projectId);
}
