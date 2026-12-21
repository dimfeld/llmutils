import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { AUTO_REVIEW_MARKER } from '../../common/github/review_guide_comment_marker.js';
import { openDatabase } from './database.js';
import { upsertPrStatus } from './pr_status.js';
import { clearPrReviewGuideComment, upsertPrReviewGuideComment } from './pr_status_content.js';
import {
  createPrReviewGuideRun,
  failUnfinishedReviewParts,
  getActiveReviewParts,
  getExistingReviewParts,
  getPrReviewGuideRun,
  PIDLESS_RUN_MAX_AGE_MS,
  updatePrReviewGuideRun,
} from './pr_review_guide_run.js';
import { getOrCreateProject } from './project.js';
import { createPrReviewSubmission, createReview } from './review.js';

const PR_URL = 'https://github.com/acme/repo/pull/42';
const NONE = { guide: false, review: false };

describe('pr_review_guide_run', () => {
  let db: Database;

  beforeEach(() => {
    db = openDatabase(':memory:');
  });

  afterEach(() => {
    db.close(false);
  });

  function addSubmission(body: string, errorMessage: string | null): void {
    const projectId = getOrCreateProject(db, 'github.com__acme__repo', { origin: 'created' }).id;
    const review = createReview(db, { projectId, prUrl: PR_URL, branch: 'feature' });
    createPrReviewSubmission(db, { reviewId: review.id, event: 'COMMENT', body, errorMessage });
  }

  test('stores canonical URLs and finds runs for other forms of the URL', () => {
    const run = createPrReviewGuideRun(db, {
      prUrl: `${PR_URL}/files?w=1`,
      guideStatus: 'posted',
      reviewStatus: null,
    });

    expect(run).toMatchObject({ pr_url: PR_URL, pid: null, review_status: null });
    expect(getExistingReviewParts(db, 'acme/repo#42')).toEqual({ guide: true, review: false });
    expect(getExistingReviewParts(db, 'acme/repo#43')).toEqual(NONE);
  });

  test('updates only the given fields, and returns null for an unknown run', () => {
    const run = createPrReviewGuideRun(db, {
      prUrl: PR_URL,
      guideStatus: 'queued',
      reviewStatus: 'queued',
    });

    expect(updatePrReviewGuideRun(db, run.id, { pid: 12, guideStatus: 'running' })).toMatchObject({
      pid: 12,
      guide_status: 'running',
      review_status: 'queued',
    });
    expect(updatePrReviewGuideRun(db, run.id, { reviewStatus: null })).toMatchObject({
      pid: 12,
      guide_status: 'running',
      review_status: null,
    });
    expect(updatePrReviewGuideRun(db, 999, { pid: 12 })).toBeNull();
  });

  test('failing the unfinished parts keeps the posted and the unwanted parts', () => {
    const first = createPrReviewGuideRun(db, {
      prUrl: PR_URL,
      guideStatus: 'posted',
      reviewStatus: 'running',
    });
    const second = createPrReviewGuideRun(db, {
      prUrl: PR_URL,
      guideStatus: null,
      reviewStatus: 'queued',
    });
    failUnfinishedReviewParts(db, first.id, 'stopped');
    failUnfinishedReviewParts(db, second.id, 'stopped');

    expect(getPrReviewGuideRun(db, first.id)).toMatchObject({
      guide_status: 'posted',
      review_status: 'failed',
    });
    expect(getPrReviewGuideRun(db, second.id)).toMatchObject({
      guide_status: null,
      review_status: 'failed',
    });
  });

  test('nothing exists without records', () => {
    expect(getExistingReviewParts(db, PR_URL)).toEqual(NONE);
  });

  test.each(['queued', 'running'] as const)(
    'a %s part counts only while its process is alive',
    (status) => {
      createPrReviewGuideRun(db, {
        prUrl: PR_URL,
        guideStatus: status,
        reviewStatus: null,
        pid: 10,
      });
      createPrReviewGuideRun(db, {
        prUrl: PR_URL,
        guideStatus: null,
        reviewStatus: status,
        pid: 20,
      });

      const alive = (...pids: number[]) => ({
        isProcessAlive: (pid: number): boolean => pids.includes(pid),
      });
      expect(getExistingReviewParts(db, PR_URL, alive(10, 20))).toEqual({
        guide: true,
        review: true,
      });
      expect(getExistingReviewParts(db, PR_URL, alive(10))).toEqual({ guide: true, review: false });
      expect(getExistingReviewParts(db, PR_URL, alive(20))).toEqual({ guide: false, review: true });
      expect(getExistingReviewParts(db, PR_URL, alive())).toEqual(NONE);
    }
  );

  test('uses the real process check by default', () => {
    createPrReviewGuideRun(db, {
      prUrl: PR_URL,
      guideStatus: 'queued',
      reviewStatus: null,
      pid: process.pid,
    });
    expect(getExistingReviewParts(db, PR_URL)).toEqual({ guide: true, review: false });
  });

  test('a failed part does not count, also when the process is alive', () => {
    createPrReviewGuideRun(db, {
      prUrl: PR_URL,
      guideStatus: 'failed',
      reviewStatus: 'failed',
      pid: 10,
    });
    expect(getExistingReviewParts(db, PR_URL, { isProcessAlive: () => true })).toEqual(NONE);
  });

  test('a run without a pid counts for two minutes', () => {
    const run = createPrReviewGuideRun(db, {
      prUrl: PR_URL,
      guideStatus: 'queued',
      reviewStatus: 'queued',
    });
    const createdAt = new Date(run.created_at).getTime();

    expect(
      getExistingReviewParts(db, PR_URL, { now: new Date(createdAt + PIDLESS_RUN_MAX_AGE_MS) })
    ).toEqual({ guide: true, review: true });
    expect(
      getExistingReviewParts(db, PR_URL, { now: new Date(createdAt + PIDLESS_RUN_MAX_AGE_MS + 1) })
    ).toEqual(NONE);
  });

  test('posted parts count after the process ended, but are not active', () => {
    createPrReviewGuideRun(db, {
      prUrl: PR_URL,
      guideStatus: 'posted',
      reviewStatus: 'posted',
      pid: 10,
    });
    expect(getExistingReviewParts(db, PR_URL, { isProcessAlive: () => false })).toEqual({
      guide: true,
      review: true,
    });
    expect(getActiveReviewParts(db, PR_URL, { isProcessAlive: () => true })).toEqual(NONE);
  });

  test('the excluded run does not count', () => {
    const run = createPrReviewGuideRun(db, {
      prUrl: PR_URL,
      guideStatus: 'queued',
      reviewStatus: 'posted',
      pid: process.pid,
    });
    expect(getExistingReviewParts(db, PR_URL, { excludeRunId: run.id })).toEqual(NONE);
    expect(getActiveReviewParts(db, PR_URL, { excludeRunId: run.id })).toEqual(NONE);
  });

  test('the cached guide comment counts until it is removed', () => {
    const prStatusId = upsertPrStatus(db, {
      prUrl: PR_URL,
      owner: 'acme',
      repo: 'repo',
      prNumber: 42,
      title: 'PR',
      state: 'open',
      draft: true,
      lastFetchedAt: '2026-01-01T00:00:00.000Z',
    }).status.id;
    upsertPrReviewGuideComment(db, prStatusId, {
      commentId: 5,
      body: 'guide',
      url: null,
      updatedAt: null,
    });
    expect(getExistingReviewParts(db, PR_URL)).toEqual({ guide: true, review: false });

    clearPrReviewGuideComment(db, prStatusId);
    expect(getExistingReviewParts(db, PR_URL)).toEqual(NONE);
  });

  test('only a successful submission with the automatic marker counts as a review', () => {
    addSubmission('A manual review', null);
    addSubmission(`${AUTO_REVIEW_MARKER}\nreview`, 'GitHub error');
    expect(getExistingReviewParts(db, PR_URL)).toEqual(NONE);

    addSubmission(`${AUTO_REVIEW_MARKER}\nreview`, null);
    expect(getExistingReviewParts(db, PR_URL)).toEqual({ guide: false, review: true });
  });
});
