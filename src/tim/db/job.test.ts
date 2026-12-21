import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { DATABASE_FILENAME, openDatabase } from './database.js';
import {
  getJobById,
  LEGACY_RUNNING_JOB_MAX_AGE_MS,
  listRecentJobs,
  listRunningJobsForPrUrls,
  markJobFinished,
  reconcileDeadJobs,
  recordJobStart,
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
