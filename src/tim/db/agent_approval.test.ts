import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import {
  completeAgentApproval,
  decideAgentApproval,
  expireAgentApprovals,
  getAgentApproval,
  hasOpenAgentApproval,
  insertAgentApproval,
  listApprovedAgentApprovals,
  listOpenAgentApprovals,
  listUndeliveredAgentApprovals,
  markAgentApprovalDelivered,
} from './agent_approval.js';
import {
  getOrCreateGlobalAgent,
  getOrCreateMainConversation,
  getOrCreateProjectAgent,
  type AgentConversationRow,
} from './agent_conversation.js';
import { openDatabase } from './database.js';
import { getOrCreateProject } from './project.js';

describe('agent approvals', () => {
  let db: Database;
  let conversation: AgentConversationRow;
  const targets = [{ projectId: 1, title: 'A', details: [{ label: 'Host', value: 'server' }] }];

  beforeEach(() => {
    db = openDatabase(':memory:');
    conversation = getOrCreateMainConversation(db, getOrCreateGlobalAgent(db).id, {
      title: 't',
      provider: 'codex',
      model: null,
      workingDirectory: '/tmp',
    });
  });

  afterEach(() => {
    db.close(false);
  });

  const insert = (agentId = conversation.agent_id) =>
    insertAgentApproval(db, {
      agentId,
      conversationId: conversation.id,
      operation: 'start_sessions',
      payload: '{"sessions":[]}',
      targets,
    });

  test('stores a pending approval with its exact targets', () => {
    const approval = insert();

    expect(approval).toMatchObject({ state: 'pending', targets, result: null, decided_at: null });
    expect(getAgentApproval(db, approval.id)).toEqual(approval);
    expect(listOpenAgentApprovals(db, conversation.id)).toEqual([approval]);
    expect(hasOpenAgentApproval(db, conversation.id, 'pending')).toBe(true);
    expect(listUndeliveredAgentApprovals(db)).toEqual([]);
  });

  test('refuses a conversation of another agent', () => {
    const project = getOrCreateProject(db, 'github.com__acme__app', { origin: 'created' });

    expect(() => insert(getOrCreateProjectAgent(db, project.uuid).id)).toThrow(
      'has no conversation'
    );
  });

  test('uses each decision and each outcome one time', () => {
    const { id } = insert();

    expect(completeAgentApproval(db, id, 'completed', 'too early')).toBe(false);
    expect(decideAgentApproval(db, id, { state: 'approved' })).toBe(true);
    expect(decideAgentApproval(db, id, { state: 'approved' })).toBe(false);
    expect(decideAgentApproval(db, id, { state: 'rejected', result: 'no' })).toBe(false);
    expect(listApprovedAgentApprovals(db).map((row) => row.id)).toEqual([id]);
    markAgentApprovalDelivered(db, id);
    expect(hasOpenAgentApproval(db, conversation.id)).toBe(true);

    expect(completeAgentApproval(db, id, 'completed', 'done')).toBe(true);
    expect(completeAgentApproval(db, id, 'failed', 'late')).toBe(false);
    expect(listUndeliveredAgentApprovals(db)).toMatchObject([{ id, result: 'done' }]);
    markAgentApprovalDelivered(db, id);
    expect(hasOpenAgentApproval(db, conversation.id)).toBe(false);
  });

  test('expires only pending approvals, without a message for the agent', () => {
    const approved = insert();
    decideAgentApproval(db, approved.id, { state: 'approved' });
    const pending = insert();

    expireAgentApprovals(db, conversation.id);

    expect(getAgentApproval(db, pending.id)).toMatchObject({ state: 'expired', result: null });
    expect(decideAgentApproval(db, pending.id, { state: 'approved' })).toBe(false);
    expect(listUndeliveredAgentApprovals(db)).toEqual([]);
    expect(getAgentApproval(db, approved.id)?.state).toBe('approved');
  });

  test('deletes the approvals with their conversation', () => {
    const { id } = insert();
    db.prepare('DELETE FROM agent_conversation WHERE id = ?').run(conversation.id);
    expect(getAgentApproval(db, id)).toBeNull();
  });
});
