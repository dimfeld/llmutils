import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Database } from 'bun:sqlite';

import { applyTriageBotOutput } from '$tim/commands/triage_bot.js';
import { openDatabase } from '$tim/db/database.js';
import { nonSyncedUpsertPlan } from '$tim/db/plan.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import {
  deferTriageItem,
  getTriageBotRun,
  getTriageDeferredKeys,
  heartbeatTriageBotRun,
  listTriageCandidates,
  startTriageBotRun,
} from '$tim/db/triage_bot.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import type { TriageItem } from '$tim/triage_bot/sources.js';

import {
  getSkipMessages,
  SERVER_ONLY_MESSAGE,
  setRunnerHostPolicy,
} from './host_policy.test-helpers.js';
import {
  buildIssueDraftContent,
  composeTriageDetails,
  getTriageItemDetail,
  prepareTriageWork,
  startTriageBotRunForProject,
  TriageBotRunner,
} from './triage_bot.js';

describe('triage bot server', () => {
  let db: Database;
  let projectId: number;
  let spawned: Array<{ runId: number; cwd: string }>;

  const spawn = async (runId: number, cwd: string) => {
    spawned.push({ runId, cwd });
    return { success: true as const };
  };

  beforeEach(() => {
    db = openDatabase(':memory:');
    projectId = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' }).id;
    recordWorkspace(db, { projectId, workspacePath: '/work/repo', workspaceType: 'primary' });
    spawned = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('starts a run in the primary workspace and does not start a second one', async () => {
    const first = await startTriageBotRunForProject(db, projectId, 'manual', spawn);
    expect(first.status).toBe('started');
    expect(spawned).toEqual([{ runId: first.runId, cwd: '/work/repo' }]);

    const second = await startTriageBotRunForProject(db, projectId, 'manual', spawn);
    expect(second).toEqual({ status: 'already_running', runId: first.runId });
    expect(spawned).toHaveLength(1);
  });

  test('marks the run as failed when the process cannot start', async () => {
    await expect(
      startTriageBotRunForProject(db, projectId, 'manual', async () => ({
        success: false,
        error: 'no tim binary',
      }))
    ).rejects.toThrow('no tim binary');
    const runs = db.prepare('SELECT status, error FROM triage_bot_run').all();
    expect(runs).toEqual([{ status: 'failed', error: 'no tim binary' }]);
  });

  test('refuses a project that is not on the server', async () => {
    const other = getOrCreateProject(db, 'github.com__owner__other', { origin: 'created' }).id;
    await expect(startTriageBotRunForProject(db, other, 'manual', spawn)).rejects.toThrow(
      'Project owner/other is not on the server.'
    );
  });

  test('refuses a project whose policy names a runner host, and creates no run', async () => {
    setRunnerHostPolicy(db, projectId);
    await expect(startTriageBotRunForProject(db, projectId, 'manual', spawn)).rejects.toThrow(
      SERVER_ONLY_MESSAGE
    );
    expect(spawned).toEqual([]);
    expect(db.prepare('SELECT * FROM triage_bot_run').all()).toEqual([]);
  });

  test('runner skips a project whose policy names a runner host, and logs it once', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    setRunnerHostPolicy(db, projectId, 'default');
    setProjectSetting(db, projectId, 'triageBot', {
      sources: { tim: true, github: false, linear: false },
      refreshIntervalHours: 2,
    });
    const runner = new TriageBotRunner(db, { spawn });
    await runner.startDueRuns();
    await runner.startDueRuns();
    expect(spawned).toEqual([]);
    expect(db.prepare('SELECT * FROM triage_bot_run').all()).toEqual([]);
    expect(getSkipMessages(info)).toEqual([expect.stringContaining(SERVER_ONLY_MESSAGE)]);
    expect(warn).not.toHaveBeenCalled();
  });

  test('runner starts interval runs only when they are due', async () => {
    let now = new Date('2026-05-01T12:00:00.000Z');
    const runner = new TriageBotRunner(db, { spawn, now: () => now });
    setProjectSetting(db, projectId, 'triageBot', {
      sources: { tim: true, github: false, linear: false },
      refreshIntervalHours: 2,
    });
    // A project without an interval is never started automatically.
    const manualOnly = getOrCreateProject(db, 'github.com__owner__manual', {
      origin: 'created',
    }).id;
    recordWorkspace(db, {
      projectId: manualOnly,
      workspacePath: '/work/manual',
      workspaceType: 'primary',
    });
    setProjectSetting(db, manualOnly, 'triageBot', {
      sources: { tim: true, github: false, linear: false },
    });

    await runner.startDueRuns();
    expect(spawned.map((entry) => entry.cwd)).toEqual(['/work/repo']);
    const runId = spawned[0].runId;
    expect(getTriageBotRun(db, runId)?.reason).toBe('interval');
    db.prepare(`UPDATE triage_bot_run SET status = 'completed', started_at = ? WHERE id = ?`).run(
      '2026-05-01T12:00:00.000Z',
      runId
    );

    now = new Date('2026-05-01T13:00:00.000Z');
    await runner.startDueRuns();
    expect(spawned).toHaveLength(1);

    now = new Date('2026-05-01T14:00:01.000Z');
    await runner.startDueRuns();
    expect(spawned).toHaveLength(2);
  });

  test('runner marks runs with a dead process or no heartbeat as interrupted', () => {
    const now = new Date();
    const runner = new TriageBotRunner(db, {
      spawn,
      now: () => now,
      isProcessAlive: () => false,
    });
    const deadRun = startTriageBotRun(db, projectId, 'manual')!;
    heartbeatTriageBotRun(db, deadRun, 12345);
    runner.reconcileRuns();
    expect(getTriageBotRun(db, deadRun)).toMatchObject({
      status: 'interrupted',
      error: 'The run process exited without finishing',
    });

    const staleRun = startTriageBotRun(db, projectId, 'manual')!;
    db.prepare('UPDATE triage_bot_run SET heartbeat_at = ? WHERE id = ?').run(
      new Date(now.getTime() - 10 * 60 * 1000).toISOString(),
      staleRun
    );
    runner.reconcileRuns();
    expect(getTriageBotRun(db, staleRun)?.status).toBe('interrupted');
  });

  test('applyTriageBotOutput stores the candidates once', async () => {
    const runId = startTriageBotRun(db, projectId, 'manual')!;
    const items: TriageItem[] = [
      {
        source: 'github',
        key: '4',
        label: '#4',
        url: 'https://github.com/owner/repo/issues/4',
        title: 'Fix it',
        bodyPreview: '',
        labels: [],
        assignees: [],
        assignedToMe: true,
        author: null,
        createdAt: null,
        updatedAt: null,
        priority: null,
        extra: {},
      },
    ];
    const output = {
      summary: 'One good item',
      recommendations: [{ id: 'github:4', reason: 'yours' }],
    };
    expect(
      await applyTriageBotOutput(db, { id: runId, project_id: projectId }, items, output, [
        'x failed',
      ])
    ).toBe(true);
    expect(getTriageBotRun(db, runId)).toMatchObject({
      status: 'completed',
      summary: 'One good item\n\nx failed',
    });
    expect(listTriageCandidates(db, projectId).map((row) => row.reason)).toEqual(['yours']);

    // A second apply for a finished run changes nothing.
    expect(
      await applyTriageBotOutput(db, { id: runId, project_id: projectId }, items, {
        summary: 'late',
        recommendations: [],
      })
    ).toBe(false);
    expect(listTriageCandidates(db, projectId)).toHaveLength(1);
  });

  test('starting work on a deferred plan removes it from the deferred items', async () => {
    const uuid = '00000000-0000-4000-8000-000000000001';
    nonSyncedUpsertPlan(db, projectId, {
      uuid,
      planId: 1,
      title: 'Later',
      details: 'Body',
      status: 'pending',
    });
    deferTriageItem(db, { projectId, source: 'tim', itemKey: uuid, url: null, title: 'Later' });
    const result = await prepareTriageWork(db, {
      projectId,
      source: 'tim',
      itemKey: uuid,
      title: 'Later',
      content: 'Body',
      simple: false,
    });
    expect(result).toEqual({ planUuid: uuid, nextStep: 'generate' });
    expect(getTriageDeferredKeys(db, projectId).size).toBe(0);
  });

  test('starts the agent for a planned taskless plan in regular mode', async () => {
    const uuid = '00000000-0000-4000-8000-000000000002';
    nonSyncedUpsertPlan(db, projectId, {
      uuid,
      planId: 2,
      title: 'Planned plan',
      details: 'Body',
      status: 'pending',
      planGeneratedAt: '2026-12-21T10:00:00.000Z',
    });

    const result = await prepareTriageWork(db, {
      projectId,
      source: 'tim',
      itemKey: uuid,
      title: 'Planned plan',
      content: 'Body',
      simple: false,
    });

    expect(result).toEqual({ planUuid: uuid, nextStep: 'agent' });
    await expect(getTriageItemDetail(db, projectId, 'tim', uuid)).resolves.toMatchObject({
      planned: true,
      simple: false,
    });
  });

  test('reports a stub plan as not planned', async () => {
    const uuid = '00000000-0000-4000-8000-000000000003';
    nonSyncedUpsertPlan(db, projectId, {
      uuid,
      planId: 3,
      title: 'Stub plan',
      status: 'pending',
    });

    await expect(getTriageItemDetail(db, projectId, 'tim', uuid)).resolves.toMatchObject({
      planned: false,
      simple: false,
    });
  });
});

describe('triage work content', () => {
  test('composeTriageDetails adds the extra context in its own section', () => {
    expect(composeTriageDetails('  Body  ', '')).toBe('Body');
    expect(composeTriageDetails('Body', ' Use the new API ')).toBe(
      'Body\n\n## Additional context\n\nUse the new API'
    );
    expect(composeTriageDetails('', 'Only context')).toBe('Only context');
  });

  test('buildIssueDraftContent joins the body and the comments', () => {
    expect(
      buildIssueDraftContent({
        issue: {
          id: '1',
          number: 1,
          title: 't',
          body: ' Body ',
          htmlUrl: 'u',
          state: 'open',
          createdAt: '',
          updatedAt: '',
        },
        comments: [
          { id: 'c1', body: 'First', createdAt: '' },
          { id: 'c2', body: '  ', createdAt: '' },
          { id: 'c3', body: 'Second', createdAt: '' },
        ],
      })
    ).toBe('Body\n\nFirst\n\nSecond');
  });
});
