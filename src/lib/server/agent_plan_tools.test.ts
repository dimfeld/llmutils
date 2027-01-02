import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { openDatabase } from '$tim/db/database.js';
import {
  getPlanByPlanId,
  getPlanByUuid,
  getPlanDependenciesByUuid,
  upsertPlanInTransaction,
  type UpsertPlanInput,
} from '$tim/db/plan.js';
import { getOrCreateProject, type Project } from '$tim/db/project.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import type { SpawnDetachedTimProcessOptions } from '$tim/launch/spawn_process.js';

import { waitUntil } from '../test-utils/runner_connection.js';
import { TestSession } from '../test-utils/test_session.js';
import { AgentConversationService, type AgentOwner } from './agent_conversations.js';
import { createPlanDeleteAction } from './agent_plan_tools.js';
import { SessionManager } from './session_manager.js';
import { SessionToolService } from './session_tools.js';

describe('plan tools of agents', () => {
  let tempDir: string;
  let db: Database;
  let manager: SessionManager;
  let service: AgentConversationService;
  let app: Project;
  let other: Project;
  let agents: Map<string, TestSession>;
  const stoppers: Array<() => void> = [];
  const originalEnv = { ...process.env };

  beforeEach(() => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-plan-tools-test-')));
    process.env.XDG_CACHE_HOME = path.join(tempDir, 'cache');
    process.env.XDG_DATA_HOME = path.join(tempDir, 'data');
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'config');
    db = openDatabase(':memory:');
    app = addProject('app');
    other = addProject('other');
    setProjectSetting(db, app.id, 'projectAgent', { enabled: true });
    agents = new Map();

    manager = new SessionManager(db, { autoPruneIntervalMs: 0 });
    const config = {} as never;
    let connectionCount = 0;
    service = new AgentConversationService({
      db,
      config,
      manager,
      hub: null,
      spawn: async (options: SpawnDetachedTimProcessOptions) => {
        const chatId = options.args[options.args.indexOf('--project-chat-id') + 1];
        const agent = new TestSession(manager, `connection-${++connectionCount}`, { chatId });
        agent.structured({ type: 'user_terminal_input', content: options.args.at(-1)! });
        agent.structured({ type: 'agent_session_start', executor: 'codex', threadId: chatId });
        agents.set(chatId, agent);
        return { success: true as const };
      },
      approvalActions: { delete_plan: createPlanDeleteAction(db, config) },
      pollMs: 5,
      recheckMs: 20,
    });
    const tools = new SessionToolService({
      db,
      hub: null,
      remoteLaunchClient: null,
      manager,
      agentConversations: service,
    });
    stoppers.push(
      () => service.stop(),
      () => tools.stop()
    );
    service.start();
    tools.start();
    service.localDiscoveryComplete();
  });

  afterEach(() => {
    for (const stop of stoppers.splice(0).reverse()) stop();
    db.close(false);
    fs.rmSync(tempDir, { recursive: true, force: true });
    for (const name of ['XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME']) {
      if (originalEnv[name] === undefined) delete process.env[name];
      else process.env[name] = originalEnv[name];
    }
  });

  function addProject(name: string): Project {
    const project = getOrCreateProject(db, `github.com__acme__${name}`, { origin: 'created' });
    const workspacePath = path.join(tempDir, name);
    fs.mkdirSync(workspacePath);
    recordWorkspace(db, {
      projectId: project.id,
      taskId: name,
      workspacePath,
      workspaceType: 'primary',
    });
    return project;
  }

  function addPlan(
    project: Project,
    planId: number,
    fields: Partial<UpsertPlanInput> = {}
  ): string {
    const uuid = crypto.randomUUID();
    upsertPlanInTransaction(db, project.id, {
      uuid,
      planId,
      title: `Plan ${planId}`,
      status: 'pending',
      ...fields,
    });
    return uuid;
  }

  async function working(role: AgentOwner['role']) {
    const owner: AgentOwner = role === 'overseer' ? { role } : { role, projectUuid: app.uuid };
    const conversation = service.createTask(owner);
    await service.sendMessage(conversation.id, 'Manage the plans');
    const chatId = [...agents.keys()].at(-1)!;
    return { conversation, agent: agents.get(chatId)! };
  }

  const revisionOf = (uuid: string) => getPlanByUuid(db, uuid)!.revision;

  test('ready plans leave out blocked plans, and mark stubs that need a guide', async () => {
    const stub = addPlan(app, 1);
    addPlan(app, 2, { dependencyUuids: [stub] });
    addPlan(app, 3, { planGeneratedAt: new Date().toISOString() });
    addPlan(app, 4, { status: 'done' });
    addPlan(other, 9);
    const { agent } = await working('project');

    const result = await agent.request('ListReadyTimPlans', {});

    expect(result.ok).toBe(true);
    expect(result.text).toMatch(/#1 Plan 1 .*needs a guide/);
    expect(result.text).toMatch(/#3 Plan 3 .*[0-9a-f]$/m);
    expect(result.text).not.toMatch(/#[249] /);

    const { agent: overseer } = await working('overseer');
    expect((await overseer.request('ListReadyTimPlans', {})).text).toContain('#9 Plan 9');
  });

  test('a plan number needs a project when more than one project has it', async () => {
    const mine = addPlan(app, 7, { title: 'Mine', details: 'Full text' });
    const theirs = addPlan(other, 7, { title: 'Theirs' });
    const { agent } = await working('overseer');

    const ambiguous = await agent.request('GetTimPlan', { plan: 7 });
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.text).toContain(mine);
    expect(ambiguous.text).toContain(theirs);

    const qualified = await agent.request('GetTimPlan', { plan: 7, project: 'acme/other' });
    expect(qualified.text).toContain('Plan #7: Theirs');
    const named = await agent.request('GetTimPlan', { plan: '7', project: String(app.id) });
    expect(named.text).toContain('Plan #7: Mine');
    expect(named.text).toContain(`Revision: ${revisionOf(mine)}`);
    expect(named.text).toContain('Full text');
    expect((await agent.request('GetTimPlan', { plan: theirs })).text).toContain('Theirs');
  });

  test('a project agent sees only the plans of its project', async () => {
    addPlan(app, 7, { title: 'Mine' });
    const theirs = addPlan(other, 7, { title: 'Theirs' });
    addPlan(other, 8, { title: 'Theirs too' });
    const { agent } = await working('project');

    expect((await agent.request('GetTimPlan', { plan: 7 })).text).toContain('Plan #7: Mine');
    expect((await agent.request('SearchTimPlans', {})).text).not.toContain('Theirs');
    for (const args of [{ plan: 8 }, { plan: theirs }, { plan: 7, project: String(other.id) }]) {
      const result = await agent.request('GetTimPlan', args);
      expect(result.ok).toBe(false);
      expect(result.text).not.toContain('Theirs');
    }
  });

  test('gives the in-app link of each plan that it creates, reads, or finds', async () => {
    addPlan(other, 1);
    const { agent } = await working('project');
    const linkOf = (planId: number): string =>
      `/projects/${app.id}/plans/${getPlanByPlanId(db, app.id, planId)!.uuid}`;

    for (const planId of [1, 2]) {
      const created = await agent.request('CreateTimPlan', { title: `New work ${planId}` });
      expect(created.text).toContain(`link: ${linkOf(planId)}`);
    }

    for (const tool of ['SearchTimPlans', 'ListReadyTimPlans'] as const) {
      const { text } = await agent.request(tool, {});
      expect(text).toContain(`link: ${linkOf(1)}`);
      expect(text).toContain(`link: ${linkOf(2)}`);
    }
    expect((await agent.request('GetTimPlan', { plan: 1 })).text).toContain(`Link: ${linkOf(1)}`);
    const updated = await agent.request('UpdateTimPlan', {
      plan: 2,
      revision: getPlanByPlanId(db, app.id, 2)!.revision,
      priority: 'high',
    });
    expect(updated.text).toContain(`link: ${linkOf(2)}`);
  });

  test('creates and edits a plan, and refuses an edit of an old revision', async () => {
    const parent = addPlan(app, 1);
    const dependency = addPlan(app, 2);
    const { agent } = await working('project');

    const created = await agent.request('CreateTimPlan', {
      title: 'New work',
      details: 'First',
      parent: 1,
      dependencies: [dependency],
    });
    expect(created.ok).toBe(true);
    const plan = getPlanByPlanId(db, app.id, 3)!;
    expect(plan).toMatchObject({ title: 'New work', details: 'First', parent_uuid: parent });
    expect(getPlanDependenciesByUuid(db, plan.uuid)).toHaveLength(1);

    const revision = plan.revision;
    const edited = await agent.request('UpdateTimPlan', {
      plan: 3,
      revision,
      details: 'Second',
      priority: 'high',
      parent: null,
      dependencies: [],
    });
    expect(edited.ok).toBe(true);
    expect(getPlanByUuid(db, plan.uuid)).toMatchObject({
      details: 'Second',
      priority: 'high',
      parent_uuid: null,
    });
    expect(getPlanDependenciesByUuid(db, plan.uuid)).toEqual([]);

    const stale = await agent.request('UpdateTimPlan', { plan: 3, revision, title: 'Old' });
    expect(stale).toMatchObject({ ok: false, text: expect.stringContaining('The plan changed') });
    expect(getPlanByUuid(db, plan.uuid)?.title).toBe('New work');
  });

  test('refuses a foreign plan, parent, or dependency without a change', async () => {
    const mine = addPlan(app, 1);
    const theirs = addPlan(other, 5, { title: 'Theirs' });
    const before = getPlanByUuid(db, theirs);
    const revision = revisionOf(mine);

    for (const role of ['project', 'overseer'] as const) {
      const { agent } = await working(role);
      const project = String(app.id);
      for (const [tool, args] of [
        ['CreateTimPlan', { project, title: 'x', parent: theirs }],
        ['CreateTimPlan', { project, title: 'x', dependencies: [theirs] }],
        ['UpdateTimPlan', { project, plan: 1, revision, parent: theirs }],
        ['UpdateTimPlan', { project, plan: 1, revision, dependencies: [5] }],
      ] as const) {
        expect((await agent.request(tool, args)).ok).toBe(false);
      }
    }
    const { agent } = await working('project');
    const update = await agent.request('UpdateTimPlan', {
      plan: theirs,
      revision: before!.revision,
      title: 'x',
    });
    expect(update.ok).toBe(false);
    expect((await agent.request('DeleteTimPlan', { plan: theirs })).ok).toBe(false);

    expect(getPlanByUuid(db, theirs)).toEqual(before);
    expect(revisionOf(mine)).toBe(revision);
    expect(getPlanByPlanId(db, app.id, 2)).toBeNull();
  });

  test.each(['reject', 'approve'] as const)(
    'deletes a plan only after the decision of the user (%s)',
    async (decision) => {
      const parent = addPlan(app, 1);
      const plan = addPlan(app, 2, { parentUuid: parent });
      const dependent = addPlan(app, 3, { dependencyUuids: [plan] });
      const { conversation, agent } = await working('project');

      const proposal = await agent.request('DeleteTimPlan', { plan: 2 });
      const [card] = service.listApprovals(conversation.id);
      expect(proposal.text).toContain(`Approval ID: ${card.id}`);
      expect(card.targets[0]).toMatchObject({ projectId: app.id, title: '#2 Plan 2' });
      expect(getPlanByUuid(db, plan)).not.toBeNull();
      const before = [getPlanByUuid(db, plan), getPlanDependenciesByUuid(db, dependent)];
      agent.endTurn('I wait.');

      await service.decideApproval(conversation.id, card.id, decision);
      await waitUntil(() => agent.inputs.length === 1);

      if (decision === 'reject') {
        expect([getPlanByUuid(db, plan), getPlanDependenciesByUuid(db, dependent)]).toEqual(before);
        expect(getPlanByUuid(db, plan)?.parent_uuid).toBe(parent);
      } else {
        expect(agent.inputs[0].content).toContain('was deleted');
        expect(getPlanByUuid(db, plan)).toBeNull();
      }
    }
  );
});
