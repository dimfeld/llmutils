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

const kbQueuedBody = {
  id: 'ev_kb',
  seq: 1600,
  type: 'kb_integration.queued',
  created_at: '2026-12-15T06:00:00Z',
  agent: { actor_id: 'a_tim', display_name: 'tim' },
  actor: { actor_id: 'a_jason', display_name: 'Jason', person: { id: 'u_1', handle: 'jason' } },
  reopened: false,
  integration: {
    id: 'kbi_1',
    state: 'pending',
    issue: {
      identifier: 'BF-12',
      number: 12,
      thread_id: 't_abc',
      title: 'Login',
      url: 'https://x',
    },
    handoff: { kind: 'message', id: 'm_1', url: 'https://x#m_1' },
  },
  prompt: 'Integrate the queue.\n',
};

describe('parseBoardflowAgentEvent', () => {
  test('parses a kb_integration.queued event of an issue and of a project', () => {
    const event = parseBoardflowAgentEvent(
      'boardflow.kb_integration.queued',
      JSON.stringify(kbQueuedBody)
    );
    expect(event).toMatchObject({ id: 'ev_kb', type: 'kb_integration.queued', issue: null });
    expect(event?.kbQueue).toEqual({
      integrationId: 'kbi_1',
      source: 'BF-12',
      prompt: 'Integrate the queue.\n',
    });

    const project = parseBoardflowAgentEvent(
      'boardflow.kb_integration.queued',
      JSON.stringify({
        ...kbQueuedBody,
        integration: { id: 'kbi_2', state: 'pending', project: { id: 'p_1', name: 'Docs' } },
        prompt: null,
      })
    );
    expect(project?.kbQueue).toEqual({ integrationId: 'kbi_2', source: 'Docs', prompt: null });
  });

  test('rejects a kb_integration.queued event without an integration', () => {
    const { integration: _integration, ...body } = kbQueuedBody;
    expect(
      parseBoardflowAgentEvent('boardflow.kb_integration.queued', JSON.stringify(body))
    ).toBeNull();
  });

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
