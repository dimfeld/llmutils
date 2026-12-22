import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { PlanServerFixture } from '$lib/test-utils/plan_server_fixture.js';
import {
  getJobByUuid,
  listRecentJobs,
  reconcileDeadJobs,
  recordJobStart,
  type JobRow,
} from '$tim/db/job.js';
import { getLatestProofRun, insertProofRun } from '$tim/db/proof_run.js';
import { upsertProofManualCheck } from '$tim/db/proof_manual_check.js';
import type { Project } from '$tim/db/project.js';
import { linkPlanToPr, upsertPrStatus } from '$tim/db/pr_status.js';
import {
  createReview,
  getOrCreateManualReview,
  getReviewByUuid,
  getReviewIssues,
  insertReviewIssues,
  updateReviewIssue,
  type CreateReviewInput,
  type ReviewRow,
} from '$tim/db/review.js';
import { getReviewFiles, replaceReviewFiles } from '$tim/db/review_file.js';
import {
  PLAN_API_VERSION,
  type JobResultRecord,
  type ProofRunResultRecord,
  type ReviewResultRecord,
  type ResultRecord,
  type ReviewTarget,
} from '$tim/plan_server/api_schema.js';
import { createPlanServerClient, type PlanServerClient } from '$tim/plan_server/client.js';
import {
  listPendingShepherdBotTriggers,
  startShepherdBotRun,
  type ShepherdBotTriggerRow,
} from '$tim/db/shepherd_bot.js';
import {
  addFixturePr,
  addWatchedFixturePr,
  fixturePrUrl,
} from '$tim/shepherd_bot/test_fixtures.js';

import { createServerTimeConverter } from './runner_result_api.js';
import { ShepherdBotRunner } from './shepherd_bot.js';

const JOB = '11111111-1111-4111-8111-111111111111';
const HOUR_MS = 60 * 60 * 1000;

describe('result-write', () => {
  let server: PlanServerFixture;
  let project: Project;

  beforeEach(() => {
    server = new PlanServerFixture();
    project = server.addProject('github.com__acme__app', 'App');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    server.close();
  });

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

  function proofRecord(values: Partial<ProofRunResultRecord> = {}): ProofRunResultRecord {
    return {
      kind: 'proof-run',
      runId: '44444444-4444-4444-8444-444444444444',
      planUuid: '55555555-5555-4555-8555-555555555555',
      projectUuid: project.uuid,
      overall: 'failed',
      result: { scenarios: [], runError: 'executor stopped' },
      checkedCommit: 'checked-sha',
      baseCommit: 'base-sha',
      patchFiles: { 'src/a.ts': 'patch-hash' },
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      ...values,
    };
  }

  test('stores and updates a proof run by UUID, without changing its time or adding a row', async () => {
    const original = proofRecord();
    expect(await post(original)).toMatchObject({ status: 200 });
    const first = getLatestProofRun(server.db, original.planUuid)!;
    expect(first).toMatchObject({
      runId: original.runId,
      planUuid: original.planUuid,
      projectId: project.id,
      overall: original.overall,
      result: original.result,
      runError: 'executor stopped',
      checkedCommit: original.checkedCommit,
      baseCommit: original.baseCommit,
      patchFiles: original.patchFiles,
    });
    expectNear(first.createdAt, Date.parse(original.createdAt));

    await Bun.sleep(5);
    const updated = proofRecord({
      result: {
        scenarios: [],
        fixedFailures: [],
        fixLoop: { sessions: 3, stopReason: 'not_a_defect' },
      },
      overall: 'passed_with_gaps',
      createdAt: new Date(Date.now() + HOUR_MS).toISOString(),
    });
    expect(await post(updated)).toMatchObject({ status: 200 });
    expect(getLatestProofRun(server.db, original.planUuid)).toEqual({
      ...first,
      overall: updated.overall,
      result: updated.result,
      runError: null,
    });
    expect(server.db.prepare('SELECT count(*) AS count FROM proof_run').get()).toEqual({
      count: 1,
    });
  });

  test('corrects a fast host clock for a proof run', async () => {
    const now = Date.now();
    const actualCreatedAt = now - 90_000;
    const skew = 60 * 60_000;
    const sentAt = new Date(now + skew);
    const record = proofRecord({ createdAt: new Date(actualCreatedAt + skew).toISOString() });
    expect(await post(record, { sentAt })).toMatchObject({ status: 200 });
    expectNear(getLatestProofRun(server.db, record.planUuid)!.createdAt, actualCreatedAt);
  });

  test('accepts a deleted plan, refuses an unknown project, and refuses a run on another plan', async () => {
    expect(await post(proofRecord({ planUuid: 'deleted-plan-uuid' }))).toMatchObject({
      status: 200,
    });
    const unknownProject = '66666666-6666-4666-8666-666666666666';
    expect(
      await post(proofRecord({ runId: crypto.randomUUID(), projectUuid: unknownProject }))
    ).toMatchObject({ status: 404, error: expect.stringContaining('project of proof run') });
    expect(await post(proofRecord({ planUuid: 'different-plan-uuid' }))).toMatchObject({
      status: 409,
      error: expect.stringContaining('different plan'),
    });
    expect(server.db.prepare('SELECT count(*) AS count FROM proof_run').get()).toEqual({
      count: 1,
    });
  });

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

  // The acceptance scenarios here are those of plan 497.
  describe('shepherd bot trigger', () => {
    let botProjectId: number;

    beforeEach(() => {
      botProjectId = addWatchedFixturePr(server.db, 1);
    });

    function fixJob(values: Partial<JobResultRecord> = {}): JobResultRecord {
      return record({ jobType: 'pr-fix', prUrl: fixturePrUrl(1), prNumber: 1, ...values });
    }

    function endedFixJob(values: Partial<JobResultRecord> = {}): JobResultRecord {
      return fixJob({ status: 'completed', finishedAt: new Date().toISOString(), ...values });
    }

    async function send(value: JobResultRecord): Promise<void> {
      expect(await post(value)).toMatchObject({ status: 200 });
    }

    function pending(): ShepherdBotTriggerRow[] {
      return listPendingShepherdBotTriggers(server.db, botProjectId);
    }

    function disconnect(): void {
      new ShepherdBotRunner(server.db, {
        config: {},
        getSessionManager: () => null,
      }).handleSessionDisconnect({
        sessionInfo: { command: 'pr-fix', linkedPrUrl: fixturePrUrl(1), interactive: false },
      });
    }

    // AS-3
    test('adds one trigger for an end that arrives two times before the disconnect', async () => {
      await send(fixJob());
      expect(pending()).toEqual([]);
      await send(endedFixJob());
      await send(endedFixJob());
      disconnect();

      const triggers = pending();
      expect(triggers).toHaveLength(1);
      expect(triggers[0]).toMatchObject({ kind: 'session_ended', pr_url: fixturePrUrl(1) });
      expect(JSON.parse(triggers[0].details!)).toMatchObject({
        command: 'pr-fix',
        outcome: 'completed',
        jobId: stored().id,
      });
    });

    test('adds a trigger when the first request already has the end', async () => {
      await send(endedFixJob({ status: 'failed' }));
      expect(pending().map(({ details }) => JSON.parse(details!))).toMatchObject([
        { outcome: 'failed' },
      ]);
    });

    // AS-4
    test('a late result adds no second trigger while the first one is pending', async () => {
      await send(fixJob());
      disconnect();
      expect(pending()).toHaveLength(1);
      await send(endedFixJob({ prUrl: `${fixturePrUrl(1)}/files` }));
      expect(pending()).toHaveLength(1);
      expect(stored().status).toBe('completed');
    });

    test('a late result adds a trigger when a run already took the first one', async () => {
      await send(fixJob());
      disconnect();
      const runId = startShepherdBotRun(
        server.db,
        botProjectId,
        pending().map(({ id }) => id)
      );
      expect(runId).not.toBeNull();
      expect(pending()).toEqual([]);

      await send(endedFixJob());
      expect(pending()).toHaveLength(1);
      await send(endedFixJob());
      expect(pending()).toHaveLength(1);
    });

    // AS-5
    test('adds no trigger for a PR that the bot does not watch', async () => {
      addFixturePr(server.db, 2);
      await send(endedFixJob({ prUrl: fixturePrUrl(2), prNumber: 2 }));
      expect(stored().status).toBe('completed');
      expect(pending()).toEqual([]);
    });

    test('an error of the trigger does not reject the job', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      server.db.run('DROP TABLE shepherd_bot_trigger');
      await send(endedFixJob());
      expect(stored().status).toBe('completed');
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Failed to queue a shepherd bot trigger'),
        expect.any(Error)
      );
    });
  });

  // The acceptance scenarios here are those of plan 498.
  describe('review', () => {
    const REVIEW = '44444444-4444-4444-8444-444444444444';
    const PR_URL = 'https://github.com/acme/app/pull/7';
    let planUuid: string;

    beforeEach(async () => {
      planUuid = await server.addPlan(project, 1);
    });

    const CONTENT: NonNullable<ReviewResultRecord['content']> = {
      reviewGuide: '# Guide',
      issues: [
        {
          severity: 'major',
          category: 'bug',
          content: 'First',
          file: 'b.ts',
          line: '4',
          startLine: '2',
          suggestion: 'Fix it',
          source: 'combined',
          side: 'RIGHT',
          annotationKind: null,
          resolved: false,
        },
        {
          severity: 'note',
          category: 'other',
          content: 'Second',
          file: null,
          line: null,
          startLine: null,
          suggestion: null,
          source: null,
          side: null,
          annotationKind: 'behavior-change',
          resolved: false,
        },
      ],
      files: [
        {
          path: 'b.ts',
          oldPath: 'a.ts',
          kind: 'changed',
          changeType: 'renamed',
          patch: '@@ -1 +1 @@',
          oldContent: 'old',
          newContent: 'new',
        },
        {
          path: 'context.ts',
          oldPath: null,
          kind: 'context',
          changeType: null,
          patch: null,
          oldContent: null,
          newContent: 'same',
        },
      ],
    };

    function reviewRecord(values: Partial<ReviewResultRecord> = {}): ReviewResultRecord {
      const now = new Date().toISOString();
      return {
        kind: 'review',
        uuid: REVIEW,
        projectUuid: project.uuid,
        planUuid,
        prUrl: null,
        branch: null,
        baseBranch: 'main',
        reviewedSha: null,
        status: 'in_progress',
        errorMessage: null,
        createdAt: now,
        updatedAt: now,
        content: null,
        ...values,
      };
    }

    function complete(values: Partial<ReviewResultRecord> = {}): ReviewResultRecord {
      return reviewRecord({
        status: 'complete',
        reviewedSha: 'abc',
        content: CONTENT,
        ...values,
      });
    }

    async function send(value: ReviewResultRecord): Promise<void> {
      expect(await post(value)).toMatchObject({ status: 200 });
    }

    function storedReview(): ReviewRow {
      return getReviewByUuid(server.db, REVIEW)!;
    }

    /** The stored content in the shape of a request. */
    function storedContent(): ReviewResultRecord['content'] {
      const review = storedReview();
      return {
        reviewGuide: review.review_guide,
        issues: getReviewIssues(server.db, review.id).map((issue) => ({
          severity: issue.severity,
          category: issue.category,
          content: issue.content,
          file: issue.file,
          line: issue.line,
          startLine: issue.start_line,
          suggestion: issue.suggestion,
          source: issue.source,
          side: issue.side,
          annotationKind: issue.annotationKind ?? null,
          resolved: issue.resolved === 1,
        })),
        files: getReviewFiles(server.db, review.id),
      };
    }

    function reviewCount(): number {
      return (server.db.query('SELECT count(*) AS n FROM review').get() as { n: number }).n;
    }

    // AS-1
    test('stores the start and the complete content', async () => {
      await send(reviewRecord());
      const started = storedReview();
      expect(started).toMatchObject({
        kind: 'generated',
        project_id: project.id,
        plan_uuid: planUuid,
        base_branch: 'main',
        status: 'in_progress',
        review_guide: null,
      });
      await send(complete());
      expect(storedReview()).toMatchObject({
        id: started.id,
        status: 'complete',
        reviewed_sha: 'abc',
        created_at: started.created_at,
      });
      expect(storedContent()).toEqual(CONTENT);
      expect(reviewCount()).toBe(1);
    });

    // AS-3
    test('a second send keeps a resolved, a deleted, and a changed issue', async () => {
      await send(complete());
      const [first, second] = getReviewIssues(server.db, storedReview().id);
      updateReviewIssue(server.db, first.id, { resolved: true, content: 'Edited' });
      server.db.run('DELETE FROM review_issue WHERE id = ?', [second.id]);
      await send(complete());
      expect(getReviewIssues(server.db, storedReview().id)).toMatchObject([
        { id: first.id, resolved: 1, content: 'Edited' },
      ]);

      server.db.run('DELETE FROM review_issue WHERE id = ?', [first.id]);
      await send(complete());
      expect(getReviewIssues(server.db, storedReview().id)).toEqual([]);
      expect(reviewCount()).toBe(1);
    });

    test('issues without a guide text are stored only one time', async () => {
      const record = complete({ content: { ...CONTENT, reviewGuide: null, files: [] } });
      await send(record);
      await send(record);
      expect(storedReview().review_guide).toBeNull();
      expect(getReviewIssues(server.db, storedReview().id)).toHaveLength(2);
    });

    test('an error after the end keeps the content, and an old state changes nothing', async () => {
      await send(complete());
      await send(complete({ status: 'error', errorMessage: 'Shutdown failed' }));
      expect(storedReview()).toMatchObject({ status: 'error', error_message: 'Shutdown failed' });
      expect(storedContent()).toEqual(CONTENT);

      const before = storedReview();
      await send(reviewRecord());
      await send(reviewRecord({ status: 'pending' }));
      expect(storedReview()).toEqual(before);
    });

    // AS-4
    test('stores the error of a failed review', async () => {
      await send(reviewRecord());
      await send(reviewRecord({ status: 'error', errorMessage: 'It failed' }));
      expect(storedReview()).toMatchObject({ status: 'error', error_message: 'It failed' });
    });

    test('a first request with an error and a guide text keeps its content', async () => {
      await send(complete({ status: 'error', errorMessage: 'Shutdown failed' }));
      expect(storedReview().status).toBe('error');
      expect(storedContent()).toEqual(CONTENT);
    });

    test('corrects the times, and keeps the first start time', async () => {
      const now = Date.now();
      const hostTime = (offsetMs: number): string =>
        new Date(now - 2 * HOUR_MS + offsetMs).toISOString();
      const times = { createdAt: hostTime(-60_000), updatedAt: hostTime(-10_000) };
      await post(reviewRecord(times), { sentAt: new Date(hostTime(0)) });
      const { created_at: createdAt } = storedReview();
      expectNear(createdAt, now - 60_000);
      await post(complete(times), { sentAt: new Date(hostTime(5000)) });
      expect(storedReview().created_at).toBe(createdAt);
      expectNear(storedReview().updated_at, now - 15_000);
    });

    // AS-6
    test('refuses a missing project, a missing plan, and a plan of a different project', async () => {
      const other = server.addProject('github.com__acme__other', 'Other');
      const missing = crypto.randomUUID();
      for (const [values, error] of [
        [{ projectUuid: missing, prUrl: PR_URL }, 'The project of review'],
        [{ planUuid: missing }, 'The plan of review'],
        [{ projectUuid: other.uuid }, 'The plan of review'],
      ] as const) {
        expect(await post(complete(values))).toMatchObject({
          status: 404,
          error: expect.stringContaining(error),
        });
      }
      expect(reviewCount()).toBe(0);
      expect(server.db.query('SELECT * FROM review_blob').all()).toEqual([]);
    });

    // AS-2
    test('a PR needs no plan and no PR data on the server', async () => {
      await send(complete({ prUrl: `${PR_URL}/files`, planUuid: crypto.randomUUID() }));
      expect(storedReview()).toMatchObject({
        pr_url: PR_URL,
        pr_status_id: null,
        plan_uuid: null,
      });
      expect(storedContent()).toEqual(CONTENT);
    });

    test('finds the PR data of the server', async () => {
      const prStatusId = addFixturePr(server.db, 2);
      await send(complete({ prUrl: fixturePrUrl(2) }));
      expect(storedReview()).toMatchObject({
        plan_uuid: planUuid,
        pr_status_id: prStatusId,
      });
    });

    test('refuses the UUID of a manual review, and values that are not valid', async () => {
      const prStatusId = addFixturePr(server.db, 2);
      const manual = getOrCreateManualReview(server.db, {
        projectId: project.id,
        prStatusId,
        prUrl: fixturePrUrl(2),
        branch: null,
        baseBranch: null,
        reviewedSha: 'abc',
      });
      expect(await post(complete({ uuid: manual.uuid }))).toMatchObject({ status: 409 });
      expect(getReviewByUuid(server.db, manual.uuid)).toEqual(manual);

      const issue = { ...CONTENT.issues[0], severity: 'huge' };
      const invalid = { ...complete(), content: { ...CONTENT, issues: [issue] } };
      expect(await post(invalid)).toMatchObject({ status: 400 });
      expect(reviewCount()).toBe(1);
    });
  });
});

describe('proof-state', () => {
  let server: PlanServerFixture;
  let client: PlanServerClient;
  let project: Project;
  let planUuid: string;

  beforeEach(async () => {
    server = new PlanServerFixture();
    client = createPlanServerClient(server.runner);
    project = server.addProject('github.com__acme__proof-state', 'Proof state');
    planUuid = await server.addPlan(project, 1);
  });

  afterEach(() => {
    server.close();
  });

  test('returns the newest run, every run time, and manual checks in one answer', async () => {
    const older = insertProofRun(server.db, {
      runId: '11111111-1111-4111-8111-111111111111',
      planUuid,
      projectId: project.id,
      overall: 'failed',
      result: { scenarios: [], runError: 'older run' },
      checkedCommit: 'old',
      baseCommit: 'base',
      patchFiles: { 'src/old.ts': 'old-hash' },
    });
    const newer = insertProofRun(server.db, {
      runId: '22222222-2222-4222-8222-222222222222',
      planUuid,
      projectId: project.id,
      overall: 'passed',
      result: { scenarios: [] },
      checkedCommit: 'new',
      baseCommit: 'base',
      patchFiles: null,
    });
    server.db
      .prepare('UPDATE proof_run SET created_at = ? WHERE run_id = ?')
      .run('2026-01-01T00:00:00.000Z', older.runId);
    server.db
      .prepare('UPDATE proof_run SET created_at = ? WHERE run_id = ?')
      .run('2026-01-02T00:00:00.000Z', newer.runId);
    upsertProofManualCheck(server.db, {
      planUuid,
      projectId: project.id,
      scenarioId: 'AS-1',
      checkTitle: 'Accepted failure',
      kind: 'accepted',
      note: 'Known issue',
      runId: older.runId,
      scenarioCheckedByRunId: older.runId,
      headCommit: 'old',
      baseCommit: 'base',
      patchFiles: null,
    });
    server.db
      .prepare('UPDATE proof_manual_check SET created_at = ? WHERE plan_uuid = ?')
      .run('2026-01-03T00:00:00.000Z', planUuid);

    await expect(client.getProofState({ planUuid })).resolves.toEqual({
      ok: true,
      run: {
        runId: newer.runId,
        overall: 'passed',
        result: { scenarios: [] },
        runError: null,
        checkedCommit: 'new',
        baseCommit: 'base',
        patchFiles: null,
        createdAt: '2026-01-02T00:00:00.000Z',
      },
      runTimes: [
        { runId: older.runId, createdAt: '2026-01-01T00:00:00.000Z' },
        { runId: newer.runId, createdAt: '2026-01-02T00:00:00.000Z' },
      ],
      manualChecks: [
        {
          planUuid,
          scenarioId: 'AS-1',
          checkTitle: 'Accepted failure',
          kind: 'accepted',
          note: 'Known issue',
          runId: older.runId,
          scenarioCheckedByRunId: older.runId,
          headCommit: 'old',
          baseCommit: 'base',
          patchFiles: null,
          createdAt: '2026-01-03T00:00:00.000Z',
        },
      ],
    });
  });

  test('returns empty state for a plan without data and an unknown plan', async () => {
    const emptyPlanUuid = await server.addPlan(project, 2);
    await expect(client.getProofState({ planUuid: emptyPlanUuid })).resolves.toEqual({
      ok: true,
      run: null,
      runTimes: [],
      manualChecks: [],
    });
    await expect(client.getProofState({ planUuid: 'missing-plan' })).resolves.toEqual({
      ok: true,
      run: null,
      runTimes: [],
      manualChecks: [],
    });
  });

  test('refuses a different plan API version', async () => {
    const response = await fetch(
      `${server.runner.serverUrl.replace('ws:', 'http:')}/tim-runner/api/proof-state`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${server.runner.token}` },
        body: JSON.stringify({ apiVersion: PLAN_API_VERSION - 1, planUuid }),
      }
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining('The plan API versions are different'),
    });
  });
});

describe('review-list and review-issue-resolve', () => {
  const PR_URL = 'https://github.com/acme/app/pull/7';
  const BRANCH = 'feature/guide';
  const UNKNOWN = '33333333-3333-4333-8333-333333333333';
  let server: PlanServerFixture;
  let client: PlanServerClient;
  let project: Project;
  let planUuid: string;

  beforeEach(async () => {
    server = new PlanServerFixture();
    client = createPlanServerClient(server.runner);
    project = server.addProject('github.com__acme__app', 'App');
    planUuid = await server.addPlan(project, 1, { title: 'Guide plan' });
    await server.setField(planUuid, 'branch', BRANCH);
  });

  afterEach(() => {
    server.close();
  });

  function addPr(prNumber: number, headBranch = BRANCH): number {
    return upsertPrStatus(server.db, {
      prUrl: `https://github.com/acme/app/pull/${prNumber}`,
      owner: 'acme',
      repo: 'app',
      prNumber,
      title: `Title ${prNumber}`,
      state: 'open',
      draft: false,
      headBranch,
      lastFetchedAt: new Date().toISOString(),
    }).status.id;
  }

  /** Adds a complete review with an open issue, a resolved issue, and a note. */
  function addReview(
    values: Partial<CreateReviewInput>,
    createdAt = new Date().toISOString()
  ): { review: ReviewRow; ids: number[] } {
    const review = createReview(server.db, {
      projectId: project.id,
      reviewGuide: '# Guide',
      status: 'complete',
      createdAt,
      ...values,
    });
    const issues = insertReviewIssues(server.db, {
      reviewId: review.id,
      issues: [
        { severity: 'major', category: 'bug', content: 'Open', file: 'a.ts', line: '4' },
        { severity: 'minor', category: 'style', content: 'Resolved', resolved: true },
        { severity: 'note', category: 'other', content: 'Note' },
      ],
    });
    replaceReviewFiles(server.db, review.id, [
      { path: 'b.ts', kind: 'changed', patch: 'PATCH', oldContent: 'OLD', newContent: 'NEW' },
      { path: 'context.ts', kind: 'context', newContent: 'CONTEXT' },
      { path: 'a.ts', kind: 'changed', patch: 'PATCH' },
    ]);
    return { review, ids: issues.map(({ id }) => id) };
  }

  function issueRows(): unknown[] {
    return server.db.query('SELECT * FROM review_issue ORDER BY id').all();
  }

  test('a plan, a branch, and a PR give the same linked guide, without patches', async () => {
    linkPlanToPr(server.db, planUuid, addPr(7), 'auto');
    const { review, ids } = addReview({ prUrl: PR_URL });
    const { uuid: projectUuid } = project;

    const plan = await client.getReviewGuide({
      target: { projectUuid, planId: 1 },
      selection: 'guide',
    });
    expect(plan).toEqual({
      label: 'plan 1: Guide plan',
      title: 'Guide plan',
      linkedSummary: `Linked PRs: ${PR_URL}`,
      review: { id: review.id, reviewGuide: '# Guide', issueCount: 2, unresolvedCount: 1 },
      issues: [
        {
          id: ids[0],
          severity: 'major',
          category: 'bug',
          content: 'Open',
          file: 'a.ts',
          line: '4',
          start_line: null,
          suggestion: null,
          source: null,
          resolved: 0,
        },
        expect.objectContaining({ id: ids[1], resolved: 1 }),
        expect.objectContaining({ id: ids[2], severity: 'note' }),
      ],
      changedPaths: ['b.ts', 'a.ts'],
    });
    expect(
      await client.getReviewGuide({ target: { projectUuid, branch: BRANCH }, selection: 'guide' })
    ).toEqual(plan);
    // The project of a PR is not necessary, also when the server does not have it.
    for (const target of [{ prUrl: PR_URL }, { prUrl: PR_URL, projectUuid: UNKNOWN }]) {
      expect(await client.getReviewGuide({ target, selection: 'guide' })).toEqual({
        ...plan,
        label: 'PR #7: Title 7',
        title: 'Title 7',
        linkedSummary: 'Linked plans: 1',
      });
    }
  });

  test('a PR includes the guide of its linked plan, but not for the selection `complete`', async () => {
    linkPlanToPr(server.db, planUuid, addPr(7), 'auto');
    const prReview = addReview({ prUrl: PR_URL, reviewGuide: null }, '2026-01-01T00:00:00.000Z');
    const planReview = addReview({ planUuid }, '2026-01-02T00:00:00.000Z');
    addReview({ prUrl: PR_URL, status: 'error' }, '2026-01-03T00:00:00.000Z');
    addReview({ planUuid, reviewGuide: null, status: 'in_progress' });
    server.db.run("UPDATE review SET review_guide = NULL WHERE status = 'error'");

    const guide = await client.getReviewGuide({ target: { prUrl: PR_URL }, selection: 'guide' });
    expect(guide.review?.id).toBe(planReview.review.id);
    // A complete review without a guide text is valid here.
    for (const projectUuid of [undefined, project.uuid, UNKNOWN]) {
      const complete = await client.getReviewGuide({
        target: { prUrl: PR_URL, projectUuid },
        selection: 'complete',
      });
      expect(complete.review).toMatchObject({ id: prReview.review.id, reviewGuide: null });
      expect(complete.issues).toHaveLength(3);
    }
    const other = server.addProject('github.com__acme__other', 'Other');
    expect(
      await client.getReviewGuide({
        target: { prUrl: PR_URL, projectUuid: other.uuid },
        selection: 'complete',
      })
    ).toMatchObject({ review: null });
  });

  test('a target without a guide is not an error', async () => {
    expect(
      await client.getReviewGuide({
        target: { projectUuid: project.uuid, planId: 1 },
        selection: 'guide',
      })
    ).toMatchObject({ label: 'plan 1: Guide plan', review: null, issues: [], changedPaths: [] });
  });

  test('refuses a target that does not exist or is ambiguous', async () => {
    addPr(8, 'feature/two');
    addPr(9, 'feature/two');
    const { uuid: projectUuid } = project;
    const cases: [ReviewTarget, number, string][] = [
      [{ projectUuid: UNKNOWN, planId: 1 }, 404, `Project ${UNKNOWN} is not on the server.`],
      [{ projectUuid, planId: 5 }, 404, 'Plan 5 was not found in the current project.'],
      [
        { projectUuid, branch: 'missing' },
        404,
        'No plan, PR, or review guide found for branch "missing".',
      ],
      [
        { projectUuid, branch: 'feature/two' },
        400,
        'Branch "feature/two" is ambiguous. It matches 0 plan(s) and 2 PR(s); use a plan ID or PR URL.',
      ],
    ];
    for (const [target, status, message] of cases) {
      await expect(client.getReviewGuide({ target, selection: 'guide' })).rejects.toMatchObject({
        status,
        message,
      });
    }
    await expect(
      client.getReviewGuide({ target: { projectUuid, planId: 1 }, selection: 'complete' })
    ).rejects.toMatchObject({ status: 400 });
  });

  test('resolves an issue, and a repeated request changes nothing', async () => {
    const { ids } = addReview({ planUuid });
    const target = { projectUuid: project.uuid, planId: 1 };
    for (let count = 0; count < 2; count += 1) {
      expect(await client.resolveReviewIssue({ issueId: ids[0], resolved: true, target })).toEqual({
        id: ids[0],
        resolved: 1,
      });
    }
    expect(issueRows()).toMatchObject([{ resolved: 1 }, { resolved: 1 }, { resolved: 0 }]);
    expect(await client.resolveReviewIssue({ issueId: ids[0], resolved: false })).toEqual({
      id: ids[0],
      resolved: 0,
    });
  });

  test('refuses a resolve that is not valid, and changes nothing', async () => {
    const old = addReview({ planUuid }, '2026-01-01T00:00:00.000Z');
    const latest = addReview({ planUuid });
    await server.addPlan(project, 2, { title: 'No guide' });
    const before = issueRows();
    const target = { projectUuid: project.uuid, planId: 1 };
    const cases: [Parameters<PlanServerClient['resolveReviewIssue']>[0], number, string][] = [
      [{ issueId: 999, resolved: true }, 404, 'Review issue 999 was not found.'],
      [{ issueId: latest.ids[2], resolved: true }, 400, 'Notes cannot be resolved.'],
      [
        { issueId: old.ids[0], resolved: true, target },
        409,
        `Review issue ${old.ids[0]} does not belong to latest review #${latest.review.id}.`,
      ],
      [
        { issueId: old.ids[0], resolved: true, target: { ...target, planId: 2 } },
        404,
        'No stored review guide found for plan 2: No guide.',
      ],
    ];
    for (const [request, status, message] of cases) {
      await expect(client.resolveReviewIssue(request)).rejects.toMatchObject({ status, message });
    }
    expect(issueRows()).toEqual(before);
  });
});
