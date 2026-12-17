import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { constructGitHubRepositoryId } from '$common/github/pull_requests.js';
import { REVIEW_GUIDE_COMMENT_PROJECT_SETTING_KEY } from '$common/github/review_guide_comment_setting.js';
import { AUTO_REVIEW_MARKER } from '$common/github/review_guide_comment_marker.js';
import { appendIssuesToBody } from '$common/github/pr_reviews.js';
import { openDatabase } from '$tim/db/database.js';
import { listRecentInboxItems, markInboxItemsRead } from '$tim/db/inbox_item.js';
import { getJobById, markJobFinished, recordJobStart } from '$tim/db/job.js';
import {
  getPrDraftPreparation,
  requestPrDraftPreparations,
  updatePrDraftPreparation,
  type PrDraftPreparationRow,
} from '$tim/db/pr_draft_preparation.js';
import { storePrFixItems } from '$tim/db/pr_fix_item.js';
import {
  createPrReviewGuideRun,
  getExistingReviewParts,
  getLatestReviewRun,
  updatePrReviewGuideRun,
} from '$tim/db/pr_review_guide_run.js';
import { getPrShepherd, removePrShepherd } from '$tim/db/pr_shepherd.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import {
  addFixturePr,
  FAILING_CHECKS,
  FIXTURE_OWNER,
  FIXTURE_REPO,
  fixtureDecision,
  fixturePrUrl,
  unresolvedThread,
} from '$tim/shepherd_bot/test_fixtures.js';

import {
  DraftPreparationRunner,
  retryDraftPreparation,
  type DraftPreparationSessionManager,
} from './draft_preparation.js';
import { isPrLaunching, resetLaunchLockState, setPrLaunchLock } from './launch_lock.js';
import type { SpawnTargetProcessResult } from './plan_actions.js';
import type { startMissingReviewParts } from './review_guide_comment_trigger.js';

type FixtureOptions = NonNullable<Parameters<typeof addFixturePr>[2]>;

const ALIVE_PID = 1001;
const DEAD_PID = 1002;
const isProcessAlive = (pid: number): boolean => pid === ALIVE_PID;

describe('lib/server/draft_preparation', () => {
  let db: Database;
  let projectId: number;
  let now: Date;
  let workspacePath: string | null;
  let reviewGuideComments: boolean;
  let activeSessionUrls: Set<string>;
  let runner: DraftPreparationRunner;
  /** The state of each PR, as given to the fixture. */
  let prs: Map<number, FixtureOptions>;
  /** Changes that only the next refresh of the PR shows. */
  let onGitHub: Map<number, FixtureOptions>;

  const startReviewParts = vi.fn<typeof startMissingReviewParts>();
  const startFix = vi.fn<(prUrl: string, cwd: string) => Promise<SpawnTargetProcessResult>>();
  const refreshPr = vi.fn<(prUrl: string) => Promise<void>>();
  const emitPrUpdate = vi.fn();
  const emitInboxUpdate = vi.fn();

  const sessionManager: DraftPreparationSessionManager = {
    hasActiveSessionForPr: (url: string) => ({ active: activeSessionUrls.has(url) }),
    emitPrUpdate,
    hasPrUpdateListeners: () => true,
    emitInboxUpdate,
    hasInboxUpdateListeners: () => true,
  };

  beforeEach(() => {
    db = openDatabase(':memory:');
    projectId = getOrCreateProject(db, constructGitHubRepositoryId(FIXTURE_OWNER, FIXTURE_REPO)).id;
    now = new Date();
    workspacePath = '/workspaces/primary';
    reviewGuideComments = false;
    activeSessionUrls = new Set();
    prs = new Map();
    onGitHub = new Map();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    emitPrUpdate.mockReset();
    emitInboxUpdate.mockReset();
    startReviewParts.mockReset();
    startReviewParts.mockImplementation(async (database, pr, _cwd, wanted) => {
      const existing = getExistingReviewParts(database, pr.prUrl, { isProcessAlive });
      const parts = {
        guide: wanted.guide && !existing.guide,
        review: wanted.review && !existing.review,
      };
      if (!parts.guide && !parts.review) {
        return { status: 'nothing_to_do' };
      }
      const run = createPrReviewGuideRun(database, {
        prUrl: pr.prUrl,
        guideStatus: parts.guide ? 'running' : null,
        reviewStatus: parts.review ? 'running' : null,
        pid: ALIVE_PID,
      });
      return { status: 'started', runId: run.id, parts };
    });
    startFix.mockReset();
    startFix.mockResolvedValue({ success: true });
    refreshPr.mockReset();
    refreshPr.mockImplementation(async (prUrl) => {
      const prNumber = Number(prUrl.split('/').at(-1));
      const changes = onGitHub.get(prNumber);
      if (changes) {
        onGitHub.delete(prNumber);
        changePr(prNumber, changes);
      }
    });
    runner = createRunner();
  });

  afterEach(() => {
    runner.stop();
    resetLaunchLockState();
    vi.restoreAllMocks();
    db.close(false);
  });

  function createRunner(): DraftPreparationRunner {
    return new DraftPreparationRunner(db, {
      getSessionManager: () => sessionManager,
      startReviewParts,
      startFix,
      refreshPr,
      loadConfig: async () => ({ githubWebhooks: { reviewGuideComments } }) as never,
      getWorkspacePath: () => workspacePath,
      isProcessAlive,
      now: () => now,
    });
  }

  function changePr(prNumber: number, changes: FixtureOptions): number {
    const options = { ...prs.get(prNumber), ...changes };
    prs.set(prNumber, options);
    return addFixturePr(db, prNumber, options);
  }

  function addDraft(prNumber: number, options: FixtureOptions = {}): number {
    return changePr(prNumber, { draft: true, ...options });
  }

  function request(prNumbers: number[], batchId = 'batch'): void {
    requestPrDraftPreparations(db, {
      prStatusIds: prNumbers.map((prNumber) => addDraft(prNumber, prs.get(prNumber))),
      projectId,
      planUuid: 'plan',
      batchId,
      agentEndedAt: now.toISOString(),
    });
  }

  function get(prNumber: number): PrDraftPreparationRow {
    return getPrDraftPreparation(db, addFixturePr(db, prNumber, prs.get(prNumber)))!;
  }

  function states(...prNumbers: number[]): string[] {
    return prNumbers.map((prNumber) => get(prNumber).state);
  }

  function endReview(
    prNumber: number,
    result: { error?: string; threads?: string[]; guideFailed?: boolean } = {}
  ): void {
    const run = getLatestReviewRun(db, fixturePrUrl(prNumber))!;
    updatePrReviewGuideRun(db, run.id, {
      reviewStatus: result.error ? 'failed' : 'posted',
      ...(run.guide_status ? { guideStatus: result.guideFailed ? 'failed' : 'posted' } : {}),
      error: result.error ?? null,
    });
    if (result.threads) {
      onGitHub.set(prNumber, { reviewThreads: result.threads.map(unresolvedThread) });
    }
  }

  function startedFixes(): number[] {
    return startFix.mock.calls.map(([url]) => Number(url.split('/').at(-1)));
  }

  /** Record the job of the fix session and make the session visible, as the real one does. */
  function runFixJob(prNumber: number, pid = ALIVE_PID): number {
    resetLaunchLockState();
    return recordJobStart(db, {
      projectId,
      jobType: 'pr-fix',
      prUrl: fixturePrUrl(prNumber),
      pid,
    });
  }

  function endFix(prNumber: number, status: 'completed' | 'failed' = 'completed'): void {
    markJobFinished(db, runFixJob(prNumber), status);
  }

  /** A split whose original PR 1 is at the tip: 2 <- 3 <- 1. */
  function addSplit(): void {
    addDraft(1, { base: 'slice-2', head: 'plan' });
    addDraft(2, { head: 'slice-1' });
    addDraft(3, { base: 'slice-1', head: 'slice-2' });
    request([1, 2, 3]);
  }

  async function reviewSplit(): Promise<void> {
    addSplit();
    await runner.tick();
    for (const prNumber of [1, 2, 3]) {
      endReview(prNumber, { threads: [`t${prNumber}`] });
    }
    await runner.tick();
  }

  describe('one PR', () => {
    test('runs the review and then one unattended fix session, without regard to CI', async () => {
      const id = addDraft(1, FAILING_CHECKS);
      request([1]);

      await runner.tick();
      expect(get(1)).toMatchObject({ state: 'reviewing', review_attempts: 1 });
      expect(startReviewParts).toHaveBeenCalledWith(
        db,
        { prUrl: fixturePrUrl(1), prNumber: 1 },
        '/workspaces/primary',
        { guide: false, review: true }
      );
      expect(getPrShepherd(db, id)).toMatchObject({
        source: 'auto',
        removed_at: null,
        bot_enabled_at: null,
      });

      await runner.tick();
      expect(get(1).state).toBe('reviewing');

      endReview(1, { threads: ['t1'] });
      await runner.tick();
      expect(get(1)).toMatchObject({ state: 'fixing', fix_started_at: null });

      await runner.tick();
      expect(startFix).toHaveBeenCalledWith(fixturePrUrl(1), '/workspaces/primary');
      expect(get(1).fix_started_at).toBe(now.toISOString());
      expect(isPrLaunching(fixturePrUrl(1))).toBe(true);

      const jobId = runFixJob(1);
      await runner.tick();
      expect(get(1).state).toBe('fixing');

      markJobFinished(db, jobId, 'completed');
      refreshPr.mockClear();
      await runner.tick();
      expect(refreshPr).toHaveBeenCalledWith(fixturePrUrl(1));
      expect(get(1)).toMatchObject({
        state: 'prepared',
        error: null,
        prepared_at: now.toISOString(),
      });

      await runner.tick();
      expect(startFix).toHaveBeenCalledTimes(1);
      expect(startReviewParts).toHaveBeenCalledTimes(1);
      expect(emitPrUpdate).toHaveBeenCalledWith([fixturePrUrl(1)], [projectId]);
    });

    test('is prepared without a fix session when the review found nothing', async () => {
      request([1]);
      await runner.tick();
      endReview(1);
      onGitHub.set(1, {
        reviews: [
          {
            author: 'tim[bot]',
            state: 'COMMENTED',
            body: `${AUTO_REVIEW_MARKER}\nNo issues found.`,
            submittedAt: '2026-01-02T00:00:00.000Z',
          },
        ],
      });
      await runner.tick();

      expect(get(1).state).toBe('prepared');
      expect(startFix).not.toHaveBeenCalled();
    });

    test('issues in the body of the automatic review are feedback', async () => {
      request([1]);
      await runner.tick();
      endReview(1);
      onGitHub.set(1, {
        reviews: [
          {
            author: 'tim[bot]',
            state: 'COMMENTED',
            body: appendIssuesToBody(AUTO_REVIEW_MARKER, [
              { id: 1, file: null, line: null, start_line: null, content: 'x', suggestion: null },
            ]),
            submittedAt: '2026-01-02T00:00:00.000Z',
          },
        ],
      });
      await runner.tick();

      expect(get(1).state).toBe('fixing');
    });

    test('threads that wait for a decision are no feedback', async () => {
      request([1]);
      storePrFixItems(db, fixturePrUrl(1), [fixtureDecision('t1')]);
      await runner.tick();
      endReview(1, { threads: ['t1'] });
      await runner.tick();

      expect(get(1).state).toBe('prepared');
    });

    test.each([
      { machine: true, project: true, guide: true },
      { machine: false, project: true, guide: false },
      { machine: true, project: false, guide: false },
    ])(
      'the guide follows its settings (machine $machine, project $project)',
      async ({ machine, project, guide }) => {
        reviewGuideComments = machine;
        setProjectSetting(db, projectId, REVIEW_GUIDE_COMMENT_PROJECT_SETTING_KEY, {
          enabled: project,
        });
        request([1]);
        await runner.tick();
        expect(startReviewParts.mock.calls[0][3]).toEqual({ guide, review: true });
      }
    );

    test('a failed guide does not fail the preparation', async () => {
      reviewGuideComments = true;
      setProjectSetting(db, projectId, REVIEW_GUIDE_COMMENT_PROJECT_SETTING_KEY, { enabled: true });
      request([1]);
      await runner.tick();
      endReview(1, { guideFailed: true });
      await runner.tick();
      expect(get(1).state).toBe('prepared');
    });

    test('uses a review that exists or that another process runs', async () => {
      request([1]);
      const run = createPrReviewGuideRun(db, {
        prUrl: fixturePrUrl(1),
        guideStatus: null,
        reviewStatus: 'running',
        pid: ALIVE_PID,
      });
      await runner.tick();
      expect(get(1)).toMatchObject({ state: 'reviewing', review_attempts: 0 });

      updatePrReviewGuideRun(db, run.id, { reviewStatus: 'posted' });
      await runner.tick();
      expect(get(1).state).toBe('prepared');
    });

    test('fails with the error of the run after two failed reviews', async () => {
      request([1]);
      await runner.tick();
      endReview(1, { error: 'first error' });
      await runner.tick();
      expect(get(1)).toMatchObject({ state: 'reviewing', review_attempts: 2 });

      endReview(1, { error: 'No GitHub App token' });
      await runner.tick();
      expect(get(1)).toMatchObject({ state: 'failed', error: 'No GitHub App token' });
      expect(startReviewParts).toHaveBeenCalledTimes(2);
    });

    test('a review process that dies gives a general error', async () => {
      request([1]);
      for (let attempt = 0; attempt < 2; attempt++) {
        await runner.tick();
        const run = getLatestReviewRun(db, fixturePrUrl(1))!;
        updatePrReviewGuideRun(db, run.id, { pid: DEAD_PID });
      }
      await runner.tick();
      expect(get(1)).toMatchObject({
        state: 'failed',
        error: 'The review process stopped before it posted the review',
      });
    });

    test('fails without a primary workspace', async () => {
      workspacePath = null;
      request([1]);
      await runner.tick();
      expect(get(1)).toMatchObject({
        state: 'failed',
        error: 'The project has no primary workspace',
      });
    });

    test('tries a failed refresh again, after the review and after the fix', async () => {
      request([1]);
      await runner.tick();
      endReview(1, { threads: ['t1'] });
      refreshPr.mockRejectedValueOnce(new Error('GitHub is down'));
      await runner.tick();
      expect(get(1).state).toBe('reviewing');
      await runner.tick();
      expect(get(1).state).toBe('fixing');

      await runner.tick();
      endFix(1);
      refreshPr.mockRejectedValueOnce(new Error('GitHub is down'));
      await runner.tick();
      expect(get(1).state).toBe('fixing');
      await runner.tick();
      expect(get(1).state).toBe('prepared');
    });
  });

  describe('fix session problems', () => {
    beforeEach(async () => {
      request([1]);
      await runner.tick();
      endReview(1, { threads: ['t1'] });
      await runner.tick();
    });

    test('a start that fails clears the launch lock', async () => {
      startFix.mockResolvedValue({ success: false, error: 'no tim binary' });
      await runner.tick();
      expect(get(1)).toMatchObject({ state: 'failed', error: 'no tim binary' });
      expect(isPrLaunching(fixturePrUrl(1))).toBe(false);
    });

    test('a job that does not appear fails after five minutes', async () => {
      await runner.tick();
      const startedAt = now.getTime();
      now = new Date(startedAt + 5 * 60 * 1000 - 1);
      await runner.tick();
      expect(get(1).state).toBe('fixing');

      now = new Date(startedAt + 5 * 60 * 1000);
      await runner.tick();
      expect(get(1)).toMatchObject({ state: 'failed', error: 'The fix session did not start' });
    });

    test('a dead job process fails, and the job stays running for the shepherd bot', async () => {
      await runner.tick();
      const jobId = runFixJob(1, DEAD_PID);
      await runner.tick();
      expect(get(1).state).toBe('failed');
      expect(getJobById(db, jobId)?.status).toBe('running');
    });

    test('a failed job fails', async () => {
      await runner.tick();
      endFix(1, 'failed');
      await runner.tick();
      expect(get(1)).toMatchObject({
        state: 'failed',
        error: 'The fix session failed or stopped before it finished',
      });
      await runner.tick();
      expect(startFix).toHaveBeenCalledTimes(1);
    });

    test('waits while the stack is busy or a PR of the stack starts a session', async () => {
      addDraft(2, { base: 'feature-1' });
      activeSessionUrls.add(fixturePrUrl(2));
      await runner.tick();
      expect(startFix).not.toHaveBeenCalled();

      activeSessionUrls.clear();
      setPrLaunchLock(fixturePrUrl(2));
      await runner.tick();
      expect(startFix).not.toHaveBeenCalled();

      resetLaunchLockState();
      await runner.tick();
      expect(startFix).toHaveBeenCalledTimes(1);
    });
  });

  describe('order in a stack', () => {
    test('fixes from the bottom to the tip, also when the original PR is at the tip', async () => {
      await reviewSplit();
      for (const [index, prNumber] of [2, 3, 1].entries()) {
        await runner.tick();
        await runner.tick();
        expect(startedFixes()).toEqual([2, 3, 1].slice(0, index + 1));
        refreshPr.mockClear();
        endFix(prNumber);
        await runner.tick();
        // The session also changed the branches above.
        expect(refreshPr.mock.calls.map(([url]) => url).toSorted()).toEqual(
          [1, 2, 3].map(fixturePrUrl)
        );
      }
      expect(states(1, 2, 3)).toEqual(['prepared', 'prepared', 'prepared']);
    });

    test('starts all reviews at once, and no fix before the last review ends', async () => {
      addSplit();
      await runner.tick();
      expect(states(1, 2, 3)).toEqual(['reviewing', 'reviewing', 'reviewing']);

      endReview(2, { threads: ['t2'] });
      endReview(3, { threads: ['t3'] });
      await runner.tick();
      await runner.tick();
      expect(states(1, 2, 3)).toEqual(['reviewing', 'fixing', 'fixing']);
      expect(startFix).not.toHaveBeenCalled();

      endReview(1);
      await runner.tick();
      await runner.tick();
      expect(states(1, 2, 3)).toEqual(['prepared', 'fixing', 'fixing']);
      expect(startedFixes()).toEqual([2]);
    });

    test('a failed PR in the middle does not stop the PR above it', async () => {
      await reviewSplit();
      await runner.tick();
      endFix(2);
      await runner.tick();
      await runner.tick();
      endFix(3, 'failed');
      await runner.tick();
      await runner.tick();
      expect(states(1, 2, 3)).toEqual(['fixing', 'prepared', 'failed']);
      expect(startedFixes()).toEqual([2, 3, 1]);
    });

    test('two batches in different stacks run at the same time', async () => {
      request([1], 'batch-a');
      request([2], 'batch-b');
      await runner.tick();
      endReview(1, { threads: ['t1'] });
      endReview(2, { threads: ['t2'] });
      await runner.tick();
      await runner.tick();
      expect(startedFixes()).toEqual([1, 2]);
    });

    test('an error in one preparation does not stop the others', async () => {
      request([1, 2]);
      startReviewParts.mockRejectedValueOnce(new Error('database is locked'));
      await runner.tick();
      expect(startReviewParts).toHaveBeenCalledTimes(2);
      expect(getLatestReviewRun(db, fixturePrUrl(2))).not.toBeNull();
    });
  });

  describe('inbox item', () => {
    function inbox(): Array<[string, string | null, number]> {
      return listRecentInboxItems(db, { projectId, includeRead: true }).map((item) => [
        item.kind,
        item.summary,
        item.event_count,
      ]);
    }

    /** Run the preparation up to the start of the fix session. */
    async function startFixSession(): Promise<void> {
      request([1]);
      await runner.tick();
      endReview(1, { threads: ['t1', 't2', 't3', 't4'] });
      await runner.tick();
      await runner.tick();
    }

    test('tells the result of a prepared PR one time', async () => {
      // An item of a session before the agent run does not count.
      storePrFixItems(db, fixturePrUrl(1), [fixtureDecision('t0', { outcome: 'fixed' })]);
      db.run("UPDATE pr_fix_item SET updated_at = '2020-01-01T00:00:00.000Z'");
      await startFixSession();
      expect(inbox()).toEqual([]);

      storePrFixItems(db, fixturePrUrl(1), [
        fixtureDecision('t1', { outcome: 'fixed' }),
        fixtureDecision('t2', { outcome: 'fixed' }),
        fixtureDecision('t3', { outcome: 'declined' }),
        fixtureDecision('t4'),
      ]);
      endFix(1);
      await runner.tick();
      await runner.tick();

      expect(inbox()).toEqual([
        ['pr_draft_prepared', 'Prepared: 1 needs your decision, 2 fixed, 1 declined.', 1],
      ]);
      expect(emitInboxUpdate.mock.calls).toEqual([[[projectId]]]);
    });

    test('tells the error, and a retry shows the new result as unread', async () => {
      await startFixSession();
      storePrFixItems(db, fixturePrUrl(1), [fixtureDecision('t1'), fixtureDecision('t2')]);
      endFix(1, 'failed');
      await runner.tick();
      await runner.tick();
      expect(inbox()).toEqual([
        [
          'pr_draft_prepared',
          'Preparation failed: The fix session failed or stopped before it finished\nReview items: 2 need your decision.',
          1,
        ],
      ]);

      markInboxItemsRead(
        db,
        listRecentInboxItems(db, { projectId }).map((item) => item.id)
      );
      now = new Date(Date.now() + 1000);
      retryDraftPreparation(db, get(1).pr_status_id);
      await runner.tick();
      markJobFinished(db, runFixJob(1), 'completed');
      db.run('UPDATE job SET started_at = ? WHERE id = (SELECT MAX(id) FROM job)', [
        now.toISOString(),
      ]);
      await runner.tick();
      expect(get(1).state).toBe('prepared');
      expect(inbox()).toEqual([
        ['pr_draft_prepared', 'Prepared: 2 need your decision, 0 fixed, 0 declined.', 2],
      ]);
      expect(listRecentInboxItems(db, { projectId })).toHaveLength(1);
    });

    test('a preparation that ends without a result writes no item', async () => {
      request([1]);
      await runner.tick();
      changePr(1, { draft: false });
      await runner.tick();
      expect(get(1).state).toBe('ended');
      expect(inbox()).toEqual([]);
    });
  });

  describe('ready and merge times', () => {
    const READY = '2026-01-02T00:00:00.000Z';
    const LATER = '2026-01-05T00:00:00.000Z';
    const MERGED = '2026-01-06T00:00:00.000Z';

    test('records a merge after the preparation ended, and keeps the first ready time', async () => {
      request([1]);
      changePr(1, { draft: false, readyAt: READY });
      await runner.tick();
      expect(get(1)).toMatchObject({ state: 'ended', ready_at: READY, merged_at: null });

      changePr(1, { draft: true, readyAt: null });
      await runner.tick();
      changePr(1, { draft: false, readyAt: LATER, state: 'merged', mergedAt: MERGED });
      await runner.tick();
      expect(get(1)).toMatchObject({ state: 'ended', ready_at: READY, merged_at: MERGED });
    });

    test('records the times of a PR that was removed from the list as a draft', async () => {
      request([1]);
      await runner.tick();
      removePrShepherd(db, get(1).pr_status_id);
      await runner.tick();
      expect(get(1)).toMatchObject({ state: 'ended', ready_at: null });

      changePr(1, { draft: false, readyAt: READY });
      await runner.tick();
      changePr(1, { state: 'merged', mergedAt: MERGED });
      await runner.tick();
      expect(get(1)).toMatchObject({ state: 'ended', ready_at: READY, merged_at: MERGED });
    });

    test('does not guess the ready time of a merged PR', async () => {
      request([1]);
      changePr(1, { draft: false, state: 'merged', mergedAt: MERGED });
      await runner.tick();
      expect(get(1)).toMatchObject({ state: 'ended', ready_at: null, merged_at: MERGED });
    });
  });

  describe('end of the preparation', () => {
    const STATES = ['requested', 'reviewing', 'fixing', 'prepared', 'failed'] as const;

    test.each(STATES)('removal from the list ends the state %s', async (state) => {
      request([1]);
      await runner.tick();
      updatePrDraftPreparation(db, get(1).pr_status_id, { state });
      startReviewParts.mockClear();
      removePrShepherd(db, get(1).pr_status_id);

      await runner.tick();
      expect(get(1)).toMatchObject({ state: 'ended', ready_at: null });
      await runner.tick();
      expect(startReviewParts).not.toHaveBeenCalled();
      expect(startFix).not.toHaveBeenCalled();
    });

    test.each(STATES)('a PR that becomes ready ends the state %s', async (state) => {
      request([1]);
      updatePrDraftPreparation(db, get(1).pr_status_id, { state });
      changePr(1, { draft: false });

      await runner.tick();
      expect(get(1)).toMatchObject({ state: 'ended', ready_at: now.toISOString() });
      expect(startReviewParts).not.toHaveBeenCalled();
    });

    test('a closed PR has no ready time, and a merged PR has its merge time', async () => {
      request([1, 2]);
      changePr(1, { state: 'closed' });
      changePr(2, { state: 'merged', draft: false, mergedAt: '2026-01-03T00:00:00.000Z' });
      await runner.tick();
      expect(get(1)).toMatchObject({ state: 'ended', ready_at: null, merged_at: null });
      expect(get(2)).toMatchObject({ state: 'ended', merged_at: '2026-01-03T00:00:00.000Z' });
    });

    test('an ended PR does not stop the fix sessions of the others', async () => {
      await reviewSplit();
      changePr(2, { draft: false });
      await runner.tick();
      expect(states(2, 3)).toEqual(['ended', 'fixing']);
      expect(startedFixes()).toEqual([3]);
    });
  });

  test('a new runner continues in each state after a server restart', async () => {
    const restart = async (): Promise<void> => {
      resetLaunchLockState();
      runner = createRunner();
      await runner.tick();
    };
    request([1]);
    await restart();
    await restart();
    expect(get(1).state).toBe('reviewing');
    endReview(1, { threads: ['t1'] });
    await restart();
    await restart();
    await restart();
    expect(get(1).state).toBe('fixing');
    const jobId = runFixJob(1);
    await restart();
    markJobFinished(db, jobId, 'completed');
    await restart();
    await restart();

    expect(get(1).state).toBe('prepared');
    expect(startReviewParts).toHaveBeenCalledTimes(1);
    expect(startFix).toHaveBeenCalledTimes(1);
  });

  test('two ticks do not overlap', async () => {
    request([1]);
    await Promise.all([runner.tick(), runner.tick()]);
    expect(startReviewParts).toHaveBeenCalledTimes(1);
  });

  describe('retryDraftPreparation', () => {
    test('starts the review again when it was not posted', async () => {
      request([1]);
      await runner.tick();
      endReview(1, { error: 'one' });
      await runner.tick();
      endReview(1, { error: 'two' });
      await runner.tick();

      expect(retryDraftPreparation(db, get(1).pr_status_id)).toEqual({
        success: true,
        state: 'requested',
      });
      expect(get(1)).toMatchObject({ error: null, review_attempts: 0 });
      await runner.tick();
      expect(get(1)).toMatchObject({ state: 'reviewing', review_attempts: 1 });
    });

    test('starts only the fix session again when the review was posted', async () => {
      request([1]);
      await runner.tick();
      endReview(1, { threads: ['t1'] });
      await runner.tick();
      await runner.tick();
      endFix(1, 'failed');
      await runner.tick();

      // The new session must not find the job of the failed one.
      now = new Date(Date.now() + 1000);
      expect(retryDraftPreparation(db, get(1).pr_status_id)).toEqual({
        success: true,
        state: 'fixing',
      });
      expect(get(1)).toMatchObject({ error: null, fix_started_at: null });
      await runner.tick();
      await runner.tick();
      expect(get(1).state).toBe('fixing');
      expect(startFix).toHaveBeenCalledTimes(2);
      expect(startReviewParts).toHaveBeenCalledTimes(1);
    });

    test('refuses a preparation that did not fail, and a PR that is not an open draft', () => {
      request([1]);
      const id = get(1).pr_status_id;
      expect(retryDraftPreparation(db, id).success).toBe(false);

      updatePrDraftPreparation(db, id, { state: 'failed', error: 'x' });
      changePr(1, { draft: false });
      expect(retryDraftPreparation(db, id).success).toBe(false);
      expect(get(1)).toMatchObject({ state: 'failed', error: 'x' });
    });
  });
});
