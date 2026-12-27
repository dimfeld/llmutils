import { getProjectDisplayName } from '$common/project_display.js';
import {
  getAgentConversation,
  getAgentIdentity,
  type AgentEventAttribution,
} from '$tim/db/agent_conversation.js';
import {
  addAgentEvent,
  getAgentEvent,
  getAgentEventByKey,
  hasAgentEvent,
  type AgentEventRow,
} from '$tim/db/agent_event.js';
import { getProjectByUuid } from '$tim/db/project.js';
import { getProjectEvent } from '$tim/db/project_event.js';

import type { AgentConversationService } from './agent_conversations.js';
import type { AgentLaunchDeps } from './agent_launches.js';
import { automationLine } from './automation_ownership.js';

export interface EscalationDeps extends AgentLaunchDeps {
  conversations: Pick<AgentConversationService, 'getOrCreateMain' | 'noteEscalation'>;
}

/**
 * Give an event that a project agent got to the overseer, which then tells the user about it. The
 * overseer gets each event one time. The choice of the project agent is explicit, so the event
 * selection of the overseer does not apply. The source of the event does not change.
 */
export function escalateAgentEvent(
  deps: EscalationDeps,
  callerConversationId: string,
  { eventId, reason }: { eventId: string; reason?: string }
): string {
  const { db, conversations } = deps;
  const agentId = getAgentConversation(db, callerConversationId)!.agent_id;
  const projectEvent = getProjectEvent(db, eventId);
  let report: AgentEventRow | null = null;
  if (!projectEvent) report = getAgentEventByKey(db, eventId);
  else if (projectEvent.delivery_id) report = getAgentEvent(db, projectEvent.delivery_id);
  // An agent can escalate only what it got itself.
  if (!report || getAgentConversation(db, report.conversation_id)?.agent_id !== agentId) {
    throw new Error('No event with this ID was reported to this agent.');
  }

  // Also for a repeated call, because the agent is told not to report the event.
  conversations.noteEscalation(callerConversationId);
  const eventKey = `${eventId}:escalated`;
  const repeated =
    'This event was escalated already. The overseer reports it to the user. Do not report it again.';
  if (hasAgentEvent(db, eventKey)) return repeated;

  const uuid = getAgentIdentity(db, agentId)!.project_uuid!;
  const project = getProjectByUuid(db, uuid)!;
  // Only the events of a pull request have an automation status.
  const prUrl = projectEvent?.object_key.startsWith('pr:') ? projectEvent.link : null;
  const automation = prUrl ? automationLine(deps, prUrl) : null;
  const stored = addAgentEvent(db, {
    conversationId: conversations.getOrCreateMain({ role: 'overseer' }).id,
    eventKey,
    content: [
      `[Automatic notice from tim: the agent of project ${getProjectDisplayName(project)} escalated an event to you. The user did not write it. You are now the one who tells the user about it, one time. The item stays open at its source.]`,
      ...(reason ? [`Reason of the project agent: ${reason}`] : []),
      ...(projectEvent
        ? [
            `Subject: ${projectEvent.subject}`,
            `Link: ${projectEvent.link}`,
            `Status: ${projectEvent.status}`,
            ...(automation ? [automation] : []),
          ]
        : [report.content.replace(`\nEvent ID: ${eventId}`, '')]),
    ].join('\n'),
    senderName: projectEvent?.subject ?? report.sender_name,
    attribution: projectEvent
      ? {
          kind: 'update',
          sessionHref: null,
          work: { href: projectEvent.work_href, label: projectEvent.work_label },
        }
      : (JSON.parse(report.attribution!) as AgentEventAttribution),
  });
  return stored
    ? 'Escalated. The overseer now reports this event to the user. Do not report it yourself. The item stays open.'
    : repeated;
}
