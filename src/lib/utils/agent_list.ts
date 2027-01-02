/** The agents of the Agents subtab of the sessions view: the overseer and the project agents. */
import { getSidebarOrderedProjects } from '#lib/stores/project.svelte.js';
import type { ProjectWithMetadata } from '#lib/server/db_queries.js';
import type { AgentUnreadReport } from '#lib/types/agent_conversation.js';
import type { SessionData } from '#lib/types/session.js';
import { isSessionRunning } from '#lib/utils/session_status.js';

export interface AgentListItem {
  /** `overseer` or the project ID. It is the last segment of the agent URL. */
  key: string;
  /** Null for the overseer. */
  projectId: number | null;
  name: string;
}

export function agentKey(projectId: number | null): string {
  return projectId === null ? 'overseer' : String(projectId);
}

/** The overseer, then each enabled project agent, in the order of the project sidebar. */
export function listAgents(projects: ProjectWithMetadata[]): AgentListItem[] {
  // A project that the sidebar hides can also have an agent.
  const ordered = new Set([...getSidebarOrderedProjects(projects), ...projects]);
  return [
    { key: agentKey(null), projectId: null, name: 'Overseer' },
    ...[...ordered]
      .filter((project) => project.agentEnabled)
      .map((project) => ({
        key: agentKey(project.id),
        projectId: project.id,
        name: `${project.displayName} agent`,
      })),
  ];
}

/** The running sessions of one agent. Each conversation of the agent can have one. */
export function findAgentSessions(
  sessions: Iterable<SessionData>,
  projectId: number | null
): SessionData[] {
  return [...sessions].filter(
    (session) =>
      isSessionRunning(session.status) &&
      (projectId === null
        ? session.sessionInfo.agentConversation === 'overseer'
        : session.sessionInfo.agentConversation === 'project' && session.projectId === projectId)
  );
}

/** The agent page in the Agents subtab. With a report, it opens the conversation of the report. */
export function agentSubtabHref(
  routeProjectId: string,
  key: string,
  report?: AgentUnreadReport
): string {
  const path = `/projects/${routeProjectId}/sessions/agents/${key}`;
  return report ? `${path}${reportQuery(report)}` : path;
}

/** True when the Agents subtab shows the conversation of the report. */
export function isAgentSubtabView(
  pathname: string,
  search: string,
  report: AgentUnreadReport
): boolean {
  const key = /\/projects\/[^/]+\/sessions\/agents\/([^/]+)$/.exec(pathname)?.[1];
  return key === agentKey(report.projectId) && search === reportQuery(report);
}

/** The query that selects the conversation of the report. Empty for the main conversation. */
function reportQuery(report: AgentUnreadReport): string {
  const start = report.href.indexOf('?');
  return start === -1 ? '' : report.href.slice(start);
}
