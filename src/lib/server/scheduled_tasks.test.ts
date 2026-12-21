import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { openDatabase } from '$tim/db/database.js';
import { listRecentInboxItems } from '$tim/db/inbox_item.js';
import { getOrCreateProject } from '$tim/db/project.js';
import {
  claimScheduledTaskProposal,
  completeScheduledTaskRun,
  finishScheduledTaskResultCommand,
  getActiveScheduledTaskRun,
  getResultCommandState,
  getScheduledTask,
  getScheduledTaskProposal,
  getScheduledTaskRun,
  heartbeatScheduledTaskRun,
  listScheduledTaskRuns,
  startScheduledTaskRun,
  type ScheduledTaskRunRow,
} from '$tim/db/scheduled_task.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import { addScheduledTask, type ScheduledTaskSettings } from '$tim/scheduled_tasks/service.js';

import {
  ScheduledTaskRunner,
  startScheduledTaskManually,
  type ScheduledTaskRunnerOptions,
  type ScheduledTaskSpawn,
} from './scheduled_tasks.js';

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const CREATED = new Date('2026-12-17T08:00:00.000Z');
/** Three times of a daily schedule at 09:00 passed. */
const NOW = new Date('2026-12-19T12:00:00.000Z');
const NEXT = '2026-12-20T09:00:00.000Z';

describe('scheduled tasks server', () => {
  let db: Database;
  let projectId: number;
  let otherProjectId: number;
  let now: Date;
  let spawned: Array<{ scheduledTaskId: number; runId: number; cwd: string }>;

  const spawn: ScheduledTaskSpawn = async (ids, cwd) => {
    spawned.push({ ...ids, cwd });
    // The DB writes the real time, but the runner uses the time of the test.
    setRunTimes(ids.runId, now, now);
    return { success: true };
  };

  beforeEach(() => {
    db = openDatabase(':memory:');
    projectId = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' }).id;
    otherProjectId = getOrCreateProject(db, 'github.com__owner__other', { origin: 'created' }).id;
    recordWorkspace(db, { projectId, workspacePath: '/work/repo', workspaceType: 'primary' });
    recordWorkspace(db, {
      projectId: otherProjectId,
      workspacePath: '/work/other',
      workspaceType: 'primary',
    });
    now = NOW;
    spawned = [];
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close(false);
  });

  function create(settings: Partial<ScheduledTaskSettings> = {}, project = projectId): number {
    return addScheduledTask(
      db,
      project,
      { name: 'Daily', prompt: 'Check', cron: '0 9 * * *', timezone: 'UTC', ...settings },
      { now: CREATED }
    ).id;
  }

  const createRunner = (options: ScheduledTaskRunnerOptions = {}): ScheduledTaskRunner =>
    new ScheduledTaskRunner(db, { spawn, now: () => now, isProcessAlive: () => true, ...options });

  function setRunTimes(runId: number, startedAt: Date, heartbeatAt: Date): void {
    db.prepare('UPDATE scheduled_task_run SET started_at = ?, heartbeat_at = ? WHERE id = ?').run(
      startedAt.toISOString(),
      heartbeatAt.toISOString(),
      runId
    );
  }

  function complete(runId: number, proposals: Array<{ title: string; prompt: string }> = []): void {
    completeScheduledTaskRun(db, runId, {
      summary: 'Done',
      nothingToReport: false,
      proposals: proposals.map((payload) => ({ type: 'chat', payload })),
    });
  }

  function startRun(scheduledTaskId: number): ScheduledTaskRunRow {
    const result = startScheduledTaskRun(db, { scheduledTaskId, reason: 'manual' });
    return (result as { run: ScheduledTaskRunRow }).run;
  }

  const nextRunAt = (id: number): string | null | undefined =>
    getScheduledTask(db, id)?.next_run_at;

  describe('due scheduled tasks', () => {
    test('missed times give one run, and the next time is in the future', async () => {
      const id = create();
      const runner = createRunner();
      await runner.tick();
      expect(spawned).toEqual([{ scheduledTaskId: id, runId: 1, cwd: '/work/repo' }]);
      expect(getScheduledTaskRun(db, 1)).toMatchObject({ status: 'running', reason: 'schedule' });
      expect(nextRunAt(id)).toBe(NEXT);

      complete(1);
      await runner.tick();
      expect(spawned).toHaveLength(1);
      now = new Date(NEXT);
      await runner.tick();
      expect(spawned).toHaveLength(2);
    });

    test('each project has one run at a time', async () => {
      const first = create();
      const second = create({ name: 'Second' });
      const other = create({}, otherProjectId);
      const runner = createRunner();
      await runner.tick();
      expect(spawned.map((item) => item.scheduledTaskId)).toEqual([first, other]);

      expect(await startScheduledTaskManually(db, second, spawn)).toEqual({
        status: 'run_active',
        runId: 1,
      });
      await runner.tick();
      expect(spawned).toHaveLength(2);
      expect(getScheduledTask(db, second)?.next_run_at).toBe('2026-12-17T09:00:00.000Z');

      complete(1);
      await runner.tick();
      expect(spawned[2]).toMatchObject({ scheduledTaskId: second });
      expect(nextRunAt(second)).toBe(NEXT);
    });

    test('a disabled scheduled task runs only when the user starts it', async () => {
      const id = create({ enabled: false });
      await createRunner().tick();
      expect(spawned).toEqual([]);
      expect(await startScheduledTaskManually(db, id, spawn)).toEqual({
        status: 'started',
        runId: 1,
      });
      expect(getScheduledTask(db, id)).toMatchObject({ enabled: false, next_run_at: null });
    });

    test('a scheduled task stays due while its project has no primary workspace', async () => {
      const id = create();
      db.prepare('DELETE FROM workspace WHERE project_id = ?').run(projectId);
      const runner = createRunner();
      await runner.tick();
      expect(await startScheduledTaskManually(db, id, spawn)).toEqual({
        status: 'no_primary_workspace',
      });
      expect(spawned).toEqual([]);
      expect(listScheduledTaskRuns(db, id)).toEqual([]);
      expect(nextRunAt(id)).toBe('2026-12-17T09:00:00.000Z');

      recordWorkspace(db, { projectId, workspacePath: '/work/repo', workspaceType: 'primary' });
      await runner.tick();
      expect(spawned).toHaveLength(1);
    });

    test.each<[string, ScheduledTaskSpawn]>([
      ['an error result', async () => ({ success: false, error: 'no tim binary' })],
      [
        'an exception',
        async () => {
          throw new Error('no tim binary');
        },
      ],
    ])('a start that fails with %s does not repeat', async (_name, failingSpawn) => {
      const id = create();
      const onInboxChange = vi.fn();
      const runner = createRunner({ spawn: failingSpawn, onInboxChange });
      await runner.tick();
      await runner.tick();
      expect(listScheduledTaskRuns(db, id)).toMatchObject([
        { status: 'failed', error: 'no tim binary' },
      ]);
      expect(nextRunAt(id)).toBe(NEXT);
      expect(listRecentInboxItems(db, { projectId })).toMatchObject([
        { pr_title: 'Daily did not complete', summary: 'no tim binary' },
      ]);
      expect(onInboxChange).toHaveBeenCalledExactlyOnceWith([projectId]);
      await expect(startScheduledTaskManually(db, id, failingSpawn)).rejects.toThrow(
        'no tim binary'
      );
    });

    test('an invalid schedule gives one failed run, and the others still start', async () => {
      const invalid = create();
      const valid = create({ name: 'Valid' });
      db.prepare("UPDATE scheduled_task SET timezone = 'Mars/Base' WHERE id = ?").run(invalid);
      const runner = createRunner();
      await runner.tick();
      await runner.tick();
      expect(listScheduledTaskRuns(db, invalid)).toMatchObject([
        { status: 'failed', error: expect.stringContaining('Unknown time zone: Mars/Base') },
      ]);
      expect(nextRunAt(invalid)).toBeNull();
      expect(listRecentInboxItems(db, { projectId })).toHaveLength(1);
      expect(spawned.map((item) => item.scheduledTaskId)).toEqual([valid]);
    });
  });

  describe('active runs', () => {
    function addActiveRun(startedMinutesAgo: number, heartbeatMinutesAgo: number): number {
      const run = startRun(create({ enabled: false }));
      heartbeatScheduledTaskRun(db, run.id, 12345);
      setRunTimes(
        run.id,
        new Date(NOW.getTime() - startedMinutesAgo * MINUTE_MS),
        new Date(NOW.getTime() - heartbeatMinutesAgo * MINUTE_MS)
      );
      return run.id;
    }

    test.each([
      ['a dead process', 1, false, 'exited without finishing'],
      ['no heartbeat', 4, true, 'stopped sending heartbeats'],
    ])('interrupts a run with %s', async (_name, heartbeat, alive, error) => {
      const runId = addActiveRun(10, heartbeat);
      const onInboxChange = vi.fn();
      await createRunner({ isProcessAlive: () => alive, onInboxChange }).tick();
      expect(getScheduledTaskRun(db, runId)).toMatchObject({
        status: 'interrupted',
        error: expect.stringContaining(error),
      });
      expect(listRecentInboxItems(db, { projectId })).toHaveLength(1);
      expect(onInboxChange).toHaveBeenCalledExactlyOnceWith([projectId]);
    });

    test('stops a run after two hours', async () => {
      const killProcess = vi.fn();
      const runner = createRunner({ killProcess });
      const runId = addActiveRun(120, 1);
      await runner.tick();
      expect(getScheduledTaskRun(db, runId)?.status).toBe('running');

      now = new Date(NOW.getTime() + MINUTE_MS);
      await runner.tick();
      expect(killProcess).toHaveBeenCalledExactlyOnceWith(12345);
      expect(getScheduledTaskRun(db, runId)).toMatchObject({
        status: 'interrupted',
        error: expect.stringContaining('took too long'),
      });
      expect(getActiveScheduledTaskRun(db, projectId)).toBeNull();
    });

    test('reports each ended run once, also a run that it never saw active', async () => {
      const id = create({ enabled: false });
      const onInboxChange = vi.fn();
      const runner = createRunner({ onInboxChange });
      await runner.tick();

      complete(startRun(id).id);
      await runner.tick();
      await runner.tick();
      expect(onInboxChange).toHaveBeenCalledExactlyOnceWith([projectId]);
    });
  });

  describe('result commands', () => {
    /** Complete a run whose automatic command is running. */
    function startCommand(commandPid: number): void {
      const run = startRun(create({ enabled: false, resultCommand: 'true' }));
      completeScheduledTaskRun(db, run.id, {
        summary: 'Done',
        nothingToReport: true,
        proposals: [],
        commandPid,
      });
      db.prepare('UPDATE scheduled_task_run SET command_started_at = ?').run(NOW.toISOString());
    }
    const getState = (): string | null => getResultCommandState(getScheduledTaskRun(db, 1)!);

    test('a command whose process died is a failure with an inbox item', async () => {
      const onInboxChange = vi.fn();
      const pids = new Set([11]);
      startCommand(11);
      const runner = createRunner({ onInboxChange, isProcessAlive: (pid) => pids.has(pid) });
      await runner.tick();
      expect(getState()).toBe('running');
      expect(onInboxChange).not.toHaveBeenCalled();

      pids.clear();
      await runner.tick();
      expect(getState()).toBe('failed');
      expect(getScheduledTaskRun(db, 1)).toMatchObject({ status: 'completed', summary: 'Done' });
      expect(listRecentInboxItems(db, { projectId })).toMatchObject([
        { pr_title: 'Daily: the result command failed', read_at: null },
      ]);
      expect(onInboxChange).toHaveBeenCalledExactlyOnceWith([projectId]);
    });

    test('a command cannot run after its time limit, also when the process ID is in use', async () => {
      startCommand(11);
      const runner = createRunner();
      now = new Date(NOW.getTime() + 11 * MINUTE_MS);
      await runner.tick();
      expect(getState()).toBe('running');
      now = new Date(NOW.getTime() + 12 * MINUTE_MS);
      await runner.tick();
      expect(getState()).toBe('failed');
    });

    test('reports the end of an automatic command after the end of its run', async () => {
      const onInboxChange = vi.fn();
      const runner = createRunner({ onInboxChange });
      await runner.tick();
      startCommand(11);
      await runner.tick();
      expect(onInboxChange).toHaveBeenCalledTimes(1);
      finishScheduledTaskResultCommand(db, getScheduledTaskRun(db, 1)!, {
        exitCode: 0,
        output: '',
        error: null,
      });
      await runner.tick();
      await runner.tick();
      expect(onInboxChange).toHaveBeenCalledTimes(2);
    });
  });

  test('makes a stuck proposal pending again after five minutes', async () => {
    const run = startRun(create({ enabled: false }));
    complete(run.id, [{ title: 'Fix', prompt: 'Fix it' }]);
    claimScheduledTaskProposal(db, 1);
    db.prepare('UPDATE scheduled_task_proposal SET claimed_at = ?').run(NOW.toISOString());
    const onInboxChange = vi.fn();
    const runner = createRunner({ onInboxChange });

    now = new Date(NOW.getTime() + 5 * MINUTE_MS);
    await runner.tick();
    expect(getScheduledTaskProposal(db, 1)?.state).toBe('applying');
    expect(onInboxChange).not.toHaveBeenCalled();

    now = new Date(now.getTime() + 1);
    await runner.tick();
    expect(getScheduledTaskProposal(db, 1)).toMatchObject({
      state: 'pending',
      error: expect.stringContaining('possibly occurred'),
    });
    expect(onInboxChange).toHaveBeenCalledExactlyOnceWith([projectId]);
  });

  test('deletes old runs one time each day, but keeps a run with a pending proposal', async () => {
    const id = create({ enabled: false });
    const addOldRun = (proposals: Array<{ title: string; prompt: string }> = []): number => {
      const run = startRun(id);
      complete(run.id, proposals);
      db.prepare('UPDATE scheduled_task_run SET finished_at = ? WHERE id = ?').run(
        new Date(NOW.getTime() - 91 * DAY_MS).toISOString(),
        run.id
      );
      return run.id;
    };
    const runIds = (): number[] => listScheduledTaskRuns(db, id).map((run) => run.id);
    const kept = addOldRun([{ title: 'Fix', prompt: 'Fix it' }]);
    addOldRun();
    const runner = createRunner();
    await runner.tick();
    expect(runIds()).toEqual([kept]);

    const later = addOldRun();
    now = new Date(NOW.getTime() + DAY_MS - 1);
    await runner.tick();
    expect(runIds()).toEqual([later, kept]);
    now = new Date(NOW.getTime() + DAY_MS);
    await runner.tick();
    expect(runIds()).toEqual([kept]);
  });
});
