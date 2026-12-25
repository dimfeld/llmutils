import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import {
  createTaskConversation,
  getOrCreateGlobalAgent,
  getOrCreateMainConversation,
  getOrCreateProjectAgent,
  type AgentConversationRow,
} from './agent_conversation.js';
import {
  completeAgentRequest,
  findOpenAgentRequest,
  getAgentRequest,
  getOpenAgentRequestByTarget,
  insertAgentRequest,
  listUndeliveredAgentRequests,
  markAgentRequestDelivered,
} from './agent_request.js';
import { openDatabase } from './database.js';
import { getOrCreateProject, type Project } from './project.js';

describe('agent requests', () => {
  let db: Database;
  let project: Project;
  let origin: AgentConversationRow;
  let target: AgentConversationRow;

  const defaults = {
    title: 't',
    provider: 'codex',
    model: null,
    workingDirectory: '/tmp',
  } as const;

  beforeEach(() => {
    db = openDatabase(':memory:');
    project = getOrCreateProject(db, 'github.com__acme__app', { origin: 'created' });
    origin = getOrCreateMainConversation(db, getOrCreateGlobalAgent(db).id, defaults);
    target = createTaskConversation(db, getOrCreateProjectAgent(db, project.uuid).id, defaults);
  });

  afterEach(() => {
    db.close(false);
  });

  const insert = () =>
    insertAgentRequest(db, {
      originConversationId: origin.id,
      projectUuid: project.uuid,
      targetConversationId: target.id,
      content: 'Check the build',
    });

  test('stores an open request, and finds it by its text and target', () => {
    const request = insert();

    expect(request).toMatchObject({ state: 'open', reply: null, delivered_at: null });
    expect(findOpenAgentRequest(db, origin.id, project.uuid, 'Check the build')).toEqual(request);
    expect(findOpenAgentRequest(db, origin.id, project.uuid, 'Other')).toBeNull();
    expect(getOpenAgentRequestByTarget(db, target.id)).toEqual(request);
    expect(listUndeliveredAgentRequests(db)).toEqual([request]);
  });

  test('keeps the first outcome', () => {
    const { id } = insert();

    expect(completeAgentRequest(db, id, 'failed', 'it failed')).toBe(true);
    expect(completeAgentRequest(db, id, 'answered', 'late answer')).toBe(false);

    expect(getAgentRequest(db, id)).toMatchObject({ state: 'failed', reply: 'it failed' });
    expect(getOpenAgentRequestByTarget(db, target.id)).toBeNull();
    expect(listUndeliveredAgentRequests(db)).toHaveLength(1);
    markAgentRequestDelivered(db, id);
    expect(listUndeliveredAgentRequests(db)).toEqual([]);
  });

  test('keeps the request of a deleted project, and deletes it with its origin', () => {
    const { id } = insert();

    db.prepare('DELETE FROM project WHERE id = ?').run(project.id);
    expect(getAgentRequest(db, id)).toMatchObject({ target_conversation_id: null, state: 'open' });

    db.prepare('DELETE FROM agent_conversation WHERE id = ?').run(origin.id);
    expect(getAgentRequest(db, id)).toBeNull();
  });
});
