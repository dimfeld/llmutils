import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { invokeCommand, invokeQuery } from '$lib/test-utils/invoke_command.js';
import { completeCorrectRun, finishCorrectRun, startCorrectRun } from '$tim/db/correct.js';
import { openDatabase } from '$tim/db/database.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { recordWorkspace } from '$tim/db/workspace.js';

let currentDb: Database;

vi.mock('$lib/server/init.js', () => ({
  getServerContext: async () => ({ config: {}, db: currentDb }),
}));
// These start real processes.
vi.mock('$lib/server/plan_actions.js', () => ({
  spawnCorrectRunProcess: vi.fn(async () => ({ success: true })),
  spawnProjectChatProcess: vi.fn(async () => ({ success: true })),
}));

import { spawnCorrectRunProcess, spawnProjectChatProcess } from '$lib/server/plan_actions.js';
import {
  getCorrectOverview,
  getCorrectReport,
  runCorrect,
  startCorrectReview,
} from './correct.remote.js';
import { updateProjectSetting } from './project_settings.remote.js';

describe('correct remote functions', () => {
  let projectId: number;

  beforeEach(() => {
    vi.clearAllMocks();
    currentDb = openDatabase(':memory:');
    projectId = getOrCreateProject(currentDb, 'github.com__owner__repo', { origin: 'created' }).id;
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/work/repo',
      workspaceType: 'primary',
    });
  });

  afterEach(() => {
    currentDb.close(false);
  });

  function addReport(): number {
    const runId = startCorrectRun(currentDb, { projectId, reason: 'manual', since: new Date() })!;
    completeCorrectRun(currentDb, runId, {
      summary: '2 classes',
      report: '# The report',
      reportData: { authors: [], classes: [] },
      classes: [],
    });
    return runId;
  }

  test('the overview has the latest run and the latest report', async () => {
    expect(await invokeQuery(getCorrectOverview, { projectId })).toEqual({
      refreshIntervalDays: null,
      settingRevision: 0,
      latestRun: null,
      reportRun: null,
    });

    const reportRunId = addReport();
    const failedRunId = startCorrectRun(currentDb, {
      projectId,
      reason: 'interval',
      since: new Date(),
    })!;
    finishCorrectRun(currentDb, failedRunId, 'failed', { error: 'No model' });
    await invokeCommand(updateProjectSetting, {
      projectId,
      setting: 'correct',
      value: { refreshIntervalDays: 7 },
      baseRevision: 0,
    });
    expect(await invokeQuery(getCorrectOverview, { projectId })).toMatchObject({
      refreshIntervalDays: 7,
      settingRevision: 1,
      latestRun: { id: failedRunId, status: 'failed', error: 'No model' },
      reportRun: { id: reportRunId, status: 'completed', summary: '2 classes' },
    });
  });

  test('refuses an interval that is not a whole number', async () => {
    await expect(
      invokeCommand(updateProjectSetting, {
        projectId,
        setting: 'correct',
        value: { refreshIntervalDays: 0.5 },
        baseRevision: 0,
      })
    ).rejects.toMatchObject({ status: 400 });
  });

  test('gives a report only for its own project', async () => {
    const runId = addReport();
    expect(await invokeQuery(getCorrectReport, { projectId, runId })).toBe('# The report');
    const other = getOrCreateProject(currentDb, 'github.com__owner__other', {
      origin: 'created',
    }).id;
    await expect(invokeQuery(getCorrectReport, { projectId: other, runId })).rejects.toMatchObject({
      status: 404,
    });
  });

  test('runCorrect starts a run of 30 days, and reports an active one', async () => {
    expect(await invokeCommand(runCorrect, { projectId })).toEqual({ status: 'started', runId: 1 });
    expect(spawnCorrectRunProcess).toHaveBeenCalledExactlyOnceWith(1, '/work/repo');
    const run = currentDb
      .prepare(
        'SELECT reason, julianday(started_at) - julianday(since) AS days FROM correct_run WHERE id = 1'
      )
      .get() as { reason: string; days: number };
    expect(run.reason).toBe('manual');
    expect(run.days).toBeCloseTo(30, 2);
    expect(await invokeCommand(runCorrect, { projectId })).toEqual({ status: 'already_running' });
  });

  test('gives the error of a run that cannot start', async () => {
    vi.mocked(spawnCorrectRunProcess).mockResolvedValueOnce({ success: false, error: 'no tim' });
    await expect(invokeCommand(runCorrect, { projectId })).rejects.toMatchObject({
      status: 500,
      body: { message: 'no tim' },
    });
  });

  test('startCorrectReview says when there is nothing to review', async () => {
    addReport();
    expect(await invokeCommand(startCorrectReview, { projectId, executor: 'claude-code' })).toEqual(
      {
        status: 'nothing_to_review',
        message: expect.stringContaining('waits for a decision'),
      }
    );
    expect(spawnProjectChatProcess).not.toHaveBeenCalled();
  });

  test('refuses a project that does not exist', async () => {
    const target = { projectId: 999 };
    for (const call of [
      invokeQuery(getCorrectOverview, target),
      invokeQuery(getCorrectReport, { ...target, runId: 1 }),
      invokeCommand(runCorrect, target),
      invokeCommand(startCorrectReview, { ...target, executor: 'claude-code' as const }),
    ]) {
      await expect(call).rejects.toMatchObject({ status: 404 });
    }
  });
});
