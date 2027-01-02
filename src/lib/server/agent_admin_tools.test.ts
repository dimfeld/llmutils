import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import type { TimConfig } from '$tim/configSchema.js';
import { openDatabase } from '$tim/db/database.js';
import {
  createRunnerHost,
  ensureServerHost,
  getHost,
  HOST_TOKEN_PREFIX,
  listHosts,
} from '$tim/db/host.js';
import { insertLaunchedChat } from '$tim/db/launched_chat.js';
import { getPlansByProject, upsertPlanInTransaction } from '$tim/db/plan.js';
import { getOrCreateProject, getProjectById, listProjects } from '$tim/db/project.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import type { SpawnDetachedTimProcessOptions } from '$tim/launch/spawn_process.js';
import { getProjectAgentSettings } from '$tim/project_agent/load.js';

import { waitUntil } from '../test-utils/runner_connection.js';
import { TestSession } from '../test-utils/test_session.js';
import { createAdminApprovalActions } from './agent_admin_tools.js';
import { AgentConversationService, type AgentOwner } from './agent_conversations.js';
import { SessionManager } from './session_manager.js';
import { SessionToolService } from './session_tools.js';

const ADMIN_CALLS: Array<[string, Record<string, unknown>]> = [
  ['ListTimProjects', {}],
  ['CreateTimProject', { source: 'directory', path: '/tmp/never-created', create: true }],
  ['UpdateTimProject', { project: 'app', name: 'renamed', archived: true }],
  ['DeleteTimProject', { project: 'app' }],
  ['ListTimHosts', {}],
  ['AddTimHost', { name: 'sneaky' }],
  ['RevokeTimHost', { host: 'laptop' }],
  ['RemoveTimHost', { host: 'laptop' }],
];

describe('project and host tools of the overseer', () => {
  let tempDir: string;
  let db: Database;
  let manager: SessionManager;
  let service: AgentConversationService;
  let agents: Map<string, TestSession>;
  /** The processes that started for child sessions. */
  let started: number;
  const stoppers: Array<() => void> = [];
  const originalEnv = { ...process.env };

  beforeEach(() => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-admin-tools-test-')));
    process.env.XDG_CACHE_HOME = path.join(tempDir, 'cache');
    process.env.XDG_DATA_HOME = path.join(tempDir, 'data');
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'config');
    db = openDatabase(':memory:');
    agents = new Map();
    started = 0;

    manager = new SessionManager(db, { autoPruneIntervalMs: 0 });
    const config = { nodeId: 'test-node' } as TimConfig;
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
      approvalActions: createAdminApprovalActions(db, config, null, () => {}),
      pollMs: 5,
      recheckMs: 20,
    });
    const tools = new SessionToolService({
      db,
      config,
      hub: null,
      remoteLaunchClient: null,
      manager,
      agentConversations: service,
      spawn: async () => {
        started++;
        return { success: true as const };
      },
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

  function addProject(name: string) {
    const project = getOrCreateProject(db, `github.com__acme__${name}`, { origin: 'created' });
    db.prepare('UPDATE project SET name = ? WHERE id = ?').run(name, project.id);
    const workspacePath = path.join(tempDir, name);
    fs.mkdirSync(workspacePath);
    recordWorkspace(db, {
      projectId: project.id,
      taskId: name,
      workspacePath,
      workspaceType: 'primary',
    });
    return getProjectById(db, project.id)!;
  }

  async function working(owner: AgentOwner = { role: 'overseer' }) {
    const conversation = service.createTask(owner);
    await service.sendMessage(conversation.id, 'Administer tim');
    const agent = agents.get([...agents.keys()].at(-1)!)!;
    return { conversation, agent };
  }

  function snapshot(): unknown[] {
    return [listProjects(db), listHosts(db)];
  }

  test('AS-1: creates a directory project without Git on an empty server, then its plan', async () => {
    const { agent } = await working();
    const directory = path.join(tempDir, 'notes');

    const created = await agent.request('CreateTimProject', {
      source: 'directory',
      path: directory,
      create: true,
      name: 'Notes',
    });

    expect(created).toMatchObject({ ok: true });
    const [project] = listProjects(db);
    expect(created.text).toContain(`Notes (ID: ${project.id}, UUID: ${project.uuid})`);
    expect(fs.existsSync(path.join(directory, '.git'))).toBe(false);
    expect(getProjectAgentSettings(db, project.id).enabled).toBe(true);

    const plan = await agent.request('CreateTimPlan', { project: project.uuid, title: 'First' });
    expect(plan.text).toContain('The plan was created');
    expect(getPlansByProject(db, project.id).map((row) => row.title)).toEqual(['First']);
  });

  test('creates a directory project without an agent', async () => {
    const { agent } = await working();

    const created = await agent.request('CreateTimProject', {
      source: 'directory',
      path: path.join(tempDir, 'quiet'),
      create: true,
      projectAgent: false,
    });

    expect(created).toMatchObject({ ok: true });
    const [project] = listProjects(db);
    expect(getProjectAgentSettings(db, project.id).enabled).toBe(false);
  });

  test('changes metadata and the archive state, and refuses an ambiguous reference', async () => {
    const app = addProject('app');
    const numbered = addProject(String(app.id));
    const { agent } = await working();

    const ambiguous = await agent.request('UpdateTimProject', {
      project: String(app.id),
      archived: true,
    });
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.text).toContain(app.uuid);
    expect(ambiguous.text).toContain(numbered.uuid);
    expect(getProjectById(db, app.id)).toEqual(app);

    const updated = await agent.request('UpdateTimProject', {
      project: app.uuid,
      name: 'Application',
      description: 'The app',
      archived: true,
    });
    expect(updated.ok).toBe(true);
    expect(getProjectById(db, app.id)).toMatchObject({
      name: 'Application',
      description: 'The app',
      archived_at: expect.any(String),
    });

    await agent.request('UpdateTimProject', { project: 'application', archived: false });
    expect(getProjectById(db, app.id)!.archived_at).toBeNull();
  });

  test('registers a host without putting the token in the result', async () => {
    const { agent } = await working();

    const added = await agent.request('AddTimHost', { name: 'Laptop', hostId: 'laptop' });

    expect(added.ok).toBe(true);
    expect(added.text).toContain('Host ID: laptop');
    expect(added.text).not.toContain(HOST_TOKEN_PREFIX);
    expect(getHost(db, 'laptop')).toMatchObject({ kind: 'runner', revoked_at: null });
    expect((await agent.request('ListTimHosts', {})).text).toContain('Laptop (ID: laptop');
  });

  test('AS-2: agents and chats other than the overseer change nothing', async () => {
    const app = addProject('app');
    createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });
    setProjectSetting(db, app.id, 'projectAgent', { enabled: true });
    const { agent: projectAgent } = await working({ role: 'project', projectUuid: app.uuid });
    const chats = (
      [
        { chatId: 'all-chat', sessionAccess: 'all' },
        { chatId: 'manager-chat', sessionAccess: 'children' },
        { chatId: 'child-chat', parentChatId: 'all-chat' },
      ] as const
    ).map((record) => {
      insertLaunchedChat(db, { hostId: null, projectId: app.id, ...record });
      const session = new TestSession(manager, record.chatId, { chatId: record.chatId });
      session.startAgent();
      return session;
    });
    const before = snapshot();

    for (const session of [projectAgent, ...chats]) {
      for (const [tool, args] of ADMIN_CALLS) {
        const result = await session.request(tool, args);
        expect(result, tool).toMatchObject({ ok: false });
        expect(result.text).toContain('not available for this session');
      }
    }
    const elsewhere = await projectAgent.request('StartTimSession', {
      prompt: 'Work there',
      directory: tempDir,
    });
    expect(elsewhere.ok).toBe(false);

    expect(snapshot()).toEqual(before);
    expect(started).toBe(0);
    expect(fs.existsSync('/tmp/never-created')).toBe(false);
  });

  test('refuses to revoke or remove the server host', async () => {
    ensureServerHost(db, { hostId: 'srv', name: 'server', platform: 'linux', version: '1' });
    const { conversation, agent } = await working();

    for (const tool of ['RevokeTimHost', 'RemoveTimHost']) {
      const result = await agent.request(tool, { host: 'srv' });
      expect(result).toMatchObject({ ok: false });
      expect(result.text).toContain('server host');
    }
    expect(service.listApprovals(conversation.id)).toEqual([]);
  });

  async function decide(
    tool: string,
    args: Record<string, unknown>,
    decision: 'approve' | 'reject',
    beforeDecision: () => void = () => {}
  ): Promise<string> {
    const { conversation, agent } = await working();
    const before = snapshot();
    const proposal = await agent.request(tool, args);
    expect(proposal).toMatchObject({ ok: true });
    const [card] = service.listApprovals(conversation.id);
    expect(proposal.text).toContain(`Approval ID: ${card.id}`);
    expect(snapshot()).toEqual(before);
    agent.endTurn('I wait.');
    beforeDecision();

    await service.decideApproval(conversation.id, card.id, decision);
    await waitUntil(() => agent.inputs.length === 1);
    return agent.inputs[0].content;
  }

  test('AS-3: deletes only the approved project', async () => {
    const app = addProject('app');
    const other = addProject('other');

    await decide('DeleteTimProject', { project: 'app' }, 'reject');
    expect(getProjectById(db, app.id)).toEqual(app);

    const outcome = await decide('DeleteTimProject', { project: 'other' }, 'approve');
    expect(outcome).toContain('was deleted');
    expect(getProjectById(db, other.id)).toBeNull();
    expect(getProjectById(db, app.id)).toEqual(app);
    expect(fs.existsSync(path.join(tempDir, 'other'))).toBe(true);
  });

  test('does not delete a project that changed after the card', async () => {
    const app = addProject('app');

    const outcome = await decide('DeleteTimProject', { project: 'app' }, 'approve', () => {
      upsertPlanInTransaction(db, app.id, {
        uuid: crypto.randomUUID(),
        planId: 1,
        title: 'Added later',
      });
    });

    expect(outcome).toContain('not valid any more');
    expect(getProjectById(db, app.id)).not.toBeNull();
  });

  test.each(['RevokeTimHost', 'RemoveTimHost'])(
    'AS-4: %s needs the card, also after a direct request',
    async (tool) => {
      createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });

      await decide(tool, { host: 'laptop' }, 'reject');
      expect(getHost(db, 'laptop')).toMatchObject({ revoked_at: null });

      await decide(tool, { host: 'laptop' }, 'approve');
      if (tool === 'RevokeTimHost') {
        expect(getHost(db, 'laptop')!.revoked_at).not.toBeNull();
      } else {
        expect(getHost(db, 'laptop')).toBeNull();
      }
    }
  );

  test('fails cleanly when the host is gone before the approval', async () => {
    createRunnerHost(db, { name: 'laptop', hostId: 'laptop' });

    const outcome = await decide('RevokeTimHost', { host: 'laptop' }, 'approve', () => {
      db.prepare("DELETE FROM host WHERE host_id = 'laptop'").run();
    });

    expect(outcome).toContain('Host not found');
  });
});
