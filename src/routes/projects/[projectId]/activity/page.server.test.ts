import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { setRunnerHub } from '$lib/server/session_context.js';
import { RunnerTestServer } from '$lib/test-utils/runner_connection.js';
import { openDatabase } from '$tim/db/database.js';
import { deleteHost } from '$tim/db/host.js';
import { markJobFinished, recordJobStart, storeRemoteJob } from '$tim/db/job.js';
import { getOrCreateProject } from '$tim/db/project.js';

const { getServerContextMock } = vi.hoisted(() => ({ getServerContextMock: vi.fn() }));

vi.mock('$lib/server/init.js', () => ({
  getServerContext: getServerContextMock,
}));

import { load, type ActivityJob } from './+page.server';

const REMOTE_JOB = '11111111-1111-4111-8111-111111111111';

describe('activity page server load', () => {
  let db: Database;
  let server: RunnerTestServer;

  beforeEach(() => {
    db = openDatabase(':memory:');
    getServerContextMock.mockResolvedValue({ db });
    server = new RunnerTestServer(db);
    server.addHost('laptop', 'My laptop');
    setRunnerHub(server.hub);
  });

  afterEach(() => {
    setRunnerHub(null);
    server.stop();
    db.close(false);
  });

  async function loadActivity(projectId = 'all'): Promise<ActivityJob[]> {
    const result = await load({ parent: async () => ({ projectId }) } as never);
    return (result as { activity: ActivityJob[] }).activity;
  }

  function storeJob(status: 'running' | 'completed', uuid = REMOTE_JOB): void {
    storeRemoteJob(db, 'laptop', {
      uuid,
      projectUuid: null,
      jobType: 'agent',
      planId: null,
      planUuid: null,
      planTitle: null,
      prUrl: null,
      prNumber: null,
      workspacePath: '/laptop/app',
      gitRemote: null,
      buildSha: null,
      buildTime: null,
      binaryPath: null,
      status,
      startedAt: '2026-01-01T10:00:00.000Z',
      finishedAt: status === 'running' ? null : '2026-01-01T11:00:00.000Z',
    });
  }

  test('routes ci-fix output to the pull request', async () => {
    const project = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' });
    const jobId = recordJobStart(db, {
      projectId: project.id,
      jobType: 'ci-fix',
      planId: 42,
      planUuid: 'plan-42',
      planTitle: 'Repair CI',
      prUrl: 'https://github.com/owner/repo/pull/42',
      prNumber: 42,
    });
    markJobFinished(db, jobId, 'completed');
    recordJobStart(db, { jobType: 'agent' });

    expect(await loadActivity(String(project.id))).toEqual([
      expect.objectContaining({
        job_type: 'ci-fix',
        outputHref: `/projects/${project.id}/prs/42`,
        outputExternal: false,
      }),
    ]);
  });

  // AS-1
  test('a remote job has the name of its host, and a local job has no host', async () => {
    await server.connect('laptop');
    storeJob('running');
    recordJobStart(db, { jobType: 'agent', pid: process.pid });

    const activity = await loadActivity();
    expect(activity).toHaveLength(2);
    expect(activity.find((job) => job.uuid === REMOTE_JOB)).toMatchObject({
      hostName: 'My laptop',
      hostOffline: false,
      workspace_path: '/laptop/app',
    });
    expect(activity.find((job) => job.uuid !== REMOTE_JOB)).toMatchObject({
      status: 'running',
      hostName: null,
      hostOffline: false,
    });
  });

  // AS-2
  test('only a running job of an offline host is marked as offline', async () => {
    const runner = await server.connect('laptop');
    storeJob('running');
    expect(await loadActivity()).toMatchObject([{ status: 'running', hostOffline: false }]);

    await runner.close();
    expect(await loadActivity()).toMatchObject([{ status: 'running', hostOffline: true }]);

    storeJob('completed');
    expect(await loadActivity()).toMatchObject([
      { status: 'completed', hostName: 'My laptop', hostOffline: false },
    ]);
  });

  test('a job of a removed host shows the host ID and no offline note', async () => {
    storeJob('running');
    deleteHost(db, 'laptop');
    expect(await loadActivity()).toMatchObject([
      { status: 'failed', hostName: 'laptop', hostOffline: false },
    ]);
  });
});
