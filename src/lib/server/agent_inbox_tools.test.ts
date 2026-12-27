import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';

import { BoardflowApi } from '$common/boardflow/api.js';
import { syncBoardflowInboxItems } from '$tim/db/boardflow_inbox.js';
import { makeInboxItem } from '$tim/db/boardflow_inbox_test_fixtures.js';
import { openDatabase } from '$tim/db/database.js';
import {
  getInboxItemsByIds,
  scheduledTaskResultDedupeKey,
  upsertInboxItem,
  type InboxItemKind,
} from '$tim/db/inbox_item.js';
import { getOrCreateProject, type Project } from '$tim/db/project.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import {
  completeScheduledTaskRun,
  createScheduledTask,
  failScheduledTaskRun,
  getScheduledTask,
  listScheduledTaskRunProposals,
  startScheduledTaskRun,
} from '$tim/db/scheduled_task.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import type { SpawnDetachedTimProcessOptions } from '$tim/launch/spawn_process.js';

import { TestSession } from '../test-utils/test_session.js';
import { AgentConversationService, type AgentOwner } from './agent_conversations.js';
import { SessionManager } from './session_manager.js';
import { SessionToolService } from './session_tools.js';

describe('inbox and scheduled task tools of agents', () => {
  let server: ReturnType<typeof Bun.serve>;
  let acknowledged: string[];
  let boardflowFails: boolean;
  let tempDir: string;
  let db: Database;
  let manager: SessionManager;
  let service: AgentConversationService;
  let app: Project;
  let other: Project;
  let agents: Map<string, TestSession>;
  let inboxEvents: number[][];
  const stoppers: Array<() => void> = [];
  const originalEnv = { ...process.env };

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname !== '/api/v1/inbox/acknowledge') {
          return new Response('unexpected request', { status: 404 });
        }
        if (boardflowFails) {
          return Response.json({ error: { code: 'internal', message: 'down' } }, { status: 500 });
        }
        const { ids } = (await req.json()) as { ids: string[] };
        acknowledged.push(...ids);
        return Response.json({ data: { acknowledged: ids.length } });
      },
    });
  });

  afterAll(async () => {
    await server.stop(true);
  });

  beforeEach(() => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-inbox-tools-test-')));
    process.env.XDG_CACHE_HOME = path.join(tempDir, 'cache');
    process.env.XDG_DATA_HOME = path.join(tempDir, 'data');
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'config');
    db = openDatabase(':memory:');
    app = addProject('app');
    other = addProject('other');
    setProjectSetting(db, app.id, 'projectAgent', { enabled: true });
    agents = new Map();
    acknowledged = [];
    boardflowFails = false;

    manager = new SessionManager(db, { autoPruneIntervalMs: 0 });
    inboxEvents = [];
    manager.subscribe('inbox:updated', ({ projectIds }) => inboxEvents.push(projectIds));
    const config = { boardflowInbox: { project: app.repository_id } } as never;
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
      approvalActions: {},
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
      createBoardflowApi: async () =>
        new BoardflowApi({ baseUrl: `http://localhost:${server.port}` }),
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

  async function working(role: AgentOwner['role']): Promise<TestSession> {
    const owner: AgentOwner = role === 'overseer' ? { role } : { role, projectUuid: app.uuid };
    const conversation = service.createTask(owner);
    await service.sendMessage(conversation.id, 'Triage the inbox');
    return agents.get([...agents.keys()].at(-1)!)!;
  }

  function addItem(
    project: Project | null,
    kind: InboxItemKind,
    summary: string,
    prNumber = 1
  ): number {
    return upsertInboxItem(db, {
      projectId: project?.id ?? null,
      kind,
      prUrl: `https://github.com/acme/app/pull/${prNumber}`,
      dedupeKey: `${kind}:${summary}`,
      summary,
    }).id;
  }

  function addRun(project: Project) {
    const task = createScheduledTask(db, project.id, {
      name: `Check ${project.repository_id}`,
      prompt: 'Check',
      cron: '0 9 * * *',
      timezone: 'UTC',
      outputSchema: null,
      proposalTypes: ['chat'],
      notifyWhenEmpty: false,
      resultCommand: null,
      resultCommandMode: 'manual',
      executor: 'claude-code',
      model: null,
      enabled: true,
      nextRunAt: new Date('2027-01-01T09:00:00.000Z'),
    });
    const started = startScheduledTaskRun(db, { scheduledTaskId: task.id, reason: 'manual' });
    if (started.status !== 'started') throw new Error('not started');
    return { taskId: task.id, runId: started.run.id };
  }

  function addBoardflowItems(project: Project, ...ids: string[]): number[] {
    syncBoardflowInboxItems(
      db,
      project.id,
      ids.map((id) => makeInboxItem(id)),
      { complete: false }
    );
    return ids.map(
      (id) =>
        (
          db
            .prepare(
              'SELECT id FROM boardflow_inbox_item WHERE project_id = ? AND board_item_id = ?'
            )
            .get(project.id, id) as { id: number }
        ).id
    );
  }

  const isRead = (id: number) => getInboxItemsByIds(db, [id])[0].read_at !== null;
  const openBoardflowIds = () =>
    (
      db
        .prepare('SELECT id FROM boardflow_inbox_item WHERE acknowledged_at IS NULL ORDER BY id')
        .all() as Array<{ id: number }>
    ).map((row) => row.id);

  test('lists each source in scope, and changes no state', async () => {
    const comment = addItem(app, 'pr_comment', 'Please rename this');
    addItem(app, 'review_thread_reply', 'I disagree');
    addItem(app, 'ci_failure', 'Tests are red');
    addItem(app, 'correct_report', 'Two repeated findings');
    addItem(other, 'pr_comment', 'Foreign comment', 2);
    addItem(null, 'review_requested', 'Projectless review', 3);
    const { runId } = addRun(app);
    failScheduledTaskRun(db, runId, {
      error: 'The result file does not exist',
      inboxItem: { title: 'Check failed', summary: 'It failed' },
    });
    const [question] = addBoardflowItems(app, 'q1');

    const agent = await working('project');
    const list = await agent.request('ListTimInbox', {});

    expect(list.ok).toBe(true);
    for (const text of [
      '[PR comment]',
      '[PR review reply]',
      '[CI failure]',
      '[Correct report]',
      '[Scheduled task result]',
      `Scheduled task run ID: ${runId}`,
      `ID ${question} [Boardflow mention] open`,
    ]) {
      expect(list.text).toContain(text);
    }
    expect(list.text).not.toContain('Foreign comment');
    expect(list.text).not.toContain('Projectless review');
    expect(isRead(comment)).toBe(false);
    expect(openBoardflowIds()).toEqual([question]);
    expect(acknowledged).toEqual([]);

    const foreign = await agent.request('ListTimInbox', { project: String(other.id) });
    expect(foreign.ok).toBe(false);

    const overseer = await working('overseer');
    const all = await overseer.request('ListTimInbox', {});
    expect(all.text).toContain('Foreign comment');
    expect(all.text).toContain('Projectless review');
    const filtered = await overseer.request('ListTimInbox', { project: 'acme/other' });
    expect(filtered.text).toContain('Foreign comment');
    expect(filtered.text).not.toContain('Projectless review');
    expect(filtered.text).not.toContain('Boardflow');
  });

  test('reads a failed run, a run without a result, and proposals', async () => {
    const failed = addRun(app);
    failScheduledTaskRun(db, failed.runId, { error: 'The result file does not exist' });
    const foreign = addRun(other);
    completeScheduledTaskRun(db, foreign.runId, {
      summary: 'Two flaky tests',
      nothingToReport: false,
      proposals: [{ type: 'chat', payload: { title: 'Fix a test', prompt: 'Fix it' } }],
      data: null,
    });
    const agent = await working('project');

    const read = await agent.request('ReadTimScheduledTask', { scheduledTaskId: failed.taskId });
    expect(read.text).toContain(`Run ${failed.runId}: failed`);
    expect(read.text).toContain('The run has no result.');
    expect(read.text).toContain('Error: The result file does not exist');

    for (const args of [{ runId: foreign.runId }, { scheduledTaskId: foreign.taskId }]) {
      const result = await agent.request('ReadTimScheduledTask', args);
      expect(result).toEqual({ ok: false, text: expect.stringContaining('not found') });
    }
    const list = await agent.request('ListTimScheduledTasks', {});
    expect(list.text).toContain(`Scheduled task ID ${failed.taskId}`);
    expect(list.text).not.toContain(`Scheduled task ID ${foreign.taskId}`);

    const running = startScheduledTaskRun(db, { scheduledTaskId: failed.taskId, reason: 'manual' });
    if (running.status !== 'started') throw new Error('not started');
    const pending = await agent.request('ReadTimScheduledTask', { runId: running.run.id });
    expect(pending.text).toContain('The run has no result yet.');

    const overseer = await working('overseer');
    const result = await overseer.request('ReadTimScheduledTask', { runId: foreign.runId });
    expect(result.text).toContain('Two flaky tests');
    expect(result.text).toMatch(/Proposal \d+ \[chat, pending\].*Fix a test/);
  });

  test.each(['project', 'overseer'] as const)('the %s agent marks items read', async (role) => {
    const handled = addItem(app, 'pr_comment', 'Handled');
    const waiting = addItem(app, 'review_thread_reply', 'Needs a decision');
    const agent = await working(role);

    const result = await agent.request('MarkTimInboxRead', { ids: [handled] });

    expect(result.ok).toBe(true);
    expect(isRead(handled)).toBe(true);
    expect(isRead(waiting)).toBe(false);
    expect(inboxEvents).toContainEqual([app.id]);
  });

  test('a batch with a foreign, projectless, or unknown ID marks nothing', async () => {
    const mine = addItem(app, 'pr_comment', 'Mine');
    const foreign = addItem(other, 'pr_comment', 'Foreign', 2);
    const projectless = addItem(null, 'review_requested', 'Projectless', 3);
    const agent = await working('project');

    for (const bad of [foreign, projectless, 9999]) {
      const result = await agent.request('MarkTimInboxRead', { ids: [mine, bad] });
      expect(result).toEqual({
        ok: false,
        text: expect.stringContaining(`nothing was changed: ${bad}.`),
      });
    }
    expect([mine, foreign, projectless].map(isRead)).toEqual([false, false, false]);

    const overseer = await working('overseer');
    expect((await overseer.request('MarkTimInboxRead', { ids: [projectless] })).ok).toBe(true);
    expect(isRead(projectless)).toBe(true);
  });

  test('acknowledgment of a result item changes no proposal or schedule', async () => {
    const { taskId, runId } = addRun(app);
    completeScheduledTaskRun(db, runId, {
      summary: 'Found work',
      nothingToReport: false,
      proposals: [{ type: 'chat', payload: { title: 'Fix', prompt: 'Fix it' } }],
      data: null,
      inboxItem: { title: 'Result', summary: 'Found work' },
    });
    const { id } = db
      .prepare('SELECT id FROM inbox_item WHERE dedupe_key = ?')
      .get(scheduledTaskResultDedupeKey(runId)) as { id: number };
    const before = [getScheduledTask(db, taskId), listScheduledTaskRunProposals(db, runId)];
    const agent = await working('project');

    expect((await agent.request('MarkTimInboxRead', { ids: [id] })).ok).toBe(true);

    expect([getScheduledTask(db, taskId), listScheduledTaskRunProposals(db, runId)]).toEqual(
      before
    );
  });

  test.each(['project', 'overseer'] as const)(
    'the %s agent acknowledges a Boardflow item',
    async (role) => {
      const [handled, waiting] = addBoardflowItems(app, 'q1', 'q2');
      const agent = await working(role);

      const result = await agent.request('AcknowledgeTimBoardflowItems', { ids: [handled] });

      expect(result.ok).toBe(true);
      expect(acknowledged).toEqual(['q1']);
      expect(openBoardflowIds()).toEqual([waiting]);
      expect(inboxEvents).toContainEqual([app.id]);
    }
  );

  test('a failure of Boardflow leaves the item open', async () => {
    const [id] = addBoardflowItems(app, 'q1');
    boardflowFails = true;
    const agent = await working('project');

    const result = await agent.request('AcknowledgeTimBoardflowItems', { ids: [id] });

    expect(result).toEqual({ ok: false, text: expect.stringContaining('the items stay open') });
    expect(openBoardflowIds()).toEqual([id]);
    expect((await agent.request('ListTimInbox', {})).text).toContain(`ID ${id} [Boardflow`);
  });

  test('refuses a Boardflow batch with an unknown ID or outside the scope', async () => {
    const [mine] = addBoardflowItems(app, 'q1');
    const [foreign] = addBoardflowItems(other, 'q9');
    const agent = await working('project');

    for (const bad of [foreign, 9999]) {
      const result = await agent.request('AcknowledgeTimBoardflowItems', { ids: [mine, bad] });
      expect(result).toEqual({
        ok: false,
        text: expect.stringContaining(`nothing was changed: ${bad}.`),
      });
    }

    // The inbox of a different project is not visible to a project agent.
    setProjectSetting(db, other.id, 'projectAgent', { enabled: true });
    const conversation = service.createTask({ role: 'project', projectUuid: other.uuid });
    await service.sendMessage(conversation.id, 'Triage');
    const otherAgent = agents.get([...agents.keys()].at(-1)!)!;
    const hidden = await otherAgent.request('AcknowledgeTimBoardflowItems', { ids: [mine] });
    expect(hidden.ok).toBe(false);
    expect((await otherAgent.request('ListTimInbox', {})).text).not.toContain('Boardflow');

    expect(acknowledged).toEqual([]);
    expect(openBoardflowIds()).toEqual([mine, foreign]);
  });
});
