import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { Database } from 'bun:sqlite';

import { openDatabase } from '../db/database.js';
import { nonSyncedUpsertPlan } from '../db/plan.js';
import {
  linkPlanToPr,
  upsertPrStatus,
  type StoredPrReviewThreadCommentInput,
  type StoredPrReviewThreadInput,
} from '../db/pr_status.js';
import { getOrCreateProject } from '../db/project.js';
import {
  createPrReviewSubmission,
  createReview,
  getOrCreateManualReview,
  insertReviewIssues,
  type InsertReviewIssueInput,
} from '../db/review.js';
import type { PlanSchema } from '../planSchema.js';
import { REVIEWFLOW_LOGIN } from './comment_parsers.js';
import { collectFindings, resolveCorrectAuthors, type CorrectFinding } from './findings.js';

const TIM_BOT = 'tim-task-implementation-machine[bot]';
const PLAN_UUID = '00000000-0000-4000-8000-000000000001';
const SINCE = new Date('2026-01-01T00:00:00Z');

type ReviewIssues = NonNullable<PlanSchema['reviewIssues']>;

function prUrl(prNumber: number, repo = 'repo'): string {
  return `https://github.com/owner/${repo}/pull/${prNumber}`;
}

describe('collectFindings', () => {
  let db: Database;
  let projectId: number;
  let nextCommentId: number;

  beforeEach(() => {
    db = openDatabase(':memory:');
    projectId = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' }).id;
    nextCommentId = 1;
  });

  afterEach(() => {
    db.close(false);
  });

  function comment(
    author: string,
    body: string,
    createdAt = '2026-12-01T10:00:00Z'
  ): StoredPrReviewThreadCommentInput {
    const id = nextCommentId++;
    return { commentId: `c${id}`, databaseId: id, author, body, diffHunk: `@@ ${id}`, createdAt };
  }

  function thread(
    threadId: string,
    comments: StoredPrReviewThreadCommentInput[],
    options: Partial<StoredPrReviewThreadInput> = {}
  ): StoredPrReviewThreadInput {
    return {
      threadId,
      path: 'src/a.ts',
      line: 10,
      isResolved: false,
      isOutdated: false,
      comments,
      ...options,
    };
  }

  function addPr(
    prNumber: number,
    reviewThreads: StoredPrReviewThreadInput[],
    options: { author?: string; repo?: string } = {}
  ): number {
    const repo = options.repo ?? 'repo';
    return upsertPrStatus(db, {
      prUrl: prUrl(prNumber, repo),
      owner: 'owner',
      repo,
      prNumber,
      author: options.author ?? 'dimfeld',
      state: 'open',
      draft: false,
      baseBranch: 'base',
      headBranch: 'head',
      lastFetchedAt: '2026-12-01T00:00:00Z',
      reviewThreads,
    }).status.id;
  }

  function addIssue(
    target: { prUrl?: string; planUuid?: string },
    issue: Partial<InsertReviewIssueInput> = {},
    submitted = true
  ): number {
    const review = createReview(db, { projectId, reviewedSha: 'sha1', ...target });
    const submissionId = submitted
      ? createPrReviewSubmission(db, { reviewId: review.id, event: 'COMMENT' }).id
      : null;
    return insertReviewIssues(db, {
      reviewId: review.id,
      issues: [
        {
          severity: 'major',
          category: 'bug',
          content: 'The check is missing.',
          file: 'src/a.ts',
          line: '10',
          source: 'claude-code',
          submittedInPrReviewId: submissionId,
          ...issue,
        },
      ],
    })[0].id;
  }

  function addPlan(reviewIssues: ReviewIssues, pullRequest?: string[]): void {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: PLAN_UUID,
      planId: 1,
      title: 'Plan',
      reviewIssues,
      pullRequest,
    });
  }

  function collect(options: Partial<Parameters<typeof collectFindings>[2]> = {}): CorrectFinding[] {
    return collectFindings(db, projectId, { since: SINCE, authors: ['dimfeld'], ...options });
  }

  test('uses the first comment as the finding and the others as replies', () => {
    addPr(1, [
      // The stored order is not the time order.
      thread('T1', [
        comment('dimfeld', 'Fixed in abc1234', '2026-12-01T11:00:00Z'),
        comment(TIM_BOT, 'The check is missing.', '2026-12-01T10:00:00Z'),
      ]),
    ]);

    expect(collect()).toEqual([
      {
        key: 'thread:T1',
        source: 'thread',
        mergedKeys: [],
        occurrenceKey: prUrl(1),
        prUrl: prUrl(1),
        prNumber: 1,
        prAuthor: 'dimfeld',
        baseBranch: 'base',
        headBranch: 'head',
        planUuid: null,
        url: `${prUrl(1)}#discussion_r2`,
        path: 'src/a.ts',
        line: '10',
        reviewer: TIM_BOT,
        origin: 'agent',
        originLocked: true,
        severity: null,
        category: null,
        text: 'The check is missing.',
        diffHunk: '@@ 2',
        replies: [
          { author: 'dimfeld', body: 'Fixed in abc1234', createdAt: '2026-12-01T11:00:00Z' },
        ],
        reviewedSha: null,
        fixSha: 'abc1234',
        createdAt: '2026-12-01T10:00:00.000Z',
        outcome: 'fixed',
        outcomeReason: null,
        outcomeSource: 'rule',
        outcomeLocked: true,
      },
    ]);
  });

  test('a resolved thread without a reply has an unknown outcome', () => {
    addPr(1, [thread('T1', [comment(TIM_BOT, 'Bad.')], { isResolved: true })]);
    expect(collect()).toMatchObject([
      { outcome: 'unknown', outcomeSource: 'none', outcomeLocked: false },
    ]);
  });

  test('sets the origin from the login and the agent markers', () => {
    addPr(1, [
      thread('bot', [comment(REVIEWFLOW_LOGIN, 'Bad.')]),
      thread('person', [comment('alice', 'Why is this here?')]),
      thread('posted', [comment('dimfeld', '**[autoreview B — bug]** Bad.')]),
    ]);
    expect(collect().map((f) => [f.key, f.origin, f.originLocked])).toEqual([
      ['thread:bot', 'agent', true],
      ['thread:person', 'human', false],
      ['thread:posted', 'agent', true],
    ]);
  });

  test('filters by repository, author, and date', () => {
    addPr(1, [
      thread('old', [comment(TIM_BOT, 'Bad.', '2026-10-31T23:59:59Z')]),
      thread('start', [comment(TIM_BOT, 'Bad.', '2026-11-01T00:00:00Z')]),
      thread('end', [comment(TIM_BOT, 'Bad.', '2026-12-01T00:00:00Z')]),
    ]);
    addPr(2, [thread('other', [comment(TIM_BOT, 'Bad.', '2026-11-02T00:00:00Z')])], {
      author: 'alice',
    });
    addPr(3, [thread('repo', [comment(TIM_BOT, 'Bad.', '2026-11-02T00:00:00Z')])], {
      repo: 'elsewhere',
    });

    const range = { since: new Date('2026-11-01'), until: new Date('2026-12-01') };
    const keys = (authors: string[]): string[] =>
      collect({ ...range, authors }).map((finding) => finding.key);
    expect(keys(['DimFeld'])).toEqual(['thread:start']);
    expect(keys(['alice'])).toEqual(['thread:other']);
    expect(keys(['all'])).toEqual(['thread:start', 'thread:other']);
  });

  describe('review issues', () => {
    test('merges a submitted issue with its thread', () => {
      addPr(1, [
        thread('T1', [
          comment(
            'dimfeld',
            'Location: src/a.ts:1, 10\n\nThe  check is missing.\n\nSuggestion: Add.'
          ),
        ]),
      ]);
      const issueId = addIssue({ prUrl: prUrl(1) }, { suggestion: 'Add.' });
      expect(collect()).toMatchObject([
        {
          key: 'thread:T1',
          mergedKeys: [`issue:${issueId}`],
          severity: 'major',
          category: 'bug',
          reviewedSha: 'sha1',
          origin: 'agent',
          originLocked: true,
        },
      ]);
    });

    test('merges an issue that is older than the date range of its thread', () => {
      addPr(1, [thread('T1', [comment(TIM_BOT, 'The check is missing.', '2099-01-01T00:00:00Z')])]);
      addIssue({ prUrl: prUrl(1) });
      expect(collect({ since: new Date('2098-01-01') })).toMatchObject([
        { key: 'thread:T1', severity: 'major' },
      ]);
    });

    test('keeps an issue without a matching thread as a separate finding', () => {
      addPr(1, [thread('T1', [comment(TIM_BOT, 'A different defect.')])]);
      const otherText = addIssue({ prUrl: prUrl(1) }, { suggestion: 'Add it.' });
      const otherPath = addIssue(
        { prUrl: prUrl(1) },
        { content: 'A different defect.', file: 'src/b.ts' }
      );
      const findings = collect();
      expect(findings.map((finding) => finding.key)).toEqual([
        'thread:T1',
        `issue:${otherText}`,
        `issue:${otherPath}`,
      ]);
      expect(findings[1]).toMatchObject({
        occurrenceKey: prUrl(1),
        prNumber: 1,
        baseBranch: 'base',
        reviewer: 'tim (claude-code)',
        origin: 'agent',
        text: 'The check is missing.\n\nSuggestion: Add it.',
        reviewedSha: 'sha1',
        outcome: 'unknown',
      });
    });

    test('ignores notes, manual reviews, and the PRs of other authors', () => {
      addPr(1, []);
      addPr(2, [], { author: 'alice' });
      addIssue({ prUrl: prUrl(1) }, { severity: 'note' });
      addIssue({ prUrl: prUrl(2) });
      // The PR is not in the cache, so its author is not known.
      addIssue({ prUrl: prUrl(3) });
      const manual = getOrCreateManualReview(db, {
        projectId,
        prUrl: prUrl(1),
        reviewedSha: 'sha1',
      });
      insertReviewIssues(db, {
        reviewId: manual.id,
        issues: [{ severity: 'major', category: 'bug', content: 'Manual.', file: 'src/a.ts' }],
      });
      expect(collect()).toEqual([]);
      expect(collect({ authors: ['all'] })).toHaveLength(2);
    });

    test('a plan review uses the PR of the plan, or the plan when it has no PR', () => {
      addPlan([]);
      addIssue({ planUuid: PLAN_UUID }, {}, false);
      expect(collect()).toMatchObject([{ occurrenceKey: `plan:${PLAN_UUID}`, prUrl: null }]);

      linkPlanToPr(db, PLAN_UUID, addPr(1, []));
      expect(collect()).toMatchObject([{ occurrenceKey: prUrl(1), prNumber: 1 }]);
    });
  });

  describe('plan review issues', () => {
    const entry: ReviewIssues[number] = {
      severity: 'minor',
      category: 'bug',
      content: 'The check is missing.',
      file: 'src/a.ts',
      line: 10,
      suggestion: '',
      state: 'rejected',
      rejectedReason: 'By design',
      rejectedAt: '2026-12-02T00:00:00.000Z',
    };

    test('emits an entry without a matching finding', () => {
      addPlan([entry, entry, { ...entry, content: 'Other.', state: undefined, rejected: true }]);
      const findings = collect();
      expect(findings).toHaveLength(2);
      expect(findings[0]).toMatchObject({
        source: 'plan',
        occurrenceKey: `plan:${PLAN_UUID}`,
        planUuid: PLAN_UUID,
        line: '10',
        outcome: 'declined',
        outcomeReason: 'By design',
        outcomeLocked: false,
        createdAt: '2026-12-02T00:00:00.000Z',
      });
      expect(findings[0].key).toMatch(new RegExp(`^plan:${PLAN_UUID}:[0-9a-f]{16}$`));
      expect(findings[1].outcome).toBe('declined');
    });

    test('filters entries by the rejection date and the author of the PR', () => {
      addPlan([entry], [prUrl(1)]);
      addPr(1, []);
      expect(collect()).toMatchObject([{ occurrenceKey: prUrl(1), prUrl: prUrl(1) }]);
      expect(collect({ since: new Date('2026-12-03') })).toEqual([]);
      expect(collect({ authors: ['alice'] })).toEqual([]);
    });

    test('applies the disposition to the matching thread without a second finding', () => {
      addPr(1, [thread('T1', [comment(TIM_BOT, 'The check is missing.\n\nSuggestion: Add it.')])]);
      addPlan([{ ...entry, state: 'non-blocking', rejectedReason: 'Later' }], [prUrl(1)]);
      const findings = collect();
      expect(findings).toMatchObject([
        {
          key: 'thread:T1',
          planUuid: PLAN_UUID,
          severity: 'minor',
          outcome: 'deferred',
          outcomeReason: 'Later',
        },
      ]);
      expect(findings[0].mergedKeys).toHaveLength(1);
    });

    test('applies the disposition to the matching plan review issue', () => {
      addPlan([entry]);
      const issueId = addIssue({ planUuid: PLAN_UUID }, {}, false);
      expect(collect()).toMatchObject([
        { key: `issue:${issueId}`, outcome: 'declined', outcomeReason: 'By design' },
      ]);
    });
  });
});

test('resolveCorrectAuthors uses the option, then the config, then the GitHub username', () => {
  const config = { correct: { authors: ['a', 'b'] }, githubUsername: 'me' };
  expect(resolveCorrectAuthors(['x'], config)).toEqual(['x']);
  expect(resolveCorrectAuthors(undefined, config)).toEqual(['a', 'b']);
  expect(resolveCorrectAuthors(undefined, { githubUsername: 'me' })).toEqual(['me']);
  expect(() => resolveCorrectAuthors(undefined, {})).toThrow('--author');
});
