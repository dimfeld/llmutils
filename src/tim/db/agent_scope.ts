import type { Database } from 'bun:sqlite';

import { getProjectAgentSettings } from '../project_agent/load.js';
import { getAgentConversationByChatId, getAgentIdentity } from './agent_conversation.js';
import type { LaunchedChatRow } from './launched_chat.js';
import { getProjectByUuid } from './project.js';

/** The projects whose sessions the chat of an agent can use. */
export type AgentScope = { kind: 'all' } | { kind: 'project'; projectId: number };

/**
 * The scope of the chat of an agent, or null when it has none now. A chat has a scope only while its
 * agent exists and a conversation of the agent that is not archived is bound to the chat. A project
 * agent also has one only while it is enabled. Call it for each request, because all of this can
 * change while the process runs.
 */
export function resolveAgentScope(
  db: Database,
  row: Pick<LaunchedChatRow, 'chat_id' | 'agent_id'>
): AgentScope | null {
  if (row.agent_id === null) return null;
  const identity = getAgentIdentity(db, row.agent_id);
  const conversation = getAgentConversationByChatId(db, row.chat_id);
  if (!identity || conversation?.agent_id !== identity.id || conversation.archived_at) return null;
  if (identity.scope === 'global') return { kind: 'all' };
  const project = getProjectByUuid(db, identity.project_uuid!);
  if (!project || !getProjectAgentSettings(db, project.id).enabled) return null;
  return { kind: 'project', projectId: project.id };
}
