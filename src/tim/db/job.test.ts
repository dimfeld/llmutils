import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { DATABASE_FILENAME, openDatabase } from './database.js';
import { PlanServerFixture } from '../../lib/test-utils/plan_server_fixture.js';
import { getPendingResult, listPendingResults } from '../results/pending.js';
import {
  getJobById,
  LEGACY_RUNNING_JOB_MAX_AGE_MS,
  listRecentJobs,
  listRunningJobsForPrUrls,
  markJobFinished,
  reconcileDeadJobs,
  recordJobStart,
  storeRemoteJob,
  updateJobFromSessionInfo,
} from './job.js';
import { getOrCreateProject } from './project.js';
import { nonSyncedUpsertPlan } from './plan.js';

const PLAN_UUID = '11111111-1111-4111-8111-111111111111';
const PR_URL = 'https://github.com/example/repo/pull/7';

describe('tim db/job', () => {
  let tempDir: string;
  let db: Database;
  let projectId: number;
  let otherProjectId: number;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-job-db-test-'));
    db = openDatabase(path.join(tempDir, DATABASE_FILENAME));
    projectId = getOrCreateProject(db, 'repo-job-1', { origin: 'created' }).id;
    otherProjectId = getOrCreateProject(db, 'repo-job-2', { origin: 'created' }).id;
  });

  afterEach(async () => {
    db.close(false);
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('records a running job and marks it finished', () => {
    const jobId = recordJobStart(db, {
      projectId,
      jobType: 'agent',
      planId: 42,
      planUuid: PLAN_UUID,
      planTitle: 'Build the thing',
      workspacePath: '/tmp/repo',
    });

    let jobs = listRecentJobs(db, { projectId });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      id: jobId,
      job_type: 'agent',
      plan_id: 42,
      plan_uuid: PLAN_UUID,
      plan_title: 'Build the thing',
      status: 'running',
      finished_at: null,
    });

    markJobFinished(db, jobId, 'completed');
    jobs = listRecentJobs(db, { projectId });
    expect(jobs[0].status).toBe('completed');
    expect(jobs[0].finished_at).not.toBeNull();
  });

  test('marks a job as failed', () => {
    const jobId = recordJobStart(db, { projectId, jobType: 'proof' });
    markJobFinished(db, jobId, 'failed');
    const jobs = listRecentJobs(db, { projectId });
    expect(jobs[0].status).toBe('failed');
  });

  test('filters by project and orders most recent first', () => {
    recordJobStart(db, { projectId, jobType: 'agent' });
    recordJobStart(db, { projectId: otherProjectId, jobType: 'generate' });
    const second = recordJobStart(db, { projectId, jobType: 'proof' });

    const scoped = listRecentJobs(db, { projectId });
    expect(scoped.map((j) => j.job_type)).toEqual(['proof', 'agent']);
    expect(scoped[0].id).toBe(second);

    const all = listRecentJobs(db, { projectId: 'all' });
    expect(all).toHaveLength(3);
  });

  test('respects the limit option', () => {
    for (let i = 0; i < 5; i++) {
      recordJobStart(db, { projectId, jobType: 'agent' });
    }
    expect(listRecentJobs(db, { projectId, limit: 2 })).toHaveLength(2);
  });

  test('enriches plan id and title from the plan table when not stored', () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: PLAN_UUID,
      planId: 99,
      title: 'Linked plan',
      goal: 'Goal',
    });

    // Record without plan_id/plan_title; they should be backfilled from the join.
    recordJobStart(db, { projectId, jobType: 'review-guide', planUuid: PLAN_UUID });

    const jobs = listRecentJobs(db, { projectId });
    expect(jobs[0].plan_id).toBe(99);
    expect(jobs[0].plan_title).toBe('Linked plan');
  });

  test('canonicalizes the stored PR url', () => {
    recordJobStart(db, {
      projectId,
      jobType: 'pr-create',
      prUrl: `${PR_URL}/files#discussion`,
    });
    const jobs = listRecentJobs(db, { projectId });
    expect(jobs[0].pr_url).toBe(PR_URL);
  });

  test('updates a running job with late-discovered PR target metadata', () => {
    const jobId = recordJobStart(db, { projectId, jobType: 'pr-fix' });

    updateJobFromSessionInfo(db, jobId, {
      linkedPrUrl: `${PR_URL}/files#discussion_r123`,
      linkedPrNumber: 7,
      linkedPlanId: 99,
      linkedPlanUuid: PLAN_UUID,
      linkedPlanTitle: 'Linked plan',
      workspacePath: '/tmp/pr-fix-workspace',
    });

    const jobs = listRecentJobs(db, { projectId });
    expect(jobs[0]).toMatchObject({
      pr_url: PR_URL,
      pr_number: 7,
      plan_id: null,
      plan_uuid: null,
      plan_title: null,
      workspace_path: '/tmp/pr-fix-workspace',
    });
  });

  test('records build metadata alongside a job', () => {
    const jobId = recordJobStart(db, {
      projectId,
      jobType: 'agent',
      buildSha: 'abc1234',
      buildTime: '2026-07-25T00:00:00.000Z',
      binaryPath: '/usr/local/bin/tim',
    });

    const jobs = listRecentJobs(db, { projectId });
    expect(jobs[0]).toMatchObject({
      id: jobId,
      build_sha: 'abc1234',
      build_time: '2026-07-25T00:00:00.000Z',
      binary_path: '/usr/local/bin/tim',
    });
  });

  test('defaults build metadata to null when not provided', () => {
    recordJobStart(db, { projectId, jobType: 'agent' });
    const jobs = listRecentJobs(db, { projectId });
    expect(jobs[0]).toMatchObject({
      build_sha: null,
      build_time: null,
      binary_path: null,
    });
  });

  test('updates a running job with late-discovered plan target metadata', () => {
    const jobId = recordJobStart(db, { projectId, jobType: 'review-guide' });

    updateJobFromSessionInfo(db, jobId, {
      linkedPlanId: 99,
      linkedPlanUuid: PLAN_UUID,
      linkedPlanTitle: 'Linked plan',
    });

    const jobs = listRecentJobs(db, { projectId });
    expect(jobs[0]).toMatchObject({
      plan_id: 99,
      plan_uuid: PLAN_UUID,
      plan_title: 'Linked plan',
    });
  });

  test('lists the running jobs of a set of PRs', () => {
    const otherUrl = 'https://github.com/example/repo/pull/8';
    const start = (jobType: string, prUrl: string): number =>
      recordJobStart(db, { projectId, jobType, prUrl });
    const decide = start('pr-decide', otherUrl);
    const fix = start('pr-fix', PR_URL);
    start('chat', PR_URL);
    start('pr-fix', 'https://github.com/example/repo/pull/9');
    markJobFinished(db, start('pr-fix', PR_URL), 'completed');

    const jobs = listRunningJobsForPrUrls(db, [PR_URL, otherUrl], ['pr-fix', 'pr-decide']);
    expect(jobs.map((job) => job.id)).toEqual([decide, fix]);
    expect(listRunningJobsForPrUrls(db, [], ['pr-fix'])).toEqual([]);
  });

  test('gives each job a UUID, and queues nothing without a plan server', () => {
    const first = recordJobStart(db, { projectId, jobType: 'agent', pid: 1 });
    recordJobStart(db, { projectId, jobType: 'agent' });
    updateJobFromSessionInfo(db, first, { planTitle: 'Title' });
    reconcileDeadJobs(db, { isProcessAlive: () => false });
    const jobs = listRecentJobs(db);
    expect(new Set(jobs.map((job) => job.uuid)).size).toBe(2);
    expect(jobs.map((job) => job.host_id)).toEqual([null, null]);
    markJobFinished(db, first, 'completed');
    expect(listPendingResults(db)).toEqual([]);
  });

  describe('on a remote host', () => {
    let server: PlanServerFixture;

    beforeEach(() => {
      server = new PlanServerFixture();
      server.attach(db);
    });

    afterEach(() => server.close());

    function versions(): number[] {
      return listPendingResults(db).map((entry) => entry.version);
    }

    test('each change of a job makes or updates its pending entry', () => {
      const jobId = recordJobStart(db, { projectId, jobType: 'agent', pid: 5 });
      const { uuid } = getJobById(db, jobId)!;
      expect(getPendingResult(db, 'job', uuid)).toMatchObject({ version: 1, last_error: null });
      updateJobFromSessionInfo(db, jobId, { planTitle: 'Title' });
      expect(versions()).toEqual([2]);
      markJobFinished(db, jobId, 'completed');
      expect(versions()).toEqual([3]);

      // No row changes.
      updateJobFromSessionInfo(db, jobId, {});
      updateJobFromSessionInfo(db, jobId + 1, { planTitle: 'Title' });
      markJobFinished(db, jobId + 1, 'failed');
      expect(versions()).toEqual([3]);
    });

    test('reconcileDeadJobs queues only the jobs that it changed', () => {
      const dead = recordJobStart(db, { projectId, jobType: 'agent', pid: 5 });
      recordJobStart(db, { projectId, jobType: 'agent', pid: 6 });
      reconcileDeadJobs(db, { isProcessAlive: (pid) => pid === 6 });
      expect(getJobById(db, dead)?.status).toBe('failed');
      expect(versions()).toEqual([2, 1]);
    });

    test('a job from before the plan server is never queued', () => {
      const local = openDatabase(':memory:');
      try {
        const dead = recordJobStart(local, { jobType: 'agent', pid: 5 });
        const alive = recordJobStart(local, { jobType: 'agent', pid: 6 });
        server.attach(local);
        reconcileDeadJobs(local, { isProcessAlive: (pid) => pid === 6 });
        updateJobFromSessionInfo(local, alive, { planTitle: 'Title' });
        markJobFinished(local, alive, 'completed');
        expect(getJobById(local, dead)?.status).toBe('failed');
        expect(getJobById(local, alive)).toMatchObject({
          status: 'completed',
          plan_title: 'Title',
        });
        expect(listPendingResults(local)).toEqual([]);
      } finally {
        local.close(false);
      }
    });

    test('the row and the entry are in one transaction, also in an outer transaction', () => {
      expect(() =>
        db
          .transaction(() => {
            recordJobStart(db, { projectId, jobType: 'agent' });
            throw new Error('Stop');
          })
          .immediate()
      ).toThrow('Stop');
      expect(listRecentJobs(db)).toEqual([]);
      expect(versions()).toEqual([]);

      const jobId = recordJobStart(db, { projectId, jobType: 'agent' });
      db.run('DROP TABLE pending_result');
      expect(() => markJobFinished(db, jobId, 'completed')).toThrow('pending_result');
      expect(getJobById(db, jobId)?.status).toBe('running');
    });
  });

  describe('storeRemoteJob', () => {
    const RECORD = {
      uuid: '22222222-2222-4222-8222-222222222222',
      projectUuid: null,
      jobType: 'agent',
      planId: 4,
      planUuid: PLAN_UUID,
      planTitle: 'Title',
      prUrl: null,
      prNumber: null,
      workspacePath: '/laptop/app',
      gitRemote: null,
      buildSha: null,
      buildTime: null,
      binaryPath: null,
      status: 'running',
      startedAt: '2026-01-01T10:00:00.000Z',
      finishedAt: null,
    } as const;
    const ENDED = {
      ...RECORD,
      status: 'completed',
      finishedAt: '2026-01-01T11:00:00.000Z',
    } as const;

    test('keeps the ID of the launch that started the job', () => {
      const launchRequestId = '33333333-3333-4333-8333-333333333333';
      expect(storeRemoteJob(db, 'laptop', { ...RECORD, launchRequestId })?.job).toMatchObject({
        launch_request_id: launchRequestId,
      });
      const localId = recordJobStart(db, { jobType: 'agent', launchRequestId });
      expect(getJobById(db, localId)?.launch_request_id).toBe(launchRequestId);
    });

    test('justEnded is true only for the first ended state', () => {
      expect(storeRemoteJob(db, 'laptop', RECORD)).toMatchObject({
        justEnded: false,
        job: { host_id: 'laptop', pid: null, status: 'running' },
      });
      expect(storeRemoteJob(db, 'laptop', RECORD)?.justEnded).toBe(false);
      expect(storeRemoteJob(db, 'laptop', ENDED)?.justEnded).toBe(true);
      expect(storeRemoteJob(db, 'laptop', ENDED)?.justEnded).toBe(false);

      const other = { ...ENDED, uuid: PLAN_UUID };
      expect(storeRemoteJob(db, 'laptop', other)?.justEnded).toBe(true);
      expect(storeRemoteJob(db, 'laptop', other)?.justEnded).toBe(false);
    });

    test('an ended job does not change', () => {
      const { job } = storeRemoteJob(db, 'laptop', ENDED)!;
      for (const record of [
        { ...RECORD, planTitle: 'Old title' },
        { ...ENDED, status: 'failed' as const, finishedAt: '2026-01-01T12:00:00.000Z' },
      ]) {
        expect(storeRemoteJob(db, 'laptop', record)).toEqual({ job, justEnded: false });
      }
      expect(getJobById(db, job.id)).toEqual(job);
    });

    test('an update replaces the data, also with null, and keeps the start', () => {
      storeRemoteJob(db, 'laptop', RECORD);
      const { job } = storeRemoteJob(db, 'laptop', {
        ...RECORD,
        planTitle: null,
        prNumber: 7,
        startedAt: '2026-01-01T10:00:09.000Z',
      })!;
      expect(job).toMatchObject({
        plan_title: null,
        pr_number: 7,
        started_at: RECORD.startedAt,
        created_at: RECORD.startedAt,
      });
    });

    test('a job never ends before its start', () => {
      storeRemoteJob(db, 'laptop', RECORD);
      const finishedAt = '2026-01-01T09:59:59.990Z';
      expect(storeRemoteJob(db, 'laptop', { ...ENDED, finishedAt })?.job.finished_at).toBe(
        RECORD.startedAt
      );
    });

    test('reconcileDeadJobs does not change a remote job', () => {
      const { job } = storeRemoteJob(db, 'laptop', RECORD)!;
      const unknownPid = storeRemoteJob(db, 'laptop', { ...RECORD, uuid: PLAN_UUID })!.job;
      db.run('UPDATE job SET pid = 99 WHERE id = ?', [unknownPid.id]);
      const local = recordJobStart(db, { projectId, jobType: 'agent', pid: 99 });

      // Both remote jobs started more than 24 hours ago.
      const now = new Date(Date.parse(RECORD.startedAt) + 2 * LEGACY_RUNNING_JOB_MAX_AGE_MS);
      const changed = reconcileDeadJobs(db, { isProcessAlive: () => false, now });
      expect(changed.map(({ id }) => id)).toEqual([local]);
      expect(getJobById(db, job.id)?.status).toBe('running');
      expect(getJobById(db, unknownPid.id)?.status).toBe('running');
    });
  });

  describe('reconcileDeadJobs', () => {
    const DEAD_PID = 111_111;
    const LIVE_PID = 222_222;
    const isProcessAlive = (pid: number): boolean => pid === LIVE_PID;

    function setStartedAt(jobId: number, startedAt: Date): void {
      db.prepare('UPDATE job SET started_at = ? WHERE id = ?').run(startedAt.toISOString(), jobId);
    }

    test('records the pid of a job', () => {
      const jobId = recordJobStart(db, { projectId, jobType: 'ci-fix', pid: LIVE_PID });
      expect(getJobById(db, jobId)?.pid).toBe(LIVE_PID);
      expect(listRecentJobs(db, { projectId })[0].pid).toBe(LIVE_PID);
    });

    test('marks a running job as failed when its process is gone', () => {
      const deadJob = recordJobStart(db, {
        projectId,
        jobType: 'ci-fix',
        prUrl: PR_URL,
        pid: DEAD_PID,
      });
      const liveJob = recordJobStart(db, { projectId, jobType: 'pr-fix', pid: LIVE_PID });

      const changed = reconcileDeadJobs(db, { isProcessAlive });

      expect(changed.map((job) => job.id)).toEqual([deadJob]);
      expect(changed[0]).toMatchObject({ status: 'failed', pr_url: PR_URL, pid: DEAD_PID });
      expect(changed[0].finished_at).not.toBeNull();
      expect(getJobById(db, deadJob)?.status).toBe('failed');
      expect(getJobById(db, liveJob)?.status).toBe('running');
      expect(reconcileDeadJobs(db, { isProcessAlive })).toEqual([]);
    });

    test('does not change finished jobs', () => {
      const jobId = recordJobStart(db, { projectId, jobType: 'ci-fix', pid: DEAD_PID });
      markJobFinished(db, jobId, 'completed');

      expect(reconcileDeadJobs(db, { isProcessAlive })).toEqual([]);
      expect(getJobById(db, jobId)?.status).toBe('completed');
    });

    test('marks a running job without a pid as failed only when it is old', () => {
      const now = new Date();
      const oldJob = recordJobStart(db, { projectId, jobType: 'agent' });
      const recentJob = recordJobStart(db, { projectId, jobType: 'agent' });
      setStartedAt(oldJob, new Date(now.getTime() - LEGACY_RUNNING_JOB_MAX_AGE_MS - 60_000));
      setStartedAt(recentJob, new Date(now.getTime() - 60_000));

      const changed = reconcileDeadJobs(db, { isProcessAlive: () => false, now });

      expect(changed.map((job) => job.id)).toEqual([oldJob]);
      expect(getJobById(db, recentJob)?.status).toBe('running');
    });
  });
});
