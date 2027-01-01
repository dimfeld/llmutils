import type { Database } from 'bun:sqlite';

import { wasPromptReportedToAgent } from '$tim/db/agent_event.js';

import type { SessionManager } from './session_manager.js';

export interface HelpRequestAnswer {
  requestId: string;
  answer: string;
}

/**
 * Give the answer of an agent to a session that waits in `tim request-help`. An agent can answer
 * only help requests, never other prompts, such as permission prompts.
 *
 * `agentId` limits the requests to those that tim reported to this agent. The project that a
 * session names is only a claim, so it gives no permission. Null is for the overseer.
 */
export function answerHelpRequest(
  deps: { db: Database; manager: SessionManager },
  agentId: string | null,
  senderName: string,
  { requestId, answer }: HelpRequestAnswer
): string {
  const { db, manager } = deps;
  const session = [...manager.getStoredSessions()].find(
    ({ status, isReplaying, activePrompts }) =>
      status === 'active' &&
      !isReplaying &&
      activePrompts.some(
        (prompt) => prompt.requestId === requestId && prompt.promptConfig.helpRequest === true
      )
  );
  if (!session || (agentId !== null && !wasPromptReportedToAgent(db, agentId, requestId))) {
    throw new Error(
      'No open help request with this ID was reported to you. Possibly the user answered it, or the session does not wait anymore.'
    );
  }
  const text = `[Answer from ${senderName}. The user did not write it.]\n\n${answer}`;
  if (manager.sendPromptResponse(session.connectionId, requestId, text) !== 'sent') {
    throw new Error('The answer was not sent, because the session is not connected now.');
  }
  return 'The answer was sent. The session continues its work.';
}
