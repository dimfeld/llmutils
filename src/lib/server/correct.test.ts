import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { CorrectReport } from '$tim/correct/report.js';
import { parseCorrectSetting } from '$tim/correct/settings.js';
import { createTestFinding, storeTestClass } from '$tim/correct/test_helpers.js';
import {
  completeCorrectRun,
  finishCorrectRun,
  getCorrectRun,
  heartbeatCorrectRun,
  startCorrectRun,
  type CorrectRunRow,
} from '$tim/db/correct.js';
import { openDatabase } from '$tim/db/database.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import { recordWorkspace } from '$tim/db/workspace.js';

import {
  CorrectRunner,
  startCorrectReviewChat,
  startCorrectRunForProject,
  type CorrectRunnerOptions,
} from './correct.js';
import {
  getSkipMessages,
  SERVER_ONLY_MESSAGE,
  setRunnerHostPolicy,
} from './host_policy.test-helpers.js';
import type { ProjectChatLaunch } from './plan_actions.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-05-01T12:00:00.000Z');
const daysAgo = (days: number): Date => new Date(NOW.getTime() - days * DAY_MS);

describe('correct server', () => {
  let db: Database;
  let projectId: number;
  let spawned: Array<{ runId: number; cwd: string }>;

  const spawn = async (runId: number, cwd: string) => {
    spawned.push({ runId, cwd });
    return { success: true as const };
  };
  const manual = { reason: 'manual', since: daysAgo(30) } as const;

  beforeEach(() => {
    db = openDatabase(':memory:');
    projectId = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' }).id;
    recordWorkspace(db, { projectId, workspacePath: '/work/repo', workspaceType: 'primary' });
    spawned = [];
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close(false);
  });

  describe('startCorrectRunForProject', () => {
    test('starts one run at a time, in the primary workspace', async () => {
      expect(await startCorrectRunForProject(db, projectId, manual, spawn)).toEqual({
        status: 'started',
        runId: 1,
      });
      expect(spawned).toEqual([{ runId: 1, cwd: '/work/repo' }]);
      expect(getCorrectRun(db, 1)).toMatchObject({
        status: 'running',
        reason: 'manual',
        pid: null,
        since: daysAgo(30).toISOString(),
        until: null,
      });

      expect(await startCorrectRunForProject(db, projectId, manual, spawn)).toEqual({
        status: 'already_running',
      });
      expect(spawned).toHaveLength(1);
    });

    test('refuses a project that is not on the server, and creates no run', async () => {
      const other = getOrCreateProject(db, 'github.com__owner__other', { origin: 'created' }).id;
      await expect(startCorrectRunForProject(db, other, manual, spawn)).rejects.toThrow(
        'Project owner/other is not on the server.'
      );
      expect(getCorrectRun(db, 1)).toBeNull();
    });

    test('refuses a project whose policy names a runner host, and creates no run', async () => {
      setRunnerHostPolicy(db, projectId);
      await expect(startCorrectRunForProject(db, projectId, manual, spawn)).rejects.toThrow(
        SERVER_ONLY_MESSAGE
      );
      expect(getCorrectRun(db, 1)).toBeNull();
      expect(spawned).toEqual([]);
    });

    test('refuses a directory project, and creates no run', async () => {
      const directory = getOrCreateProject(db, 'local__notes', {
        origin: 'created',
        kind: 'directory',
        name: 'Notes',
      }).id;
      recordWorkspace(db, {
        projectId: directory,
        workspacePath: '/work/notes',
        workspaceType: 'primary',
      });
      await expect(startCorrectRunForProject(db, directory, manual, spawn)).rejects.toThrow(
        'Project Notes is a directory project and has no Git repository'
      );
      expect(getCorrectRun(db, 1)).toBeNull();
      expect(spawned).toEqual([]);
    });

    test.each([
      ['an error result', async () => ({ success: false as const, error: 'no tim binary' })],
      [
        'an exception',
        async () => {
          throw new Error('no tim binary');
        },
      ],
    ])('marks the run as failed after %s', async (_name, failingSpawn) => {
      await expect(startCorrectRunForProject(db, projectId, manual, failingSpawn)).rejects.toThrow(
        'no tim binary'
      );
      expect(getCorrectRun(db, 1)).toMatchObject({ status: 'failed', error: 'no tim binary' });
    });
  });

  describe('startCorrectReviewChat', () => {
    const selection = { executor: 'claude-code', model: 'opus' };

    test('starts a trunk chat with the prompt of the server', async () => {
      const classId = storeTestClass(db, projectId, 'Query in a loop', [
        createTestFinding('a', 1, { outcome: 'fixed' }),
        createTestFinding('b', 2, { outcome: 'fixed' }),
      ]);
      const runId = startCorrectRun(db, { projectId, ...manual })!;
      const report: Partial<CorrectReport> = {
        repository: 'owner/repo',
        createdAt: NOW.toISOString(),
        authors: ['dimfeld'],
        classes: [{ classId, kind: 'mistake' } as CorrectReport['classes'][number]],
      };
      completeCorrectRun(db, runId, {
        summary: '1 class',
        report: '# Report',
        reportData: report,
        classes: report.classes!,
      });

      const launches: ProjectChatLaunch[] = [];
      const result = await startCorrectReviewChat(db, projectId, selection, async (launch) => {
        launches.push(launch);
        return { success: true };
      });
      expect(launches).toEqual([
        {
          ...selection,
          chatId: (result as { chatId: string }).chatId,
          cwd: '/work/repo',
          prompt: expect.stringContaining(`tim correct report ${runId} --project ${projectId}`),
          title: 'Review repeated findings',
        },
      ]);

      await expect(
        startCorrectReviewChat(db, projectId, selection, async () => ({
          success: false,
          error: 'no tim binary',
        }))
      ).rejects.toThrow('no tim binary');
    });

    test('refuses a project whose policy names a runner host', async () => {
      setRunnerHostPolicy(db, projectId);
      const startChat = vi.fn();
      await expect(startCorrectReviewChat(db, projectId, selection, startChat)).rejects.toThrow(
        SERVER_ONLY_MESSAGE
      );
      expect(startChat).not.toHaveBeenCalled();
    });

    test('starts no chat without a report', async () => {
      const startChat = vi.fn();
      expect(await startCorrectReviewChat(db, projectId, selection, startChat)).toEqual({
        status: 'nothing_to_review',
        message: expect.stringContaining('There is no report'),
      });
      expect(startChat).not.toHaveBeenCalled();
    });
  });

  describe('CorrectRunner', () => {
    let now: Date;

    beforeEach(() => {
      now = NOW;
    });

    const createRunner = (options: CorrectRunnerOptions = {}): CorrectRunner =>
      new CorrectRunner(db, { spawn, now: () => now, isProcessAlive: () => true, ...options });

    const setInterval = (refreshIntervalDays: number | null): void =>
      setProjectSetting(db, projectId, 'correct', { refreshIntervalDays });

    function addRun(
      startedAt: Date,
      { since = new Date(startedAt.getTime() - 30 * DAY_MS), status = 'completed' } = {}
    ): number {
      const runId = startCorrectRun(db, { projectId, reason: 'manual', since })!;
      db.prepare(
        'UPDATE correct_run SET status = ?, started_at = ?, heartbeat_at = started_at WHERE id = ?'
      ).run(status, startedAt.toISOString(), runId);
      return runId;
    }

    test('starts a run only when it is due', async () => {
      setInterval(7);
      const runner = createRunner();
      await runner.tick();
      expect(spawned).toEqual([{ runId: 1, cwd: '/work/repo' }]);
      expect(getCorrectRun(db, 1)).toMatchObject({
        reason: 'interval',
        since: daysAgo(30).toISOString(),
      });

      // One active run for each project, also when the interval has passed.
      db.prepare('UPDATE correct_run SET started_at = ? WHERE id = 1').run(
        daysAgo(8).toISOString()
      );
      await runner.startDueRuns();
      expect(spawned).toHaveLength(1);

      // A manual run and a failed run also count.
      db.run('DELETE FROM correct_run');
      addRun(daysAgo(6), { status: 'failed' });
      await runner.startDueRuns();
      expect(spawned).toHaveLength(1);
      now = new Date(NOW.getTime() + DAY_MS);
      await runner.startDueRuns();
      expect(spawned).toHaveLength(2);
    });

    test('a process that cannot start is tried again only after the interval', async () => {
      setInterval(7);
      const failingSpawn = vi.fn(async () => ({ success: false as const, error: 'no tim binary' }));
      const runner = createRunner({ spawn: failingSpawn });
      db.prepare('DELETE FROM correct_run').run();
      await runner.tick();
      db.prepare('UPDATE correct_run SET started_at = ?').run(NOW.toISOString());
      await runner.tick();
      expect(failingSpawn).toHaveBeenCalledOnce();
      expect(getCorrectRun(db, 1)).toMatchObject({ status: 'failed', error: 'no tim binary' });
    });

    test('starts nothing without an interval or without a checkout on this computer', async () => {
      const runner = createRunner();
      setInterval(null);
      await runner.tick();
      setProjectSetting(db, projectId, 'correct', { refreshIntervalDays: 'often' });
      await runner.tick();
      const other = getOrCreateProject(db, 'github.com__owner__other', { origin: 'created' }).id;
      setProjectSetting(db, other, 'correct', { refreshIntervalDays: 7 });
      await runner.tick();
      expect(spawned).toEqual([]);
      expect(console.warn).not.toHaveBeenCalled();
    });

    test('skips a project whose policy names a runner host, and logs it once', async () => {
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      setRunnerHostPolicy(db, projectId, 'default');
      const runner = createRunner();
      // Without an interval, there is nothing to skip.
      setInterval(null);
      await runner.tick();
      expect(getSkipMessages(info)).toEqual([]);

      setInterval(7);
      await runner.tick();
      await runner.tick();
      expect(spawned).toEqual([]);
      expect(getCorrectRun(db, 1)).toBeNull();
      expect(getSkipMessages(info)).toEqual([expect.stringContaining(SERVER_ONLY_MESSAGE)]);
      expect(console.warn).not.toHaveBeenCalled();
    });

    test('the range of a scheduled run starts at the last full run when that is older', async () => {
      setInterval(7);
      addRun(daysAgo(50));
      // These runs do not cover the time after the full run.
      addRun(daysAgo(20), { status: 'failed' });
      addRun(daysAgo(10), { since: daysAgo(13) });
      await createRunner().startDueRuns();
      expect(getCorrectRun(db, spawned[0].runId)?.since).toBe(daysAgo(50).toISOString());

      db.run('DELETE FROM correct_run');
      addRun(daysAgo(8));
      await createRunner().startDueRuns();
      expect(getCorrectRun(db, spawned[1].runId)?.since).toBe(daysAgo(30).toISOString());
    });

    describe('active runs', () => {
      const MINUTE_MS = 60 * 1000;

      function addActiveRun(startedMinutesAgo: number, heartbeatMinutesAgo: number, pid?: number) {
        const runId = startCorrectRun(db, { projectId, ...manual })!;
        heartbeatCorrectRun(db, runId, pid);
        const minutesAgo = (minutes: number): string =>
          new Date(NOW.getTime() - minutes * MINUTE_MS).toISOString();
        db.prepare('UPDATE correct_run SET started_at = ?, heartbeat_at = ? WHERE id = ?').run(
          minutesAgo(startedMinutesAgo),
          minutesAgo(heartbeatMinutesAgo),
          runId
        );
        return runId;
      }

      test.each([
        ['dead process', { heartbeat: 1, pid: 12345, alive: false }, 'exited without finishing'],
        ['no heartbeat', { heartbeat: 4, pid: 12345, alive: true }, 'stopped sending heartbeats'],
        ['process that never started', { heartbeat: 4, alive: true }, 'stopped sending heartbeats'],
      ])('interrupts a run with a %s', (_name, { heartbeat, pid, alive }, error) => {
        const runId = addActiveRun(10, heartbeat, pid);
        createRunner({ isProcessAlive: () => alive }).reconcileRuns();
        expect(getCorrectRun(db, runId)).toMatchObject({
          status: 'interrupted',
          error: expect.stringContaining(error),
        });
      });

      test('keeps a long run that is alive, and a new run that has no process yet', () => {
        const runId = addActiveRun(110, 1, 12345);
        createRunner().reconcileRuns();
        expect(getCorrectRun(db, runId)?.status).toBe('running');
        finishCorrectRun(db, runId, 'completed');

        const newRunId = addActiveRun(1, 1);
        createRunner({ isProcessAlive: () => false }).reconcileRuns();
        expect(getCorrectRun(db, newRunId)?.status).toBe('running');
      });

      test('stops a run after the time limit, but not a process that only has its old ID', () => {
        const killProcess = vi.fn();
        const runner = createRunner({ killProcess });
        const runId = addActiveRun(121, 1, 12345);
        runner.reconcileRuns();
        expect(killProcess).toHaveBeenCalledExactlyOnceWith(12345);
        expect(getCorrectRun(db, runId)?.error).toContain('took too long');

        const oldRunId = addActiveRun(600, 500, 12345);
        runner.reconcileRuns();
        expect(killProcess).toHaveBeenCalledOnce();
        expect(getCorrectRun(db, oldRunId)?.status).toBe('interrupted');
      });
    });

    test('reports each run once when it has ended', async () => {
      setInterval(7);
      const ended: CorrectRunRow[] = [];
      const runner = createRunner({ onRunEnded: (run) => ended.push(run) });
      await runner.tick();
      const { runId } = spawned[0];
      db.prepare('UPDATE correct_run SET started_at = ?, heartbeat_at = ? WHERE id = ?').run(
        NOW.toISOString(),
        NOW.toISOString(),
        runId
      );
      await runner.tick();
      expect(ended).toEqual([]);

      finishCorrectRun(db, runId, 'completed', { summary: 'Done' });
      await runner.tick();
      await runner.tick();
      expect(ended).toMatchObject([{ id: runId, status: 'completed', summary: 'Done' }]);
    });
  });
});

describe('parseCorrectSetting', () => {
  test.each([
    [{ refreshIntervalDays: 7 }, 7],
    [{ refreshIntervalDays: null }, null],
    [{}, undefined],
    [null, undefined],
    [{ refreshIntervalDays: 0 }, undefined],
    [{ refreshIntervalDays: 1.5 }, undefined],
    [{ refreshIntervalDays: 366 }, undefined],
    ['7', undefined],
  ])('parses %j', (value, expected) => {
    expect(parseCorrectSetting(value).refreshIntervalDays).toBe(expected);
  });
});
