/**
 * The roles of the agents whose conversations the server owns. `tim chat --agent-conversation`
 * gets the role, and the role decides the developer instructions of the provider thread.
 */
export const AGENT_CONVERSATION_ROLES = ['overseer'] as const;
export type AgentConversationRole = (typeof AGENT_CONVERSATION_ROLES)[number];

export const AGENT_CONVERSATION_INSTRUCTIONS: Record<AgentConversationRole, string> = {
  overseer: [
    'You are the tim overseer. The user talks to you about their work in all of their projects.',
    'You work outside any project, so your working directory has no source code of a project.',
    'Use the session tools to see, start, and control the sessions that do project work.',
  ].join('\n'),
};
