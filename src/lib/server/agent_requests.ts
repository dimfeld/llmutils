import type { Database } from 'bun:sqlite';

import {
  getAgentConversation,
  getReplacementAgentConversation,
  listAgentMessages,
  type AgentConversationRow,
  type AgentEventTurn,
  type AgentEventAttribution,
} from '$tim/db/agent_conversation.js';
import { getNextUndeliveredAgentEvent } from '$tim/db/agent_event.js';
import {
  completeAgentRequest,
  findOpenAgentRequest,
  getAgentRequest,
  getOpenAgentRequestByTarget,
  insertAgentRequest,
  listUndeliveredAgentRequests,
  markAgentRequestDelivered,
  type AgentRequestRow,
} from '$tim/db/agent_request.js';
import { listChildLaunchedChats, type LaunchedChatRow } from '$tim/db/launched_chat.js';
import { listWaitingManagedLaunchesOfParent } from '$tim/db/managed_machine.js';
import { getProjectByUuid } from '$tim/db/project.js';
import { SESSION_TOOL_LIMITS } from '$tim/executors/shared/session_management_tools.js';

import type { RunnerHub } from './runner_hub.js';
import {
  cutTextStart,
  deriveSessionState,
  OTHER_AGENT_TEXT_NOTE,
  sessionDisplayName,
  type LaunchedChatLookup,
  type SessionToolState,
} from './session_tool_state.js';
import { projectLabel } from './session_tool_targets.js';

/**
 * The requests that the overseer sends to project agents, and the one reply to each of them. Each
 * request has its own task conversation of the project agent, so the turns of that conversation
 * belong to that request. See `docs/agent-conversations.md`.
 *
 * The `agent_request` row decides what is necessary, and events only cause a check.
 */

const DEFAULT_SETTLE_MS = 2_000;
const OVERSEER_SENDER = 'tim overseer';

/** A message that tim delivers to an agent conversation. */
export interface IncomingMessage {
  source: 'user' | 'delegated' | 'event' | 'approval';
  content: string;
  /** For a source other than `user`: the name that the transcript of the session shows. */
  senderName?: string;
  /** The links of a report of tim about a session. */
  attribution?: AgentEventAttribution;
  /**
   * The event mark of the turn that this message starts. Without it, a turn of an `event` message
   * can start no work, and a turn of another message is not an event turn.
   */
  eventTurn?: AgentEventTurn;
  /** Runs in the transaction that stores the message in the conversation. */
  onStored?: () => void;
}

/**
 * `busy`: the conversation works, or waits for something. `ended`: no turn is open and no process
 * runs. Else the live session waits, and `lastSeq` is the number of its last output.
 */
export type ConversationActivity = 'busy' | 'ended' | { lastSeq: number };

/** What the requests need from the conversation service. */
export interface AgentRequestConversations {
  /** The service did not stop, and it knows the state of each local process. */
  isReady(): boolean;
  isProjectAgentEnabled(projectUuid: string): boolean;
  createRequestTask(projectUuid: string, title: string): AgentConversationRow;
  /** Queue, deliver, and start the process when necessary. */
  send(conversationId: string, message: IncomingMessage): Promise<void>;
  /** The conversation that the user continues instead of an archived one. */
  currentConversation(archived: AgentConversationRow): AgentConversationRow;
  readActivity(conversation: AgentConversationRow): ConversationActivity;
}

export interface AgentRequestsDeps {
  db: Database;
  hub: Pick<RunnerHub, 'isOnline'> | null;
  lookup: LaunchedChatLookup;
  conversations: AgentRequestConversations;
  /** How long a session must be without output before its answer is complete. Default 2 s. */
  settleMs?: number;
}

/** A request that has no delivered reply. */
export interface PendingAgentRequest {
  id: string;
  projectName: string;
  state: AgentRequestRow['state'];
}

export class AgentRequests {
  /** Requests whose first message is on its way. */
  private readonly sending = new Set<string>();
  /** Requests whose reply is on its way. */
  private readonly delivering = new Set<string>();
  /** Since when the session of a request had no new output. */
  private readonly quiet = new Map<string, { since: number; lastSeq: number }>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly deps: AgentRequestsDeps) {}

  stop(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  /**
   * Store a request and send it in the background. An open request of the same conversation with the
   * same project and text is returned instead of a new one.
   */
  delegate(originConversationId: string, projectUuid: string, content: string): AgentRequestRow {
    const { db, conversations } = this.deps;
    if (!getProjectByUuid(db, projectUuid)) {
      throw new Error(
        `Unknown project UUID: ${projectUuid}. ListTimSessionTargets shows the UUID of each project.`
      );
    }
    if (!conversations.isProjectAgentEnabled(projectUuid)) {
      throw new Error(
        'The agent of this project is disabled. The request was not sent. Unless the user explicitly asked for the project agent, you can start a session in the project directly.'
      );
    }
    const existing = findOpenAgentRequest(db, originConversationId, projectUuid, content);
    if (existing) return existing;

    const request = db
      .transaction((): AgentRequestRow => {
        const task = conversations.createRequestTask(projectUuid, content);
        return insertAgentRequest(db, {
          originConversationId,
          projectUuid,
          targetConversationId: task.id,
          content,
          fromEvent: getAgentConversation(db, originConversationId)!.event_turn !== 0,
        });
      })
      .immediate();
    void this.sendRequest(request);
    return request;
  }

  /** The requests of a conversation, and of those that it replaced, without a delivered reply. */
  listPending(originConversationId: string): PendingAgentRequest[] {
    const { db } = this.deps;
    return listUndeliveredAgentRequests(db)
      .filter((request) => {
        let id: string | undefined = request.origin_conversation_id;
        while (id && id !== originConversationId) {
          id = getReplacementAgentConversation(db, id)?.id;
        }
        return id !== undefined;
      })
      .map((request) => ({
        id: request.id,
        projectName: this.projectName(request.project_uuid),
        state: request.state,
      }));
  }

  /** Send the requests that an earlier server stored and did not send. Call it one time. */
  sendUnsent(): void {
    const { db } = this.deps;
    for (const request of listUndeliveredAgentRequests(db)) {
      if (request.state !== 'open' || !request.target_conversation_id) continue;
      const target = getAgentConversation(db, request.target_conversation_id)!;
      if (target.chat_id === null && this.hasNoMessages(target)) void this.sendRequest(request);
    }
  }

  /** Check the outcome of the request of this target conversation, when it has one. */
  check(targetConversationId: string): void {
    if (!this.deps.conversations.isReady()) return;
    try {
      const request = getOpenAgentRequestByTarget(this.deps.db, targetConversationId);
      if (request) this.advance(request.id);
    } catch (err) {
      console.error('[agent_request] Failed to check a request', err);
    }
  }

  /** Check each open request, and deliver each reply that is not delivered. */
  checkAll(): void {
    for (const request of listUndeliveredAgentRequests(this.deps.db)) this.advance(request.id);
  }

  private advance(requestId: string): void {
    if (!this.deps.conversations.isReady()) return;
    try {
      const request = getAgentRequest(this.deps.db, requestId);
      if (!request) return;
      if (request.state === 'open') this.evaluate(request);
      else if (!request.delivered_at) void this.deliverReply(request);
    } catch (err) {
      console.error('[agent_request] Failed to check a request', err);
    }
  }

  private evaluate(request: AgentRequestRow): void {
    const { db, conversations } = this.deps;
    const target = request.target_conversation_id
      ? getAgentConversation(db, request.target_conversation_id)
      : null;
    if (!target) {
      this.finish(request, 'failed', 'The conversation of the project agent was deleted.');
      return;
    }
    if (!conversations.isProjectAgentEnabled(request.project_uuid)) {
      this.finish(request, 'failed', 'The agent of this project is disabled.');
      return;
    }
    if (target.last_error !== null) {
      this.finish(request, 'failed', target.last_error);
      return;
    }
    // The request is not in the conversation yet.
    if (this.sending.has(request.id) || this.hasNoMessages(target)) return;

    const activity = conversations.readActivity(target);
    if (activity === 'busy' || (activity !== 'ended' && this.hasUnreportedChild(target))) {
      this.quiet.delete(request.id);
      return;
    }
    // A live session can continue with a queued message in a new turn.
    if (activity !== 'ended') {
      const now = Date.now();
      let quiet = this.quiet.get(request.id);
      if (quiet?.lastSeq !== activity.lastSeq) {
        quiet = { since: now, lastSeq: activity.lastSeq };
        this.quiet.set(request.id, quiet);
      }
      const remainingMs = quiet.since + (this.deps.settleMs ?? DEFAULT_SETTLE_MS) - now;
      if (remainingMs > 0) {
        this.checkLater(request.id, remainingMs);
        return;
      }
    }
    this.finish(request, 'answered');
  }

  private checkLater(requestId: string, delayMs: number): void {
    clearTimeout(this.timers.get(requestId));
    const timer = setTimeout(() => {
      this.timers.delete(requestId);
      this.advance(requestId);
    }, delayMs);
    timer.unref?.();
    this.timers.set(requestId, timer);
  }

  /** Whether the agent did not get a notice yet about a turn or the end of one of its sessions. */
  private hasUnreportedChild(target: AgentConversationRow): boolean {
    if (getNextUndeliveredAgentEvent(this.deps.db, target.id)) return true;
    if (!target.chat_id) return false;
    return listChildLaunchedChats(this.deps.db, target.chat_id).some((row) => {
      if (row.last_result_seq !== null && row.last_result_seq > row.notified_seq) return true;
      // A session that just disconnected has no recorded end yet.
      return !row.end_notified && (row.ended_at !== null || this.childState(row) === 'ended');
    });
  }

  private childState(row: LaunchedChatRow): SessionToolState {
    const { hub, lookup } = this.deps;
    return deriveSessionState({
      session: lookup.sessionForRow(row),
      row,
      hostOnline: lookup.isSameHost(row.host_id, null) || !!hub?.isOnline(row.host_id!),
      nowMs: Date.now(),
    });
  }

  private hasNoMessages(conversation: AgentConversationRow): boolean {
    return listAgentMessages(this.deps.db, conversation.agent_id, conversation.id).length === 0;
  }

  private finish(request: AgentRequestRow, state: 'answered' | 'failed', reason?: string): void {
    const reply = this.formatReply(request, reason);
    if (!completeAgentRequest(this.deps.db, request.id, state, reply)) return;
    this.quiet.delete(request.id);
    clearTimeout(this.timers.get(request.id));
    this.timers.delete(request.id);
    this.advance(request.id);
  }

  private async sendRequest(request: AgentRequestRow): Promise<void> {
    const { conversations, db } = this.deps;
    if (this.sending.has(request.id)) return;
    this.sending.add(request.id);
    let failure: string | null = null;
    try {
      await conversations.send(request.target_conversation_id!, {
        source: 'delegated',
        content: [
          `[Request from the tim overseer, request ID ${request.id}. The user did not write it.]`,
          'Do the work directly or with sessions. When all work for this request is complete, your last message goes to the overseer automatically, so it must be complete by itself.',
          ...(request.from_event
            ? [
                'The overseer sent this request because of an automatic event. In this turn you can start at most one pr-fix or ci-fix, and only for a PR without an automatic fix owner. Else report what happened.',
              ]
            : []),
          '',
          request.content,
        ].join('\n'),
        senderName: OVERSEER_SENDER,
        eventTurn: request.from_event ? 1 : 0,
      });
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
    } finally {
      this.sending.delete(request.id);
    }
    // A server that stops keeps the request for the next one.
    if (!conversations.isReady()) return;
    this.advance(request.id);
    const current = getAgentRequest(db, request.id);
    if (failure !== null && current?.state === 'open') this.finish(current, 'failed', failure);
  }

  /**
   * Store the reply in the conversation that sent the request, and give it to its agent. The reply
   * stays undelivered until it is stored.
   */
  private async deliverReply(request: AgentRequestRow): Promise<void> {
    const { db, conversations } = this.deps;
    if (this.delivering.has(request.id)) return;
    this.delivering.add(request.id);
    try {
      let origin = getAgentConversation(db, request.origin_conversation_id)!;
      if (origin.archived_at) origin = conversations.currentConversation(origin);
      await conversations.send(origin.id, {
        source: 'event',
        content: request.reply!,
        senderName: `${this.projectName(request.project_uuid)} agent`,
        onStored: () => markAgentRequestDelivered(db, request.id),
      });
    } catch (err) {
      if (conversations.isReady()) {
        console.error('[agent_request] Failed to deliver a reply', err);
      }
    } finally {
      this.delivering.delete(request.id);
    }
  }

  private formatReply(request: AgentRequestRow, failure: string | undefined): string {
    const { db } = this.deps;
    const target = request.target_conversation_id
      ? getAgentConversation(db, request.target_conversation_id)
      : null;
    const answer = target
      ? listAgentMessages(db, target.agent_id, target.id).findLast(
          (message) => message.source === 'agent'
        )?.content
      : undefined;
    const sessions = target?.chat_id ? this.describeSessions(target.chat_id) : [];
    return [
      `[Automatic reply from the agent of project ${this.projectName(request.project_uuid)} to your request ${request.id}. The user did not write it.]`,
      failure === undefined
        ? 'Result: the project agent completed the request.'
        : `Result: the request failed. ${failure}`,
      ...(answer
        ? [
            OTHER_AGENT_TEXT_NOTE,
            '',
            cutTextStart(answer, SESSION_TOOL_LIMITS.readDefaultCharacters),
          ]
        : ['The project agent gave no message.']),
      ...(sessions.length > 0 ? ['', 'Sessions that the project agent started:', ...sessions] : []),
    ].join('\n');
  }

  private describeSessions(chatId: string): string[] {
    const { db, lookup } = this.deps;
    const started = listChildLaunchedChats(db, chatId).map((row) => {
      const name = sessionDisplayName({
        id: row.chat_id,
        row,
        session: lookup.sessionForRow(row),
      });
      return `- ${name} (Session ID: ${row.chat_id}): ${this.childState(row)}`;
    });
    const queued = listWaitingManagedLaunchesOfParent(db, chatId).map((launch) => {
      const name = launch.request.title ?? `chat ${launch.request_id.slice(0, 8)}`;
      return `- ${name} (Session ID: ${launch.request_id}): queued`;
    });
    return [...started, ...queued];
  }

  private projectName(projectUuid: string): string {
    const project = getProjectByUuid(this.deps.db, projectUuid);
    return project ? projectLabel(project) : projectUuid;
  }
}
