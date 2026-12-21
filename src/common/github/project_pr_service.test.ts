import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { DATABASE_FILENAME, openDatabase } from '../../tim/db/database.js';
import { getBranchMergeRequirements } from '../../tim/db/branch_merge_requirements.js';
import { nonSyncedUpsertPlan } from '../../tim/db/plan.js';
import { getOrCreateProject } from '../../tim/db/project.js';
import {
  getLinkedPlansByPrUrl,
  linkPlanToPr,
  getPrStatusesForRepo,
  upsertPrStatus,
} from '../../tim/db/pr_status.js';
import {
  type OpenPullRequestWithRequestedReviewers,
  fetchOpenPullRequestsWithReviewers,
} from './pull_requests.js';

vi.mock('./pull_requests.js', () => ({
  partitionUserRelevantOpenPrs: vi.fn(),
  parseOwnerRepoFromRepositoryId: vi.fn((id: string) => {
    const parts = id.split('__');
    if (parts[0] !== 'github.com') return null;
    return { owner: parts[1], repo: parts[2] };
  }),
  fetchOpenPullRequestsWithReviewers: vi.fn(),
}));

vi.mock('./pr_status.js', () => ({
  fetchPrFullStatus: vi.fn(),
}));

vi.mock('./branch_merge_requirements.ts', () => ({
  fetchBranchMergeRequirements: vi.fn(),
}));

import { partitionUserRelevantOpenPrs } from './pull_requests.js';
import { fetchPrFullStatus } from './pr_status.js';
import { fetchBranchMergeRequirements } from './branch_merge_requirements.ts';

function makePr(opts: {
  number: number;
  title: string;
  headRefName: string;
  userLogin: string;
  requestedReviewers?: string[];
}): OpenPullRequestWithRequestedReviewers {
  return {
    number: opts.number,
    title: opts.title,
    headRefName: opts.headRefName,
    html_url: `https://github.com/example/repo/pull/${opts.number}`,
    user: { login: opts.userLogin },
    requestedReviewers: (opts.requestedReviewers ?? []).map((login) => ({ login })),
  };
}

function makeFullStatus(prNumber: number, overrides: Record<string, unknown> = {}) {
  return {
    number: prNumber,
    author: `author-${prNumber}`,
    title: `PR #${prNumber}`,
    state: 'open' as const,
    isDraft: false,
    mergeable: 'MERGEABLE' as const,
    mergedAt: null,
    headSha: `sha-${prNumber}`,
    baseRefName: 'main',
    headRefName: `feature/${prNumber}`,
    reviewDecision: null,
    labels: [],
    reviews: [],
    checks: [],
    checkRollupState: 'pending' as const,
    latestCommitPushedAt: null,
    createdAt: `2026-01-${String(prNumber).padStart(2, '0')}T08:00:00.000Z`,
    updatedAt: `2026-01-${String(prNumber).padStart(2, '0')}T09:00:00.000Z`,
    additions: null,
    deletions: null,
    changedFiles: null,
    ...overrides,
  };
}

describe('common/github/project_pr_service', () => {
  let tempDir: string;
  let db: Database;
  let projectId: number;

  beforeEach(async () => {
    vi.clearAllMocks();

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-project-pr-service-test-'));
    db = openDatabase(path.join(tempDir, DATABASE_FILENAME));
    projectId = getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' }).id;

    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-1',
      planId: 1,
      title: 'Plan 1',
      branch: 'feature/one',
      filename: '1.plan.md',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-2',
      planId: 2,
      title: 'Plan 2',
      branch: 'feature/two',
      filename: '2.plan.md',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-3',
      planId: 3,
      title: 'Plan 3',
      filename: '3.plan.md',
    });

    vi.mocked(fetchBranchMergeRequirements).mockResolvedValue({
      owner: 'example',
      repo: 'repo',
      branchName: 'main',
      requirements: [],
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    db.close(false);
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('getProjectPlanBranchMatches groups plans by exact branch name', async () => {
    const { getProjectPlanBranchMatches } = await import('./project_pr_service.ts');

    expect(getProjectPlanBranchMatches(db, projectId)).toEqual(
      new Map([
        ['feature/one', [{ planUuid: 'plan-1', planId: 1 }]],
        ['feature/two', [{ planUuid: 'plan-2', planId: 2 }]],
      ])
    );
  });

  test('refreshProjectPrs fetches, caches, groups, and auto-links project PRs', async () => {
    vi.mocked(fetchOpenPullRequestsWithReviewers).mockImplementation(async () => [
      makePr({ number: 11, title: 'My PR', headRefName: 'feature/one', userLogin: 'dimfeld' }),
      makePr({
        number: 12,
        title: 'Needs review',
        headRefName: 'feature/two',
        userLogin: 'alice',
        requestedReviewers: ['dimfeld'],
      }),
      makePr({
        number: 13,
        title: 'Already reviewed',
        headRefName: 'feature/three',
        userLogin: 'bob',
      }),
    ]);

    vi.mocked(partitionUserRelevantOpenPrs).mockImplementation((prs, username) => {
      const normalizedUsername = username.toLowerCase();
      const authored = prs.filter((pr) => pr.user?.login?.toLowerCase() === normalizedUsername);
      const reviewing = prs.filter((pr) =>
        pr.requestedReviewers?.some(
          (reviewer: any) => reviewer.login?.toLowerCase() === normalizedUsername
        )
      );
      return { authored, reviewing };
    });
    vi.mocked(fetchPrFullStatus).mockImplementation(
      async (_owner: string, _repo: string, prNumber: number) =>
        makeFullStatus(prNumber, {
          title: prNumber === 11 ? 'My PR' : prNumber === 12 ? 'Needs review' : 'Already reviewed',
          headRefName:
            prNumber === 11 ? 'feature/one' : prNumber === 12 ? 'feature/two' : 'feature/three',
          reviewDecision: prNumber === 12 ? 'REVIEW_REQUIRED' : null,
          reviews:
            prNumber === 11
              ? [{ author: 'dimfeld', state: 'COMMENTED', submittedAt: null }]
              : prNumber === 12
                ? [{ author: 'alice', state: 'COMMENTED', submittedAt: null }]
                : [{ author: 'dimfeld', state: 'APPROVED', submittedAt: null }],
        })
    );

    const { refreshProjectPrs } = await import('./project_pr_service.ts');
    const result = await refreshProjectPrs(db, projectId, 'dimfeld');

    expect(fetchOpenPullRequestsWithReviewers).toHaveBeenCalledTimes(1);
    expect(fetchPrFullStatus).toHaveBeenCalledTimes(3);
    expect(result.authored.map((detail) => detail.status.pr_number)).toEqual([11]);
    expect(result.authored[0]?.status.author).toBe('author-11');
    expect(result.reviewing[0]?.status.requested_reviewers).toBe('["dimfeld"]');
    // PR 12 is in reviewing (requested reviewer), PR 13 has dimfeld APPROVED review
    expect(result.reviewing.map((detail) => detail.status.pr_number)).toEqual([12, 13]);
    // Only authored PRs are auto-linked, not review-only PRs
    expect(result.newLinks).toEqual([
      { prUrl: 'https://github.com/example/repo/pull/11', planId: 1 },
    ]);

    expect(
      getPrStatusesForRepo(db, 'example', 'repo').map((detail) => detail.status.pr_number)
    ).toEqual([11, 12, 13]);
    expect(
      getLinkedPlansByPrUrl(db, ['https://github.com/example/repo/pull/11']).get(
        'https://github.com/example/repo/pull/11'
      )
    ).toEqual([
      {
        planUuid: 'plan-1',
        planId: 1,
        title: 'Plan 1',
        branch: 'feature/one',
        hasProof: false,
        issueUrls: [],
      },
    ]);
  });

  test('refreshProjectPrs persists diff stats from full status fetch', async () => {
    vi.mocked(fetchOpenPullRequestsWithReviewers).mockImplementation(async () => [
      makePr({
        number: 11,
        title: 'PR with stats',
        headRefName: 'feature/stats',
        userLogin: 'dimfeld',
      }),
    ]);
    vi.mocked(partitionUserRelevantOpenPrs).mockImplementation((prs) => ({
      authored: prs,
      reviewing: [],
    }));
    vi.mocked(fetchPrFullStatus).mockImplementation(async () =>
      makeFullStatus(11, {
        title: 'PR with stats',
        headRefName: 'feature/stats',
        additions: 42,
        deletions: 17,
        changedFiles: 3,
      })
    );

    const { refreshProjectPrs } = await import('./project_pr_service.ts');
    const result = await refreshProjectPrs(db, projectId, 'dimfeld');

    expect(result.authored[0]?.status.additions).toBe(42);
    expect(result.authored[0]?.status.deletions).toBe(17);
    expect(result.authored[0]?.status.changed_files).toBe(3);
  });

  test('refreshProjectPrs backfills ready_at for open non-draft PRs when missing', async () => {
    vi.mocked(fetchOpenPullRequestsWithReviewers).mockImplementation(async () => [
      makePr({
        number: 11,
        title: 'Ready PR',
        headRefName: 'feature/ready',
        userLogin: 'dimfeld',
      }),
    ]);
    vi.mocked(partitionUserRelevantOpenPrs).mockImplementation((prs) => ({
      authored: prs,
      reviewing: [],
    }));
    vi.mocked(fetchPrFullStatus).mockImplementation(async () =>
      makeFullStatus(11, {
        title: 'Ready PR',
        headRefName: 'feature/ready',
        latestCommitPushedAt: '2026-02-01T10:00:00.000Z',
        updatedAt: '2026-02-01T09:00:00.000Z',
        createdAt: '2026-02-01T08:00:00.000Z',
      })
    );

    const { refreshProjectPrs } = await import('./project_pr_service.ts');
    await refreshProjectPrs(db, projectId, 'dimfeld');

    const [detail] = getPrStatusesForRepo(db, 'example', 'repo');
    expect(detail?.status.ready_at).toBe('2026-02-01T10:00:00.000Z');
  });

  test('refreshProjectPrs falls back to updated_at then created_at for ready_at backfill', async () => {
    vi.mocked(fetchOpenPullRequestsWithReviewers).mockImplementation(async () => [
      makePr({
        number: 11,
        title: 'Ready PR',
        headRefName: 'feature/ready',
        userLogin: 'dimfeld',
      }),
    ]);
    vi.mocked(partitionUserRelevantOpenPrs).mockImplementation((prs) => ({
      authored: prs,
      reviewing: [],
    }));

    const { refreshProjectPrs } = await import('./project_pr_service.ts');
    vi.mocked(fetchPrFullStatus).mockImplementationOnce(async () =>
      makeFullStatus(11, {
        latestCommitPushedAt: null,
        updatedAt: '2026-02-01T09:00:00.000Z',
        createdAt: '2026-02-01T08:00:00.000Z',
      })
    );
    await refreshProjectPrs(db, projectId, 'dimfeld');
    expect(getPrStatusesForRepo(db, 'example', 'repo')[0]?.status.ready_at).toBe(
      '2026-02-01T09:00:00.000Z'
    );

    vi.mocked(fetchPrFullStatus).mockImplementationOnce(async () =>
      makeFullStatus(11, {
        latestCommitPushedAt: null,
        updatedAt: null,
        createdAt: '2026-02-01T08:00:00.000Z',
      })
    );
    db.prepare('UPDATE pr_status SET ready_at = NULL WHERE pr_number = 11').run();
    await refreshProjectPrs(db, projectId, 'dimfeld');
    expect(getPrStatusesForRepo(db, 'example', 'repo')[0]?.status.ready_at).toBe(
      '2026-02-01T08:00:00.000Z'
    );
  });

  test('refreshProjectPrs preserves existing ready_at and does not backfill drafts', async () => {
    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/11',
      owner: 'example',
      repo: 'repo',
      prNumber: 11,
      title: 'Existing ready PR',
      state: 'open',
      draft: false,
      readyAt: '2026-01-01T00:00:00.000Z',
      lastFetchedAt: '2026-01-01T00:00:00.000Z',
    });

    vi.mocked(fetchOpenPullRequestsWithReviewers).mockImplementation(async () => [
      makePr({
        number: 11,
        title: 'Existing ready PR',
        headRefName: 'feature/ready',
        userLogin: 'dimfeld',
      }),
      makePr({
        number: 12,
        title: 'Draft PR',
        headRefName: 'feature/draft',
        userLogin: 'dimfeld',
      }),
    ]);
    vi.mocked(partitionUserRelevantOpenPrs).mockImplementation((prs) => ({
      authored: prs,
      reviewing: [],
    }));
    vi.mocked(fetchPrFullStatus).mockImplementation(
      async (_owner: string, _repo: string, prNumber: number) =>
        makeFullStatus(prNumber, {
          isDraft: prNumber === 12,
          latestCommitPushedAt: '2026-02-01T10:00:00.000Z',
          updatedAt: '2026-02-01T09:00:00.000Z',
          createdAt: '2026-02-01T08:00:00.000Z',
        })
    );

    const { refreshProjectPrs } = await import('./project_pr_service.ts');
    await refreshProjectPrs(db, projectId, 'dimfeld');

    const details = getPrStatusesForRepo(db, 'example', 'repo');
    expect(details.find((detail) => detail.status.pr_number === 11)?.status.ready_at).toBe(
      '2026-01-01T00:00:00.000Z'
    );
    expect(details.find((detail) => detail.status.pr_number === 12)?.status.ready_at).toBeNull();
  });

  test('refreshProjectPrs caches branch merge requirements once per base branch', async () => {
    vi.mocked(fetchOpenPullRequestsWithReviewers).mockImplementation(async () => [
      makePr({ number: 11, title: 'First PR', headRefName: 'feature/one', userLogin: 'dimfeld' }),
      makePr({ number: 12, title: 'Second PR', headRefName: 'feature/two', userLogin: 'alice' }),
    ]);
    vi.mocked(partitionUserRelevantOpenPrs).mockImplementation((prs) => ({
      authored: prs,
      reviewing: [],
    }));
    vi.mocked(fetchPrFullStatus).mockImplementation(async (_owner, _repo, prNumber) =>
      makeFullStatus(prNumber, {
        baseRefName: 'main',
      })
    );

    const { refreshProjectPrs } = await import('./project_pr_service.ts');
    await refreshProjectPrs(db, projectId, 'dimfeld');

    expect(fetchBranchMergeRequirements).toHaveBeenCalledTimes(1);
    expect(fetchBranchMergeRequirements).toHaveBeenCalledWith('example', 'repo', 'main');
    expect(getBranchMergeRequirements(db, 'example', 'repo', 'main')?.requirements).toEqual([]);
  });

  test('refreshProjectPrs excludes self-authored PRs from reviewing group', async () => {
    vi.mocked(fetchOpenPullRequestsWithReviewers).mockImplementation(async () => [
      makePr({ number: 11, title: 'My PR', headRefName: 'feature/one', userLogin: 'dimfeld' }),
    ]);
    vi.mocked(partitionUserRelevantOpenPrs).mockImplementation((prs, username) => {
      // Return the PR as authored so it gets categorized correctly
      // The function should exclude it from reviewing because it's self-authored
      return { authored: prs, reviewing: [] };
    });
    vi.mocked(fetchPrFullStatus).mockImplementation(async () =>
      makeFullStatus(11, {
        title: 'My PR',
        headRefName: 'feature/one',
        reviews: [{ author: 'dimfeld', state: 'COMMENTED', submittedAt: '2026-01-01T00:00:00Z' }],
      })
    );

    const { refreshProjectPrs } = await import('./project_pr_service.ts');
    const result = await refreshProjectPrs(db, projectId, 'dimfeld');

    expect(result.authored.map((d) => d.status.pr_number)).toEqual([11]);
    expect(result.reviewing).toEqual([]);
  });

  test('refreshProjectPrs includes reviewed-but-not-requested PRs in reviewing', async () => {
    vi.mocked(fetchOpenPullRequestsWithReviewers).mockImplementation(async () => [
      makePr({ number: 14, title: 'Past review', headRefName: 'feature/past', userLogin: 'bob' }),
    ]);
    vi.mocked(partitionUserRelevantOpenPrs).mockImplementation((prs, username) => {
      // Return empty arrays so the function discovers the PR from reviews data
      return { authored: [], reviewing: [] };
    });
    vi.mocked(fetchPrFullStatus).mockImplementation(async () =>
      makeFullStatus(14, {
        title: 'Past review',
        headRefName: 'feature/past',
        reviews: [{ author: 'dimfeld', state: 'APPROVED', submittedAt: '2026-01-01T00:00:00Z' }],
      })
    );

    const { refreshProjectPrs } = await import('./project_pr_service.ts');
    const result = await refreshProjectPrs(db, projectId, 'dimfeld');

    expect(result.authored).toEqual([]);
    expect(result.reviewing.map((d) => d.status.pr_number)).toEqual([14]);
  });

  test('refreshProjectPrs excludes PRs with only PENDING reviews from reviewing', async () => {
    vi.mocked(fetchOpenPullRequestsWithReviewers).mockImplementation(async () => [
      makePr({
        number: 15,
        title: 'Draft review',
        headRefName: 'feature/draft',
        userLogin: 'carol',
      }),
    ]);
    vi.mocked(partitionUserRelevantOpenPrs).mockImplementation((prs, username) => {
      // Return empty arrays so the function discovers the PR from reviews data
      return { authored: [], reviewing: [] };
    });
    vi.mocked(fetchPrFullStatus).mockImplementation(async () =>
      makeFullStatus(15, {
        title: 'Draft review',
        headRefName: 'feature/draft',
        reviews: [{ author: 'dimfeld', state: 'PENDING', submittedAt: null }],
      })
    );

    const { refreshProjectPrs } = await import('./project_pr_service.ts');
    const result = await refreshProjectPrs(db, projectId, 'dimfeld');

    expect(result.authored).toEqual([]);
    expect(result.reviewing).toEqual([]);
  });

  test('refreshProjectPrs does not duplicate existing auto-links on subsequent refreshes', async () => {
    vi.mocked(fetchOpenPullRequestsWithReviewers).mockImplementation(async () => [
      makePr({ number: 11, title: 'My PR', headRefName: 'feature/one', userLogin: 'dimfeld' }),
    ]);
    vi.mocked(partitionUserRelevantOpenPrs).mockImplementation((prs, username) => {
      // Return the PR as authored so it gets auto-linked
      return { authored: prs, reviewing: [] };
    });
    vi.mocked(fetchPrFullStatus).mockImplementation(async () =>
      makeFullStatus(11, {
        title: 'My PR',
        headRefName: 'feature/one',
      })
    );

    const { refreshProjectPrs } = await import('./project_pr_service.ts');

    const firstResult = await refreshProjectPrs(db, projectId, 'dimfeld');
    const secondResult = await refreshProjectPrs(db, projectId, 'dimfeld');

    expect(firstResult.newLinks).toEqual([
      { prUrl: 'https://github.com/example/repo/pull/11', planId: 1 },
    ]);
    expect(secondResult.newLinks).toEqual([]);
  });

  test('refreshProjectPrs closes cached open PRs that are no longer returned by GitHub', async () => {
    const fetchOpenPullRequestsWithReviewers = vi.fn(async () => [
      makePr({ number: 11, title: 'Current PR', headRefName: 'feature/one', userLogin: 'dimfeld' }),
    ]);

    const fetchPrFullStatus = vi.fn(async () =>
      makeFullStatus(11, {
        title: 'Current PR',
        headRefName: 'feature/one',
      })
    );

    vi.mocked(fetchOpenPullRequestsWithReviewers).mockImplementation(async () => [
      makePr({ number: 11, title: 'Current PR', headRefName: 'feature/one', userLogin: 'dimfeld' }),
    ]);
    vi.mocked(partitionUserRelevantOpenPrs).mockImplementation(() => ({
      authored: [],
      reviewing: [],
    }));
    vi.mocked(fetchPrFullStatus).mockImplementation(async () =>
      makeFullStatus(11, {
        title: 'Current PR',
        headRefName: 'feature/one',
      })
    );

    const existingLastFetchedAt = '2026-01-01T00:00:00.000Z';
    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/10',
      owner: 'example',
      repo: 'repo',
      prNumber: 10,
      author: 'alice',
      title: 'Stale PR',
      state: 'open',
      draft: false,
      headSha: 'sha-10',
      baseBranch: 'main',
      headBranch: 'feature/stale',
      lastFetchedAt: existingLastFetchedAt,
    });

    const { refreshProjectPrs } = await import('./project_pr_service.ts');
    await refreshProjectPrs(db, projectId, 'dimfeld');

    expect(
      getPrStatusesForRepo(db, 'example', 'repo').map((detail) => detail.status.pr_number)
    ).toEqual([11]);
  });

  test('refreshProjectPrs still creates an auto-link when an explicit row already exists', async () => {
    const explicitDetail = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/11',
      owner: 'example',
      repo: 'repo',
      prNumber: 11,
      title: 'My PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-20T00:00:00.000Z',
    });
    linkPlanToPr(db, 'plan-1', explicitDetail.status.id, 'explicit');

    const fetchOpenPullRequestsWithReviewersMock = vi.fn(async () => [
      makePr({ number: 11, title: 'My PR', headRefName: 'feature/one', userLogin: 'dimfeld' }),
    ]);
    const fetchPrFullStatusMock = vi.fn(async () =>
      makeFullStatus(11, {
        title: 'My PR',
        headRefName: 'feature/one',
      })
    );

    vi.mocked(fetchOpenPullRequestsWithReviewers).mockImplementation(
      fetchOpenPullRequestsWithReviewersMock
    );
    vi.mocked(partitionUserRelevantOpenPrs).mockImplementation((prs, username) => {
      const normalizedUsername = username.toLowerCase();
      const authored = prs.filter((pr) => pr.user?.login?.toLowerCase() === normalizedUsername);
      const reviewing = prs.filter((pr) =>
        pr.requestedReviewers?.some(
          (reviewer: any) => reviewer.login?.toLowerCase() === normalizedUsername
        )
      );
      return { authored, reviewing };
    });
    vi.mocked(fetchPrFullStatus).mockImplementation(fetchPrFullStatusMock);

    const { refreshProjectPrs } = await import('./project_pr_service.ts');
    const result = await refreshProjectPrs(db, projectId, 'dimfeld');

    expect(result.newLinks).toEqual([
      { prUrl: 'https://github.com/example/repo/pull/11', planId: 1 },
    ]);
    expect(
      db
        .prepare(
          `SELECT source
           FROM plan_pr
           WHERE plan_uuid = ? AND pr_status_id = ?
           ORDER BY source`
        )
        .all('plan-1', explicitDetail.status.id)
        .map((row) => (row as { source: string }).source)
    ).toEqual(['auto', 'explicit']);
  });

  test('refreshProjectPrs does not write partial results when one full-status fetch fails', async () => {
    vi.mocked(fetchOpenPullRequestsWithReviewers).mockImplementation(async () => [
      makePr({ number: 11, title: 'My PR', headRefName: 'feature/one', userLogin: 'dimfeld' }),
      makePr({ number: 12, title: 'Broken PR', headRefName: 'feature/two', userLogin: 'alice' }),
    ]);
    vi.mocked(partitionUserRelevantOpenPrs).mockImplementation((prs, username) => {
      // Return PR 11 as authored, PR 12 as not relevant
      const authored = prs.filter((pr) => pr.number === 11);
      return { authored, reviewing: [] };
    });
    vi.mocked(fetchPrFullStatus).mockImplementation(
      async (_owner: string, _repo: string, prNumber: number) => {
        if (prNumber === 12) {
          throw new Error('status fetch failed');
        }
        return makeFullStatus(prNumber, {
          title: 'My PR',
          headRefName: 'feature/one',
        });
      }
    );

    const { refreshProjectPrs } = await import('./project_pr_service.ts');

    await expect(refreshProjectPrs(db, projectId, 'dimfeld')).rejects.toThrow(
      'status fetch failed'
    );
    expect(getPrStatusesForRepo(db, 'example', 'repo')).toEqual([]);
    expect(
      getLinkedPlansByPrUrl(db, ['https://github.com/example/repo/pull/11']).get(
        'https://github.com/example/repo/pull/11'
      )
    ).toEqual([]);
  });

  test('refreshProjectPrs throws when project does not exist', async () => {
    const { refreshProjectPrs } = await import('./project_pr_service.ts');

    await expect(refreshProjectPrs(db, 999_999, 'dimfeld')).rejects.toThrow(
      'Project 999999 not found'
    );
  });
});
