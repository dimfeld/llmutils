import type { Database } from 'bun:sqlite';

import {
  getNextUndeliveredAgentEvent,
  listConversationsWithUndeliveredAgentEvents,
  setAgentEventDelivered,
} from '$tim/db/agent_event.js';
import type { AgentEventAttribution } from '$tim/db/agent_conversation.js';

import type { AgentConversationService } from './agent_conversations.js';
import { AgentEventReports } from './agent_event_reports.js';
import type { RunnerHub } from './runner_hub.js';
import type { SessionManager } from './session_manager.js';

const DEFAULT_RETRY_MS = 10_000;

export interface AgentEventDeliveryDeps {
  db: Database;
  manager: SessionManager;
  hub: Pick<RunnerHub, 'getServerHostId' | 'isOnline'> | null;
  conversations: Pick<
    AgentConversationService,
    'isReady' | 'eventTarget' | 'send' | 'getOrCreateMain'
  >;
  /** How long a session can be disconnected before it counts as ended. Default 10 s. */
  endDelayMs?: number;
  /** How often to check the tracked launches and to try the deliveries again. Default 10 s. */
  retryMs?: number;
}

/**
 * Delivers the stored reports to the agent conversations, and wakes a conversation that has no
 * process. A report stays in `agent_event_delivery` until its message is in the conversation. See
 * `docs/agent-conversations.md`.
 */
export class AgentEventDelivery {
  private readonly reports: AgentEventReports;
  /** The conversations with a delivery on its way. One at a time keeps the order. */
  private readonly delivering = new Set<string>();
  /** The conversations with a failed delivery, until the next retry. */
  private readonly blocked = new Set<string>();
  private unsubscribe: (() => void) | null = null;
  private retryTimer: ReturnType<typeof setInterval> | null = null;
  private isScheduled = false;
  private isDiscovered = false;
  private stopped = false;

  constructor(private readonly deps: AgentEventDeliveryDeps) {
    this.reports = new AgentEventReports({ ...deps, onReport: () => this.schedule() });
  }

  start(): void {
    if (this.retryTimer) return;
    this.reports.start();
    // The user can enable an agent, or a conversation can recover from a failure.
    this.unsubscribe = this.deps.manager.subscribe('agent-conversation:updated', () =>
      this.schedule()
    );
    this.retryTimer = setInterval(() => this.retry(), this.deps.retryMs ?? DEFAULT_RETRY_MS);
    this.retryTimer.unref?.();
  }

  /** Call it before the session discovery stops, as for the other session checks. */
  stop(): void {
    this.stopped = true;
    this.reports.stop();
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.retryTimer) clearInterval(this.retryTimer);
    this.retryTimer = null;
  }

  /** The first local discovery is complete, so deliver what an earlier server stored. */
  localDiscoveryComplete(): void {
    this.isDiscovered = true;
    this.reports.localDiscoveryComplete();
    this.schedule();
  }

  /** New reports were stored. The delivery starts after the current operation of the caller. */
  schedule(): void {
    if (this.isScheduled || this.stopped) return;
    this.isScheduled = true;
    queueMicrotask(() => {
      this.isScheduled = false;
      this.deliverAll();
    });
  }

  /** A queued launch did not start. */
  launchNotStarted(requestId: string): void {
    this.reports.launchNotStarted(requestId);
  }

  private retry(): void {
    this.blocked.clear();
    // Before the first discovery, a running session can look ended.
    if (this.isDiscovered) {
      try {
        this.reports.checkLaunches();
      } catch (err) {
        console.error('[agent_event] Failed to check the launches', err);
      }
    }
    this.deliverAll();
  }

  private deliverAll(): void {
    if (this.stopped || !this.isDiscovered) return;
    try {
      if (this.deps.conversations.isReady()) {
        this.reports.routeProjectEvents();
        this.reports.routePlanStarts();
      }
    } catch (err) {
      console.error('[agent_event] Failed to route the project events', err);
    }
    for (const conversationId of listConversationsWithUndeliveredAgentEvents(this.deps.db)) {
      void this.deliver(conversationId).catch((err) => {
        console.error('[agent_event] Failed to deliver a report', err);
      });
    }
  }

  private async deliver(conversationId: string): Promise<void> {
    const { db, conversations } = this.deps;
    if (this.delivering.has(conversationId) || this.blocked.has(conversationId)) return;
    this.delivering.add(conversationId);
    try {
      while (!this.stopped && conversations.isReady()) {
        const event = getNextUndeliveredAgentEvent(db, conversationId);
        const target = event && conversations.eventTarget(conversationId);
        if (!event || !target) return;
        try {
          await conversations.send(target.id, {
            source: 'event',
            content: event.content,
            senderName: event.sender_name,
            // A report about work that the agent started cannot start more work.
            eventTurn: /^(launch|child|plan-action):/.test(event.event_key) ? 2 : 1,
            attribution: event.attribution
              ? (JSON.parse(event.attribution) as AgentEventAttribution)
              : undefined,
            onStored: () => setAgentEventDelivered(db, event.id, true),
          });
        } catch (err) {
          // A server that stops keeps what it stored.
          if (!conversations.isReady()) return;
          // The agent did not get the message, so send it again later.
          setAgentEventDelivered(db, event.id, false);
          this.blocked.add(conversationId);
          console.error('[agent_event] Failed to deliver a report', err);
          return;
        }
      }
    } finally {
      this.delivering.delete(conversationId);
    }
  }
}
