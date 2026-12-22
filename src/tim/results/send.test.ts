import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { PlanServerFixture } from '../../lib/test-utils/plan_server_fixture.js';
import { waitUntil } from '../../lib/test-utils/runner_connection.js';
import { warn } from '../../logging.js';
import { openDatabase } from '../db/database.js';
import {
  getJobById,
  getJobByUuid,
  listRecentJobs,
  markJobFinished,
  recordJobStart,
  updateJobFromSessionInfo,
} from '../db/job.js';
import { nonSyncedUpsertPlan } from '../db/plan.js';
import { getOrCreateProject } from '../db/project.js';
import {
  insertProofRun,
  readLatestProofRun,
  readProofRunByRunId,
  updateProofRunResult,
} from '../db/proof_run.js';
import {
  createReview,
  getReviewByUuid,
  getReviewIssues,
  insertReviewIssues,
  updateReview,
  type ReviewRow,
} from '../db/review.js';
import { getReviewFiles, replaceReviewFiles } from '../db/review_file.js';
import { createPlanServerClient } from '../plan_server/client.js';
import { attachPlanServer } from '../plan_server/mode.js';
import { getPendingResult, listPendingResults } from './pending.js';
import { sendPendingResults, sendResultsInBackground } from './send.js';

vi.mock('../../logging.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../logging.js')>()),
  warn: vi.fn(),
}));

describe('the send of pending results', () => {
  let server: PlanServerFixture;
  let db: Database;

  beforeEach(() => {
    vi.mocked(warn).mockClear();
    server = new PlanServerFixture();
    db = openDatabase(':memory:');
    server.attach(db);
  });

  afterEach(() => {
    db.close(false);
    server.close();
  });

  function startJob(title = 'Title'): { id: number; uuid: string } {
    const id = recordJobStart(db, { jobType: 'agent', planTitle: title, pid: process.pid });
    return { id, uuid: getJobById(db, id)!.uuid };
  }

  /** Makes a job that the server refuses, because it belongs to the server. */
  function startRefusedJob(): string {
    const { uuid } = startJob('Refused');
    const id = recordJobStart(server.db, { jobType: 'proof' });
    server.db.run('UPDATE job SET uuid = ? WHERE id = ?', [uuid, id]);
    return uuid;
  }

  function warnings(): string[] {
    return vi.mocked(warn).mock.calls.map((call) => call.join(' '));
  }

  describe('proof runs', () => {
    let projectId: number;
    let projectUuid: string;

    beforeEach(async () => {
      const serverProject = server.addProject('github.com__acme__proof', 'Proof');
      const localProject = getOrCreateProject(db, serverProject.repository_id, {
        origin: 'created',
        uuid: serverProject.uuid,
      });
      projectId = localProject.id;
      projectUuid = serverProject.uuid;
      await server.adoptLocalData(db);
    });

    test('sends inserts and updates, with one server row and its original time', async () => {
      const runId = crypto.randomUUID();
      const planUuid = crypto.randomUUID();
      const run = insertProofRun(db, {
        runId,
        planUuid,
        projectId,
        overall: 'failed',
        result: {
          scenarios: [{ id: 'AS-1', source: 'acceptance', title: 'Scenario', checks: [] }],
        },
        checkedCommit: 'checked-sha',
        baseCommit: 'base-sha',
        patchFiles: { 'src/a.ts': 'patch-hash' },
      });
      expect(getPendingResult(db, 'proof-run', runId)?.version).toBe(1);
      const result = {
        scenarios: [{ id: 'AS-1', source: 'acceptance' as const, title: 'Scenario', checks: [] }],
        fixedFailures: [],
        fixLoop: { sessions: 2, stopReason: 'no_change' as const },
      };
      updateProofRunResult(db, run, 'passed', result);
      expect(getPendingResult(db, 'proof-run', runId)?.version).toBe(2);
      expect(await sendPendingResults(db)).toEqual({ sent: 1, pending: 0, refused: 0 });

      const stored = readLatestProofRun(server.db, planUuid);
      expect(stored).toMatchObject({
        run: {
          runId,
          planUuid,
          projectId: expect.any(Number),
          overall: 'passed',
          result,
          checkedCommit: 'checked-sha',
          baseCommit: 'base-sha',
          patchFiles: { 'src/a.ts': 'patch-hash' },
        },
      });
      expect(stored?.run?.createdAt).toBeTruthy();
      const firstServerTime = stored?.run?.createdAt;
      expect(Math.abs(Date.parse(firstServerTime!) - Date.parse(run.createdAt))).toBeLessThan(2000);

      updateProofRunResult(db, run, 'passed', result);
      expect(await sendPendingResults(db)).toEqual({ sent: 1, pending: 0, refused: 0 });
      expect(readLatestProofRun(server.db, planUuid)?.run?.createdAt).toBe(firstServerTime);
      expect(server.db.prepare('SELECT count(*) AS count FROM proof_run').get()).toEqual({
        count: 1,
      });
      expect(server.requests.filter((action) => action === 'result-write')).toHaveLength(2);
    });

    test('corrects a fast host clock so a late run does not become newest', async () => {
      const planUuid = crypto.randomUUID();
      const serverRun = insertProofRun(server.db, {
        runId: crypto.randomUUID(),
        planUuid,
        projectId: getOrCreateProject(server.db, 'github.com__acme__proof', { origin: 'created' })
          .id,
        overall: 'passed',
        result: { scenarios: [] },
        checkedCommit: null,
        baseCommit: null,
      });
      const actualCreatedAt = new Date(Date.now() - 6 * 60_000).toISOString();
      const run = insertProofRun(db, {
        runId: crypto.randomUUID(),
        planUuid,
        projectId,
        overall: 'failed',
        result: { scenarios: [] },
        checkedCommit: null,
        baseCommit: null,
      });
      db.prepare('UPDATE proof_run SET created_at = ? WHERE run_id = ?').run(
        actualCreatedAt,
        run.runId
      );
      const hostNow = new Date(Date.now() + 60 * 60_000);
      // The send uses sentAt from the host clock; skew the row by the same amount.
      db.prepare('UPDATE proof_run SET created_at = ? WHERE run_id = ?').run(
        new Date(Date.parse(actualCreatedAt) + 60 * 60_000).toISOString(),
        run.runId
      );
      const client = createPlanServerClient(server.runner, async (url, init) => {
        const body = JSON.parse(String(init?.body)) as { sentAt: string };
        body.sentAt = hostNow.toISOString();
        return fetch(url, { ...init, body: JSON.stringify(body) });
      });
      attachPlanServer(db, client);
      expect(await sendPendingResults(db)).toMatchObject({ sent: 1 });
      expect(readLatestProofRun(server.db, planUuid)?.run?.runId).toBe(serverRun.runId);
      const corrected = readProofRunByRunId(server.db, run.runId);
      expect(corrected && 'run' in corrected ? corrected.run.createdAt : null).toBeTruthy();
      expect(
        Math.abs(
          Date.parse(corrected && 'run' in corrected ? corrected.run.createdAt : '') -
            Date.parse(actualCreatedAt)
        )
      ).toBeLessThan(2000);
    });

    test('keeps a refused unknown project pending with the server error', async () => {
      const unknownProjectId = getOrCreateProject(db, 'github.com__acme__unknown-proof', {
        origin: 'created',
      }).id;
      const run = insertProofRun(db, {
        runId: crypto.randomUUID(),
        planUuid: crypto.randomUUID(),
        projectId: unknownProjectId,
        overall: 'passed',
        result: { scenarios: [] },
        checkedCommit: null,
        baseCommit: null,
      });
      expect(await sendPendingResults(db, { retry: false })).toEqual({
        sent: 0,
        pending: 0,
        refused: 1,
      });
      expect(getPendingResult(db, 'proof-run', run.runId)?.last_error).toContain(
        'The project of proof run'
      );
      expect(warnings()).toEqual([expect.stringContaining(run.runId)]);
    });
  });

  test('sends the start and the end of a job', async () => {
    const { id, uuid } = startJob();
    expect(await sendPendingResults(db)).toEqual({ sent: 1, pending: 0, refused: 0 });
    expect(getJobByUuid(server.db, uuid)).toMatchObject({ status: 'running', host_id: 'laptop' });
    expect(await sendPendingResults(db)).toEqual({ sent: 0, pending: 0, refused: 0 });
    markJobFinished(db, id, 'failed');
    await sendResultsInBackground(db);
    expect(getJobByUuid(server.db, uuid)?.status).toBe('failed');
    expect(listPendingResults(db)).toEqual([]);
    // The server never has a pending result.
    expect(listPendingResults(server.db)).toEqual([]);
    expect(server.requests).toEqual(['result-write', 'result-write']);
  });

  test('without a plan server, there is no request', async () => {
    const local = openDatabase(':memory:');
    recordJobStart(local, { jobType: 'agent' });
    expect(await sendPendingResults(local)).toEqual({ sent: 0, pending: 0, refused: 0 });
    await sendResultsInBackground(local);
    local.close(false);
    expect(server.requests).toEqual([]);
  });

  test('a change during a send stays pending', async () => {
    const { id, uuid } = startJob();
    server.beforeRequest = () => {
      server.beforeRequest = null;
      updateJobFromSessionInfo(db, id, { planTitle: 'New title' });
    };
    expect(await sendPendingResults(db)).toEqual({ sent: 0, pending: 1, refused: 0 });
    expect(getJobByUuid(server.db, uuid)?.plan_title).toBe('Title');
    expect(await sendPendingResults(db)).toEqual({ sent: 1, pending: 0, refused: 0 });
    expect(getJobByUuid(server.db, uuid)?.plan_title).toBe('New title');
  });

  test('a background call during a send starts one more send', async () => {
    const { id, uuid } = startJob();
    let current = 0;
    let highest = 0;
    server.beforeRequest = async () => {
      current += 1;
      highest = Math.max(highest, current);
      await Bun.sleep(30);
      current -= 1;
    };
    void sendResultsInBackground(db);
    await waitUntil(() => server.requests.length === 1);
    updateJobFromSessionInfo(db, id, { planTitle: 'New title' });
    const calls = [1, 2, 3].map(() => sendResultsInBackground(db));
    await Promise.all(calls);
    expect(getJobByUuid(server.db, uuid)?.plan_title).toBe('New title');
    expect(server.requests).toHaveLength(2);
    expect(highest).toBe(1);
  });

  test('a server that is down keeps the entries, without a warning, until a later send', async () => {
    const jobs = [startJob(), startJob()];
    server.mode = 'down';
    expect(await sendPendingResults(db)).toEqual({ sent: 0, pending: 2, refused: 0 });
    // It stops at the first record, but tries that record again.
    expect(server.requests.length).toBeGreaterThan(1);
    server.requests.length = 0;
    expect(await sendPendingResults(db, { retry: false })).toMatchObject({ pending: 2 });
    await sendResultsInBackground(db);
    expect(server.requests).toHaveLength(2);
    expect(listPendingResults(db).map((entry) => entry.last_error)).toEqual([null, null]);
    expect(warnings()).toEqual([]);

    server.mode = 'normal';
    expect(await sendPendingResults(db)).toEqual({ sent: 2, pending: 0, refused: 0 });
    for (const { uuid } of jobs) expect(getJobByUuid(server.db, uuid)).not.toBeNull();
  });

  test('a refused record gives one warning and does not stop the next one', async () => {
    const refused = startRefusedJob();
    const { uuid } = startJob();
    expect(await sendPendingResults(db)).toEqual({ sent: 1, pending: 0, refused: 1 });
    expect(getJobByUuid(server.db, uuid)).not.toBeNull();
    expect(getPendingResult(db, 'job', refused)?.last_error).toContain('different machine');
    expect(await sendPendingResults(db)).toEqual({ sent: 0, pending: 0, refused: 1 });
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain(refused);

    server.db.run('DELETE FROM job WHERE uuid = ?', [refused]);
    expect(await sendPendingResults(db)).toEqual({ sent: 1, pending: 0, refused: 0 });
  });

  test('a lost answer and a second send make one row', async () => {
    let lost = 0;
    attachPlanServer(
      db,
      createPlanServerClient(server.runner, async (url, init) => {
        const response = await fetch(url, init);
        if (lost++ === 0) throw new Error('Connection lost');
        return response;
      })
    );
    const { uuid } = startJob();
    expect(await sendPendingResults(db, { retry: false })).toMatchObject({ pending: 1 });
    const stored = getJobByUuid(server.db, uuid)!;
    expect(await sendPendingResults(db)).toMatchObject({ sent: 1 });
    expect(listRecentJobs(server.db)).toHaveLength(1);
    expect(getJobByUuid(server.db, uuid)).toMatchObject({
      id: stored.id,
      started_at: stored.started_at,
    });
  });

  test('an entry without a local row is deleted', async () => {
    startJob();
    db.run('DELETE FROM job');
    expect(await sendPendingResults(db)).toEqual({ sent: 0, pending: 0, refused: 0 });
    expect(listPendingResults(db)).toEqual([]);
    expect(server.requests).toEqual([]);
  });

  test('`kinds` limits the send', async () => {
    startJob();
    expect(await sendPendingResults(db, { kinds: [] })).toEqual({
      sent: 0,
      pending: 0,
      refused: 0,
    });
    expect(await sendPendingResults(db, { kinds: ['job'] })).toMatchObject({ sent: 1 });
  });

  test('an abort keeps the entry, without a warning or an error', async () => {
    const { uuid } = startJob();
    server.mode = 'hang';
    const controller = new AbortController();
    const send = sendPendingResults(db, { signal: controller.signal });
    await waitUntil(() => server.requests.length === 1);
    controller.abort();
    expect(await send).toEqual({ sent: 0, pending: 1, refused: 0 });
    expect(getPendingResult(db, 'job', uuid)).toMatchObject({ version: 1, last_error: null });
    expect(warnings()).toEqual([]);
  });

  test('a send with a result does not wait for a background send, and is not stopped by it', async () => {
    const { id, uuid } = startJob();
    server.mode = 'hang';
    const controller = new AbortController();
    const background = sendResultsInBackground(db, { signal: controller.signal });
    await waitUntil(() => server.requests.length === 1);
    markJobFinished(db, id, 'completed');
    server.mode = 'normal';
    const send = sendPendingResults(db);
    controller.abort();
    expect(await send).toEqual({ sent: 1, pending: 0, refused: 0 });
    await background;
    expect(getJobByUuid(server.db, uuid)?.status).toBe('completed');
  });

  describe('review guides', () => {
    const PLAN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    let projectId: number;

    beforeEach(async () => {
      projectId = getOrCreateProject(db, 'github.com__acme__app', { origin: 'created' }).id;
      nonSyncedUpsertPlan(db, projectId, { uuid: PLAN, planId: 1, title: 'Plan' });
      await server.adoptLocalData(db);
    });

    function startReview(): ReviewRow {
      return createReview(db, { projectId, planUuid: PLAN, status: 'in_progress' });
    }

    function completeReview(review: ReviewRow): void {
      replaceReviewFiles(db, review.id, [
        { path: 'a.ts', kind: 'changed', patch: '+é', oldContent: '', newContent: 'é'.repeat(500) },
      ]);
      insertReviewIssues(db, {
        reviewId: review.id,
        issues: [{ severity: 'major', category: 'bug', content: 'Bug' }],
      });
      updateReview(db, review.id, { status: 'complete', reviewGuide: '# Guide' });
    }

    // AS-6
    test('a refused review of a deleted plan does not stop a job', async () => {
      const review = startReview();
      completeReview(review);
      const { uuid: jobUuid } = startJob();
      server.db.run('DELETE FROM plan');
      expect(await sendPendingResults(db)).toEqual({ sent: 1, pending: 0, refused: 1 });
      expect(getJobByUuid(server.db, jobUuid)).not.toBeNull();
      expect(getReviewByUuid(server.db, review.uuid)).toBeNull();
      expect(getPendingResult(db, 'review', review.uuid)?.last_error).toContain('The plan of');
      expect(warnings()).toEqual([expect.stringContaining(review.uuid)]);

      // A refresh deletes the plan here too, and thus the review.
      db.run('DELETE FROM plan');
      expect(await sendPendingResults(db)).toEqual({ sent: 0, pending: 0, refused: 0 });
      expect(listPendingResults(db)).toEqual([]);
    });

    // AS-7
    test('a review above the size limit is sent without file contents, with one warning', async () => {
      const review = startReview();
      completeReview(review);
      // The content has 500 characters and 1000 bytes.
      const options = { maxReviewBytes: 1200, retry: false };
      server.mode = 'down';
      await sendPendingResults(db, options);
      server.mode = 'normal';
      expect(await sendPendingResults(db, options)).toMatchObject({ sent: 1 });

      const stored = getReviewByUuid(server.db, review.uuid)!;
      expect(stored.review_guide).toBe('# Guide');
      expect(getReviewIssues(server.db, stored.id)).toHaveLength(1);
      expect(getReviewFiles(server.db, stored.id)).toMatchObject([
        { path: 'a.ts', patch: '+é', oldContent: null, newContent: null },
      ]);
      expect(warnings()).toEqual([expect.stringContaining('without the contents of the files')]);
    });

    test('a review below the size limit is sent with file contents', async () => {
      const review = startReview();
      completeReview(review);
      await sendPendingResults(db, { maxReviewBytes: 5000 });
      const stored = getReviewByUuid(server.db, review.uuid)!;
      expect(getReviewFiles(server.db, stored.id)).toEqual(getReviewFiles(db, review.id));
      expect(warnings()).toEqual([]);
    });

    test('the issues of a review in progress are not sent before its end', async () => {
      const review = startReview();
      insertReviewIssues(db, {
        reviewId: review.id,
        issues: [{ severity: 'major', category: 'bug', content: 'Bug' }],
      });
      await sendPendingResults(db);
      const stored = getReviewByUuid(server.db, review.uuid)!;
      expect(stored.status).toBe('in_progress');
      expect(getReviewIssues(server.db, stored.id)).toEqual([]);

      // Only the guide failed, so the review has no guide text.
      updateReview(db, review.id, { status: 'complete', reviewGuide: null });
      await sendPendingResults(db);
      expect(getReviewByUuid(server.db, review.uuid)).toMatchObject({ status: 'complete' });
      expect(getReviewIssues(server.db, stored.id)).toHaveLength(1);
    });
  });

  test('a background send never rejects, also when the database is closed', async () => {
    startJob();
    server.beforeRequest = () => db.close(false);
    await sendResultsInBackground(db);
    await sendResultsInBackground(db);
    expect(warnings()).toEqual([]);
  });
});
