import type { Database } from 'bun:sqlite';

import type { BoardflowAgentEvent } from '$common/boardflow/agent_webhook.js';
import {
  applyBoardflowAgentEvent,
  type ApplyBoardflowAgentEventResult,
} from '$tim/db/boardflow_delegation.js';

export interface ProcessedBoardflowAgentEvent {
  event: BoardflowAgentEvent;
  result: ApplyBoardflowAgentEventResult;
}

/**
 * Handle the Boardflow agent webhook events of one ingest run.
 *
 * For now this only records the delegation state in the local DB and logs each event. It is the
 * place to start work when an issue is delegated to tim (import a plan, start an agent, reply on
 * the issue, and so on).
 */
export function processBoardflowAgentEvents(
  db: Database,
  events: BoardflowAgentEvent[]
): ProcessedBoardflowAgentEvent[] {
  const processed: ProcessedBoardflowAgentEvent[] = [];
  for (const event of events) {
    const result = applyBoardflowAgentEvent(db, event);
    processed.push({ event, result });

    if (event.type === 'ping') {
      console.info(
        `[boardflow_delegation] ping from Boardflow for agent ${event.agent.displayName} (${event.id})`
      );
      continue;
    }

    const issueLabel = event.issue ? `${event.issue.identifier} "${event.issue.title}"` : 'unknown';
    const outcome = result.applied ? (result.created ? 'created' : 'updated') : result.reason;
    console.info(
      `[boardflow_delegation] ${event.type} ${issueLabel} by ${event.actor?.displayName ?? 'unknown'}: ${outcome}`
    );
  }
  return processed;
}
