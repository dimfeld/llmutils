/** The state of an agent conversation. See `docs/agent-conversations.md`. */
export type AgentConversationState =
  | 'starting'
  | 'working'
  | 'waiting'
  | 'idle'
  | 'asleep'
  | 'failed';
