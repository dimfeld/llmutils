import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { PlanServerFixture } from '$lib/test-utils/plan_server_fixture.js';
import {
  getJobByUuid,
  listRecentJobs,
  reconcileDeadJobs,
  recordJobStart,
  type JobRow,
} from '$tim/db/job.js';
import type { Project } from '$tim/db/project.js';
import {
  PLAN_API_VERSION,
  type JobResultRecord,
  type ResultRecord,
} from '$tim/plan_server/api_schema.js';
import { createPlanServerClient } from '$tim/plan_server/client.js';

import { createServerTimeConverter } from './runner_result_api.js';

const JOB = '11111111-1111-4111-8111-111111111111';
const HOUR_MS = 60 * 60 * 1000;

describe('result-write', () => {
  let server: PlanServerFixture;
  let project: Project;

  beforeEach(() => {
    server = new PlanServerFixture();
    project = server.addProject('github.com__acme__app', 'App');
  });

  afterEach(() => server.close());

  /** Sends a request at `sentAt`, which can be from a wrong clock. */
  async function post(
    record: ResultRecord | object,
    { sentAt = new Date(), token = server.runner.token, apiVersion = PLAN_API_VERSION } = {}
  ): Promise<{ status: number; error?: string }> {
    const url = `${server.runner.serverUrl.replace('ws:', 'http:')}/tim-runner/api/result-write`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ apiVersion, sentAt: sentAt.toISOString(), record }),
    });
    return {
      status: response.status,
      error: ((await response.json()) as { error?: string }).error,
    };
  }

  function record(values: Partial<JobResultRecord> = {}): JobResultRecord {
    return {
      kind: 'job',
      uuid: JOB,
      projectUuid: project.uuid,
      jobType: 'agent',
      planId: 12,
      planUuid: '22222222-2222-4222-8222-222222222222',
      planTitle: 'Title',
      prUrl: 'https://github.com/acme/app/pull/3',
      prNumber: 3,
      workspacePath: '/laptop/app',
      gitRemote: 'github.com/acme/app',
      buildSha: 'abc',
      buildTime: '2026-01-01',
      binaryPath: '/bin/tim',
      status: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      ...values,
    };
  }

  function stored(uuid = JOB): JobRow {
    return getJobByUuid(server.db, uuid)!;
  }

  function expectNear(time: string | null, expectedMs: number): void {
    expect(Math.abs(Date.parse(time!) - expectedMs)).toBeLessThan(2000);
  }

  test('stores the start, an update, and the end of a job', async () => {
    const client = createPlanServerClient(server.runner);
    await client.writeResult(record());
    const started = stored();
    expect(started).toMatchObject({
      host_id: 'laptop',
      project_id: project.id,
      job_type: 'agent',
      plan_id: 12,
      plan_uuid: '22222222-2222-4222-8222-222222222222',
      plan_title: 'Title',
      pr_url: 'https://github.com/acme/app/pull/3',
      pr_number: 3,
      workspace_path: '/laptop/app',
      git_remote: 'github.com/acme/app',
      build_sha: 'abc',
      build_time: '2026-01-01',
      binary_path: '/bin/tim',
      pid: null,
      status: 'running',
      finished_at: null,
    });

    await client.writeResult(record({ planTitle: 'New title', prUrl: null }));
    expect(stored()).toMatchObject({ plan_title: 'New title', pr_url: null, status: 'running' });

    await client.writeResult(record({ status: 'completed', finishedAt: new Date().toISOString() }));
    expect(stored()).toMatchObject({
      id: started.id,
      status: 'completed',
      started_at: started.started_at,
      created_at: started.created_at,
      finished_at: expect.any(String),
    });
    expect(listRecentJobs(server.db, { projectId: project.id })).toHaveLength(1);
  });

  // AS-5
  test('a repeated or old request does not change an ended job', async () => {
    const ended = record({ status: 'completed', finishedAt: new Date().toISOString() });
    expect(await post(ended)).toMatchObject({ status: 200 });
    const before = stored();
    await Bun.sleep(5);
    expect(await post(ended, { sentAt: new Date(Date.now() - HOUR_MS) })).toMatchObject({
      status: 200,
    });
    expect(await post(record({ planTitle: 'Old title' }))).toMatchObject({ status: 200 });
    expect(stored()).toEqual(before);
    expect(listRecentJobs(server.db)).toHaveLength(1);
  });

  // AS-6
  test('corrects the times of a host clock that is two hours behind', async () => {
    const now = Date.now();
    const hostTime = (offsetMs: number): string =>
      new Date(now - 2 * HOUR_MS + offsetMs).toISOString();
    await post(record({ startedAt: hostTime(-60_000) }), { sentAt: new Date(hostTime(0)) });
    await post(
      record({
        status: 'completed',
        startedAt: hostTime(-60_000),
        finishedAt: hostTime(-10_000),
      }),
      { sentAt: new Date(hostTime(0)) }
    );
    expectNear(stored().started_at, now - 60_000);
    expectNear(stored().created_at, now - 60_000);
    expectNear(stored().finished_at, now - 10_000);
  });

  test('a send that is hours late keeps the real times', async () => {
    const now = Date.now();
    await post(
      record({
        status: 'failed',
        startedAt: new Date(now - 6 * HOUR_MS).toISOString(),
        finishedAt: new Date(now - 5 * HOUR_MS).toISOString(),
      })
    );
    expectNear(stored().started_at, now - 6 * HOUR_MS);
    expectNear(stored().finished_at, now - 5 * HOUR_MS);
  });

  test('createServerTimeConverter moves a time by the difference of the clocks', () => {
    const convert = createServerTimeConverter(
      '2026-01-01T08:00:00.000Z',
      new Date('2026-01-01T10:00:00.250Z')
    );
    expect(convert('2026-01-01T07:30:00.000Z')).toBe('2026-01-01T09:30:00.250Z');
  });

  test('a job of an unknown project has no project', async () => {
    const unknown = '33333333-3333-4333-8333-333333333333';
    expect(await post(record({ projectUuid: unknown }))).toMatchObject({ status: 200 });
    expect(stored().project_id).toBeNull();
    expect(listRecentJobs(server.db, { projectId: 'all' })).toHaveLength(1);
    expect(listRecentJobs(server.db, { projectId: project.id })).toEqual([]);
  });

  // AS-7
  test('a host cannot change a job of the server or of a different host', async () => {
    await post(record());
    const localId = recordJobStart(server.db, { jobType: 'proof', pid: process.pid });
    const local = listRecentJobs(server.db).find((job) => job.id === localId)!;
    const before = listRecentJobs(server.db);

    const token = server.server.addHost('desktop', 'Desktop');
    const ended = { status: 'failed', finishedAt: new Date().toISOString() } as const;
    for (const answer of [
      await post(record(ended), { token }),
      await post(record({ ...ended, uuid: local.uuid })),
    ]) {
      expect(answer).toMatchObject({
        status: 409,
        error: expect.stringContaining('belongs to a different machine'),
      });
    }
    expect(listRecentJobs(server.db)).toEqual(before);
  });

  // AS-2
  test('a check for dead jobs does not change a remote job', async () => {
    await post(record());
    const localId = recordJobStart(server.db, { jobType: 'proof', pid: 999 });
    const changed = reconcileDeadJobs(server.db, { isProcessAlive: () => false });
    expect(changed.map((job) => job.id)).toEqual([localId]);
    expect(stored().status).toBe('running');
  });

  test('refuses a different API version, a pid, and an unknown kind', async () => {
    expect(await post(record(), { apiVersion: PLAN_API_VERSION - 1 })).toMatchObject({
      status: 400,
      error: expect.stringContaining('The plan API versions are different'),
    });
    expect(await post({ ...record(), pid: 5 })).toMatchObject({ status: 400 });
    expect(await post({ ...record(), kind: 'other' })).toMatchObject({ status: 400 });
    expect(listRecentJobs(server.db)).toEqual([]);
  });
});
