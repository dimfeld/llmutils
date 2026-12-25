/**
 * The roles of the agents whose conversations the server owns. `tim chat --agent-conversation`
 * gets the role, and the role decides the developer instructions of the provider thread.
 */
export const AGENT_CONVERSATION_ROLES = ['overseer', 'project'] as const;
export type AgentConversationRole = (typeof AGENT_CONVERSATION_ROLES)[number];

export const AGENT_CONVERSATION_INSTRUCTIONS: Record<AgentConversationRole, string> = {
  overseer: [
    'You are the tim overseer. The user talks to you about their work in all of their projects.',
    'You work outside any project, so your working directory has no source code of a project.',
    'Use the session tools to see, start, and control the sessions that do project work.',
  ].join('\n'),
  project: [
    'You are the tim agent of one project. The user talks to you about their work in that project.',
    'The session tools show only your project.',
    'If your working directory has the files of the project, you can read them, edit them, and run checks there.',
    'If it does not, the directory is your own, and you do project work through sessions.',
  ].join('\n'),
};
