import type { Database } from 'bun:sqlite';

import { getAgentConversation } from './agent_conversation.js';
import { SQL_NOW_ISO_UTC } from './sql_utils.js';

/**
 * The protected actions that the agents proposed, and the decision of the user for each of them.
 * Each change of the state names the earlier state, so a decision is used only one time.
 */

/** The actions of an agent that can need the approval of the user. */
export const PROTECTED_OPERATIONS = [
  'delete_plan',
  'delete_project',
  'remove_host',
  'revoke_host',
  'merge_pr',
  'merge_plan',
  'enable_auto_merge',
  'start_sessions',
  'start_plan_actions',
  'start_pr_actions',
] as const;
export type ProtectedOperation = (typeof PROTECTED_OPERATIONS)[number];

/**
 * One resource that an action changes, or one session that it starts. The card shows it, and an
 * approval is valid only while it stays the same.
 */
export interface ApprovalTarget {
  /** The project that the target belongs to, or null. It decides if a project agent can use it. */
  projectId: number | null;
  title: string;
  details: Array<{ label: string; value: string }>;
  /** A long text, for example the prompt of a session. */
  text?: { label: string; value: string };
}

/**
 * `approved`: the user approved it, and it runs. `stale`: the user approved it, but it was not valid
 * any more, so it did not run. `expired`: its conversation was replaced before a decision.
 */
export type AgentApprovalState =
  | 'pending'
  | 'approved'
  | 'completed'
  | 'failed'
  | 'stale'
  | 'rejected'
  | 'expired';

export interface AgentApprovalRow {
  id: string;
  agent_id: string;
  /** The conversation that shows the card and gets the outcome. */
  conversation_id: string;
  operation: ProtectedOperation;
  /** The exact action, as JSON. Only the action of the operation reads it. */
  payload: string;
  targets: ApprovalTarget[];
  state: AgentApprovalState;
  /** The outcome for the agent. Null until it is known. */
  result: string | null;
  decided_at: string | null;
  /** When the conversation got the outcome. Null also while there is none. */
  delivered_at: string | null;
  created_at: string;
  updated_at: string;
}

type RawAgentApprovalRow = Omit<AgentApprovalRow, 'targets'> & { targets: string };

function toRow(raw: RawAgentApprovalRow): AgentApprovalRow {
  return { ...raw, targets: JSON.parse(raw.targets) as ApprovalTarget[] };
}

export interface InsertAgentApprovalInput {
  agentId: string;
  conversationId: string;
  operation: ProtectedOperation;
  payload: string;
  targets: readonly ApprovalTarget[];
}

export function insertAgentApproval(
  db: Database,
  input: InsertAgentApprovalInput
): AgentApprovalRow {
  if (getAgentConversation(db, input.conversationId)?.agent_id !== input.agentId) {
    throw new Error(`Agent ${input.agentId} has no conversation ${input.conversationId}`);
  }
  return toRow(
    db
      .prepare<RawAgentApprovalRow, [string, string, string, string, string, string]>(
        `INSERT INTO agent_approval (id, agent_id, conversation_id, operation, payload, targets)
         VALUES (?, ?, ?, ?, ?, ?)
         RETURNING *`
      )
      .get(
        crypto.randomUUID(),
        input.agentId,
        input.conversationId,
        input.operation,
        input.payload,
        JSON.stringify(input.targets)
      )!
  );
}

export function getAgentApproval(db: Database, approvalId: string): AgentApprovalRow | null {
  const raw = db
    .prepare<RawAgentApprovalRow, [string]>('SELECT * FROM agent_approval WHERE id = ?')
    .get(approvalId);
  return raw ? toRow(raw) : null;
}

/**
 * The approvals of a conversation that the agent has no outcome of yet, oldest first: pending ones,
 * actions that run, and outcomes that were not delivered.
 */
export function listOpenAgentApprovals(db: Database, conversationId: string): AgentApprovalRow[] {
  return db
    .prepare<RawAgentApprovalRow, [string]>(
      `SELECT * FROM agent_approval WHERE conversation_id = ? AND delivered_at IS NULL
       ORDER BY created_at, rowid`
    )
    .all(conversationId)
    .map(toRow);
}

/** Whether `listOpenAgentApprovals()` gives a row. With a state, only rows in that state count. */
export function hasOpenAgentApproval(
  db: Database,
  conversationId: string,
  state: AgentApprovalState | null = null
): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM agent_approval
       WHERE conversation_id = ?1 AND delivered_at IS NULL AND (?2 IS NULL OR state = ?2) LIMIT 1`
    )
    .get(conversationId, state);
}

/** The approvals whose action was started, and has no outcome yet, in all conversations. */
export function listApprovedAgentApprovals(db: Database): AgentApprovalRow[] {
  return db
    .prepare<RawAgentApprovalRow, []>(
      "SELECT * FROM agent_approval WHERE state = 'approved' ORDER BY created_at, rowid"
    )
    .all()
    .map(toRow);
}

/** The approvals whose outcome is known, and that no conversation got yet, oldest first. */
export function listUndeliveredAgentApprovals(db: Database): AgentApprovalRow[] {
  return db
    .prepare<RawAgentApprovalRow, []>(
      `SELECT * FROM agent_approval
       WHERE delivered_at IS NULL AND state NOT IN ('pending', 'approved')
       ORDER BY created_at, rowid`
    )
    .all()
    .map(toRow);
}

/** Whether the user rejected this exact action before, for any agent. */
export function hasRejectedAgentApproval(
  db: Database,
  operation: ProtectedOperation,
  payload: string
): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM agent_approval
       WHERE operation = ? AND payload = ? AND state = 'rejected' LIMIT 1`
    )
    .get(operation, payload);
}

/** Store the decision of the user. Returns false when the approval is not pending any more. */
export function decideAgentApproval(
  db: Database,
  approvalId: string,
  decision: { state: 'approved' } | { state: 'rejected'; result: string }
): boolean {
  const result = decision.state === 'rejected' ? decision.result : null;
  return (
    db
      .prepare(
        `UPDATE agent_approval
         SET state = ?, result = ?, decided_at = ${SQL_NOW_ISO_UTC}, updated_at = ${SQL_NOW_ISO_UTC}
         WHERE id = ? AND state = 'pending'`
      )
      .run(decision.state, result, approvalId).changes > 0
  );
}

/** Store the outcome of an approved action. Returns false when it has an outcome already. */
export function completeAgentApproval(
  db: Database,
  approvalId: string,
  state: 'completed' | 'failed' | 'stale',
  result: string
): boolean {
  return (
    db
      .prepare(
        `UPDATE agent_approval SET state = ?, result = ?, updated_at = ${SQL_NOW_ISO_UTC}
         WHERE id = ? AND state = 'approved'`
      )
      .run(state, result, approvalId).changes > 0
  );
}

/** End the pending approvals of a conversation that is replaced. The agent gets no message. */
export function expireAgentApprovals(db: Database, conversationId: string): void {
  db.prepare(
    `UPDATE agent_approval
     SET state = 'expired', delivered_at = ${SQL_NOW_ISO_UTC}, updated_at = ${SQL_NOW_ISO_UTC}
     WHERE conversation_id = ? AND state = 'pending'`
  ).run(conversationId);
}

export function markAgentApprovalDelivered(db: Database, approvalId: string): void {
  db.prepare(
    `UPDATE agent_approval
     SET delivered_at = ${SQL_NOW_ISO_UTC}, updated_at = ${SQL_NOW_ISO_UTC}
     WHERE id = ? AND delivered_at IS NULL AND state NOT IN ('pending', 'approved')`
  ).run(approvalId);
}
