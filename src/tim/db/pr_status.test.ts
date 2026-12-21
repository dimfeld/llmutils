import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { constructGitHubRepositoryId } from '../../common/github/pull_requests.js';
import { DATABASE_FILENAME, openDatabase } from './database.js';
import {
  cleanOrphanedPrStatus,
  findPrStatusesByRepositoryBranch,
  getKnownRepoFullNames,
  getLinkedPlansByPrUrl,
  getPrStatusByRepoAndNumber,
  getPrStatusesForRepo,
  getRecentRepoReviewers,
  getPlansWithPrs,
  getPrStatusByUrl,
  getPrStatusByUrls,
  getPrStatusForPlan,
  getRecentlyMergedPrStatusesForRepo,
  listExistingPrStatusProjectNumbers,
  linkPlanToPr,
  linkPlanToPrs,
  recomputeCheckRollupState,
  unlinkPlanFromPr,
  updatePrCheckRuns,
  updatePrMergeableAndReviewDecision,
  upsertPrCheckRunByName,
  upsertPrReviewRequestByReviewer,
  upsertPrReviewByAuthor,
  upsertPrStatus,
  upsertPrStatusMetadata,
} from './pr_status.js';
import { nonSyncedUpsertPlan } from './plan.js';
import { insertArtifact } from './artifact.js';
import { insertProofRun } from './proof_run.js';
import { buildProofArtifactMessage } from '../artifacts/proof.js';
import { getOrCreateProject } from './project.js';

describe('tim db/pr_status', () => {
  let tempDir: string;
  let db: Database;
  let projectId: number;
  let otherProjectId: number;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-pr-status-db-test-'));
    db = openDatabase(path.join(tempDir, DATABASE_FILENAME));
    projectId = getOrCreateProject(db, 'repo-pr-status-1', { origin: 'created' }).id;
    otherProjectId = getOrCreateProject(db, 'repo-pr-status-2', { origin: 'created' }).id;

    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-1',
      planId: 1,
      title: 'Plan 1',
      filename: '1.plan.md',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-2',
      planId: 2,
      title: 'Plan 2',
      filename: '2.plan.md',
    });
    nonSyncedUpsertPlan(db, otherProjectId, {
      uuid: 'plan-3',
      planId: 3,
      title: 'Plan 3',
      filename: '3.plan.md',
    });
  });

  afterEach(async () => {
    db.close(false);
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('upsertPrStatus inserts, updates, and replaces child rows', () => {
    const created = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/101',
      owner: 'example',
      repo: 'repo',
      prNumber: 101,
      author: 'alice',
      title: 'Initial title',
      state: 'open',
      draft: false,
      mergeable: 'MERGEABLE',
      headSha: 'sha-1',
      baseSha: 'base-sha-1',
      baseBranch: 'main',
      headBranch: 'feature/a',
      reviewDecision: 'REVIEW_REQUIRED',
      checkRollupState: 'pending',
      mergedAt: null,
      readyAt: '2026-03-20T00:02:00.000Z',
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
      checks: [
        {
          name: 'test',
          source: 'check_run',
          status: 'completed',
          conclusion: 'success',
          detailsUrl: 'https://example.com/check/1',
        },
      ],
      reviews: [
        {
          author: 'reviewer',
          state: 'COMMENTED',
          submittedAt: '2026-03-20T00:10:00.000Z',
        },
      ],
      labels: [{ name: 'backend', color: 'ff0000' }],
    });

    expect(created.status.pr_number).toBe(101);
    expect(created.status.base_sha).toBe('base-sha-1');
    expect(created.status.author).toBe('alice');
    expect(created.status.requested_reviewers).toBe('[]');
    expect(created.status.created_at).toBeTruthy();
    expect(created.status.ready_at).toBe('2026-03-20T00:02:00.000Z');
    expect(created.status.check_rollup_state).toBe('pending');
    expect(created.checks.map((check) => check.name)).toEqual(['test']);
    expect(created.checks.map((check) => check.source)).toEqual(['check_run']);
    expect(created.reviews.map((review) => review.author)).toEqual(['reviewer']);
    expect(created.labels.map((label) => label.name)).toEqual(['backend']);

    const updated = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/101',
      owner: 'example',
      repo: 'repo',
      prNumber: 101,
      author: 'bob',
      title: 'Updated title',
      state: 'merged',
      draft: true,
      mergeable: 'UNKNOWN',
      headSha: 'sha-2',
      baseBranch: 'release',
      headBranch: 'feature/b',
      requestedReviewers: ['reviewer-2', 'reviewer-3'],
      reviewDecision: 'APPROVED',
      checkRollupState: 'success',
      mergedAt: '2026-03-20T00:15:00.000Z',
      lastFetchedAt: '2026-03-20T00:16:00.000Z',
      checks: [
        {
          name: 'lint',
          source: 'status_context',
          status: 'pending',
          conclusion: null,
        },
      ],
      reviews: [
        {
          author: 'reviewer-2',
          state: 'APPROVED',
          submittedAt: '2026-03-20T00:12:00.000Z',
        },
      ],
      labels: [{ name: 'frontend', color: '00ff00' }],
    });

    expect(updated.status.id).toBe(created.status.id);
    expect(updated.status.author).toBe('bob');
    expect(updated.status.title).toBe('Updated title');
    expect(updated.status.state).toBe('merged');
    expect(updated.status.draft).toBe(1);
    expect(updated.status.requested_reviewers).toBe('["reviewer-2","reviewer-3"]');
    expect(updated.status.review_decision).toBe('APPROVED');
    expect(updated.status.check_rollup_state).toBe('success');
    expect(updated.status.ready_at).toBe('2026-03-20T00:02:00.000Z');
    expect(updated.checks.map((check) => check.name)).toEqual(['lint']);
    expect(updated.checks.map((check) => check.source)).toEqual(['status_context']);
    expect(updated.reviews.map((review) => review.author)).toEqual(['reviewer-2']);
    expect(updated.labels.map((label) => label.name)).toEqual(['frontend']);
  });

  test('upsertPrStatusMetadata updates PR fields and labels without replacing checks or reviews', () => {
    const created = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/150',
      owner: 'example',
      repo: 'repo',
      prNumber: 150,
      author: 'alice',
      title: 'Initial title',
      state: 'open',
      draft: false,
      mergeable: 'MERGEABLE',
      reviewDecision: 'REVIEW_REQUIRED',
      checkRollupState: 'pending',
      readyAt: '2026-03-20T00:02:00.000Z',
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
      checks: [{ name: 'test', source: 'check_run', status: 'pending' }],
      reviews: [{ author: 'reviewer', state: 'COMMENTED', submittedAt: '2026-03-20T00:01:00Z' }],
      labels: [{ name: 'old-label', color: '111111' }],
    });

    const updated = upsertPrStatusMetadata(db, {
      prUrl: created.status.pr_url,
      owner: 'example',
      repo: 'repo',
      prNumber: 150,
      author: 'bob',
      title: 'Updated title',
      state: 'closed',
      draft: true,
      mergeable: created.status.mergeable,
      reviewDecision: created.status.review_decision,
      checkRollupState: created.status.check_rollup_state,
      requestedReviewers: ['reviewer-2'],
      mergedAt: null,
      readyAt: null,
      lastFetchedAt: '2026-03-21T00:00:00.000Z',
      labels: [{ name: 'new-label', color: '222222' }],
    });

    expect(updated.status.id).toBe(created.status.id);
    expect(updated.status.author).toBe('bob');
    expect(updated.status.title).toBe('Updated title');
    expect(updated.status.state).toBe('closed');
    expect(updated.status.requested_reviewers).toBe('["reviewer-2"]');
    expect(updated.status.ready_at).toBeNull();
    expect(updated.checks.map((check) => check.name)).toEqual(['test']);
    expect(updated.reviews.map((review) => review.author)).toEqual(['reviewer']);
    expect(updated.labels.map((label) => label.name)).toEqual(['new-label']);
  });

  test('upsertPrStatusMetadata preserves targeted fields when null metadata is provided', () => {
    const created = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/152',
      owner: 'example',
      repo: 'repo',
      prNumber: 152,
      author: 'alice',
      title: 'Existing metadata',
      state: 'open',
      draft: false,
      mergeable: 'MERGEABLE',
      reviewDecision: 'APPROVED',
      checkRollupState: 'success',
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
      labels: [{ name: 'old-label', color: '111111' }],
    });

    const updated = upsertPrStatusMetadata(db, {
      prUrl: created.status.pr_url,
      owner: 'example',
      repo: 'repo',
      prNumber: 152,
      author: 'bob',
      title: 'Updated metadata',
      state: 'closed',
      draft: true,
      mergeable: null,
      reviewDecision: null,
      checkRollupState: null,
      requestedReviewers: ['reviewer-2'],
      mergedAt: null,
      lastFetchedAt: '2026-03-21T00:00:00.000Z',
      labels: [{ name: 'new-label', color: '222222' }],
    });

    expect(updated.status.mergeable).toBe('MERGEABLE');
    expect(updated.status.review_decision).toBe('APPROVED');
    expect(updated.status.check_rollup_state).toBe('success');
    expect(updated.status.author).toBe('bob');
    expect(updated.labels.map((label) => label.name)).toEqual(['new-label']);
  });

  test('upsertPrStatusMetadata ignores stale PR metadata updates based on prUpdatedAt', () => {
    const created = upsertPrStatusMetadata(db, {
      prUrl: 'https://github.com/example/repo/pull/153',
      owner: 'example',
      repo: 'repo',
      prNumber: 153,
      author: 'alice',
      title: 'Newest metadata',
      state: 'open',
      draft: false,
      headSha: 'sha-new',
      requestedReviewers: ['reviewer-1'],
      mergedAt: null,
      prUpdatedAt: '2026-03-22T00:00:00.000Z',
      lastFetchedAt: '2026-03-22T00:00:00.000Z',
      labels: [{ name: 'new-label', color: '222222' }],
    });

    const staleAttempt = upsertPrStatusMetadata(db, {
      prUrl: created.status.pr_url,
      owner: 'example',
      repo: 'repo',
      prNumber: 153,
      author: 'bob',
      title: 'Stale metadata',
      state: 'closed',
      draft: true,
      headSha: 'sha-old',
      requestedReviewers: ['reviewer-2'],
      mergedAt: '2026-03-20T00:00:00.000Z',
      prUpdatedAt: '2026-03-21T00:00:00.000Z',
      lastFetchedAt: '2026-03-23T00:00:00.000Z',
      labels: [{ name: 'stale-label', color: '333333' }],
    });

    expect(staleAttempt.status.author).toBe('alice');
    expect(staleAttempt.status.title).toBe('Newest metadata');
    expect(staleAttempt.status.state).toBe('open');
    expect(staleAttempt.status.head_sha).toBe('sha-new');
    expect(staleAttempt.status.pr_updated_at).toBe('2026-03-22T00:00:00.000Z');
    expect(staleAttempt.labels.map((label) => label.name)).toEqual(['new-label']);
  });

  test('upsertPrStatus preserves existing pr_updated_at during full GitHub refreshes', () => {
    upsertPrStatusMetadata(db, {
      prUrl: 'https://github.com/example/repo/pull/154',
      owner: 'example',
      repo: 'repo',
      prNumber: 154,
      author: 'alice',
      title: 'Webhook metadata',
      state: 'open',
      draft: false,
      prUpdatedAt: '2026-03-22T00:00:00.000Z',
      lastFetchedAt: '2026-03-22T00:00:00.000Z',
      labels: [{ name: 'webhook', color: '222222' }],
    });

    const refreshed = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/154',
      owner: 'example',
      repo: 'repo',
      prNumber: 154,
      author: 'alice',
      title: 'GitHub refresh',
      state: 'open',
      draft: false,
      mergeable: 'MERGEABLE',
      reviewDecision: 'APPROVED',
      checkRollupState: 'success',
      lastFetchedAt: '2026-03-23T00:00:00.000Z',
      labels: [{ name: 'github', color: '333333' }],
    });

    expect(refreshed.status.pr_updated_at).toBe('2026-03-22T00:00:00.000Z');
  });

  test('updatePrMergeableAndReviewDecision updates targeted fields without touching existing child rows', () => {
    const created = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/151',
      owner: 'example',
      repo: 'repo',
      prNumber: 151,
      title: 'Targeted refresh PR',
      state: 'open',
      draft: false,
      mergeable: null,
      reviewDecision: null,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
      checks: [{ name: 'test', source: 'check_run', status: 'pending' }],
      reviews: [{ author: 'reviewer', state: 'COMMENTED', submittedAt: '2026-03-20T00:01:00Z' }],
      labels: [{ name: 'label', color: 'abcdef' }],
    });

    const updated = updatePrMergeableAndReviewDecision(
      db,
      created.status.id,
      'CONFLICTING',
      'CHANGES_REQUESTED',
      '2026-03-21T00:00:00.000Z'
    );

    expect(updated.status.mergeable).toBe('CONFLICTING');
    expect(updated.status.review_decision).toBe('CHANGES_REQUESTED');
    expect(updated.checks.map((check) => check.name)).toEqual(['test']);
    expect(updated.reviews.map((review) => review.author)).toEqual(['reviewer']);
    expect(updated.labels.map((label) => label.name)).toEqual(['label']);
  });

  test('upsertPrStatus persists and reloads review threads when requested', () => {
    const created = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/160',
      owner: 'example',
      repo: 'repo',
      prNumber: 160,
      title: 'Review thread PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
      reviewThreads: [
        {
          threadId: 'thread-1',
          path: 'src/a.ts',
          line: 12,
          originalLine: 10,
          originalStartLine: 8,
          startLine: 11,
          diffSide: 'RIGHT',
          startDiffSide: 'RIGHT',
          isResolved: false,
          isOutdated: false,
          subjectType: 'LINE',
          comments: [
            {
              commentId: 'comment-1',
              databaseId: 1001,
              author: 'reviewer-a',
              body: 'Please rename this.',
              diffHunk: '@@ -1,1 +1,1 @@',
              state: 'SUBMITTED',
              createdAt: '2026-03-20T00:01:00.000Z',
            },
            {
              commentId: 'comment-2',
              databaseId: 1002,
              author: 'author-a',
              body: 'Done.',
              diffHunk: '@@ -1,1 +1,1 @@',
              state: 'SUBMITTED',
              createdAt: '2026-03-20T00:02:00.000Z',
            },
          ],
        },
      ],
    });

    expect(created.reviewThreads).toHaveLength(1);
    expect(created.reviewThreads?.[0]?.thread.path).toBe('src/a.ts');
    expect(created.reviewThreads?.[0]?.thread.line).toBe(12);
    expect(created.reviewThreads?.[0]?.comments.map((comment) => comment.comment_id)).toEqual([
      'comment-1',
      'comment-2',
    ]);

    const withThreads = getPrStatusForPlan(db, 'plan-1', undefined, {
      includeReviewThreads: true,
    });
    expect(withThreads).toEqual([]);

    linkPlanToPr(db, 'plan-1', created.status.id);
    const linked = getPrStatusForPlan(db, 'plan-1', undefined, {
      includeReviewThreads: true,
    });
    expect(linked[0]?.reviewThreads).toHaveLength(1);
    expect(linked[0]?.reviewThreads?.[0]?.comments[0]?.database_id).toBe(1001);

    const withoutThreads = getPrStatusByUrl(db, created.status.pr_url);
    expect(withoutThreads?.reviewThreads).toBeUndefined();
  });

  test('upsertPrStatus replaces, preserves, and clears review threads based on input presence', () => {
    const created = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/161',
      owner: 'example',
      repo: 'repo',
      prNumber: 161,
      title: 'Replace review threads PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
      reviewThreads: [
        {
          threadId: 'thread-old',
          path: 'src/old.ts',
          line: 4,
          isResolved: false,
          isOutdated: false,
          comments: [{ commentId: 'comment-old', body: 'Old comment' }],
        },
      ],
    });

    const replaced = upsertPrStatus(db, {
      prUrl: created.status.pr_url,
      owner: 'example',
      repo: 'repo',
      prNumber: 161,
      title: 'Replace review threads PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-21T00:00:00.000Z',
      reviewThreads: [
        {
          threadId: 'thread-new',
          path: 'src/new.ts',
          line: 8,
          isResolved: true,
          isOutdated: false,
          comments: [{ commentId: 'comment-new', body: 'New comment' }],
        },
      ],
    });

    expect(replaced.reviewThreads?.map((thread) => thread.thread.thread_id)).toEqual([
      'thread-new',
    ]);
    expect(replaced.reviewThreads?.[0]?.comments.map((comment) => comment.comment_id)).toEqual([
      'comment-new',
    ]);

    upsertPrStatus(db, {
      prUrl: created.status.pr_url,
      owner: 'example',
      repo: 'repo',
      prNumber: 161,
      title: 'Replace review threads PR',
      state: 'closed',
      draft: false,
      lastFetchedAt: '2026-03-22T00:00:00.000Z',
    });

    const preserved = getPrStatusForPlan(db, 'plan-1', [created.status.pr_url], {
      includeReviewThreads: true,
    });
    expect(preserved[0]?.reviewThreads?.map((thread) => thread.thread.thread_id)).toEqual([
      'thread-new',
    ]);

    const cleared = upsertPrStatus(db, {
      prUrl: created.status.pr_url,
      owner: 'example',
      repo: 'repo',
      prNumber: 161,
      title: 'Replace review threads PR',
      state: 'closed',
      draft: false,
      lastFetchedAt: '2026-03-23T00:00:00.000Z',
      reviewThreads: [],
    });
    expect(cleared.reviewThreads).toEqual([]);
  });

  test('review thread queries include multiple threads with nested comments in sorted order', () => {
    const created = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/1611',
      owner: 'example',
      repo: 'repo',
      prNumber: 1611,
      title: 'Multiple review threads PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
      reviewThreads: [
        {
          threadId: 'thread-b',
          path: 'src/z-last.ts',
          line: 30,
          originalLine: 29,
          isResolved: true,
          isOutdated: false,
          comments: [
            {
              commentId: 'comment-b1',
              databaseId: 2101,
              author: 'reviewer-b',
              body: 'Second thread first comment',
              createdAt: '2026-03-20T00:03:00.000Z',
            },
            {
              commentId: 'comment-b2',
              databaseId: 2102,
              author: 'author-b',
              body: 'Second thread second comment',
              createdAt: '2026-03-20T00:04:00.000Z',
            },
          ],
        },
        {
          threadId: 'thread-a',
          path: 'src/a-first.ts',
          line: 12,
          originalLine: 11,
          isResolved: false,
          isOutdated: true,
          comments: [
            {
              commentId: 'comment-a1',
              databaseId: 1101,
              author: 'reviewer-a',
              body: 'First thread first comment',
              createdAt: '2026-03-20T00:01:00.000Z',
            },
            {
              commentId: 'comment-a2',
              databaseId: 1102,
              author: 'author-a',
              body: 'First thread second comment',
              createdAt: '2026-03-20T00:02:00.000Z',
            },
          ],
        },
      ],
    });

    linkPlanToPr(db, 'plan-1', created.status.id);

    const planDetails = getPrStatusForPlan(db, 'plan-1', undefined, {
      includeReviewThreads: true,
    });
    expect(planDetails).toHaveLength(1);
    expect(planDetails[0]?.reviewThreads?.map((thread) => thread.thread.path)).toEqual([
      'src/a-first.ts',
      'src/z-last.ts',
    ]);
    expect(
      planDetails[0]?.reviewThreads?.[0]?.comments.map((comment) => comment.comment_id)
    ).toEqual(['comment-a1', 'comment-a2']);
    expect(
      planDetails[0]?.reviewThreads?.[1]?.comments.map((comment) => comment.comment_id)
    ).toEqual(['comment-b1', 'comment-b2']);

    const byUrls = getPrStatusByUrls(db, [created.status.pr_url], {
      includeReviewThreads: true,
    });
    expect(byUrls).toHaveLength(1);
    expect(byUrls[0]?.reviewThreads?.map((thread) => thread.thread.thread_id)).toEqual([
      'thread-a',
      'thread-b',
    ]);

    const withoutThreads = getPrStatusForPlan(db, 'plan-1');
    expect(withoutThreads[0]?.reviewThreads).toBeUndefined();
  });

  test('review threads cascade delete with pr_status rows', () => {
    const created = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/162',
      owner: 'example',
      repo: 'repo',
      prNumber: 162,
      title: 'Cascade review threads PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
      reviewThreads: [
        {
          threadId: 'thread-cascade',
          path: 'src/cascade.ts',
          isResolved: false,
          isOutdated: false,
          comments: [{ commentId: 'comment-cascade', body: 'Cascade me' }],
        },
      ],
    });

    expect(
      db
        .prepare('SELECT COUNT(*) AS count FROM pr_review_thread WHERE pr_status_id = ?')
        .get(created.status.id)
    ).toEqual({ count: 1 });
    expect(
      db
        .prepare(
          `
            SELECT COUNT(*) AS count
            FROM pr_review_thread_comment
            WHERE review_thread_id IN (
              SELECT id FROM pr_review_thread WHERE pr_status_id = ?
            )
          `
        )
        .get(created.status.id)
    ).toEqual({ count: 1 });

    db.prepare('DELETE FROM pr_status WHERE id = ?').run(created.status.id);

    expect(
      db
        .prepare('SELECT COUNT(*) AS count FROM pr_review_thread WHERE pr_status_id = ?')
        .get(created.status.id)
    ).toEqual({ count: 0 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM pr_review_thread_comment').get()).toEqual({
      count: 0,
    });
  });

  test('getPrStatusForPlan, linkPlanToPr, and unlinkPlanFromPr manage plan links', () => {
    const detail = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/102',
      owner: 'example',
      repo: 'repo',
      prNumber: 102,
      title: 'PR 102',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    linkPlanToPr(db, 'plan-1', detail.status.id);
    linkPlanToPr(db, 'plan-1', detail.status.id);

    let planStatuses = getPrStatusForPlan(db, 'plan-1');
    expect(planStatuses).toHaveLength(1);
    expect(planStatuses[0]?.status.pr_url).toBe('https://github.com/example/repo/pull/102');

    linkPlanToPr(db, 'plan-1', detail.status.id, 'auto');
    // unlinkPlanFromPr only removes explicit rows; auto-linked row persists
    unlinkPlanFromPr(db, 'plan-1', detail.status.id);
    planStatuses = getPrStatusForPlan(db, 'plan-1');
    expect(planStatuses).toHaveLength(1);
    expect(planStatuses[0]?.status.pr_url).toBe('https://github.com/example/repo/pull/102');
  });

  test('linkPlanToPrs links multiple PRs in one batch', () => {
    const first = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/103',
      owner: 'example',
      repo: 'repo',
      prNumber: 103,
      title: 'PR 103',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });
    const second = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/104',
      owner: 'example',
      repo: 'repo',
      prNumber: 104,
      title: 'PR 104',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    linkPlanToPrs(db, 'plan-1', [first.status.id, second.status.id], 'auto');

    expect(getPrStatusForPlan(db, 'plan-1').map((detail) => detail.status.pr_url)).toEqual([
      'https://github.com/example/repo/pull/103',
      'https://github.com/example/repo/pull/104',
    ]);
    expect(
      db
        .prepare('SELECT source FROM plan_pr WHERE plan_uuid = ? ORDER BY pr_status_id')
        .all('plan-1')
    ).toEqual([{ source: 'auto' }, { source: 'auto' }]);
  });

  test('getPrStatusByUrls and getPrStatusForPlan fall back to cached rows by URL when plan_pr is missing', () => {
    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/102',
      owner: 'example',
      repo: 'repo',
      prNumber: 102,
      title: 'PR 102',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    expect(
      getPrStatusByUrls(db, ['https://github.com/example/repo/pulls/102?tab=checks']).map(
        (detail) => detail.status.pr_url
      )
    ).toEqual(['https://github.com/example/repo/pull/102']);

    expect(
      getPrStatusForPlan(db, 'plan-1', ['https://github.com/example/repo/pulls/102']).map(
        (detail) => detail.status.pr_url
      )
    ).toEqual(['https://github.com/example/repo/pull/102']);
  });

  test('getPrStatusByUrl and getPrStatusByUrls ignore non-PR URLs instead of throwing', () => {
    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/1022',
      owner: 'example',
      repo: 'repo',
      prNumber: 1022,
      title: 'PR 1022',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    expect(getPrStatusByUrl(db, 'https://github.com/example/repo/issues/1022')).toBeNull();
    expect(
      getPrStatusByUrls(db, [
        'https://github.com/example/repo/issues/1022',
        'https://github.com/example/repo/pull/1022',
      ]).map((detail) => detail.status.pr_url)
    ).toEqual(['https://github.com/example/repo/pull/1022']);
  });

  test('getPrStatusForPlan ignores stale plan_pr rows when explicit plan URLs are provided', () => {
    const staleDetail = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/1023',
      owner: 'example',
      repo: 'repo',
      prNumber: 1023,
      title: 'Stale PR 1023',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    linkPlanToPr(db, 'plan-1', staleDetail.status.id);

    expect(getPrStatusForPlan(db, 'plan-1')).toHaveLength(1);
    expect(getPrStatusForPlan(db, 'plan-1')[0]?.status.pr_url).toBe(
      'https://github.com/example/repo/pull/1023'
    );
    expect(
      getPrStatusForPlan(db, 'plan-1', ['https://github.com/example/repo/issues/1023'])
    ).toEqual([]);
  });

  test('getPrStatusForPlan treats an explicit empty URL list as auto-links only', () => {
    const detail = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/1024',
      owner: 'example',
      repo: 'repo',
      prNumber: 1024,
      title: 'Webhook auto-linked PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    linkPlanToPr(db, 'plan-1', detail.status.id, 'auto');

    expect(getPrStatusForPlan(db, 'plan-1', []).map((row) => row.status.pr_url)).toEqual([
      'https://github.com/example/repo/pull/1024',
    ]);
  });

  test('getPrStatusForPlan includes auto-linked rows alongside explicit plan URLs', () => {
    const explicitDetail = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/1025',
      owner: 'example',
      repo: 'repo',
      prNumber: 1025,
      title: 'Explicit PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });
    const autoDetail = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/1026',
      owner: 'example',
      repo: 'repo',
      prNumber: 1026,
      title: 'Auto PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    linkPlanToPr(db, 'plan-1', explicitDetail.status.id);
    linkPlanToPr(db, 'plan-1', autoDetail.status.id, 'auto');

    expect(
      getPrStatusForPlan(db, 'plan-1', ['https://github.com/example/repo/pull/1025']).map(
        (detail) => detail.status.pr_url
      )
    ).toEqual([
      'https://github.com/example/repo/pull/1025',
      'https://github.com/example/repo/pull/1026',
    ]);
  });

  test('getPrStatusForPlan de-duplicates rows when explicit and auto links coexist', () => {
    const detail = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/1027',
      owner: 'example',
      repo: 'repo',
      prNumber: 1027,
      title: 'Dual source PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    linkPlanToPr(db, 'plan-1', detail.status.id, 'explicit');
    linkPlanToPr(db, 'plan-1', detail.status.id, 'auto');

    expect(getPrStatusForPlan(db, 'plan-1').map((row) => row.status.pr_url)).toEqual([
      'https://github.com/example/repo/pull/1027',
    ]);
  });

  test('getPrStatusByUrl returns stored check rollup state and check source fields', () => {
    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/1021',
      owner: 'example',
      repo: 'repo',
      prNumber: 1021,
      title: 'Stored fields PR',
      state: 'open',
      draft: false,
      checkRollupState: 'failure',
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
      checks: [
        {
          name: 'legacy-status',
          source: 'status_context',
          status: 'completed',
          conclusion: 'error',
        },
      ],
    });

    const detail = getPrStatusByUrl(db, 'https://github.com/example/repo/pull/1021');

    expect(detail).not.toBeNull();
    expect(detail?.status.check_rollup_state).toBe('failure');
    expect(detail?.checks).toEqual([
      expect.objectContaining({
        name: 'legacy-status',
        source: 'status_context',
        status: 'completed',
        conclusion: 'error',
      }),
    ]);
  });

  test('getPrStatusByRepoAndNumber returns the stored row for a repo and PR number', () => {
    const detail = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/1040',
      owner: 'example',
      repo: 'repo',
      prNumber: 1040,
      title: 'Repo lookup PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    expect(getPrStatusByRepoAndNumber(db, 'example', 'repo', 1040)).toMatchObject({
      id: detail.status.id,
      pr_url: 'https://github.com/example/repo/pull/1040',
    });
    expect(getPrStatusByRepoAndNumber(db, 'example', 'repo', 9999)).toBeNull();
  });

  test('upsertPrCheckRunByName replaces an existing check row for the same PR and name', () => {
    const detail = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/1041',
      owner: 'example',
      repo: 'repo',
      prNumber: 1041,
      title: 'Check upsert PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    upsertPrCheckRunByName(db, detail.status.id, {
      name: 'tests',
      source: 'check_run',
      status: 'queued',
      conclusion: null,
    });
    upsertPrCheckRunByName(db, detail.status.id, {
      name: 'tests',
      source: 'check_run',
      status: 'completed',
      conclusion: 'success',
      detailsUrl: 'https://example.com/checks/1041',
    });

    const refreshed = getPrStatusByUrl(db, detail.status.pr_url);
    expect(refreshed?.checks).toHaveLength(1);
    expect(refreshed?.checks[0]).toMatchObject({
      name: 'tests',
      status: 'completed',
      conclusion: 'success',
      details_url: 'https://example.com/checks/1041',
    });
  });

  test('upsertPrCheckRunByName is idempotent for repeated payloads', () => {
    const detail = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/1141',
      owner: 'example',
      repo: 'repo',
      prNumber: 1141,
      title: 'Check idempotency PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    const input = {
      name: 'tests',
      source: 'check_run' as const,
      status: 'completed',
      conclusion: 'success',
      detailsUrl: 'https://example.com/checks/1141',
    };

    upsertPrCheckRunByName(db, detail.status.id, input);
    upsertPrCheckRunByName(db, detail.status.id, input);

    const refreshed = getPrStatusByUrl(db, detail.status.pr_url);
    expect(refreshed?.checks).toHaveLength(1);
    expect(refreshed?.checks[0]).toMatchObject({
      name: 'tests',
      status: 'completed',
      conclusion: 'success',
      details_url: 'https://example.com/checks/1141',
    });
  });

  test('upsertPrCheckRunByName keeps distinct rows for the same name when the sources differ', () => {
    const detail = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/1142',
      owner: 'example',
      repo: 'repo',
      prNumber: 1142,
      title: 'Mixed source checks PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    upsertPrCheckRunByName(db, detail.status.id, {
      name: 'tests',
      source: 'check_run',
      status: 'completed',
      conclusion: 'success',
      detailsUrl: 'https://example.com/check-runs/1142',
    });
    upsertPrCheckRunByName(db, detail.status.id, {
      name: 'tests',
      source: 'status_context',
      status: 'completed',
      conclusion: 'failure',
      detailsUrl: 'https://example.com/status-context/1142',
    });

    const refreshed = getPrStatusByUrl(db, detail.status.pr_url);
    expect(refreshed?.checks).toHaveLength(2);
    expect(refreshed?.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'tests',
          source: 'check_run',
          conclusion: 'success',
          details_url: 'https://example.com/check-runs/1142',
        }),
        expect.objectContaining({
          name: 'tests',
          source: 'status_context',
          conclusion: 'failure',
          details_url: 'https://example.com/status-context/1142',
        }),
      ])
    );
  });

  test('upsertPrCheckRunByName does not let a pending payload overwrite a completed check', () => {
    const detail = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/1241',
      owner: 'example',
      repo: 'repo',
      prNumber: 1241,
      title: 'Monotonic checks PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    upsertPrCheckRunByName(db, detail.status.id, {
      name: 'tests',
      source: 'check_run',
      status: 'completed',
      conclusion: 'success',
      detailsUrl: 'https://example.com/checks/final',
      startedAt: '2026-03-20T00:01:00.000Z',
      completedAt: '2026-03-20T00:02:00.000Z',
    });
    upsertPrCheckRunByName(db, detail.status.id, {
      name: 'tests',
      source: 'check_run',
      status: 'in_progress',
      conclusion: null,
      detailsUrl: 'https://example.com/checks/stale',
      startedAt: '2026-03-20T00:00:30.000Z',
      completedAt: null,
    });

    const refreshed = getPrStatusByUrl(db, detail.status.pr_url);
    expect(refreshed?.checks).toHaveLength(1);
    expect(refreshed?.checks[0]).toMatchObject({
      name: 'tests',
      status: 'completed',
      conclusion: 'success',
      details_url: 'https://example.com/checks/final',
      started_at: '2026-03-20T00:01:00.000Z',
      completed_at: '2026-03-20T00:02:00.000Z',
    });
  });

  test('upsertPrCheckRunByName allows a genuine re-run to replace a completed check with a new in-progress run', () => {
    const detail = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/1243',
      owner: 'example',
      repo: 'repo',
      prNumber: 1243,
      title: 'Rerun checks PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    upsertPrCheckRunByName(db, detail.status.id, {
      name: 'tests',
      source: 'check_run',
      status: 'completed',
      conclusion: 'success',
      detailsUrl: 'https://example.com/checks/final',
      startedAt: '2026-03-20T00:01:00.000Z',
      completedAt: '2026-03-20T00:02:00.000Z',
    });
    upsertPrCheckRunByName(db, detail.status.id, {
      name: 'tests',
      source: 'check_run',
      status: 'queued',
      conclusion: null,
      detailsUrl: 'https://example.com/checks/rerun',
      startedAt: '2026-03-20T00:03:00.000Z',
      completedAt: null,
    });

    const refreshed = getPrStatusByUrl(db, detail.status.pr_url);
    expect(refreshed?.checks).toHaveLength(1);
    expect(refreshed?.checks[0]).toMatchObject({
      name: 'tests',
      status: 'queued',
      conclusion: null,
      details_url: 'https://example.com/checks/rerun',
      started_at: '2026-03-20T00:03:00.000Z',
      completed_at: null,
    });
  });

  test('upsertPrReviewByAuthor replaces an existing review row for the same author', () => {
    const detail = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/1042',
      owner: 'example',
      repo: 'repo',
      prNumber: 1042,
      title: 'Review upsert PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    expect(
      upsertPrReviewByAuthor(db, detail.status.id, {
        author: 'reviewer',
        state: 'COMMENTED',
        body: 'First pass',
        submittedAt: '2026-03-20T00:01:00.000Z',
      })
    ).toBe(true);
    expect(
      upsertPrReviewByAuthor(db, detail.status.id, {
        author: 'reviewer',
        state: 'APPROVED',
        body: 'Latest pass',
        submittedAt: '2026-03-20T00:02:00.000Z',
      })
    ).toBe(true);

    const refreshed = getPrStatusByUrl(db, detail.status.pr_url);
    expect(refreshed?.reviews).toHaveLength(1);
    expect(refreshed?.reviews[0]).toMatchObject({
      author: 'reviewer',
      state: 'APPROVED',
      body: 'Latest pass',
      submitted_at: '2026-03-20T00:02:00.000Z',
    });
  });

  test('upsertPrReviewByAuthor is idempotent for repeated payloads', () => {
    const detail = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/1142',
      owner: 'example',
      repo: 'repo',
      prNumber: 1142,
      title: 'Review idempotency PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    const input = {
      author: 'reviewer',
      state: 'APPROVED',
      body: 'Stable body',
      submittedAt: '2026-03-20T00:02:00.000Z',
    };

    expect(upsertPrReviewByAuthor(db, detail.status.id, input)).toBe(true);
    expect(upsertPrReviewByAuthor(db, detail.status.id, input)).toBe(true);

    const refreshed = getPrStatusByUrl(db, detail.status.pr_url);
    expect(refreshed?.reviews).toHaveLength(1);
    expect(refreshed?.reviews[0]).toMatchObject({
      author: 'reviewer',
      state: 'APPROVED',
      body: 'Stable body',
      submitted_at: '2026-03-20T00:02:00.000Z',
    });
  });

  test('upsertPrReviewByAuthor does not let an older review overwrite a newer one', () => {
    const detail = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/1242',
      owner: 'example',
      repo: 'repo',
      prNumber: 1242,
      title: 'Monotonic reviews PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    expect(
      upsertPrReviewByAuthor(db, detail.status.id, {
        author: 'reviewer',
        state: 'APPROVED',
        body: 'Newer review',
        submittedAt: '2026-03-20T00:02:00.000Z',
      })
    ).toBe(true);
    expect(
      upsertPrReviewByAuthor(db, detail.status.id, {
        author: 'reviewer',
        state: 'COMMENTED',
        body: 'Older review',
        submittedAt: '2026-03-20T00:01:00.000Z',
      })
    ).toBe(false);

    const refreshed = getPrStatusByUrl(db, detail.status.pr_url);
    expect(refreshed?.reviews).toHaveLength(1);
    expect(refreshed?.reviews[0]).toMatchObject({
      author: 'reviewer',
      state: 'APPROVED',
      body: 'Newer review',
      submitted_at: '2026-03-20T00:02:00.000Z',
    });
  });

  test('upsertPrReviewByAuthor does not let equal-time comments downgrade approvals', () => {
    const detail = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/1342',
      owner: 'example',
      repo: 'repo',
      prNumber: 1342,
      title: 'Equal timestamp review PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    const submittedAt = '2026-03-20T00:02:00.000Z';
    expect(
      upsertPrReviewByAuthor(db, detail.status.id, {
        author: 'reviewer',
        state: 'APPROVED',
        body: 'Approved this',
        submittedAt,
      })
    ).toBe(true);
    expect(
      upsertPrReviewByAuthor(db, detail.status.id, {
        author: 'reviewer',
        state: 'COMMENTED',
        body: 'A same-time comment event',
        submittedAt,
      })
    ).toBe(false);

    const refreshed = getPrStatusByUrl(db, detail.status.pr_url);
    expect(refreshed?.reviews).toHaveLength(1);
    expect(refreshed?.reviews[0]).toMatchObject({
      author: 'reviewer',
      state: 'APPROVED',
      body: 'Approved this',
      submitted_at: submittedAt,
    });
  });

  test('upsertPrReviewByAuthor does not let later comments downgrade approvals', () => {
    const detail = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/1392',
      owner: 'example',
      repo: 'repo',
      prNumber: 1392,
      title: 'Later comment review PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    expect(
      upsertPrReviewByAuthor(db, detail.status.id, {
        author: 'reviewer',
        state: 'APPROVED',
        body: 'Approved this',
        submittedAt: '2026-03-20T00:02:00.000Z',
      })
    ).toBe(true);
    expect(
      upsertPrReviewByAuthor(db, detail.status.id, {
        author: 'reviewer',
        state: 'COMMENTED',
        body: 'A later comment event',
        submittedAt: '2026-03-20T00:03:00.000Z',
      })
    ).toBe(false);

    const refreshed = getPrStatusByUrl(db, detail.status.pr_url);
    expect(refreshed?.reviews).toHaveLength(1);
    expect(refreshed?.reviews[0]).toMatchObject({
      author: 'reviewer',
      state: 'APPROVED',
      body: 'Approved this',
      submitted_at: '2026-03-20T00:02:00.000Z',
    });
  });

  test('upsertPrReviewByAuthor allows equal-time decision states to replace comments', () => {
    const detail = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/1442',
      owner: 'example',
      repo: 'repo',
      prNumber: 1442,
      title: 'Equal timestamp decision PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    const submittedAt = '2026-03-20T00:02:00.000Z';
    expect(
      upsertPrReviewByAuthor(db, detail.status.id, {
        author: 'reviewer',
        state: 'COMMENTED',
        body: 'Just a comment',
        submittedAt,
      })
    ).toBe(true);
    expect(
      upsertPrReviewByAuthor(db, detail.status.id, {
        author: 'reviewer',
        state: 'APPROVED',
        body: 'Approved at the same timestamp',
        submittedAt,
      })
    ).toBe(true);

    const refreshed = getPrStatusByUrl(db, detail.status.pr_url);
    expect(refreshed?.reviews).toHaveLength(1);
    expect(refreshed?.reviews[0]).toMatchObject({
      author: 'reviewer',
      state: 'APPROVED',
      body: 'Approved at the same timestamp',
      submitted_at: submittedAt,
    });
  });

  test('recomputeCheckRollupState applies failure, pending, success, and empty rollup rules', () => {
    const detail = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/1043',
      owner: 'example',
      repo: 'repo',
      prNumber: 1043,
      title: 'Rollup PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    expect(recomputeCheckRollupState(db, detail.status.id)).toBeNull();

    upsertPrCheckRunByName(db, detail.status.id, {
      name: 'lint',
      source: 'check_run',
      status: 'completed',
      conclusion: 'success',
    });
    expect(recomputeCheckRollupState(db, detail.status.id)).toBe('success');

    upsertPrCheckRunByName(db, detail.status.id, {
      name: 'tests',
      source: 'check_run',
      status: 'pending',
      conclusion: null,
    });
    expect(recomputeCheckRollupState(db, detail.status.id)).toBe('pending');

    upsertPrCheckRunByName(db, detail.status.id, {
      name: 'tests',
      source: 'check_run',
      status: 'completed',
      conclusion: 'failure',
    });
    expect(recomputeCheckRollupState(db, detail.status.id)).toBe('failure');
    expect(getPrStatusByUrl(db, detail.status.pr_url)?.status.check_rollup_state).toBe('failure');
  });

  test('recomputeCheckRollupState prefers failure over success and pending over success', () => {
    const failureDetail = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/1143',
      owner: 'example',
      repo: 'repo',
      prNumber: 1143,
      title: 'Failure precedence PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    upsertPrCheckRunByName(db, failureDetail.status.id, {
      name: 'lint',
      source: 'check_run',
      status: 'completed',
      conclusion: 'success',
    });
    upsertPrCheckRunByName(db, failureDetail.status.id, {
      name: 'tests',
      source: 'check_run',
      status: 'completed',
      conclusion: 'failure',
    });
    expect(recomputeCheckRollupState(db, failureDetail.status.id)).toBe('failure');

    const pendingDetail = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/1243',
      owner: 'example',
      repo: 'repo',
      prNumber: 1243,
      title: 'Pending precedence PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    upsertPrCheckRunByName(db, pendingDetail.status.id, {
      name: 'lint',
      source: 'check_run',
      status: 'completed',
      conclusion: 'success',
    });
    upsertPrCheckRunByName(db, pendingDetail.status.id, {
      name: 'tests',
      source: 'check_run',
      status: 'queued',
      conclusion: null,
    });
    expect(recomputeCheckRollupState(db, pendingDetail.status.id)).toBe('pending');
  });

  test('recomputeCheckRollupState treats neutral, skipped, and cancelled checks as non-blocking success', () => {
    const detail = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/1343',
      owner: 'example',
      repo: 'repo',
      prNumber: 1343,
      title: 'Non-blocking checks PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    upsertPrCheckRunByName(db, detail.status.id, {
      name: 'docs',
      source: 'check_run',
      status: 'completed',
      conclusion: 'neutral',
    });
    upsertPrCheckRunByName(db, detail.status.id, {
      name: 'format',
      source: 'check_run',
      status: 'completed',
      conclusion: 'skipped',
    });
    upsertPrCheckRunByName(db, detail.status.id, {
      name: 'optional-lint',
      source: 'check_run',
      status: 'completed',
      conclusion: 'cancelled',
    });

    expect(recomputeCheckRollupState(db, detail.status.id)).toBe('success');
    expect(getPrStatusByUrl(db, detail.status.pr_url)?.status.check_rollup_state).toBe('success');
  });

  test('getKnownRepoFullNames returns parsed GitHub repository names from project rows', () => {
    getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' });
    getOrCreateProject(db, 'github.com__example__other-repo', { origin: 'created' });
    getOrCreateProject(db, 'gitlab.com__example__ignored-repo', { origin: 'created' });

    expect([...getKnownRepoFullNames(db)].toSorted()).toEqual([
      'example/other-repo',
      'example/repo',
    ]);
  });

  test('getKnownRepoFullNames ignores malformed and non-github repository ids', () => {
    getOrCreateProject(db, '', { origin: 'created' });
    getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' });
    getOrCreateProject(db, 'github.com__missing-repo-segment', { origin: 'created' });
    getOrCreateProject(db, 'gitlab.com__example__repo', { origin: 'created' });

    expect([...getKnownRepoFullNames(db)]).toEqual(['example/repo']);
  });

  test('updatePrCheckRuns replaces only check rows and updates fetch timestamp', () => {
    const detail = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/103',
      owner: 'example',
      repo: 'repo',
      prNumber: 103,
      title: 'PR 103',
      state: 'open',
      draft: false,
      reviewDecision: 'CHANGES_REQUESTED',
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
      checks: [{ name: 'old', source: 'check_run', status: 'pending' }],
      reviews: [{ author: 'alice', state: 'CHANGES_REQUESTED' }],
      labels: [{ name: 'needs-work' }],
    });

    const updated = updatePrCheckRuns(
      db,
      detail.status.id,
      [{ name: 'new', source: 'status_context', status: 'completed', conclusion: 'success' }],
      'success',
      '2026-03-20T01:00:00.000Z'
    );

    expect(updated.status.last_fetched_at).toBe('2026-03-20T01:00:00.000Z');
    expect(updated.status.check_rollup_state).toBe('success');
    expect(updated.checks.map((check) => check.name)).toEqual(['new']);
    expect(updated.checks.map((check) => check.source)).toEqual(['status_context']);
    expect(updated.reviews.map((review) => review.author)).toEqual(['alice']);
    expect(updated.labels.map((label) => label.name)).toEqual(['needs-work']);
  });

  test('getPrStatusesForRepo returns only open PRs for the requested repository', () => {
    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/301',
      owner: 'example',
      repo: 'repo',
      prNumber: 301,
      requestedReviewers: ['dimfeld'],
      title: 'Open PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });
    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/302',
      owner: 'example',
      repo: 'repo',
      prNumber: 302,
      title: 'Closed PR',
      state: 'closed',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });
    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/other/pull/303',
      owner: 'example',
      repo: 'other',
      prNumber: 303,
      title: 'Other repo PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    const results = getPrStatusesForRepo(db, 'example', 'repo');
    expect(results.map((detail) => detail.status.pr_number)).toEqual([301]);
    expect(results[0]?.status.requested_reviewers).toBe('["dimfeld"]');
  });

  test('getRecentRepoReviewers lists reviewers and requested reviewers, most recent first', () => {
    const first = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/311',
      owner: 'example',
      repo: 'repo',
      prNumber: 311,
      state: 'merged',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
      reviews: [
        { author: 'alice', state: 'APPROVED', submittedAt: '2026-03-01T00:00:00.000Z' },
        { author: 'pending-person', state: 'PENDING', submittedAt: null },
        { author: 'Bob', state: 'COMMENTED', submittedAt: '2026-03-05T00:00:00.000Z' },
      ],
    });
    const second = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/312',
      owner: 'example',
      repo: 'repo',
      prNumber: 312,
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
      reviews: [{ author: 'bob', state: 'APPROVED', submittedAt: '2026-03-10T00:00:00.000Z' }],
    });
    upsertPrReviewRequestByReviewer(db, second.status.id, {
      reviewer: 'carol',
      action: 'requested',
      eventAt: '2026-03-08T00:00:00.000Z',
    });
    upsertPrReviewRequestByReviewer(db, first.status.id, {
      reviewer: 'never-requested',
      action: 'removed',
      eventAt: '2026-03-15T00:00:00.000Z',
    });
    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/other/pull/313',
      owner: 'example',
      repo: 'other',
      prNumber: 313,
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
      reviews: [
        { author: 'other-repo', state: 'APPROVED', submittedAt: '2026-03-18T00:00:00.000Z' },
      ],
    });

    const reviewers = getRecentRepoReviewers(db, 'example', 'repo');
    expect(reviewers.map((login) => login.toLowerCase())).toEqual(['bob', 'carol', 'alice']);
    expect(getRecentRepoReviewers(db, 'example', 'repo', 1)).toHaveLength(1);
  });

  test('listExistingPrStatusProjectNumbers returns no rows for empty input', () => {
    expect(listExistingPrStatusProjectNumbers(db, [])).toEqual([]);
  });

  test('listExistingPrStatusProjectNumbers matches owner and repo case-insensitively', () => {
    const githubProject = getOrCreateProject(
      db,
      constructGitHubRepositoryId('ExampleOwner', 'ExampleRepo'),
      { origin: 'created' }
    );
    upsertPrStatus(db, {
      prUrl: 'https://github.com/exampleowner/examplerepo/pull/305',
      owner: 'exampleowner',
      repo: 'examplerepo',
      prNumber: 305,
      title: 'Case-insensitive lookup',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    expect(
      listExistingPrStatusProjectNumbers(db, [{ projectId: githubProject.id, prNumber: 305 }])
    ).toEqual([{ projectId: githubProject.id, prNumber: 305 }]);
  });

  test('listExistingPrStatusProjectNumbers does not match a PR to the wrong project', () => {
    const firstProject = getOrCreateProject(
      db,
      constructGitHubRepositoryId('first-owner', 'first-repo'),
      { origin: 'created' }
    );
    const secondProject = getOrCreateProject(
      db,
      constructGitHubRepositoryId('second-owner', 'second-repo'),
      { origin: 'created' }
    );
    upsertPrStatus(db, {
      prUrl: 'https://github.com/first-owner/first-repo/pull/306',
      owner: 'first-owner',
      repo: 'first-repo',
      prNumber: 306,
      title: 'First project PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });
    upsertPrStatus(db, {
      prUrl: 'https://github.com/second-owner/second-repo/pull/306',
      owner: 'second-owner',
      repo: 'second-repo',
      prNumber: 306,
      title: 'Second project PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    const results = listExistingPrStatusProjectNumbers(db, [
      { projectId: firstProject.id, prNumber: 306 },
      { projectId: firstProject.id, prNumber: 307 },
      { projectId: secondProject.id, prNumber: 306 },
    ]);

    expect(results).toEqual([
      { projectId: firstProject.id, prNumber: 306 },
      { projectId: secondProject.id, prNumber: 306 },
    ]);
  });

  test('listExistingPrStatusProjectNumbers skips non-GitHub repository IDs', () => {
    const nonGithubProject = getOrCreateProject(
      db,
      'gitlab.com__non-github-owner__non-github-repo',
      { origin: 'created' }
    );
    upsertPrStatus(db, {
      prUrl: 'https://github.com/non-github-owner/non-github-repo/pull/308',
      owner: 'non-github-owner',
      repo: 'non-github-repo',
      prNumber: 308,
      title: 'Non-GitHub repository ID',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    expect(
      listExistingPrStatusProjectNumbers(db, [{ projectId: nonGithubProject.id, prNumber: 308 }])
    ).toEqual([]);
  });

  test('listExistingPrStatusProjectNumbers deduplicates repeated inputs', () => {
    const githubProject = getOrCreateProject(
      db,
      constructGitHubRepositoryId('duplicate-owner', 'duplicate-repo'),
      { origin: 'created' }
    );
    upsertPrStatus(db, {
      prUrl: 'https://github.com/duplicate-owner/duplicate-repo/pull/309',
      owner: 'duplicate-owner',
      repo: 'duplicate-repo',
      prNumber: 309,
      title: 'Duplicate input lookup',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    expect(
      listExistingPrStatusProjectNumbers(db, [
        { projectId: githubProject.id, prNumber: 309 },
        { projectId: githubProject.id, prNumber: 309 },
        { projectId: githubProject.id, prNumber: 309 },
      ])
    ).toEqual([{ projectId: githubProject.id, prNumber: 309 }]);
  });

  test('listExistingPrStatusProjectNumbers deduplicates duplicate database matches', () => {
    const githubProject = getOrCreateProject(
      db,
      constructGitHubRepositoryId('duplicate-result-owner', 'duplicate-result-repo'),
      { origin: 'created' }
    );
    upsertPrStatus(db, {
      prUrl: 'https://github.com/duplicate-result-owner/duplicate-result-repo/pull/310',
      owner: 'duplicate-result-owner',
      repo: 'duplicate-result-repo',
      prNumber: 310,
      title: 'First duplicate result',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });
    upsertPrStatus(db, {
      prUrl: 'https://github.com/DUPLICATE-RESULT-OWNER/duplicate-result-repo/pulls/310',
      owner: 'DUPLICATE-RESULT-OWNER',
      repo: 'DUPLICATE-RESULT-REPO',
      prNumber: 310,
      title: 'Second duplicate result',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    expect(
      listExistingPrStatusProjectNumbers(db, [{ projectId: githubProject.id, prNumber: 310 }])
    ).toEqual([{ projectId: githubProject.id, prNumber: 310 }]);
  });

  test('listExistingPrStatusProjectNumbers batches large inputs', () => {
    const githubProject = getOrCreateProject(
      db,
      constructGitHubRepositoryId('large-lookup-owner', 'large-lookup-repo'),
      { origin: 'created' }
    );
    upsertPrStatus(db, {
      prUrl: 'https://github.com/large-lookup-owner/large-lookup-repo/pull/1310',
      owner: 'large-lookup-owner',
      repo: 'large-lookup-repo',
      prNumber: 1310,
      title: 'Large lookup',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    const pairs = Array.from({ length: 1_310 }, (_, index) => ({
      projectId: githubProject.id,
      prNumber: index + 1,
    }));

    expect(listExistingPrStatusProjectNumbers(db, pairs)).toEqual([
      { projectId: githubProject.id, prNumber: 1310 },
    ]);
  });

  test('findPrStatusesByRepositoryBranch matches repo case-insensitively and branch exactly', () => {
    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/310',
      owner: 'example',
      repo: 'repo',
      prNumber: 310,
      title: 'Matching PR',
      state: 'open',
      draft: false,
      headBranch: 'Feature/CaseSensitive',
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });
    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/311',
      owner: 'example',
      repo: 'repo',
      prNumber: 311,
      title: 'Wrong branch case',
      state: 'open',
      draft: false,
      headBranch: 'feature/casesensitive',
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    const results = findPrStatusesByRepositoryBranch(db, {
      owner: 'EXAMPLE',
      repo: 'REPO',
      branch: 'Feature/CaseSensitive',
    });

    expect(results.map((status) => status.pr_number)).toEqual([310]);
  });

  test('findPrStatusesByRepositoryBranch optionally filters open PRs and orders deterministically', () => {
    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/330',
      owner: 'example',
      repo: 'repo',
      prNumber: 330,
      title: 'Closed lower PR',
      state: 'closed',
      draft: false,
      headBranch: 'shared-branch',
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });
    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/320',
      owner: 'example',
      repo: 'repo',
      prNumber: 320,
      title: 'Open lower PR',
      state: 'open',
      draft: false,
      headBranch: 'shared-branch',
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });
    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/340',
      owner: 'example',
      repo: 'repo',
      prNumber: 340,
      title: 'Open higher PR',
      state: 'open',
      draft: false,
      headBranch: 'shared-branch',
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    const allResults = findPrStatusesByRepositoryBranch(db, {
      owner: 'example',
      repo: 'repo',
      branch: 'shared-branch',
    });
    const openResults = findPrStatusesByRepositoryBranch(db, {
      owner: 'example',
      repo: 'repo',
      branch: 'shared-branch',
      openOnly: true,
    });

    expect(allResults.map((status) => status.pr_number)).toEqual([320, 340, 330]);
    expect(openResults.map((status) => status.pr_number)).toEqual([320, 340]);
  });

  test('getLinkedPlansByPrUrl returns linked plans keyed by canonical PR url', () => {
    const pr1 = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/401',
      owner: 'example',
      repo: 'repo',
      prNumber: 401,
      title: 'Linked PR 1',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });
    const pr2 = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/402',
      owner: 'example',
      repo: 'repo',
      prNumber: 402,
      title: 'Linked PR 2',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    linkPlanToPr(db, 'plan-1', pr1.status.id);
    linkPlanToPr(db, 'plan-2', pr1.status.id);
    linkPlanToPr(db, 'plan-2', pr2.status.id);

    const links = getLinkedPlansByPrUrl(db, [
      'https://github.com/example/repo/pulls/401?tab=checks',
      'https://github.com/example/repo/pull/402',
      'https://github.com/example/repo/issues/999',
    ]);

    expect(links.get('https://github.com/example/repo/pull/401')).toEqual([
      {
        planUuid: 'plan-1',
        planId: 1,
        title: 'Plan 1',
        branch: null,
        hasProof: false,
        issueUrls: [],
      },
      {
        planUuid: 'plan-2',
        planId: 2,
        title: 'Plan 2',
        branch: null,
        hasProof: false,
        issueUrls: [],
      },
    ]);
    expect(links.get('https://github.com/example/repo/pull/402')).toEqual([
      {
        planUuid: 'plan-2',
        planId: 2,
        title: 'Plan 2',
        branch: null,
        hasProof: false,
        issueUrls: [],
      },
    ]);
    expect(links.has('https://github.com/example/repo/issues/999')).toBe(false);
  });

  test('getLinkedPlansByPrUrl uses the parent plan issues when a plan has none', () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'issue-parent',
      planId: 410,
      title: 'Parent',
      filename: '410.plan.md',
      issue: ['https://linear.app/team/issue/PAR-1'],
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'issue-child-own',
      planId: 411,
      title: 'Child with issue',
      filename: '411.plan.md',
      parentUuid: 'issue-parent',
      issue: ['https://github.com/example/repo/issues/12'],
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'issue-child-none',
      planId: 412,
      title: 'Child without issue',
      filename: '412.plan.md',
      parentUuid: 'issue-parent',
    });
    const pr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/410',
      owner: 'example',
      repo: 'repo',
      prNumber: 410,
      title: 'Issue PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });
    linkPlanToPr(db, 'issue-child-own', pr.status.id);
    linkPlanToPr(db, 'issue-child-none', pr.status.id);

    const links = getLinkedPlansByPrUrl(db, ['https://github.com/example/repo/pull/410']);

    expect(
      links
        .get('https://github.com/example/repo/pull/410')
        ?.map((plan) => [plan.planUuid, plan.issueUrls])
    ).toEqual([
      ['issue-child-own', ['https://github.com/example/repo/issues/12']],
      ['issue-child-none', ['https://linear.app/team/issue/PAR-1']],
    ]);
  });

  test('getLinkedPlansByPrUrl returns empty arrays for canonical PRs with no linked plans', () => {
    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/403',
      owner: 'example',
      repo: 'repo',
      prNumber: 403,
      title: 'Unlinked PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    const links = getLinkedPlansByPrUrl(db, [
      'https://github.com/example/repo/pull/403',
      'https://github.com/example/repo/pull/403?tab=checks',
    ]);

    expect(links.get('https://github.com/example/repo/pull/403')).toEqual([]);
    expect(links.size).toBe(1);
  });

  test('getLinkedPlansByPrUrl de-duplicates plans when explicit and auto links coexist', () => {
    const pr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/404',
      owner: 'example',
      repo: 'repo',
      prNumber: 404,
      title: 'Dual source plan link',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    linkPlanToPr(db, 'plan-1', pr.status.id, 'explicit');
    linkPlanToPr(db, 'plan-1', pr.status.id, 'auto');

    expect(getLinkedPlansByPrUrl(db, [pr.status.pr_url]).get(pr.status.pr_url)).toEqual([
      {
        planUuid: 'plan-1',
        planId: 1,
        title: 'Plan 1',
        branch: null,
        hasProof: false,
        issueUrls: [],
      },
    ]);
  });

  test('getLinkedPlansByPrUrl marks plans that have a non-deleted proof artifact', () => {
    const pr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/405',
      owner: 'example',
      repo: 'repo',
      prNumber: 405,
      title: 'Proof PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });
    linkPlanToPr(db, 'plan-1', pr.status.id);
    linkPlanToPr(db, 'plan-2', pr.status.id);

    const baseArtifact = {
      projectUuid: 'project-uuid',
      filename: 'proof.html',
      mimeType: 'text/html',
      size: 10,
      sha256: 'abc',
      storagePath: 'artifacts/proof.html',
    };
    // plan-1 has a proof artifact.
    insertArtifact(db, {
      ...baseArtifact,
      uuid: 'artifact-proof-1',
      planUuid: 'plan-1',
      message: buildProofArtifactMessage('demo'),
    });
    // plan-2 has only a non-proof artifact and a deleted proof artifact.
    insertArtifact(db, {
      ...baseArtifact,
      uuid: 'artifact-other-2',
      planUuid: 'plan-2',
      message: 'screenshot',
    });
    insertArtifact(db, {
      ...baseArtifact,
      uuid: 'artifact-deleted-proof-2',
      planUuid: 'plan-2',
      message: buildProofArtifactMessage(),
      deletedAt: '2026-03-21T00:00:00.000Z',
    });

    expect(getLinkedPlansByPrUrl(db, [pr.status.pr_url]).get(pr.status.pr_url)).toEqual([
      {
        planUuid: 'plan-1',
        planId: 1,
        title: 'Plan 1',
        branch: null,
        hasProof: true,
        proof: { kind: 'old_artifacts' },
        issueUrls: [],
      },
      {
        planUuid: 'plan-2',
        planId: 2,
        title: 'Plan 2',
        branch: null,
        hasProof: false,
        issueUrls: [],
      },
    ]);
  });

  test('getLinkedPlansByPrUrl adds the newest proof result of each plan', () => {
    nonSyncedUpsertPlan(db, projectId, { uuid: 'plan-1', planId: 1, title: 'Plan 1' });
    nonSyncedUpsertPlan(db, projectId, { uuid: 'plan-2', planId: 2, title: 'Plan 2' });
    nonSyncedUpsertPlan(db, projectId, { uuid: 'plan-3', planId: 3, title: 'Plan 3' });
    const pr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/7',
      owner: 'example',
      repo: 'repo',
      prNumber: 7,
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });
    for (const uuid of ['plan-1', 'plan-2', 'plan-3']) {
      linkPlanToPr(db, uuid, pr.status.id);
    }
    const store = (planUuid: string, runId: string): number =>
      insertProofRun(db, {
        runId,
        planUuid,
        projectId,
        overall: 'passed',
        result: {
          scenarios: [
            {
              id: 'AS-1',
              source: 'acceptance',
              title: 'One',
              checks: [{ title: 'A', state: 'pass' }],
            },
          ],
        },
        checkedCommit: null,
        baseCommit: null,
      }).id;
    store('plan-1', 'old');
    store('plan-1', 'new');
    const broken = store('plan-2', 'broken');
    db.prepare("UPDATE proof_run SET result_json = 'not json' WHERE id = ?").run(broken);

    const plans = getLinkedPlansByPrUrl(db, [pr.status.pr_url]).get(pr.status.pr_url)!;
    expect(plans.map((plan) => plan.proof)).toEqual([
      expect.objectContaining({ kind: 'result', runId: 'new', overall: 'passed' }),
      expect.objectContaining({ kind: 'unreadable', runId: 'broken' }),
      undefined,
    ]);
  });

  test('getPlansWithPrs returns open PR links and respects project filter', () => {
    // Set pull_request on plans so junction rows are not filtered as stale
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-1',
      planId: 1,
      title: 'Plan 1',
      filename: '1.plan.md',
      pullRequest: ['https://github.com/example/repo/pull/104'],
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-2',
      planId: 2,
      title: 'Plan 2',
      filename: '2.plan.md',
      pullRequest: ['https://github.com/example/repo/pull/105'],
    });
    nonSyncedUpsertPlan(db, otherProjectId, {
      uuid: 'plan-3',
      planId: 3,
      title: 'Plan 3',
      filename: '3.plan.md',
      pullRequest: ['https://github.com/example/repo/pull/104'],
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-4',
      planId: 4,
      title: 'Plan 4',
      filename: '4.plan.md',
      status: 'reviewed',
      pullRequest: ['https://github.com/example/repo/pull/104'],
    });

    const openPr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/104',
      owner: 'example',
      repo: 'repo',
      prNumber: 104,
      title: 'PR 104',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });
    const closedPr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/105',
      owner: 'example',
      repo: 'repo',
      prNumber: 105,
      title: 'PR 105',
      state: 'closed',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    linkPlanToPr(db, 'plan-1', openPr.status.id);
    linkPlanToPr(db, 'plan-2', closedPr.status.id);
    linkPlanToPr(db, 'plan-3', openPr.status.id);

    expect(getPlansWithPrs(db)).toEqual([
      {
        uuid: 'plan-1',
        projectId,
        planId: 1,
        title: 'Plan 1',
        prUrls: ['https://github.com/example/repo/pull/104'],
      },
      {
        uuid: 'plan-3',
        projectId: otherProjectId,
        planId: 3,
        title: 'Plan 3',
        prUrls: ['https://github.com/example/repo/pull/104'],
      },
      {
        uuid: 'plan-4',
        projectId,
        planId: 4,
        title: 'Plan 4',
        prUrls: ['https://github.com/example/repo/pull/104'],
      },
    ]);

    expect(getPlansWithPrs(db, projectId)).toEqual([
      {
        uuid: 'plan-1',
        projectId,
        planId: 1,
        title: 'Plan 1',
        prUrls: ['https://github.com/example/repo/pull/104'],
      },
      {
        uuid: 'plan-4',
        projectId,
        planId: 4,
        title: 'Plan 4',
        prUrls: ['https://github.com/example/repo/pull/104'],
      },
    ]);
  });

  test('getPlansWithPrs returns plans with pull_request URLs even without plan_pr junction rows', () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-1',
      planId: 1,
      title: 'Plan 1',
      filename: '1.plan.md',
      status: 'in_progress',
      pullRequest: ['https://github.com/example/repo/pull/204'],
    });

    expect(getPlansWithPrs(db)).toEqual([
      {
        uuid: 'plan-1',
        projectId,
        planId: 1,
        title: 'Plan 1',
        prUrls: ['https://github.com/example/repo/pull/204'],
      },
    ]);
  });

  test('getPlansWithPrs excludes cached closed PRs from the pull_request fallback branch', () => {
    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/205',
      owner: 'example',
      repo: 'repo',
      prNumber: 205,
      title: 'Closed PR 205',
      state: 'closed',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-1',
      planId: 1,
      title: 'Plan 1',
      filename: '1.plan.md',
      status: 'in_progress',
      pullRequest: ['https://github.com/example/repo/pull/205'],
    });

    expect(getPlansWithPrs(db)).toEqual([]);
  });

  test('getPlansWithPrs excludes stale plan_pr rows when the current plan pull_request is empty', () => {
    const openPr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/206',
      owner: 'example',
      repo: 'repo',
      prNumber: 206,
      title: 'PR 206',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-1',
      planId: 1,
      title: 'Plan 1',
      filename: '1.plan.md',
      status: 'in_progress',
      pullRequest: [],
    });
    linkPlanToPr(db, 'plan-1', openPr.status.id);

    expect(getPlansWithPrs(db)).toEqual([]);
  });

  test('getPlansWithPrs excludes stale plan_pr rows when plan has no pull_request field (NULL)', () => {
    const openPr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/207',
      owner: 'example',
      repo: 'repo',
      prNumber: 207,
      title: 'PR 207',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    // plan-1 was created in beforeEach without pullRequest field (NULL in DB)
    linkPlanToPr(db, 'plan-1', openPr.status.id);

    expect(getPlansWithPrs(db)).toEqual([]);
  });

  test('getPlansWithPrs keeps auto-linked rows when plan has no explicit pull_request values', () => {
    const openPr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/208',
      owner: 'example',
      repo: 'repo',
      prNumber: 208,
      title: 'Auto-linked open PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    linkPlanToPr(db, 'plan-1', openPr.status.id, 'auto');

    expect(getPlansWithPrs(db)).toEqual([
      {
        uuid: 'plan-1',
        projectId,
        planId: 1,
        title: 'Plan 1',
        prUrls: ['https://github.com/example/repo/pull/208'],
      },
    ]);
  });

  test('getPlansWithPrs de-duplicates PR URLs when explicit and auto links coexist', () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-1',
      planId: 1,
      title: 'Plan 1',
      filename: '1.plan.md',
      status: 'in_progress',
      pullRequest: ['https://github.com/example/repo/pull/209'],
    });

    const openPr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/209',
      owner: 'example',
      repo: 'repo',
      prNumber: 209,
      title: 'Dual source open PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    linkPlanToPr(db, 'plan-1', openPr.status.id, 'explicit');
    linkPlanToPr(db, 'plan-1', openPr.status.id, 'auto');

    expect(getPlansWithPrs(db)).toEqual([
      {
        uuid: 'plan-1',
        projectId,
        planId: 1,
        title: 'Plan 1',
        prUrls: ['https://github.com/example/repo/pull/209'],
      },
    ]);
  });

  test('cleanOrphanedPrStatus retains unlinked open PR status rows', () => {
    const kept = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/106',
      owner: 'example',
      repo: 'repo',
      prNumber: 106,
      title: 'PR 106',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });
    const openOrphan = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/107',
      owner: 'example',
      repo: 'repo',
      prNumber: 107,
      title: 'PR 107',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    linkPlanToPr(db, 'plan-1', kept.status.id);

    expect(cleanOrphanedPrStatus(db)).toBe(0);
    expect(getPrStatusByUrl(db, 'https://github.com/example/repo/pull/106')).not.toBeNull();
    expect(getPrStatusByUrl(db, 'https://github.com/example/repo/pull/107')?.status.id).toBe(
      openOrphan.status.id
    );
  });

  test('cleanOrphanedPrStatus removes unlinked closed and merged PR status rows with child data', () => {
    const closedOrphan = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/107',
      owner: 'example',
      repo: 'repo',
      prNumber: 107,
      title: 'Closed orphan PR 107',
      state: 'closed',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
      reviews: [{ author: 'alice', state: 'APPROVED' }],
    });
    const mergedOrphan = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/110',
      owner: 'example',
      repo: 'repo',
      prNumber: 110,
      title: 'Merged orphan PR 110',
      state: 'merged',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
      reviews: [{ author: 'bob', state: 'COMMENTED' }],
    });
    upsertPrReviewRequestByReviewer(db, closedOrphan.status.id, {
      reviewer: 'alice',
      action: 'requested',
      eventAt: '2026-03-20T00:01:00.000Z',
    });
    upsertPrReviewRequestByReviewer(db, mergedOrphan.status.id, {
      reviewer: 'bob',
      action: 'requested',
      eventAt: '2026-03-20T00:02:00.000Z',
    });

    expect(cleanOrphanedPrStatus(db)).toBe(2);
    expect(getPrStatusByUrl(db, 'https://github.com/example/repo/pull/107')).toBeNull();
    expect(getPrStatusByUrl(db, 'https://github.com/example/repo/pull/110')).toBeNull();
    expect(
      db.prepare('SELECT COUNT(*) AS count FROM pr_review').get() as { count: number }
    ).toEqual({ count: 0 });
    expect(
      db.prepare('SELECT COUNT(*) AS count FROM pr_review_request').get() as { count: number }
    ).toEqual({ count: 0 });
  });

  test('cleanOrphanedPrStatus keeps non-open rows linked from any plan and removes them after final unlink', () => {
    const shared = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/108',
      owner: 'example',
      repo: 'repo',
      prNumber: 108,
      title: 'Shared PR 108',
      state: 'closed',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
      checks: [{ name: 'ci', source: 'check_run', status: 'completed', conclusion: 'success' }],
      reviews: [{ author: 'alice', state: 'APPROVED' }],
      labels: [{ name: 'shared' }],
    });

    linkPlanToPr(db, 'plan-1', shared.status.id);
    linkPlanToPr(db, 'plan-2', shared.status.id);

    expect(cleanOrphanedPrStatus(db)).toBe(0);
    expect(getPrStatusByUrl(db, 'https://github.com/example/repo/pull/108')?.checks).toHaveLength(
      1
    );

    unlinkPlanFromPr(db, 'plan-1', shared.status.id);
    expect(cleanOrphanedPrStatus(db)).toBe(0);
    expect(getPrStatusByUrl(db, 'https://github.com/example/repo/pull/108')?.reviews).toHaveLength(
      1
    );

    unlinkPlanFromPr(db, 'plan-2', shared.status.id);
    expect(cleanOrphanedPrStatus(db)).toBe(1);
    expect(getPrStatusByUrl(db, 'https://github.com/example/repo/pull/108')).toBeNull();
    for (const table of ['pr_check_run', 'pr_review', 'pr_label']) {
      expect(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 0 });
    }
  });

  test('cleanOrphanedPrStatus keeps rows referenced by plan pull_request without plan_pr links', () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-1',
      planId: 1,
      title: 'Plan 1',
      filename: '1.plan.md',
      pullRequest: ['https://github.com/example/repo/pull/109'],
    });

    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/109',
      owner: 'example',
      repo: 'repo',
      prNumber: 109,
      title: 'Referenced by plan JSON',
      state: 'closed',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    expect(cleanOrphanedPrStatus(db)).toBe(0);
    expect(getPrStatusByUrl(db, 'https://github.com/example/repo/pull/109')).not.toBeNull();
  });

  test('cleanOrphanedPrStatus keeps canonical cache rows referenced by equivalent non-canonical plan URLs', () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-1',
      planId: 1,
      title: 'Plan 1',
      filename: '1.plan.md',
      pullRequest: ['https://github.com/example/repo/pulls/123?tab=checks'],
    });

    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/123',
      owner: 'example',
      repo: 'repo',
      prNumber: 123,
      title: 'Canonical PR 123',
      // Closed (not open) so retention here is driven solely by the
      // referencedPrUrls canonicalization path, not the open-state retention.
      state: 'closed',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    expect(cleanOrphanedPrStatus(db)).toBe(0);
    expect(getPrStatusByUrl(db, 'https://github.com/example/repo/pull/123')).not.toBeNull();
  });

  test('cleanOrphanedPrStatus keeps unlinked merged PRs until the retention period ends', () => {
    const mergedAt = '2026-03-20T12:00:00.000Z';
    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/120',
      owner: 'example',
      repo: 'repo',
      prNumber: 120,
      title: 'Recently merged PR 120',
      state: 'merged',
      draft: false,
      mergedAt,
      lastFetchedAt: '2026-03-20T12:00:00.000Z',
      reviews: [{ author: 'alice', state: 'APPROVED' }],
    });
    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/121',
      owner: 'example',
      repo: 'repo',
      prNumber: 121,
      title: 'Closed PR 121',
      state: 'closed',
      draft: false,
      lastFetchedAt: '2026-03-20T12:00:00.000Z',
    });

    // Six days after the merge: the merged PR stays, the closed PR goes.
    expect(cleanOrphanedPrStatus(db, { now: new Date('2026-03-26T12:00:00.000Z') })).toBe(1);
    expect(getPrStatusByUrl(db, 'https://github.com/example/repo/pull/120')?.reviews).toHaveLength(
      1
    );
    expect(getPrStatusByUrl(db, 'https://github.com/example/repo/pull/121')).toBeNull();

    // Seven days after the merge, the merged PR is removed with its child rows.
    expect(cleanOrphanedPrStatus(db, { now: new Date('2026-03-27T12:00:00.000Z') })).toBe(1);
    expect(getPrStatusByUrl(db, 'https://github.com/example/repo/pull/120')).toBeNull();
    expect(db.prepare('SELECT COUNT(*) AS count FROM pr_review').get()).toEqual({ count: 0 });
  });

  test('cleanOrphanedPrStatus removes merged PRs with an invalid merged_at', () => {
    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/122',
      owner: 'example',
      repo: 'repo',
      prNumber: 122,
      title: 'Merged PR 122',
      state: 'merged',
      draft: false,
      mergedAt: 'not a date',
      lastFetchedAt: '2026-03-20T12:00:00.000Z',
    });

    expect(cleanOrphanedPrStatus(db, { now: new Date('2026-03-20T13:00:00.000Z') })).toBe(1);
  });

  test('getRecentlyMergedPrStatusesForRepo returns PRs merged in the retention period, newest first', () => {
    const insert = (prNumber: number, state: 'open' | 'closed' | 'merged', mergedAt?: string) =>
      upsertPrStatus(db, {
        prUrl: `https://github.com/example/repo/pull/${prNumber}`,
        owner: 'example',
        repo: 'repo',
        prNumber,
        title: `PR ${prNumber}`,
        state,
        draft: false,
        mergedAt: mergedAt ?? null,
        lastFetchedAt: '2026-03-20T12:00:00.000Z',
      });
    insert(130, 'merged', '2026-03-24T09:00:00.000Z');
    insert(131, 'merged', '2026-03-25T09:00:00.000Z');
    insert(132, 'merged', '2026-03-10T09:00:00.000Z'); // too old
    insert(133, 'merged'); // no merged_at
    insert(134, 'open');
    insert(135, 'closed');
    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/other/pull/136',
      owner: 'example',
      repo: 'other',
      prNumber: 136,
      title: 'Other repo PR',
      state: 'merged',
      draft: false,
      mergedAt: '2026-03-25T09:00:00.000Z',
      lastFetchedAt: '2026-03-20T12:00:00.000Z',
    });

    const result = getRecentlyMergedPrStatusesForRepo(db, 'example', 'repo', {
      now: new Date('2026-03-26T00:00:00.000Z'),
    });
    expect(result.map((pr) => pr.status.pr_number)).toEqual([131, 130]);
  });

  test('cleanOrphanedPrStatus mixed: open orphan retained, closed/merged orphans removed, linked rows unaffected', () => {
    // open orphan — must be retained
    const openOrphan = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/201',
      owner: 'example',
      repo: 'repo',
      prNumber: 201,
      title: 'Open orphan',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
      reviews: [{ author: 'alice', state: 'APPROVED' }],
    });
    upsertPrReviewRequestByReviewer(db, openOrphan.status.id, {
      reviewer: 'alice',
      action: 'requested',
      eventAt: '2026-03-20T00:01:00.000Z',
    });

    // closed orphan — must be removed (with cascade)
    const closedOrphan = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/202',
      owner: 'example',
      repo: 'repo',
      prNumber: 202,
      title: 'Closed orphan',
      state: 'closed',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
      reviews: [{ author: 'bob', state: 'COMMENTED' }],
    });
    upsertPrReviewRequestByReviewer(db, closedOrphan.status.id, {
      reviewer: 'bob',
      action: 'requested',
      eventAt: '2026-03-20T00:02:00.000Z',
    });

    // merged orphan — must be removed (with cascade)
    const mergedOrphan = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/203',
      owner: 'example',
      repo: 'repo',
      prNumber: 203,
      title: 'Merged orphan',
      state: 'merged',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
      reviews: [{ author: 'carol', state: 'APPROVED' }],
    });

    // open plan-linked row — must be retained
    const openLinked = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/204',
      owner: 'example',
      repo: 'repo',
      prNumber: 204,
      title: 'Open linked',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });
    linkPlanToPr(db, 'plan-1', openLinked.status.id);

    // closed plan-linked row — must be retained
    const closedLinked = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/205',
      owner: 'example',
      repo: 'repo',
      prNumber: 205,
      title: 'Closed linked',
      state: 'closed',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
      reviews: [{ author: 'dave', state: 'APPROVED' }],
    });
    linkPlanToPr(db, 'plan-2', closedLinked.status.id);

    // The count includes only the pr_status rows (closedOrphan and mergedOrphan).
    // The checks below make sure that the cascade also deleted their child rows.
    const deleted = cleanOrphanedPrStatus(db);
    expect(deleted).toBe(2);

    // open orphan and its child rows must survive
    expect(getPrStatusByUrl(db, 'https://github.com/example/repo/pull/201')).not.toBeNull();
    const remainingReviews = db
      .prepare('SELECT COUNT(*) AS count FROM pr_review WHERE pr_status_id = ?')
      .get(openOrphan.status.id) as { count: number };
    expect(remainingReviews.count).toBe(1);
    const remainingRequests = db
      .prepare('SELECT COUNT(*) AS count FROM pr_review_request WHERE pr_status_id = ?')
      .get(openOrphan.status.id) as { count: number };
    expect(remainingRequests.count).toBe(1);

    // closed and merged orphans must be gone
    expect(getPrStatusByUrl(db, 'https://github.com/example/repo/pull/202')).toBeNull();
    expect(getPrStatusByUrl(db, 'https://github.com/example/repo/pull/203')).toBeNull();
    // their child rows must also be gone (cascade)
    const orphanReviews = db
      .prepare('SELECT COUNT(*) AS count FROM pr_review WHERE pr_status_id IN (?, ?)')
      .get(closedOrphan.status.id, mergedOrphan.status.id) as { count: number };
    expect(orphanReviews.count).toBe(0);
    const orphanRequests = db
      .prepare('SELECT COUNT(*) AS count FROM pr_review_request WHERE pr_status_id IN (?, ?)')
      .get(closedOrphan.status.id, mergedOrphan.status.id) as { count: number };
    expect(orphanRequests.count).toBe(0);

    // plan-linked rows must be untouched
    expect(getPrStatusByUrl(db, 'https://github.com/example/repo/pull/204')).not.toBeNull();
    expect(getPrStatusByUrl(db, 'https://github.com/example/repo/pull/205')).not.toBeNull();
    const linkedReview = db
      .prepare('SELECT COUNT(*) AS count FROM pr_review WHERE pr_status_id = ?')
      .get(closedLinked.status.id) as { count: number };
    expect(linkedReview.count).toBe(1);
  });

  test('upsertPrStatus stores and updates diff stat fields', () => {
    const created = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/900',
      owner: 'example',
      repo: 'repo',
      prNumber: 900,
      author: 'alice',
      title: 'PR with diff stats',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
      additions: 42,
      deletions: 17,
      changedFiles: 3,
    });

    expect(created.status.additions).toBe(42);
    expect(created.status.deletions).toBe(17);
    expect(created.status.changed_files).toBe(3);

    const updated = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/900',
      owner: 'example',
      repo: 'repo',
      prNumber: 900,
      author: 'alice',
      title: 'PR with updated diff stats',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-21T00:00:00.000Z',
      additions: 100,
      deletions: 50,
      changedFiles: 10,
    });

    expect(updated.status.id).toBe(created.status.id);
    expect(updated.status.additions).toBe(100);
    expect(updated.status.deletions).toBe(50);
    expect(updated.status.changed_files).toBe(10);
  });

  test('upsertPrStatus sets, keeps, and clears the merge queue entry time', () => {
    const base = {
      prUrl: 'https://github.com/example/repo/pull/903',
      owner: 'example',
      repo: 'repo',
      prNumber: 903,
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    };

    expect(upsertPrStatus(db, base).status.merge_queue_enqueued_at).toBeNull();
    expect(
      upsertPrStatus(db, { ...base, mergeQueueEnqueuedAt: '2026-03-20T01:00:00.000Z' }).status
        .merge_queue_enqueued_at
    ).toBe('2026-03-20T01:00:00.000Z');
    // An omitted value keeps the stored entry time (for example a review-thread refresh).
    expect(upsertPrStatus(db, base).status.merge_queue_enqueued_at).toBe(
      '2026-03-20T01:00:00.000Z'
    );
    expect(
      upsertPrStatusMetadata(db, { ...base, mergeQueueEnqueuedAt: undefined }).status
        .merge_queue_enqueued_at
    ).toBe('2026-03-20T01:00:00.000Z');
    expect(
      upsertPrStatus(db, { ...base, mergeQueueEnqueuedAt: null }).status.merge_queue_enqueued_at
    ).toBeNull();
  });

  test('upsertPrStatus sets, keeps, and clears the auto-merge state', () => {
    const base = {
      prUrl: 'https://github.com/example/repo/pull/904',
      owner: 'example',
      repo: 'repo',
      prNumber: 904,
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    };

    const created = upsertPrStatus(db, base).status;
    expect(created.auto_merge_enabled_at).toBeNull();
    expect(created.auto_merge_method).toBeNull();

    const enabled = upsertPrStatus(db, {
      ...base,
      autoMerge: { enabledAt: '2026-03-20T01:00:00.000Z', mergeMethod: 'SQUASH' },
    }).status;
    expect(enabled.auto_merge_enabled_at).toBe('2026-03-20T01:00:00.000Z');
    expect(enabled.auto_merge_method).toBe('SQUASH');

    // An omitted value keeps the stored state.
    expect(upsertPrStatus(db, base).status.auto_merge_method).toBe('SQUASH');
    expect(upsertPrStatusMetadata(db, base).status.auto_merge_enabled_at).toBe(
      '2026-03-20T01:00:00.000Z'
    );

    const disabled = upsertPrStatusMetadata(db, { ...base, autoMerge: null }).status;
    expect(disabled.auto_merge_enabled_at).toBeNull();
    expect(disabled.auto_merge_method).toBeNull();
  });

  test('upsertPrStatus stores null diff stats when not provided', () => {
    const created = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/901',
      owner: 'example',
      repo: 'repo',
      prNumber: 901,
      author: 'alice',
      title: 'PR without diff stats',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });

    expect(created.status.additions).toBeNull();
    expect(created.status.deletions).toBeNull();
    expect(created.status.changed_files).toBeNull();
  });

  test('upsertPrStatus replaces diff stats with null when explicitly set to null', () => {
    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/902',
      owner: 'example',
      repo: 'repo',
      prNumber: 902,
      author: 'alice',
      title: 'PR with diff stats',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
      additions: 5,
      deletions: 2,
      changedFiles: 1,
    });

    const updated = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/902',
      owner: 'example',
      repo: 'repo',
      prNumber: 902,
      author: 'alice',
      title: 'PR with diff stats cleared',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-21T00:00:00.000Z',
      additions: null,
      deletions: null,
      changedFiles: null,
    });

    expect(updated.status.additions).toBeNull();
    expect(updated.status.deletions).toBeNull();
    expect(updated.status.changed_files).toBeNull();
  });

  test('upsertPrStatusMetadata stores diff stat fields', () => {
    const created = upsertPrStatusMetadata(db, {
      prUrl: 'https://github.com/example/repo/pull/910',
      owner: 'example',
      repo: 'repo',
      prNumber: 910,
      author: 'alice',
      title: 'PR with diff stats via metadata',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
      additions: 30,
      deletions: 10,
      changedFiles: 5,
    });

    expect(created.status.additions).toBe(30);
    expect(created.status.deletions).toBe(10);
    expect(created.status.changed_files).toBe(5);
  });

  test('upsertPrStatusMetadata preserves existing diff stats when new values are null (COALESCE behavior)', () => {
    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/911',
      owner: 'example',
      repo: 'repo',
      prNumber: 911,
      author: 'alice',
      title: 'PR with diff stats',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
      additions: 42,
      deletions: 17,
      changedFiles: 3,
    });

    // Webhook event without diff stats (null values) should not overwrite existing values
    const updated = upsertPrStatusMetadata(db, {
      prUrl: 'https://github.com/example/repo/pull/911',
      owner: 'example',
      repo: 'repo',
      prNumber: 911,
      author: 'alice',
      title: 'Updated title',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-21T00:00:00.000Z',
      additions: null,
      deletions: null,
      changedFiles: null,
      prUpdatedAt: '2026-03-21T00:00:00.000Z',
    });

    expect(updated.status.additions).toBe(42);
    expect(updated.status.deletions).toBe(17);
    expect(updated.status.changed_files).toBe(3);
  });

  test('upsertPrStatusMetadata overwrites diff stats when new values are provided', () => {
    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/912',
      owner: 'example',
      repo: 'repo',
      prNumber: 912,
      author: 'alice',
      title: 'PR with diff stats',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
      additions: 42,
      deletions: 17,
      changedFiles: 3,
    });

    const updated = upsertPrStatusMetadata(db, {
      prUrl: 'https://github.com/example/repo/pull/912',
      owner: 'example',
      repo: 'repo',
      prNumber: 912,
      author: 'alice',
      title: 'Updated title',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-21T00:00:00.000Z',
      additions: 100,
      deletions: 50,
      changedFiles: 8,
      prUpdatedAt: '2026-03-21T00:00:00.000Z',
    });

    expect(updated.status.additions).toBe(100);
    expect(updated.status.deletions).toBe(50);
    expect(updated.status.changed_files).toBe(8);
  });
});
