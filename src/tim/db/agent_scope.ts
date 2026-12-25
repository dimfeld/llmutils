import type { Database } from 'bun:sqlite';

import { getProjectAgentSettings } from '../project_agent/load.js';
import {
  getAgentConversationByChatId,
  getAgentIdentity,
  type AgentConversationRow,
} from './agent_conversation.js';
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
  const conversation = getAgentConversationByChatId(db, row.chat_id);
  if (conversation?.agent_id !== row.agent_id) return null;
  return resolveConversationScope(db, conversation);
}

/**
 * The scope of the agent of a conversation, also when no process runs, or null when it has none now.
 * Use it for a decision of the user, which can come after the chat of the agent ended.
 */
export function resolveConversationScope(
  db: Database,
  conversation: Pick<AgentConversationRow, 'agent_id' | 'archived_at'>
): AgentScope | null {
  const identity = getAgentIdentity(db, conversation.agent_id);
  if (!identity || conversation.archived_at) return null;
  if (identity.scope === 'global') return { kind: 'all' };
  const project = getProjectByUuid(db, identity.project_uuid!);
  if (!project || !getProjectAgentSettings(db, project.id).enabled) return null;
  return { kind: 'project', projectId: project.id };
}
