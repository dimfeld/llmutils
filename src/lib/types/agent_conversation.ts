import type { AgentEventAttribution } from '$tim/db/agent_conversation.js';

/** The state of an agent conversation. See `docs/agent-conversations.md`. */
export type AgentConversationState =
  | 'starting'
  | 'working'
  | 'waiting'
  | 'idle'
  | 'asleep'
  | 'failed';

/** The newest unread report of one agent conversation. */
export interface AgentUnreadReport {
  conversationId: string;
  /** Null for the overseer. */
  projectId: number | null;
  kind: 'main' | 'task';
  agentName: string;
  /** The page of the conversation. */
  href: string;
  /** The message of the report. With the conversation ID, it identifies the report. */
  seq: number;
  /** The start of the report. */
  preview: string;
  /** What the report answers, when tim knows it. */
  trigger: {
    kind: AgentEventAttribution['kind'];
    sessionHref: string | null;
  } | null;
}

export interface AgentUnreadState {
  reports: AgentUnreadReport[];
  /** The agent processes whose turn started from an event, so a report follows. */
  reportingChatIds: string[];
}
