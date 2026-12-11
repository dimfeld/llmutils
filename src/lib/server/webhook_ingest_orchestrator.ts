import type { Database } from 'bun:sqlite';

import { ingestWebhookEvents, type IngestResult } from '$common/github/webhook_ingest.js';

import {
  defaultBoardflowDelegationDeps,
  processBoardflowAgentEvents,
} from './boardflow_delegation.js';
import { processInboxSignals } from './inbox_producer.js';
import { processPrShepherdAfterIngest } from './pr_shepherd.js';
import { triggerReviewGuideComments } from './review_guide_comment_trigger.js';
import { triggerReviewCommands } from './review_command_trigger.js';
import type { SessionManager } from './session_manager.js';

export type InboxSessionManager = Pick<
  SessionManager,
  'emitInboxUpdate' | 'hasInboxUpdateListeners'
> &
  Partial<Pick<SessionManager, 'hasActiveSessionForPlan'>>;

export interface WebhookIngestOrchestratorOptions {
  /** Use this manager when the caller already owns the server session manager. */
  sessionManager?: InboxSessionManager;
  /** Resolve the server manager inside the best-effort post-ingest boundary. */
  getSessionManager?: () => InboxSessionManager;
}

/**
 * Ingest webhook events, start `/tim review` PR comment commands, persist the
 * resulting inbox signals, and update the PR shepherd list.
 *
 * Ingestion errors still reject. Inbox processing happens after successful
 * ingestion and cannot turn a completed ingest into a refresh failure.
 */
export async function ingestWebhookEventsWithInbox(
  db: Database,
  options: WebhookIngestOrchestratorOptions = {}
): Promise<IngestResult> {
  const ingestResult = await ingestWebhookEvents(db);

  // Every ingest path advances the shared cursor, so `/tim review` requests must be handled
  // here. Otherwise a manual refresh would consume them before the poller sees them.
  if ((ingestResult.reviewCommands?.length ?? 0) > 0) {
    try {
      await triggerReviewCommands(db, ingestResult.reviewCommands);
    } catch (error) {
      console.warn('[webhook_ingest] Review command processing failed', error);
    }
  }

  // Ready-for-review PRs are consumed by every ingest path, so automatic review
  // guide comments must start here. Otherwise a manual refresh would consume the
  // event before the poller sees it.
  if (ingestResult.prsReadyForReview.length > 0) {
    try {
      await triggerReviewGuideComments(db, ingestResult.prsReadyForReview);
    } catch (error) {
      console.warn('[webhook_ingest] Review guide comment processing failed', error);
    }
  }

  // Boardflow agent webhook events share the relay stream and cursor with the GitHub events, so
  // they are also consumed by every ingest path.
  if ((ingestResult.boardflowAgentEvents?.length ?? 0) > 0) {
    try {
      const sessionManager = options.sessionManager ?? options.getSessionManager?.();
      await processBoardflowAgentEvents(
        db,
        ingestResult.boardflowAgentEvents ?? [],
        defaultBoardflowDelegationDeps(sessionManager)
      );
    } catch (error) {
      console.warn('[webhook_ingest] Boardflow agent event processing failed', error);
    }
  }

  if ((ingestResult.inboxSignals?.length ?? 0) > 0) {
    try {
      const sessionManager = options.sessionManager ?? options.getSessionManager?.();
      await processInboxSignals(db, ingestResult.inboxSignals, { sessionManager });
    } catch (error) {
      console.warn('[webhook_ingest] Inbox post-processing failed', error);
    }
  }

  // Like review commands, ready-for-review PRs are consumed by every ingest path, so
  // shepherd auto-enrollment must happen here.
  if (ingestResult.prsReadyForReview.length > 0 || ingestResult.prsUpdated.length > 0) {
    try {
      const sessionManager = options.sessionManager ?? options.getSessionManager?.();
      await processPrShepherdAfterIngest(db, ingestResult, { sessionManager });
    } catch (error) {
      console.warn('[webhook_ingest] PR shepherd post-processing failed', error);
    }
  }

  return ingestResult;
}
