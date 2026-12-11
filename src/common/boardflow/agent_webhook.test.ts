import { describe, expect, test } from 'vitest';

import { isBoardflowWebhookEventType, parseBoardflowAgentEvent } from './agent_webhook.js';

const delegatedBody = {
  id: 'ev_1',
  seq: 1532,
  type: 'issue.delegated',
  created_at: '2026-12-10T18:00:00Z',
  agent: { actor_id: 'a_tim', display_name: 'tim' },
  actor: { actor_id: 'a_jason', display_name: 'Jason', person: { id: 'u_1', handle: 'jason' } },
  issue: {
    number: 269,
    identifier: 'BF-269',
    thread_id: 't_abc',
    title: 'Fix the login page',
    url: 'https://board.example.com/threads/t_abc',
    status: 'triage',
    category: 'bug',
    delegate_actor_id: 'a_tim',
    assignee_person_id: null,
    version: 4,
  },
  changes: { delegate_actor_id: { from: null, to: 'a_tim' } },
};

describe('parseBoardflowAgentEvent', () => {
  test('parses an issue.delegated event', () => {
    const event = parseBoardflowAgentEvent(
      'boardflow.issue.delegated',
      JSON.stringify(delegatedBody)
    );
    expect(event).toEqual({
      id: 'ev_1',
      seq: 1532,
      type: 'issue.delegated',
      createdAt: '2026-12-10T18:00:00Z',
      agent: { actorId: 'a_tim', displayName: 'tim' },
      actor: { actorId: 'a_jason', displayName: 'Jason', personHandle: 'jason' },
      issue: {
        number: 269,
        identifier: 'BF-269',
        threadId: 't_abc',
        title: 'Fix the login page',
        url: 'https://board.example.com/threads/t_abc',
        status: 'triage',
        category: 'bug',
        delegateActorId: 'a_tim',
        assigneePersonId: null,
        version: 4,
      },
      message: null,
      changes: { delegate_actor_id: { from: null, to: 'a_tim' } },
      action: null,
    });
  });

  test('parses the delegation action of an issue.delegated event', () => {
    const withAction = parseBoardflowAgentEvent(
      'boardflow.issue.delegated',
      JSON.stringify({ ...delegatedBody, action: { value: 'run', label: 'Run it', extra: 1 } })
    );
    expect(withAction?.action).toEqual({ value: 'run', label: 'Run it' });

    const noLabel = parseBoardflowAgentEvent(
      'boardflow.issue.delegated',
      JSON.stringify({ ...delegatedBody, action: { value: 'plan' } })
    );
    expect(noLabel?.action).toEqual({ value: 'plan', label: 'plan' });

    const bad = parseBoardflowAgentEvent(
      'boardflow.issue.delegated',
      JSON.stringify({ ...delegatedBody, action: { value: '' } })
    );
    expect(bad?.action).toBeNull();

    const otherType = parseBoardflowAgentEvent(
      'boardflow.issue.status_changed',
      JSON.stringify({ ...delegatedBody, type: 'issue.status_changed', action: { value: 'run' } })
    );
    expect(otherType?.action).toBeNull();
  });

  test('parses a message event', () => {
    const event = parseBoardflowAgentEvent(
      'boardflow.issue.message_created',
      JSON.stringify({
        ...delegatedBody,
        type: 'issue.message_created',
        message: { id: 'm_1', author_actor_id: 'a_jason', body: 'Any update?' },
        changes: undefined,
      })
    );
    expect(event?.type).toBe('issue.message_created');
    expect(event?.message).toEqual({ id: 'm_1', authorActorId: 'a_jason', body: 'Any update?' });
    expect(event?.changes).toEqual({});
  });

  test('parses a ping without an issue', () => {
    const event = parseBoardflowAgentEvent(
      'boardflow.ping',
      JSON.stringify({
        id: 'whd_1',
        type: 'ping',
        created_at: '2026-12-10T18:00:00Z',
        agent: { actor_id: 'a_tim', display_name: 'tim' },
      })
    );
    expect(event).toMatchObject({ id: 'whd_1', type: 'ping', seq: null, issue: null, actor: null });
  });

  test('returns null for unknown types, bad JSON, and missing fields', () => {
    expect(parseBoardflowAgentEvent('boardflow.issue.exploded', '{}')).toBeNull();
    expect(parseBoardflowAgentEvent('boardflow.issue.delegated', 'not json')).toBeNull();
    expect(
      parseBoardflowAgentEvent(
        'boardflow.issue.delegated',
        JSON.stringify({ ...delegatedBody, issue: undefined })
      )
    ).toBeNull();
    expect(
      parseBoardflowAgentEvent(
        'boardflow.issue.delegated',
        JSON.stringify({ ...delegatedBody, agent: undefined })
      )
    ).toBeNull();
  });

  test('isBoardflowWebhookEventType checks the prefix', () => {
    expect(isBoardflowWebhookEventType('boardflow.ping')).toBe(true);
    expect(isBoardflowWebhookEventType('pull_request')).toBe(false);
  });
});
