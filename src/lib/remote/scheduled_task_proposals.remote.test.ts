import type { Database } from 'bun:sqlite';
import { recordLaunch, type ActionMock } from '#lib/test-utils/launch_spec_mock.js';
import type { ExecuteLaunchOptions } from '$tim/launch/launch_request.js';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { FakeBoardflow } from '$common/boardflow/test_helpers.js';
import {
  SERVER_ONLY_MESSAGE,
  setRunnerHostPolicy,
  TEST_RUNNER_HOST_ID,
} from '#lib/server/host_policy.test-helpers.js';
import { resetLaunchLockState } from '#lib/server/launch_lock.js';
import {
  setRemoteLaunchClient,
  setRunnerHub,
  setSessionManager,
} from '#lib/server/session_context.js';
import { SessionManager } from '#lib/server/session_manager.js';
import { invokeCommand, invokeQuery } from '#lib/test-utils/invoke_command.js';
import { RunnerTestServer } from '#lib/test-utils/runner_connection.js';
import { clearConfigCache } from '$tim/configLoader.js';
import { openDatabase } from '$tim/db/database.js';
import { countUnreadInboxItems, listRecentInboxItems } from '$tim/db/inbox_item.js';
import { getPlansByProject } from '$tim/db/plan.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { setProjectHostLocation } from '$tim/db/project_host_location.js';
import {
  completeScheduledTaskRun,
  getResultCommandState,
  getScheduledTaskProposal,
  getScheduledTaskRun,
  listScheduledTaskRunProposals,
  startScheduledTaskRun,
  type ScheduledTaskProposalRow,
} from '$tim/db/scheduled_task.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import type { Proposal } from '$tim/scheduled_tasks/proposals.js';
import { addScheduledTask } from '$tim/scheduled_tasks/service.js';

let currentDb: Database;

vi.mock('#lib/server/init.js', () => ({
  getServerContext: async () => ({ config: {}, db: currentDb }),
}));
// These start real processes.
vi.mock('$tim/launch/launch_request.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$tim/launch/launch_request.js')>()),
  executeLaunch: async (spec: unknown, _db: unknown, options: ExecuteLaunchOptions) => {
    const actions = await import('#lib/server/plan_actions.js');
    return recordLaunch(spec, options, {
      spawnGenerateProcess: (...args) => (actions.spawnGenerateProcess as ActionMock)(...args),
      spawnAgentProcess: (...args) => (actions.spawnAgentProcess as ActionMock)(...args),
    });
  },
}));
vi.mock('#lib/server/plan_actions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('#lib/server/plan_actions.js')>()),
  spawnProjectChatProcess: vi.fn(),
  spawnGenerateProcess: vi.fn(),
  spawnAgentProcess: vi.fn(),
}));

import {
  spawnAgentProcess,
  spawnGenerateProcess,
  spawnProjectChatProcess,
} from '#lib/server/plan_actions.js';
import * as planMetadata from '#lib/server/plan_metadata.js';
import {
  applyScheduledTaskProposal,
  dismissScheduledTaskProposal,
  editScheduledTaskProposal,
  getBoardflowLists,
  getScheduledTaskProposals,
  getScheduledTaskRunDetail,
  runScheduledTaskResultCommand,
} from './scheduled_tasks.remote.js';

const CHAT: Proposal = { type: 'chat', payload: { title: 'Fix it', prompt: 'Fix the test.' } };
const PLAN: Proposal = {
  type: 'plan',
  payload: { title: 'Old title', goal: 'The goal', details: 'The details', priority: 'high' },
};
const ISSUE: Proposal = {
  type: 'boardflow_issue',
  payload: {
    title: 'The export stops',
    body: 'After 100 rows',
    priority: 'high',
    category: 'bug',
    projectId: 'p_one',
    assigneeId: 'u_one',
  },
};
const UPDATE: Proposal = {
  type: 'boardflow_project_update',
  payload: { projectId: 'p_one', body: 'Half done', progress: 50 },
};
const CHAT_OPTIONS = { executor: 'codex-cli', model: 'gpt-5' };

describe('scheduled task proposal remote functions', () => {
  let projectId: number;
  let otherProjectId: number;
  let tempDir: string;
  let inboxUpdates: number[][];

  beforeEach(async () => {
    vi.clearAllMocks();
    clearConfigCache();
    vi.mocked(spawnProjectChatProcess).mockResolvedValue({ success: true });
    vi.mocked(spawnGenerateProcess).mockResolvedValue({ success: true, planId: 1 });
    vi.mocked(spawnAgentProcess).mockResolvedValue({ success: true, planId: 1 });
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-proposals-test-'));
    currentDb = openDatabase(':memory:');
    projectId = getOrCreateProject(currentDb, 'github.com__owner__repo', {
      origin: 'created',
      lastGitRoot: tempDir,
    }).id;
    otherProjectId = getOrCreateProject(currentDb, 'github.com__owner__other', {
      origin: 'created',
    }).id;
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: tempDir,
      workspaceType: 'primary',
    });
    const sessionManager = new SessionManager(currentDb);
    inboxUpdates = [];
    sessionManager.subscribe('inbox:updated', ({ projectIds }) => inboxUpdates.push(projectIds));
    setSessionManager(sessionManager);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    setSessionManager(null);
    resetLaunchLockState();
    clearConfigCache();
    currentDb.close(false);
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function addProposals(
    proposals: Proposal[],
    project = projectId,
    resultCommand?: string
  ): ScheduledTaskProposalRow[] {
    const { id } = addScheduledTask(currentDb, project, {
      name: 'Find work',
      prompt: 'Look.',
      cron: '@daily',
      timezone: 'UTC',
      proposalTypes: ['chat', 'plan'],
      resultCommand,
      resultCommandMode: 'manual',
    });
    const started = startScheduledTaskRun(currentDb, { scheduledTaskId: id, reason: 'manual' });
    if (started.status !== 'started') throw new Error('A run is active');
    completeScheduledTaskRun(currentDb, started.run.id, {
      summary: 'The summary',
      nothingToReport: false,
      proposals,
      inboxItem: { title: 'Find work', summary: null },
    });
    return listScheduledTaskRunProposals(currentDb, started.run.id);
  }

  function load(proposal: ScheduledTaskProposalRow): ScheduledTaskProposalRow {
    return getScheduledTaskProposal(currentDb, proposal.id)!;
  }

  test('lists the undecided proposals by run, for one project and for all projects', async () => {
    const [first, second] = addProposals([CHAT, PLAN]);
    const [other] = addProposals([CHAT], otherProjectId);
    const groups = await invokeQuery(getScheduledTaskProposals, { projectId: 'all' });
    expect(groups).toMatchObject([
      { runId: other.run_id, projectId: otherProjectId, projectName: 'owner/other' },
      {
        runId: first.run_id,
        projectId,
        projectName: 'owner/repo',
        scheduledTaskName: 'Find work',
        summary: 'The summary',
        proposals: [
          { id: first.id, projectId, ...CHAT, state: 'pending', result: null, error: null },
          { id: second.id, ...PLAN },
        ],
      },
    ]);
    expect(await invokeQuery(getScheduledTaskProposals, { projectId: String(projectId) })).toEqual([
      groups[1],
    ]);
  });

  test('stores an edit, and refuses an edit that is not valid', async () => {
    const [proposal] = addProposals([CHAT]);
    const target = { projectId, proposalId: proposal.id };
    const edited = { title: 'New title', prompt: 'New prompt' };
    await invokeCommand(editScheduledTaskProposal, { ...target, payload: edited });
    expect(load(proposal)).toMatchObject({
      original_payload: CHAT.payload,
      edited_payload: edited,
    });
    expect(inboxUpdates).toEqual([[projectId]]);

    const before = load(proposal);
    const invalid = { ...target, payload: { title: ' ', prompt: 'x' } };
    const refused = {
      status: 400,
      body: { field: 'title', message: 'This field must not be empty' },
    };
    await expect(invokeCommand(editScheduledTaskProposal, invalid)).rejects.toMatchObject(refused);
    await expect(
      invokeCommand(applyScheduledTaskProposal, { ...invalid, options: CHAT_OPTIONS })
    ).rejects.toMatchObject(refused);
    await expect(
      invokeCommand(applyScheduledTaskProposal, {
        ...target,
        payload: edited,
        options: { executor: 'other' },
      })
    ).rejects.toMatchObject({ status: 400, body: { message: /options are not valid/ } });
    expect(load(proposal)).toEqual(before);
    expect(spawnProjectChatProcess).not.toHaveBeenCalled();

    await invokeCommand(editScheduledTaskProposal, { ...target, payload: CHAT.payload });
    expect(load(proposal).edited_payload).toBeNull();
  });

  test('starts a chat with the text of the editor', async () => {
    const [proposal] = addProposals([CHAT]);
    expect(countUnreadInboxItems(currentDb, { projectId })).toBe(1);
    const payload = { title: 'New title', prompt: 'Typed just now' };
    const result = await invokeCommand(applyScheduledTaskProposal, {
      projectId,
      proposalId: proposal.id,
      payload,
      options: CHAT_OPTIONS,
    });
    expect(spawnProjectChatProcess).toHaveBeenCalledTimes(1);
    const [launch] = vi.mocked(spawnProjectChatProcess).mock.calls[0];
    expect(launch).toMatchObject({
      cwd: tempDir,
      executor: 'codex-cli',
      model: 'gpt-5',
      prompt: expect.stringContaining('Typed just now'),
      title: 'New title',
    });
    const { chatId } = launch;
    expect(result).toMatchObject({
      state: 'applied',
      payload,
      result: { label: 'Chat', href: `/projects/${projectId}/sessions/chat/${chatId}` },
      error: null,
    });
    expect(await invokeQuery(getScheduledTaskProposals, { projectId: 'all' })).toEqual([]);
    const run = await invokeQuery(getScheduledTaskRunDetail, {
      projectId,
      runId: proposal.run_id,
    });
    expect(run?.proposals).toEqual([result]);
    // The notification of a run is done after the decision on its last proposal.
    expect(countUnreadInboxItems(currentDb, { projectId })).toBe(0);
    expect(inboxUpdates).toEqual([[projectId]]);
  });

  test.each(['none', 'generate', 'agent'])(
    'a plan proposal with start %s is refused when the policy names a runner host',
    async (start) => {
      setRunnerHostPolicy(currentDb, projectId);
      const [proposal] = addProposals([PLAN]);
      await expect(
        invokeCommand(applyScheduledTaskProposal, {
          projectId,
          proposalId: proposal.id,
          payload: PLAN.payload,
          options: { start },
        })
      ).rejects.toMatchObject({
        body: { message: expect.stringContaining(SERVER_ONLY_MESSAGE) },
      });
      expect(getPlansByProject(currentDb, projectId)).toEqual([]);
      expect(load(proposal)).toMatchObject({ state: 'pending', result: null });
      expect(spawnGenerateProcess).not.toHaveBeenCalled();
      expect(spawnAgentProcess).not.toHaveBeenCalled();
    }
  );

  test('two attempts at the same time start one chat', async () => {
    const [proposal] = addProposals([CHAT]);
    let finish!: () => void;
    vi.mocked(spawnProjectChatProcess).mockReturnValue(
      new Promise((resolve) => (finish = () => resolve({ success: true })))
    );
    const apply = (prompt: string) =>
      invokeCommand(applyScheduledTaskProposal, {
        projectId,
        proposalId: proposal.id,
        payload: { title: 'Fix it', prompt },
        options: CHAT_OPTIONS,
      });
    const first = apply('First');
    await expect.poll(() => vi.mocked(spawnProjectChatProcess).mock.calls.length).toBe(1);

    const busy = { status: 409, body: { message: 'This proposal is being applied now.' } };
    await expect(apply('Second')).rejects.toMatchObject(busy);
    await expect(
      invokeCommand(dismissScheduledTaskProposal, { projectId, proposalId: proposal.id })
    ).rejects.toMatchObject(busy);
    expect(await invokeQuery(getScheduledTaskProposals, { projectId: 'all' })).toMatchObject([
      { proposals: [{ state: 'applying', payload: { prompt: 'First' } }] },
    ]);

    finish();
    await first;
    await expect(apply('Third')).rejects.toMatchObject({
      status: 409,
      body: { message: 'This proposal was already applied.' },
    });
    expect(spawnProjectChatProcess).toHaveBeenCalledTimes(1);
    expect(load(proposal)).toMatchObject({
      state: 'applied',
      edited_payload: { title: 'Fix it', prompt: 'First' },
    });
  });

  test('a failed action keeps the edits, and the user can try again', async () => {
    const [proposal] = addProposals([CHAT]);
    vi.mocked(spawnProjectChatProcess).mockResolvedValueOnce({ success: false, error: 'No tim' });
    const payload = { title: 'Fix it', prompt: 'Edited' };
    const attempt = { projectId, proposalId: proposal.id, payload, options: CHAT_OPTIONS };
    await expect(invokeCommand(applyScheduledTaskProposal, attempt)).rejects.toMatchObject({
      status: 500,
      body: { message: 'No tim' },
    });
    expect(load(proposal)).toMatchObject({
      state: 'pending',
      edited_payload: payload,
      error: 'No tim',
    });
    expect(countUnreadInboxItems(currentDb, { projectId })).toBe(1);
    expect(inboxUpdates).toEqual([[projectId]]);

    await invokeCommand(applyScheduledTaskProposal, attempt);
    expect(load(proposal)).toMatchObject({ state: 'applied', error: null });
  });

  test('a chat needs a primary workspace', async () => {
    const [proposal] = addProposals([CHAT], otherProjectId);
    await expect(
      invokeCommand(applyScheduledTaskProposal, {
        projectId: otherProjectId,
        proposalId: proposal.id,
        payload: CHAT.payload,
        options: CHAT_OPTIONS,
      })
    ).rejects.toMatchObject({ body: { message: /is not on the server/ } });
    expect(load(proposal).state).toBe('pending');
  });

  test('a chat starts on the runner host of the project, and never on the server (AS-9)', async () => {
    const server = new RunnerTestServer(currentDb);
    setRunnerHub(server.hub);
    setRemoteLaunchClient(server.client);
    try {
      server.addHost(TEST_RUNNER_HOST_ID, 'Laptop');
      setRunnerHostPolicy(currentDb, projectId);
      setProjectHostLocation(currentDb, {
        projectId,
        hostId: TEST_RUNNER_HOST_ID,
        path: '/laptop/repo',
        state: 'ready',
      });
      const [proposal] = addProposals([CHAT]);
      const attempt = {
        projectId,
        proposalId: proposal.id,
        payload: CHAT.payload,
        options: CHAT_OPTIONS,
      };
      await expect(invokeCommand(applyScheduledTaskProposal, attempt)).rejects.toMatchObject({
        body: { message: 'Host Laptop is offline.' },
      });
      expect(load(proposal).state).toBe('pending');

      const runner = await server.connect(TEST_RUNNER_HOST_ID, (message, { send }) => {
        if (message.type === 'launch_request') {
          send({ type: 'launch_result', requestId: message.requestId, ok: true });
        }
      });
      const result = await invokeCommand(applyScheduledTaskProposal, attempt);
      const request = runner.messages.find((message) => message.type === 'launch_request');
      expect(request?.launch).toMatchObject({
        kind: 'chat',
        target: { path: '/laptop/repo' },
        title: 'Fix it',
        prompt: expect.stringContaining('Fix the test.'),
      });
      expect(result.result?.href).toBe(
        `/projects/${projectId}/sessions/chat/${request?.requestId}`
      );
      expect(spawnProjectChatProcess).not.toHaveBeenCalled();
    } finally {
      setRunnerHub(null);
      setRemoteLaunchClient(null);
      server.stop();
    }
  });

  test.each([
    ['none', false, null],
    ['generate', false, spawnGenerateProcess],
    ['agent', true, spawnAgentProcess],
  ] as const)('creates a plan, and then starts: %s', async (start, simple, spawn) => {
    const [proposal] = addProposals([PLAN]);
    const result = await invokeCommand(applyScheduledTaskProposal, {
      projectId,
      proposalId: proposal.id,
      payload: { ...PLAN.payload, title: 'New title' },
      options: { start },
    });
    const plans = getPlansByProject(currentDb, projectId);
    expect(plans).toMatchObject([
      {
        title: 'New title',
        goal: 'The goal',
        details: 'The details',
        priority: 'high',
        status: 'pending',
      },
    ]);
    expect(Boolean(plans[0].simple)).toBe(simple);
    expect(result).toMatchObject({
      state: 'applied',
      result: {
        label: `Plan ${plans[0].plan_id}`,
        href: `/projects/${projectId}/plans/${plans[0].uuid}`,
      },
      error: null,
    });
    for (const candidate of [spawnGenerateProcess, spawnAgentProcess]) {
      if (candidate === spawn) {
        expect(candidate).toHaveBeenCalledExactlyOnceWith(plans[0].plan_id, tempDir);
      } else {
        expect(candidate).not.toHaveBeenCalled();
      }
    }
  });

  test('a plan whose start fails is applied, and a second attempt makes no plan', async () => {
    const [proposal] = addProposals([PLAN]);
    vi.mocked(spawnAgentProcess).mockResolvedValueOnce({ success: false, error: 'No tim' });
    const attempt = {
      projectId,
      proposalId: proposal.id,
      payload: PLAN.payload,
      options: { start: 'agent' },
    };
    expect(await invokeCommand(applyScheduledTaskProposal, attempt)).toMatchObject({
      state: 'applied',
      result: { href: expect.stringContaining('/plans/') },
      error: 'The plan was created, but agent did not start: No tim',
    });
    await expect(invokeCommand(applyScheduledTaskProposal, attempt)).rejects.toMatchObject({
      status: 409,
    });
    expect(getPlansByProject(currentDb, projectId)).toHaveLength(1);
  });

  test('an error after the plan was stored does not permit a second plan', async () => {
    const [failsBefore, failsAfter] = addProposals([PLAN, PLAN]);
    const original = planMetadata.createPlanFromWeb;
    const create = vi.spyOn(planMetadata, 'createPlanFromWeb');
    const apply = (proposal: ScheduledTaskProposalRow) =>
      invokeCommand(applyScheduledTaskProposal, {
        projectId,
        proposalId: proposal.id,
        payload: PLAN.payload,
        options: { start: 'none' },
      });

    create.mockRejectedValueOnce(new Error('The disk is full'));
    await expect(apply(failsBefore)).rejects.toMatchObject({ status: 500 });
    expect(load(failsBefore)).toMatchObject({ state: 'pending', error: 'The disk is full' });

    create.mockImplementationOnce(async (...args) => {
      await original(...args);
      throw new Error('Could not write the plan file');
    });
    expect(await apply(failsAfter)).toMatchObject({
      state: 'applied',
      error: 'Could not write the plan file',
    });
    expect(getPlansByProject(currentDb, projectId)).toHaveLength(1);
  });

  test('a dismissed proposal does nothing, and the other one stays pending', async () => {
    const [dismissed, other] = addProposals([CHAT, PLAN]);
    const target = { projectId, proposalId: dismissed.id };
    await invokeCommand(dismissScheduledTaskProposal, target);
    expect(await invokeQuery(getScheduledTaskProposals, { projectId: 'all' })).toMatchObject([
      { proposals: [{ id: other.id, state: 'pending' }] },
    ]);
    expect(countUnreadInboxItems(currentDb, { projectId })).toBe(1);

    const refused = { status: 409, body: { message: 'This proposal was already dismissed.' } };
    await expect(invokeCommand(dismissScheduledTaskProposal, target)).rejects.toMatchObject(
      refused
    );
    await expect(
      invokeCommand(editScheduledTaskProposal, { ...target, payload: CHAT.payload })
    ).rejects.toMatchObject(refused);
    expect(spawnProjectChatProcess).not.toHaveBeenCalled();
  });

  describe('Boardflow', () => {
    let boardflow: FakeBoardflow;

    beforeEach(() => {
      boardflow = new FakeBoardflow();
      process.env.BOARD_URL = boardflow.url;
    });

    afterEach(async () => {
      delete process.env.BOARD_URL;
      await boardflow.stop();
    });

    const apply = (proposal: ScheduledTaskProposalRow, payload: Proposal['payload']) =>
      invokeCommand(applyScheduledTaskProposal, {
        projectId,
        proposalId: proposal.id,
        payload,
        options: {},
      });

    test('creates one issue in triage with the choices of the user, and links to it', async () => {
      const [proposal] = addProposals([ISSUE]);
      const payload = { ...ISSUE.payload, projectId: 'p_two', assigneeId: 'u_two' };
      boardflow.loseNextResponse = true;
      await expect(apply(proposal, payload)).rejects.toMatchObject({
        status: 500,
        body: { message: expect.stringContaining('The response was lost') },
      });
      expect(load(proposal)).toMatchObject({ state: 'pending', edited_payload: payload });

      expect(await apply(proposal, payload)).toMatchObject({
        state: 'applied',
        result: { label: 'BF-1', href: `${boardflow.url}/issues/BF-1` },
      });
      expect(boardflow.created).toEqual([
        {
          path: '/issues',
          body: {
            title: 'The export stops',
            body: 'After 100 rows',
            status: 'triage',
            priority: 'high',
            category: 'bug',
            project_id: 'p_two',
            assignee_person_id: 'u_two',
          },
          idempotencyKey: expect.any(String),
        },
      ]);
    });

    test('a changed text after a lost response makes no second issue', async () => {
      const [proposal, other] = addProposals([ISSUE, ISSUE]);
      boardflow.loseNextResponse = true;
      await expect(apply(proposal, ISSUE.payload)).rejects.toMatchObject({ status: 500 });
      await expect(
        apply(proposal, { ...ISSUE.payload, title: 'New title' } as Proposal['payload'])
      ).rejects.toMatchObject({
        body: { message: expect.stringContaining('Boardflow already received this proposal') },
      });
      expect(load(proposal).state).toBe('pending');
      expect(boardflow.created).toHaveLength(1);
      // A different proposal has a different key.
      expect((await apply(other, ISSUE.payload)).result?.label).toBe('BF-2');
    });

    test('a refused issue can be corrected and applied', async () => {
      const [proposal] = addProposals([ISSUE]);
      const refused = { ...ISSUE.payload, projectId: 'p_gone' };
      const notFound = { body: { message: expect.stringContaining('Project not found') } };
      await expect(apply(proposal, refused)).rejects.toMatchObject(notFound);
      // Also when an attempt without an answer was before the refusal.
      boardflow.isDown = true;
      await expect(apply(proposal, refused)).rejects.toMatchObject({ status: 500 });
      boardflow.isDown = false;
      await expect(apply(proposal, refused)).rejects.toMatchObject(notFound);
      expect(await apply(proposal, ISSUE.payload)).toMatchObject({
        state: 'applied',
        result: { label: 'BF-1' },
      });
      expect(boardflow.created).toHaveLength(1);
    });

    test('a refused change after a lost response does not permit a second issue', async () => {
      const [proposal] = addProposals([ISSUE]);
      boardflow.loseNextResponse = true;
      await expect(apply(proposal, ISSUE.payload)).rejects.toMatchObject({ status: 500 });
      boardflow.refuseNext = 400;
      await expect(
        apply(proposal, { ...ISSUE.payload, title: 'New title' } as Proposal['payload'])
      ).rejects.toMatchObject({ body: { message: expect.stringContaining('Not valid') } });
      expect((await apply(proposal, ISSUE.payload)).result?.label).toBe('BF-1');
      expect(boardflow.created).toHaveLength(1);
    });

    test.each([401, 403])(
      'a %i after a lost response does not permit a second issue',
      async (status) => {
        const [proposal] = addProposals([ISSUE]);
        boardflow.loseNextResponse = true;
        await expect(apply(proposal, ISSUE.payload)).rejects.toMatchObject({ status: 500 });
        boardflow.refuseNext = status;
        await expect(apply(proposal, ISSUE.payload)).rejects.toMatchObject({ status: 500 });
        expect(boardflow.refuseNext).toBeNull();
        expect((await apply(proposal, ISSUE.payload)).result?.label).toBe('BF-1');
        expect(boardflow.created).toHaveLength(1);
      }
    );

    test('links to the project when the answer of an update has no link', async () => {
      const [proposal] = addProposals([UPDATE]);
      boardflow.omitUpdateUrl = true;
      expect((await apply(proposal, UPDATE.payload)).result).toEqual({
        label: 'Project update',
        href: `${boardflow.url}/projects/p_one`,
      });
    });

    test('posts a project update with the changed text', async () => {
      const [proposal] = addProposals([UPDATE]);
      const payload = { projectId: 'p_two', body: 'New text' };
      expect(await apply(proposal, payload)).toMatchObject({
        state: 'applied',
        result: { label: 'Project update', href: expect.stringContaining('/projects/p_two') },
      });
      expect(boardflow.created).toMatchObject([
        { path: '/projects/p_two/updates', body: { body: 'New text' } },
      ]);
    });

    test('shows why an update cannot be posted, and keeps the proposal', async () => {
      const [proposal] = addProposals([UPDATE]);
      await expect(apply(proposal, { body: 'x' })).rejects.toMatchObject({
        body: { message: 'Select the project of this update.' },
      });
      await expect(apply(proposal, { projectId: 'p_bad', body: 'x' })).rejects.toMatchObject({
        body: { message: expect.stringContaining('Project not found') },
      });
      delete process.env.BOARD_URL;
      await expect(apply(proposal, UPDATE.payload)).rejects.toMatchObject({
        body: { message: expect.stringContaining('Boardflow has no credentials') },
      });
      expect(load(proposal).state).toBe('pending');
      expect(boardflow.created).toEqual([]);
    });

    test('loads the lists for the editors', async () => {
      const getLists = () => invokeQuery(getBoardflowLists, { projectId });
      expect(await getLists()).toEqual({
        status: 'ok',
        projects: [
          { id: 'p_one', name: 'Project One', status: 'active' },
          { id: 'p_two', name: 'Project Two', status: 'planned' },
        ],
        people: [
          { id: 'u_one', name: 'Person One' },
          { id: 'u_two', name: 'Person Two' },
        ],
      });
      boardflow.isDown = true;
      await expect(getLists()).rejects.toMatchObject({
        status: 502,
        body: { message: expect.stringContaining('Boardflow is down') },
      });
      delete process.env.BOARD_URL;
      expect(await getLists()).toEqual({ status: 'no_credentials' });
    });
  });

  describe('result command', () => {
    const start = (runId: number, project = projectId) =>
      invokeCommand(runScheduledTaskResultCommand, { projectId: project, runId });
    const getDetail = (runId: number) =>
      invokeQuery(getScheduledTaskRunDetail, { projectId, runId });
    const getState = (runId: number): string | null =>
      getResultCommandState(getScheduledTaskRun(currentDb, runId)!);

    test('starts when the user wants it, and only one time at once', async () => {
      const [{ run_id: runId }] = addProposals(
        [CHAT],
        projectId,
        'cat > input.json; while [ ! -e go ]; do sleep 0.05; done; echo done'
      );
      expect((await getDetail(runId))?.resultCommand).toMatchObject({
        mode: 'manual',
        state: 'not_started',
      });
      await start(runId);
      expect(await invokeQuery(getScheduledTaskProposals, { projectId: 'all' })).toMatchObject([
        { resultCommand: { state: 'running' } },
      ]);
      await expect(start(runId)).rejects.toMatchObject({ status: 409 });
      const updates = inboxUpdates.length;

      await fs.writeFile(path.join(tempDir, 'go'), '');
      await expect.poll(() => getState(runId)).toBe('succeeded');
      expect((await getDetail(runId))?.resultCommand).toMatchObject({
        exitCode: 0,
        output: 'done\n',
        error: null,
      });
      const input = JSON.parse(await fs.readFile(path.join(tempDir, 'input.json'), 'utf8'));
      expect(input).toMatchObject({ proposals: [{ type: 'chat', ...CHAT.payload }] });
      // The page learns about the end from the event.
      await expect.poll(() => inboxUpdates.length).toBe(updates + 1);
    });

    test('a failure stays unread after the last decision, until a repeat succeeds', async () => {
      const [proposal] = addProposals([CHAT], projectId, '[ -e fixed ]');
      const runId = proposal.run_id;
      await start(runId);
      await expect.poll(() => getState(runId)).toBe('failed');
      await invokeCommand(dismissScheduledTaskProposal, { projectId, proposalId: proposal.id });
      expect(listRecentInboxItems(currentDb, { projectId })).toMatchObject([
        { pr_title: 'Find work: the result command failed', read_at: null },
      ]);

      await fs.writeFile(path.join(tempDir, 'fixed'), '');
      await start(runId);
      await expect.poll(() => getState(runId)).toBe('succeeded');
      await expect.poll(() => countUnreadInboxItems(currentDb, { projectId })).toBe(0);
    });

    test('refuses a run without a command, and a run of a different project', async () => {
      const [{ run_id: runId }] = addProposals([CHAT]);
      expect((await getDetail(runId))?.resultCommand).toBeNull();
      await expect(start(runId)).rejects.toMatchObject({ status: 409 });
      await expect(start(runId, otherProjectId)).rejects.toMatchObject({ status: 404 });
    });
  });

  test('refuses a proposal of a different project', async () => {
    const [proposal] = addProposals([CHAT], otherProjectId);
    const target = { projectId, proposalId: proposal.id };
    const { payload } = CHAT;
    for (const attempt of [
      () => invokeCommand(editScheduledTaskProposal, { ...target, payload }),
      () =>
        invokeCommand(applyScheduledTaskProposal, { ...target, payload, options: CHAT_OPTIONS }),
      () => invokeCommand(dismissScheduledTaskProposal, target),
    ]) {
      await expect(attempt()).rejects.toMatchObject({
        status: 404,
        body: { message: 'Proposal not found' },
      });
    }
    expect(load(proposal)).toEqual(proposal);
  });
});
