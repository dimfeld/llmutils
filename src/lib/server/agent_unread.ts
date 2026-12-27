import type { Database } from 'bun:sqlite';

import { getProjectDisplayName } from '$common/project_display.js';
import {
  listAgentReportingChatIds,
  listUnreadAgentReports,
  type AgentEventAttribution,
} from '$tim/db/agent_conversation.js';
import { getProjectByUuid, getProjectNameUsername } from '$tim/db/project.js';
import { getProjectAgentSettings } from '$tim/project_agent/load.js';

import type { AgentUnreadState } from '#lib/types/agent_conversation.js';

const PREVIEW_CHARACTERS = 200;

/**
 * The unread reports of all agents, for the indicators and browser alerts. A disabled project agent
 * has no conversation page, so it has no indicator.
 */
export function getAgentUnreadState(db: Database): AgentUnreadState {
  const reports = listUnreadAgentReports(db).flatMap((row) => {
    const project = row.project_uuid ? getProjectByUuid(db, row.project_uuid) : null;
    if (row.project_uuid && (!project || !getProjectAgentSettings(db, project.id).enabled)) {
      return [];
    }
    const base = project ? `/projects/${project.id}/agent` : '/overseer';
    const trigger = row.trigger_attribution
      ? (JSON.parse(row.trigger_attribution) as AgentEventAttribution)
      : null;
    return [
      {
        conversationId: row.conversation_id,
        projectId: project?.id ?? null,
        kind: row.kind,
        agentName: project
          ? `${getProjectDisplayName(project, getProjectNameUsername())} agent`
          : 'Overseer',
        href:
          row.kind === 'main'
            ? base
            : `${base}?conversation=${encodeURIComponent(row.conversation_id)}`,
        seq: row.seq,
        preview: Array.from(row.content.trim()).slice(0, PREVIEW_CHARACTERS).join(''),
        trigger: trigger && { kind: trigger.kind, sessionHref: trigger.sessionHref },
      },
    ];
  });
  return { reports, reportingChatIds: listAgentReportingChatIds(db) };
}
