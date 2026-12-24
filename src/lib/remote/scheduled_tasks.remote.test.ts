import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { setRunnerHostPolicy, TEST_RUNNER_HOST_ID } from '#lib/server/host_policy.test-helpers.js';
import { invokeCommand, invokeQuery } from '#lib/test-utils/invoke_command.js';
import { openDatabase } from '$tim/db/database.js';
import { getOrCreateProject } from '$tim/db/project.js';
import {
  completeScheduledTaskRun,
  failScheduledTaskRun,
  getScheduledTaskRun,
  listScheduledTasks,
  startScheduledTaskRun,
  type ScheduledTaskRow,
} from '$tim/db/scheduled_task.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import { addScheduledTask } from '$tim/scheduled_tasks/service.js';
import { startTitleServer, titleResponse, type TitleServer } from '$tim/test_title_server.js';

let currentDb: Database;

vi.mock('#lib/server/init.js', () => ({
  getServerContext: async () => ({
    config: { modelApiKeys: { 'openai/gpt-6-luna': 'TEST_TITLE_KEY' } },
    db: currentDb,
  }),
}));
// This starts a real process.
vi.mock('#lib/server/plan_actions.js', () => ({
  spawnScheduledTaskRunProcess: vi.fn(async () => ({ success: true })),
}));

import { spawnScheduledTaskRunProcess } from '#lib/server/plan_actions.js';
import {
  createScheduledTask,
  deleteScheduledTask,
  getScheduledTaskRunDetail,
  getScheduledTaskRuns,
  getScheduledTasks,
  previewSchedule,
  runScheduledTask,
  runScheduledTaskResultCommand,
  toggleScheduledTask,
  updateScheduledTask,
  type ScheduledTaskFormSettings,
} from './scheduled_tasks.remote.js';

const SETTINGS: ScheduledTaskFormSettings = {
  name: 'Find flaky tests',
  prompt: 'Look at the last CI runs.',
  cron: '0 9 * * 1-5',
  timezone: 'America/New_York',
  outputSchema: { type: 'object' },
  proposalTypes: ['chat'],
  notifyWhenEmpty: true,
  resultCommand: 'cat',
  resultCommandMode: 'manual',
  executor: 'codex-cli',
  model: null,
};

describe('scheduled task remote functions', () => {
  let projectId: number;
  let otherProjectId: number;

  beforeEach(() => {
    vi.clearAllMocks();
    currentDb = openDatabase(':memory:');
    projectId = getOrCreateProject(currentDb, 'github.com__owner__repo', { origin: 'created' }).id;
    otherProjectId = getOrCreateProject(currentDb, 'github.com__owner__other', {
      origin: 'created',
    }).id;
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/work/repo',
      workspaceType: 'primary',
    });
  });

  afterEach(() => {
    delete process.env.BOARD_URL;
    currentDb.close(false);
  });

  function add(name = 'Find flaky tests', project = projectId): ScheduledTaskRow {
    return addScheduledTask(currentDb, project, { ...SETTINGS, name });
  }

  function startRun(scheduledTaskId: number): number {
    const result = startScheduledTaskRun(currentDb, { scheduledTaskId, reason: 'schedule' });
    if (result.status !== 'started') throw new Error('A run is active');
    return result.run.id;
  }

  function completeRun(runId: number): void {
    completeScheduledTaskRun(currentDb, runId, {
      summary: 'Two flaky tests',
      nothingToReport: false,
      proposals: [{ type: 'chat', payload: { title: 'Fix it', prompt: 'Fix the test.' } }],
      data: { count: 2 },
    });
  }

  test('offers the Boardflow types only with credentials', async () => {
    const settings = { ...SETTINGS, proposalTypes: ['boardflow_issue'] };
    const create = () => invokeCommand(createScheduledTask, { projectId, settings });
    await expect(create()).rejects.toMatchObject({
      status: 400,
      body: { field: 'proposalTypes', message: expect.stringContaining('no credentials') },
    });
    process.env.BOARD_URL = 'http://localhost:1';
    await create();
    expect((await invokeQuery(getScheduledTasks, { projectId })).hasBoardflow).toBe(true);

    delete process.env.BOARD_URL;
    const { scheduledTasks } = await invokeQuery(getScheduledTasks, { projectId });
    await invokeCommand(updateScheduledTask, {
      projectId,
      scheduledTaskId: scheduledTasks[0].id,
      settings: { ...settings, name: 'New name' },
    });
    expect(listScheduledTasks(currentDb, projectId)).toMatchObject([
      { name: 'New name', proposal_types: ['boardflow_issue'] },
    ]);
  });

  test('creates, changes, and turns off a scheduled task', async () => {
    expect(await invokeQuery(getScheduledTasks, { projectId })).toEqual({
      hasPrimaryWorkspace: true,
      runnerHost: null,
      policyProblem: null,
      hasBoardflow: false,
      activeRun: null,
      scheduledTasks: [],
    });

    await invokeCommand(createScheduledTask, { projectId, settings: SETTINGS });
    const created = (await invokeQuery(getScheduledTasks, { projectId })).scheduledTasks[0];
    expect(created).toEqual({
      ...SETTINGS,
      id: expect.any(Number),
      enabled: true,
      nextRunAt: expect.any(String),
      lastRun: null,
      pendingProposalCount: 0,
    });
    const target = { projectId, scheduledTaskId: created.id };

    await invokeCommand(toggleScheduledTask, { ...target, enabled: false });
    await invokeCommand(updateScheduledTask, {
      ...target,
      settings: { ...SETTINGS, name: 'New name', outputSchema: null, resultCommand: '' },
    });
    expect((await invokeQuery(getScheduledTasks, { projectId })).scheduledTasks).toEqual([
      {
        ...created,
        name: 'New name',
        outputSchema: null,
        resultCommand: null,
        enabled: false,
        nextRunAt: null,
      },
    ]);
  });

  test.each([
    ['an invalid schedule', { cron: '0 25 * * *' }, 'cron', /Invalid cron expression/],
    ['a schedule that never occurs', { cron: '0 0 30 2 *' }, 'cron', /never occurs/],
    ['an unknown time zone', { timezone: 'Mars/Base' }, 'timezone', /Unknown time zone/],
    ['an invalid JSON Schema', { outputSchema: { type: 'objekt' } }, 'outputSchema', /./],
    ['an unknown executor', { executor: 'other' }, 'executor', /Unknown executor/],
  ])('refuses %s with its field', async (_label, change, field, message) => {
    const settings = { ...SETTINGS, ...change };
    const refused = { status: 400, body: { field, message: expect.stringMatching(message) } };
    await expect(invokeCommand(createScheduledTask, { projectId, settings })).rejects.toMatchObject(
      refused
    );
    expect(listScheduledTasks(currentDb, projectId)).toEqual([]);

    const before = add();
    await expect(
      invokeCommand(updateScheduledTask, { projectId, scheduledTaskId: before.id, settings })
    ).rejects.toMatchObject(refused);
    expect(listScheduledTasks(currentDb, projectId)).toEqual([before]);
  });

  test('refuses an empty name when editing', async () => {
    const before = add();
    await expect(
      invokeCommand(updateScheduledTask, {
        projectId,
        scheduledTaskId: before.id,
        settings: { ...SETTINGS, name: ' ' },
      })
    ).rejects.toMatchObject({ status: 400, body: { field: 'name' } });
  });

  test('generates a name when creating a scheduled task with a blank name', async () => {
    const server: TitleServer = startTitleServer(() => titleResponse('Review CI failures'));
    try {
      await invokeCommand(createScheduledTask, { projectId, settings: { ...SETTINGS, name: ' ' } });
      expect(listScheduledTasks(currentDb, projectId)[0].name).toBe('Review CI failures');
      expect(server.requests).toHaveLength(1);
    } finally {
      await server.stop();
    }
  });

  test('previews the next three times, or says why there are none', async () => {
    const preview = await invokeQuery(previewSchedule, {
      cron: '30 14 * * *',
      timezone: ' Asia/Tokyo ',
    });
    if (preview.status !== 'ok') throw new Error(preview.message);
    expect(preview.times.map((time) => time.slice(11))).toEqual(Array(3).fill('05:30:00.000Z'));
    expect(new Set(preview.times).size).toBe(3);

    const invalid = [
      ['', 'UTC', 'cron', /Invalid cron expression/],
      ['0 0 30 2 *', 'UTC', 'cron', /never occurs/],
      ['0 0 * * *', 'Mars/Base', 'timezone', /Unknown time zone/],
    ] as const;
    for (const [cron, timezone, field, message] of invalid) {
      expect(await invokeQuery(previewSchedule, { cron, timezone })).toEqual({
        status: 'invalid',
        field,
        message: expect.stringMatching(message),
      });
    }
  });

  test('starts a run, and refuses a second one in the project', async () => {
    const first = add();
    const second = add('Second');
    const target = { projectId, scheduledTaskId: first.id };
    const { runId } = await invokeCommand(runScheduledTask, target);
    expect(spawnScheduledTaskRunProcess).toHaveBeenCalledExactlyOnceWith(
      { scheduledTaskId: first.id, runId },
      '/work/repo'
    );
    expect(await invokeQuery(getScheduledTasks, { projectId })).toMatchObject({
      activeRun: { id: runId, scheduledTaskId: first.id },
      scheduledTasks: [{ lastRun: { id: runId, status: 'running', reason: 'manual' } }, {}],
    });

    for (const scheduledTaskId of [first.id, second.id]) {
      await expect(
        invokeCommand(runScheduledTask, { projectId, scheduledTaskId })
      ).rejects.toMatchObject({ status: 409, body: { message: /is running/ } });
    }
    await expect(invokeCommand(deleteScheduledTask, target)).rejects.toMatchObject({
      status: 409,
      body: { message: expect.stringContaining('has an active run') },
    });
    expect(listScheduledTasks(currentDb, projectId)).toHaveLength(2);
  });

  test('a run needs a primary workspace and a process that starts', async () => {
    const other = add('Other', otherProjectId);
    expect(await invokeQuery(getScheduledTasks, { projectId: otherProjectId })).toMatchObject({
      hasPrimaryWorkspace: false,
    });
    await expect(
      invokeCommand(runScheduledTask, { projectId: otherProjectId, scheduledTaskId: other.id })
    ).rejects.toMatchObject({ status: 409, body: { message: /no primary workspace/ } });

    vi.mocked(spawnScheduledTaskRunProcess).mockResolvedValueOnce({
      success: false,
      error: 'tim was not found',
    });
    const target = { projectId, scheduledTaskId: add().id };
    await expect(invokeCommand(runScheduledTask, target)).rejects.toMatchObject({
      body: { message: 'tim was not found' },
    });
    expect(await invokeQuery(getScheduledTaskRuns, target)).toMatchObject([
      { status: 'failed', error: 'tim was not found' },
    ]);
  });

  test('Run now does not start on the server when the runner host is offline (AS-4)', async () => {
    setRunnerHostPolicy(currentDb, projectId, 'default');
    const target = { projectId, scheduledTaskId: add().id };
    expect((await invokeQuery(getScheduledTasks, { projectId })).runnerHost).toBe('Laptop');
    await expect(invokeCommand(runScheduledTask, target)).rejects.toMatchObject({
      status: 409,
      body: { message: 'Host Laptop is offline.' },
    });
    expect(await invokeQuery(getScheduledTaskRuns, target)).toEqual([]);
    expect(spawnScheduledTaskRunProcess).not.toHaveBeenCalled();
  });

  test('refuses the result command of a run whose runner host is offline', async () => {
    setRunnerHostPolicy(currentDb, projectId);
    const started = startScheduledTaskRun(currentDb, {
      scheduledTaskId: add().id,
      reason: 'manual',
      hostId: TEST_RUNNER_HOST_ID,
    });
    if (started.status !== 'started') throw new Error('A run is active');
    const target = { projectId, runId: started.run.id };
    completeRun(target.runId);
    const before = getScheduledTaskRun(currentDb, target.runId);
    await expect(invokeCommand(runScheduledTaskResultCommand, target)).rejects.toMatchObject({
      status: 409,
      body: { message: 'Host Laptop is offline.' },
    });
    expect(getScheduledTaskRun(currentDb, target.runId)).toEqual(before);
    expect(await invokeQuery(getScheduledTaskRunDetail, target)).toMatchObject({
      hostName: 'Laptop',
      resultCommand: { state: 'not_started' },
    });
  });

  test('shows the runs, newest first, and the result of one run', async () => {
    const scheduledTaskId = add().id;
    const completed = startRun(scheduledTaskId);
    completeRun(completed);
    const failed = startRun(scheduledTaskId);
    failScheduledTaskRun(currentDb, failed, {
      error: 'No result file',
      inboxItem: { title: 'Failed', summary: null },
    });

    const runs = await invokeQuery(getScheduledTaskRuns, { projectId, scheduledTaskId });
    expect(runs).toMatchObject([
      { id: failed, status: 'failed', reason: 'schedule', error: 'No result file' },
      { id: completed, status: 'completed', error: null },
    ]);
    expect(await invokeQuery(getScheduledTaskRunDetail, { projectId, runId: completed })).toEqual({
      ...runs[1],
      scheduledTaskId,
      scheduledTaskName: 'Find flaky tests',
      hostName: null,
      summary: 'Two flaky tests',
      nothingToReport: false,
      resultCommand: expect.objectContaining({
        command: 'cat',
        state: 'not_started',
      }),
      data: { count: 2 },
      proposals: [expect.objectContaining({ type: 'chat', state: 'pending' })],
    });
    expect(await invokeQuery(getScheduledTasks, { projectId })).toMatchObject({
      scheduledTasks: [{ lastRun: { id: failed }, pendingProposalCount: 1 }],
    });

    await invokeCommand(deleteScheduledTask, { projectId, scheduledTaskId });
    expect(getScheduledTaskRun(currentDb, completed)).toBeNull();
    expect(
      await invokeQuery(getScheduledTaskRunDetail, { projectId, runId: completed })
    ).toBeNull();
  });

  test('a project cannot use the scheduled tasks and the runs of a different project', async () => {
    const other = add('Other', otherProjectId);
    const runId = startRun(other.id);
    const target = { projectId, scheduledTaskId: other.id };
    const notFound = { status: 404, body: { message: 'Scheduled task not found' } };

    expect(await invokeQuery(getScheduledTaskRunDetail, { projectId, runId })).toBeNull();
    await expect(invokeQuery(getScheduledTaskRuns, target)).rejects.toMatchObject(notFound);
    for (const attempt of [
      () => invokeCommand(updateScheduledTask, { ...target, settings: SETTINGS }),
      () => invokeCommand(toggleScheduledTask, { ...target, enabled: false }),
      () => invokeCommand(runScheduledTask, target),
      () => invokeCommand(deleteScheduledTask, target),
    ]) {
      await expect(attempt()).rejects.toMatchObject(notFound);
    }
    expect(listScheduledTasks(currentDb, otherProjectId)).toEqual([other]);
    await expect(
      invokeCommand(createScheduledTask, { projectId: 999, settings: SETTINGS })
    ).rejects.toMatchObject({ status: 404, body: { message: 'Project not found' } });
  });
});
