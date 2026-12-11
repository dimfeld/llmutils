import { beforeEach, describe, expect, test } from 'vitest';
import type { Database } from 'bun:sqlite';

import type { BoardflowAgentEvent } from '../../common/boardflow/agent_webhook.js';
import {
  applyBoardflowAgentEvent,
  getBoardflowDelegation,
  listBoardflowDelegations,
  setBoardflowDelegationActionResult,
} from './boardflow_delegation.js';
import { openDatabase } from './database.js';

function makeEvent(overrides: Partial<BoardflowAgentEvent> = {}): BoardflowAgentEvent {
  return {
    id: 'ev_1',
    seq: 10,
    type: 'issue.delegated',
    createdAt: '2026-12-10T18:00:00Z',
    agent: { actorId: 'a_tim', displayName: 'tim' },
    actor: { actorId: 'a_jason', displayName: 'Jason', personHandle: 'jason' },
    issue: {
      number: 12,
      identifier: 'BF-12',
      threadId: 't_abc',
      title: 'Fix the login page',
      url: 'https://board.example.com/threads/t_abc',
      status: 'triage',
      category: 'bug',
      delegateActorId: 'a_tim',
      assigneePersonId: null,
      version: 1,
    },
    message: null,
    changes: {},
    action: null,
    ...overrides,
  };
}

describe('Boardflow delegation DB', () => {
  let db: Database;

  beforeEach(() => {
    db = openDatabase(':memory:');
  });

  test('a delegation creates an active row', () => {
    const result = applyBoardflowAgentEvent(db, makeEvent());
    expect(result).toMatchObject({ applied: true, created: true });

    const row = getBoardflowDelegation(db, 't_abc');
    expect(row).toMatchObject({
      issue_identifier: 'BF-12',
      issue_number: 12,
      title: 'Fix the login page',
      issue_status: 'triage',
      agent_actor_id: 'a_tim',
      delegated: 1,
      delegated_by: 'Jason',
      delegated_at: '2026-12-10T18:00:00Z',
      last_event_type: 'issue.delegated',
      last_event_seq: 10,
    });
    expect(listBoardflowDelegations(db, { activeOnly: true })).toHaveLength(1);
  });

  test('later events update the row, and undelegation and redelegation toggle it', () => {
    applyBoardflowAgentEvent(db, makeEvent());

    const statusEvent = makeEvent({
      id: 'ev_2',
      seq: 11,
      type: 'issue.status_changed',
      createdAt: '2026-12-10T18:05:00Z',
      issue: { ...makeEvent().issue!, status: 'in_progress', title: 'Fix login' },
      changes: { status: { from: 'triage', to: 'in_progress' } },
    });
    expect(applyBoardflowAgentEvent(db, statusEvent)).toMatchObject({
      applied: true,
      created: false,
    });
    expect(getBoardflowDelegation(db, 't_abc')).toMatchObject({
      issue_status: 'in_progress',
      title: 'Fix login',
      delegated: 1,
      delegated_by: 'Jason',
      last_event_type: 'issue.status_changed',
      last_event_seq: 11,
    });

    applyBoardflowAgentEvent(
      db,
      makeEvent({
        id: 'ev_3',
        seq: 12,
        type: 'issue.undelegated',
        createdAt: '2026-12-10T18:10:00Z',
      })
    );
    expect(getBoardflowDelegation(db, 't_abc')).toMatchObject({
      delegated: 0,
      undelegated_at: '2026-12-10T18:10:00Z',
    });
    expect(listBoardflowDelegations(db, { activeOnly: true })).toHaveLength(0);
    expect(listBoardflowDelegations(db)).toHaveLength(1);

    applyBoardflowAgentEvent(
      db,
      makeEvent({
        id: 'ev_4',
        seq: 13,
        createdAt: '2026-12-10T18:20:00Z',
        actor: { actorId: 'a_amy', displayName: 'Amy', personHandle: 'amy' },
      })
    );
    expect(getBoardflowDelegation(db, 't_abc')).toMatchObject({
      delegated: 1,
      delegated_by: 'Amy',
      delegated_at: '2026-12-10T18:20:00Z',
      undelegated_at: null,
    });
  });

  test('a delegation stores its action, and a redelegation replaces it and clears the result', () => {
    applyBoardflowAgentEvent(db, makeEvent({ action: { value: 'run', label: 'Run it' } }));
    expect(getBoardflowDelegation(db, 't_abc')).toMatchObject({
      delegate_action: 'run',
      delegate_action_label: 'Run it',
      plan_uuid: null,
      action_result: null,
    });

    setBoardflowDelegationActionResult(db, 't_abc', {
      planUuid: 'plan-1',
      actionResult: 'agent_started',
    });
    expect(getBoardflowDelegation(db, 't_abc')).toMatchObject({
      plan_uuid: 'plan-1',
      action_result: 'agent_started',
    });

    // Other events keep the action.
    applyBoardflowAgentEvent(db, makeEvent({ id: 'ev_2', seq: 11, type: 'issue.status_changed' }));
    expect(getBoardflowDelegation(db, 't_abc')?.delegate_action).toBe('run');

    applyBoardflowAgentEvent(db, makeEvent({ id: 'ev_3', seq: 12 }));
    expect(getBoardflowDelegation(db, 't_abc')).toMatchObject({
      delegate_action: null,
      delegate_action_label: null,
      plan_uuid: 'plan-1',
      action_result: null,
    });

    // A result without a plan keeps the stored plan.
    setBoardflowDelegationActionResult(db, 't_abc', { actionResult: 'error: failed' });
    expect(getBoardflowDelegation(db, 't_abc')).toMatchObject({
      plan_uuid: 'plan-1',
      action_result: 'error: failed',
    });
  });

  test('a repeated or older event does not change the row', () => {
    applyBoardflowAgentEvent(db, makeEvent({ seq: 20 }));
    expect(applyBoardflowAgentEvent(db, makeEvent({ seq: 20 }))).toEqual({
      applied: false,
      reason: 'stale',
    });
    expect(
      applyBoardflowAgentEvent(db, makeEvent({ id: 'ev_0', seq: 5, type: 'issue.undelegated' }))
    ).toEqual({ applied: false, reason: 'stale' });
    expect(getBoardflowDelegation(db, 't_abc')?.delegated).toBe(1);
  });

  test('an issue event for an issue that was never delegated is ignored', () => {
    expect(applyBoardflowAgentEvent(db, makeEvent({ type: 'issue.message_created' }))).toEqual({
      applied: false,
      reason: 'unknown_issue',
    });
    expect(listBoardflowDelegations(db)).toEqual([]);
  });

  test('a ping creates no row', () => {
    expect(
      applyBoardflowAgentEvent(db, makeEvent({ type: 'ping', seq: null, issue: null, actor: null }))
    ).toEqual({ applied: false, reason: 'ping' });
    expect(listBoardflowDelegations(db)).toEqual([]);
  });
});
