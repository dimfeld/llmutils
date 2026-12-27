import type { Database } from 'bun:sqlite';

import {
  completeAgentApproval,
  decideAgentApproval,
  expireAgentApprovals,
  getAgentApproval,
  hasOpenAgentApproval,
  hasRejectedAgentApproval,
  insertAgentApproval,
  listApprovedAgentApprovals,
  listOpenAgentApprovals,
  listUndeliveredAgentApprovals,
  markAgentApprovalDelivered,
  type AgentApprovalRow,
  type ApprovalTarget,
  type ProtectedOperation,
} from '$tim/db/agent_approval.js';
import { getAgentConversation, type AgentConversationRow } from '$tim/db/agent_conversation.js';
import { getOpenAgentRequestByTarget } from '$tim/db/agent_request.js';
import { resolveConversationScope, type AgentScope } from '$tim/db/agent_scope.js';

import { checkAgentAction } from './agent_action_policy.js';
import type { IncomingMessage } from './agent_requests.js';

/**
 * The approval cards: the protected actions that agents propose, and the one decision of the user
 * for each of them. Only `decide()` starts a protected action, and only the web command of the user
 * calls it. No text of a user, an agent, or an event is a decision. See
 * `docs/agent-conversations.md`.
 */

/** How to describe and do the actions of one operation. The payload is stored as JSON. */
export interface ApprovalAction<Payload> {
  /**
   * The exact targets as they are now. Throws when the action is not valid. It changes nothing. It
   * runs for the proposal and again after the approval, and a difference stops the action.
   */
  resolve(payload: Payload, conversation: AgentConversationRow): Promise<ApprovalTarget[]>;
  /** Do the action one time. The text goes to the agent. */
  execute(
    payload: Payload,
    conversation: AgentConversationRow
  ): Promise<{ success: boolean; text: string }>;
}

/** Each operation has its own payload type, which only its action knows. */
export type ApprovalActions = Partial<Record<ProtectedOperation, ApprovalAction<any>>>;

export interface ApprovalProposal {
  conversationId: string;
  operation: ProtectedOperation;
  payload: unknown;
}

/** What the approvals need from the conversation service. */
export interface ApprovalConversations {
  /** The service did not stop, and it knows the state of each local process. */
  isReady(): boolean;
  /** Queue, deliver, and start the process when necessary. */
  send(conversationId: string, message: IncomingMessage): Promise<void>;
  /** The conversation that the user continues instead of an archived one. */
  currentConversation(archived: AgentConversationRow): AgentConversationRow;
  /** Tell the web clients about a change. */
  changed(conversationId: string): void;
}

export interface AgentApprovalsDeps {
  db: Database;
  actions: ApprovalActions;
  conversations: ApprovalConversations;
}

const SENDER = 'tim approval';

export class AgentApprovals {
  /** Approvals whose action this server started. */
  private readonly running = new Set<string>();
  /** Approvals whose outcome is on its way. */
  private readonly delivering = new Set<string>();

  constructor(private readonly deps: AgentApprovalsDeps) {}

  /**
   * Store an action that needs an approval, and show its card. It refuses an action that the agent
   * cannot do. An identical pending proposal is returned instead of a second one. A turn that tim
   * started for an event, or for a delegated request from one, cannot propose an action again that
   * the user rejected, also when another agent proposed it.
   */
  async request(proposal: ApprovalProposal): Promise<AgentApprovalRow> {
    const { db, conversations } = this.deps;
    const { conversationId, operation } = proposal;
    const { targets, conversation } = await this.check(conversationId, operation, proposal.payload);
    const payload = JSON.stringify(proposal.payload);
    const existing = listOpenAgentApprovals(db, conversationId).find(
      (row) => row.state === 'pending' && row.operation === operation && row.payload === payload
    );
    if (existing) return existing;
    // Else the reply to a delegated request lets the other role try the refused action. The outcome
    // of an approval ends `event_turn`, so a delegated request from an event is checked too.
    const automatic =
      !!conversation.event_turn || !!getOpenAgentRequestByTarget(db, conversationId)?.from_event;
    if (automatic && hasRejectedAgentApproval(db, operation, payload)) {
      throw new Error(
        'Nothing was done. The user rejected this exact action before, and this turn started automatically. Report it to the user. Do not do it in another way.'
      );
    }
    const approval = insertAgentApproval(db, {
      agentId: conversation.agent_id,
      conversationId,
      operation,
      payload,
      targets,
    });
    conversations.changed(conversationId);
    return approval;
  }

  /**
   * The decision of the user. It is stored before all else, so it is used only one time. An approved
   * action runs in the background after a new check of the permission and the targets.
   */
  async decide(
    conversationId: string,
    approvalId: string,
    decision: 'approve' | 'reject'
  ): Promise<void> {
    const { db, conversations } = this.deps;
    if (!conversations.isReady()) throw new Error('The server is not ready. Try again.');
    const approval = getAgentApproval(db, approvalId);
    if (!approval || approval.conversation_id !== conversationId) {
      throw new Error('This conversation has no such approval.');
    }
    const stored = decideAgentApproval(
      db,
      approvalId,
      decision === 'approve'
        ? { state: 'approved' }
        : {
            state: 'rejected',
            result:
              'The user rejected the action. Nothing was done. Do not do it in another way, and do not propose it again unless the user asks for it.',
          }
    );
    if (!stored) throw new Error('This approval has a decision already, or is not valid any more.');
    if (decision === 'reject') {
      conversations.changed(conversationId);
      void this.deliver(approval.id);
      return;
    }

    this.running.add(approvalId);
    conversations.changed(conversationId);
    const payload: unknown = JSON.parse(approval.payload);
    let conversation: AgentConversationRow;
    try {
      const current = await this.check(conversationId, approval.operation, payload);
      if (JSON.stringify(current.targets) !== JSON.stringify(approval.targets)) {
        throw new Error('The targets changed after the proposal.');
      }
      conversation = current.conversation;
    } catch (err) {
      this.finish(
        approval,
        'stale',
        `The user approved the action, but it is not valid any more: ${errorText(err)} Nothing was done. A new proposal needs a new decision.`
      );
      return;
    }
    // The next server reports the outcome as not known.
    if (!conversations.isReady()) return;
    void this.execute(approval, payload, conversation);
  }

  /** The cards of a conversation: the pending approvals, and the approved ones that run. */
  listCards(conversationId: string): AgentApprovalRow[] {
    return listOpenAgentApprovals(this.deps.db, conversationId).filter(
      (row) => row.state === 'pending' || row.state === 'approved'
    );
  }

  /** The agent waits for a decision, an action, or the message with the outcome. */
  isOpen(conversationId: string): boolean {
    return hasOpenAgentApproval(this.deps.db, conversationId);
  }

  isPending(conversationId: string): boolean {
    return hasOpenAgentApproval(this.deps.db, conversationId, 'pending');
  }

  /** The conversation is archived. Call it in that transaction. */
  expire(conversationId: string): void {
    expireAgentApprovals(this.deps.db, conversationId);
  }

  /** An earlier server stopped during these actions. They never run again. */
  failInterrupted(): void {
    for (const approval of listApprovedAgentApprovals(this.deps.db)) {
      if (this.running.has(approval.id)) continue;
      this.finish(
        approval,
        'failed',
        'The user approved the action, but the server stopped before its result was known. It was possibly done completely, in part, or not at all. tim did not repeat it. Check the current state, for sessions with ListTimSessions, before you propose it again.'
      );
    }
  }

  /** Deliver each outcome that no conversation got yet. */
  deliverAll(): void {
    for (const approval of listUndeliveredAgentApprovals(this.deps.db)) {
      void this.deliver(approval.id);
    }
  }

  /** The permission, the action, and the targets as they are now. */
  private async check(
    conversationId: string,
    operation: ProtectedOperation,
    payload: unknown
  ): Promise<{ targets: ApprovalTarget[]; conversation: AgentConversationRow }> {
    const action = this.deps.actions[operation];
    if (!action) throw new Error(`The operation ${operation} is not available on this server.`);
    const before = this.requireScope(conversationId);
    const targets = await action.resolve(payload, before.conversation);
    // The user can disable the agent meanwhile.
    const { scope, conversation } = this.requireScope(conversationId);
    checkAgentAction(scope, operation, targets);
    return { targets, conversation };
  }

  private requireScope(conversationId: string): {
    scope: AgentScope;
    conversation: AgentConversationRow;
  } {
    const { db } = this.deps;
    const conversation = getAgentConversation(db, conversationId);
    const scope = conversation && resolveConversationScope(db, conversation);
    if (!scope) throw new Error('The agent of this conversation has no permission now.');
    return { scope, conversation };
  }

  private async execute(
    approval: AgentApprovalRow,
    payload: unknown,
    conversation: AgentConversationRow
  ): Promise<void> {
    try {
      const { success, text } = await this.deps.actions[approval.operation]!.execute(
        payload,
        conversation
      );
      this.finish(
        approval,
        success ? 'completed' : 'failed',
        `The user approved the action, and tim did it one time. Do not do it again.${success ? '' : ' A part of it failed.'}\n\n${text}`
      );
    } catch (err) {
      this.finish(
        approval,
        'failed',
        `The user approved the action, but it failed: ${errorText(err)}`
      );
    }
  }

  private finish(
    approval: AgentApprovalRow,
    state: 'completed' | 'failed' | 'stale',
    result: string
  ): void {
    const { db, conversations } = this.deps;
    try {
      if (!completeAgentApproval(db, approval.id, state, result)) return;
      conversations.changed(approval.conversation_id);
    } catch (err) {
      console.error('[agent_approval] Failed to store an outcome', err);
      return;
    } finally {
      this.running.delete(approval.id);
    }
    void this.deliver(approval.id);
  }

  /** Give the outcome to the conversation. It stays undelivered until it is stored there. */
  private async deliver(approvalId: string): Promise<void> {
    const { db, conversations } = this.deps;
    if (!conversations.isReady() || this.delivering.has(approvalId)) return;
    this.delivering.add(approvalId);
    try {
      const approval = getAgentApproval(db, approvalId);
      if (!approval?.result || approval.delivered_at) return;
      let conversation = getAgentConversation(db, approval.conversation_id)!;
      if (conversation.archived_at) conversation = conversations.currentConversation(conversation);
      // A disabled agent gets it after the user enables it again.
      if (!resolveConversationScope(db, conversation)) return;
      await conversations.send(conversation.id, {
        source: 'approval',
        content: [
          `[Outcome of the approval ${approval.id}. tim wrote it, not the user.]`,
          approval.result,
        ].join('\n'),
        senderName: SENDER,
        onStored: () => markAgentApprovalDelivered(db, approval.id),
      });
    } catch (err) {
      if (conversations.isReady()) {
        console.error('[agent_approval] Failed to deliver an outcome', err);
      }
    } finally {
      this.delivering.delete(approvalId);
    }
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
