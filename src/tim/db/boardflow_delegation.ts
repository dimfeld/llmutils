import type { Database } from 'bun:sqlite';

import type { BoardflowAgentEvent } from '../../common/boardflow/agent_webhook.js';
import { SQL_NOW_ISO_UTC } from './sql_utils.js';

/**
 * Boardflow issues that are delegated to the tim agent. The rows come from agent webhook events
 * (`issue.delegated`, `issue.undelegated`, `issue.message_created`, `issue.status_changed`).
 * Local-only (no sync), because each node reads the webhook relay itself.
 *
 * Boardflow sends the events of one agent in `seq` order, but the relay can give an event more
 * than once. An event with a `seq` that is not newer than the stored one does not change the row.
 */

export interface BoardflowDelegationRow {
  id: number;
  thread_id: string;
  issue_identifier: string;
  issue_number: number;
  title: string;
  url: string;
  issue_status: string;
  agent_actor_id: string;
  /** 1 while the issue is delegated to the agent. */
  delegated: number;
  /** The display name of who delegated the issue. */
  delegated_by: string | null;
  delegated_at: string | null;
  undelegated_at: string | null;
  last_event_id: string;
  last_event_type: string;
  last_event_seq: number | null;
  last_event_at: string;
  /** The value of the delegation action of the latest delegation, such as `run`. */
  delegate_action: string | null;
  delegate_action_label: string | null;
  /** The plan that tim made or used for the issue. */
  plan_uuid: string | null;
  /** What tim did for the latest delegation, such as `agent_started` or `error: ...`. */
  action_result: string | null;
  created_at: string;
  updated_at: string;
}

export type ApplyBoardflowAgentEventResult =
  | { applied: true; row: BoardflowDelegationRow; created: boolean }
  | { applied: false; reason: 'ping' | 'stale' | 'unknown_issue' };

export function getBoardflowDelegation(
  db: Database,
  threadId: string
): BoardflowDelegationRow | null {
  return (
    db
      .prepare<BoardflowDelegationRow, [string]>(
        'SELECT * FROM boardflow_delegation WHERE thread_id = ?'
      )
      .get(threadId) ?? null
  );
}

export function listBoardflowDelegations(
  db: Database,
  options: { activeOnly?: boolean } = {}
): BoardflowDelegationRow[] {
  const where = options.activeOnly ? 'WHERE delegated = 1' : '';
  return db
    .prepare<BoardflowDelegationRow, []>(
      `SELECT * FROM boardflow_delegation ${where} ORDER BY updated_at DESC, id DESC`
    )
    .all();
}

/**
 * Record a Boardflow agent event. A delegation creates or reactivates the row, an undelegation
 * deactivates it, and the other issue events update the issue fields and the last event. An
 * issue event for an issue that tim never saw delegated creates no row.
 */
export function applyBoardflowAgentEvent(
  db: Database,
  event: BoardflowAgentEvent
): ApplyBoardflowAgentEventResult {
  const issue = event.issue;
  if (event.type === 'ping' || !issue) {
    return { applied: false, reason: 'ping' };
  }

  const apply = db.transaction((): ApplyBoardflowAgentEventResult => {
    const existing = getBoardflowDelegation(db, issue.threadId);
    if (
      existing &&
      event.seq !== null &&
      existing.last_event_seq !== null &&
      event.seq <= existing.last_event_seq
    ) {
      return { applied: false, reason: 'stale' };
    }

    if (!existing && event.type !== 'issue.delegated') {
      return { applied: false, reason: 'unknown_issue' };
    }

    if (!existing) {
      db.prepare(
        `INSERT INTO boardflow_delegation (
          thread_id, issue_identifier, issue_number, title, url, issue_status, agent_actor_id,
          delegated, delegated_by, delegated_at, last_event_id, last_event_type, last_event_seq,
          last_event_at, delegate_action, delegate_action_label
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        issue.threadId,
        issue.identifier,
        issue.number,
        issue.title,
        issue.url,
        issue.status,
        event.agent.actorId,
        event.actor?.displayName ?? null,
        event.createdAt,
        event.id,
        event.type,
        event.seq,
        event.createdAt,
        event.action?.value ?? null,
        event.action?.label ?? null
      );
      return { applied: true, row: getBoardflowDelegation(db, issue.threadId)!, created: true };
    }

    const delegationUpdate =
      event.type === 'issue.delegated'
        ? `, delegated = 1, delegated_by = $delegatedBy, delegated_at = $eventAt,
            undelegated_at = NULL, delegate_action = $action,
            delegate_action_label = $actionLabel, action_result = NULL`
        : event.type === 'issue.undelegated'
          ? ', delegated = 0, undelegated_at = $eventAt'
          : '';

    db.prepare(
      `UPDATE boardflow_delegation SET
        issue_identifier = $identifier,
        issue_number = $number,
        title = $title,
        url = $url,
        issue_status = $status,
        agent_actor_id = $agentActorId,
        last_event_id = $eventId,
        last_event_type = $eventType,
        last_event_seq = COALESCE($seq, last_event_seq),
        last_event_at = $eventAt,
        updated_at = ${SQL_NOW_ISO_UTC}
        ${delegationUpdate}
      WHERE id = $id`
    ).run({
      $identifier: issue.identifier,
      $number: issue.number,
      $title: issue.title,
      $url: issue.url,
      $status: issue.status,
      $agentActorId: event.agent.actorId,
      $eventId: event.id,
      $eventType: event.type,
      $seq: event.seq,
      $eventAt: event.createdAt,
      $id: existing.id,
      ...(event.type === 'issue.delegated'
        ? {
            $delegatedBy: event.actor?.displayName ?? null,
            $action: event.action?.value ?? null,
            $actionLabel: event.action?.label ?? null,
          }
        : {}),
    });

    return { applied: true, row: getBoardflowDelegation(db, issue.threadId)!, created: false };
  });

  return apply.immediate();
}

/** Record the plan and the result of the delegation action of an issue. */
export function setBoardflowDelegationActionResult(
  db: Database,
  threadId: string,
  result: { planUuid?: string | null; actionResult: string }
): void {
  db.prepare(
    `UPDATE boardflow_delegation SET
      plan_uuid = COALESCE($planUuid, plan_uuid),
      action_result = $actionResult,
      updated_at = ${SQL_NOW_ISO_UTC}
    WHERE thread_id = $threadId`
  ).run({
    $planUuid: result.planUuid ?? null,
    $actionResult: result.actionResult,
    $threadId: threadId,
  });
}
