import { afterEach, describe, expect, test, vi } from 'vitest';
import * as identifiersModule from './identifiers.js';
import * as octokitModule from './octokit.js';
import { AUTO_REVIEW_MARKER } from './review_guide_comment_marker.js';
import {
  appendIssuesToBody,
  buildDiffIndex,
  buildReviewComments,
  filterReviewIssuesForSubmission,
  isAutoReviewBodyWithoutIssues,
  partitionIssuesForSubmission,
  submitPrReview,
  type ReviewIssueForSubmission,
} from './pr_reviews.js';

vi.mock('./identifiers.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./identifiers.js')>();
  return {
    ...actual,
    parsePrOrIssueNumber: vi.fn(),
  };
});

vi.mock('./octokit.js', () => ({
  getOctokit: vi.fn(),
}));

describe('common/github/pr_reviews', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('buildDiffIndex parses commentable lines across files and hunks', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 1111111..2222222 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -10,4 +10,5 @@ function a() {',
      ' context1',
      '-old10',
      '+new10',
      '+new11',
      ' context2',
      '@@ -30,3 +31,2 @@ function a2() {',
      '-old30',
      ' context3',
      '-old31',
      'diff --git a/src/b.ts b/src/b.ts',
      'index 3333333..4444444 100644',
      '--- a/src/b.ts',
      '+++ b/src/b.ts',
      '@@ -1,2 +1,3 @@',
      '-b-old1',
      '+b-new1',
      ' b-context',
      '+b-new3',
    ].join('\n');

    const index = buildDiffIndex(diff);
    const a = index.get('src/a.ts');
    const b = index.get('src/b.ts');

    expect(a).toBeDefined();
    expect(a?.additions.has(10)).toBe(true);
    expect(a?.additions.has(11)).toBe(true);
    expect(a?.additions.has(12)).toBe(true);
    expect(a?.additions.has(13)).toBe(true);
    expect(a?.deletions.has(10)).toBe(true);
    expect(a?.deletions.has(11)).toBe(true);
    expect(a?.deletions.has(12)).toBe(true);
    expect(a?.deletions.has(30)).toBe(true);
    expect(a?.deletions.has(31)).toBe(true);
    expect(a?.deletions.has(32)).toBe(true);
    expect(a?.additions.has(999)).toBe(false);

    expect(b).toBeDefined();
    expect(b?.additions.has(1)).toBe(true);
    expect(b?.additions.has(2)).toBe(true);
    expect(b?.additions.has(3)).toBe(true);
    expect(b?.deletions.has(1)).toBe(true);
    expect(b?.deletions.has(2)).toBe(true);
  });

  test('partitionIssuesForSubmission separates inlineable and append cases', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -10,2 +10,3 @@',
      '-old10',
      '+new10',
      '+new11',
      ' context',
    ].join('\n');
    const index = buildDiffIndex(diff);

    const issues: ReviewIssueForSubmission[] = [
      {
        id: 1,
        file: 'src/a.ts',
        line: '11',
        start_line: null,
        side: 'RIGHT',
        content: 'Inline right',
        suggestion: null,
      },
      {
        id: 2,
        file: null,
        line: '11',
        start_line: null,
        side: 'RIGHT',
        content: 'No file',
        suggestion: null,
      },
      {
        id: 3,
        file: 'src/a.ts',
        line: 'L11',
        start_line: null,
        side: 'RIGHT',
        content: 'Bad line',
        suggestion: null,
      },
      {
        id: 4,
        file: 'src/a.ts',
        line: '99',
        start_line: null,
        side: 'RIGHT',
        content: 'Outside diff',
        suggestion: null,
      },
      {
        id: 5,
        file: 'src/a.ts',
        line: '10-11',
        start_line: null,
        side: null,
        content: 'Infer side',
        suggestion: null,
      },
      {
        id: 6,
        file: 'src/a.ts',
        line: '10-13',
        start_line: null,
        side: 'RIGHT',
        content: 'Partially outside diff',
        suggestion: null,
      },
    ];

    const result = partitionIssuesForSubmission(issues, index);
    expect(result.inlineable.map((issue) => issue.id)).toEqual([1, 5]);
    expect(result.appendToBody.map((issue) => issue.id)).toEqual([2, 3, 4, 6]);

    const inferred = result.inlineable.find((issue) => issue.id === 5);
    expect(inferred?.side).toBe('RIGHT');
  });

  test('submission helpers exclude note severity issues', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -10,2 +10,2 @@',
      '-old10',
      '+new10',
      ' context',
    ].join('\n');
    const index = buildDiffIndex(diff);

    const issues: ReviewIssueForSubmission[] = [
      {
        id: 1,
        severity: 'major',
        file: 'src/a.ts',
        line: '10',
        start_line: null,
        side: 'RIGHT',
        content: 'Submit this issue',
        suggestion: null,
      },
      {
        id: 2,
        severity: 'note',
        file: 'src/a.ts',
        line: '10',
        start_line: null,
        side: 'RIGHT',
        content: 'Do not submit this note',
        suggestion: null,
      },
      {
        id: 3,
        severity: 'note',
        file: null,
        line: null,
        start_line: null,
        side: null,
        content: 'Do not append this note',
        suggestion: null,
      },
    ];

    expect(filterReviewIssuesForSubmission(issues).map((issue) => issue.id)).toEqual([1]);

    const partitioned = partitionIssuesForSubmission(issues, index);
    expect(partitioned.inlineable.map((issue) => issue.id)).toEqual([1]);
    expect(partitioned.appendToBody).toEqual([]);

    expect(buildReviewComments(partitioned.inlineable).map((comment) => comment.body)).toEqual([
      'Submit this issue',
    ]);
    expect(appendIssuesToBody('Body', partitioned.appendToBody)).toBe('Body');
  });

  test('submission helpers return empty/unchanged results when all issues are notes', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -5,2 +5,2 @@',
      '-old5',
      '+new5',
    ].join('\n');
    const index = buildDiffIndex(diff);

    const allNotes: ReviewIssueForSubmission[] = [
      {
        id: 10,
        severity: 'note',
        file: 'src/a.ts',
        line: '5',
        start_line: null,
        side: 'RIGHT',
        content: 'Inline annotation note',
        suggestion: null,
      },
      {
        id: 11,
        severity: 'note',
        file: null,
        line: null,
        start_line: null,
        side: null,
        content: 'General annotation note',
        suggestion: null,
      },
    ];

    expect(filterReviewIssuesForSubmission(allNotes)).toEqual([]);

    const partitioned = partitionIssuesForSubmission(allNotes, index);
    expect(partitioned.inlineable).toEqual([]);
    expect(partitioned.appendToBody).toEqual([]);

    expect(buildReviewComments(partitioned.inlineable)).toEqual([]);
    expect(appendIssuesToBody('Original body', partitioned.appendToBody)).toBe('Original body');
  });

  test('submission helpers include info/minor severities alongside note exclusion', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,3 +1,3 @@',
      '-old1',
      '+new1',
      ' context',
    ].join('\n');
    const index = buildDiffIndex(diff);

    const mixed: ReviewIssueForSubmission[] = [
      {
        id: 20,
        severity: 'info',
        file: 'src/a.ts',
        line: '1',
        start_line: null,
        side: 'RIGHT',
        content: 'Info issue should be submitted',
        suggestion: null,
      },
      {
        id: 21,
        severity: 'minor',
        file: null,
        line: null,
        start_line: null,
        side: null,
        content: 'Minor general issue should be appended',
        suggestion: null,
      },
      {
        id: 22,
        severity: 'note',
        file: 'src/a.ts',
        line: '1',
        start_line: null,
        side: 'RIGHT',
        content: 'Note should be excluded entirely',
        suggestion: null,
      },
    ];

    const filtered = filterReviewIssuesForSubmission(mixed);
    expect(filtered.map((i) => i.id)).toEqual([20, 21]);

    const partitioned = partitionIssuesForSubmission(mixed, index);
    expect(partitioned.inlineable.map((i) => i.id)).toEqual([20]);
    expect(partitioned.appendToBody.map((i) => i.id)).toEqual([21]);
  });

  test('partitionIssuesForSubmission: ambiguous side (line in both additions and deletions) goes to appendToBody', () => {
    // A diff where the same line number appears in both additions and deletions
    // (old file line 10 deleted, new file line 10 added — counters both start at 10)
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -10,2 +10,2 @@',
      '-old10',
      '+new10',
      ' context',
    ].join('\n');
    const index = buildDiffIndex(diff);

    // Line 10 is in both additions and deletions
    const fileIdx = index.get('src/a.ts');
    expect(fileIdx?.additions.has(10)).toBe(true);
    expect(fileIdx?.deletions.has(10)).toBe(true);

    const issues: ReviewIssueForSubmission[] = [
      {
        id: 1,
        file: 'src/a.ts',
        line: '10',
        start_line: null,
        side: null, // ambiguous — exists on both sides
        content: 'Ambiguous line',
        suggestion: null,
      },
    ];

    const result = partitionIssuesForSubmission(issues, index);
    // Cannot determine side — must go to appendToBody, not silently inlined
    expect(result.inlineable).toHaveLength(0);
    expect(result.appendToBody).toHaveLength(1);
    expect(result.appendToBody[0].id).toBe(1);
  });

  test('partitionIssuesForSubmission re-infers generated issue side when the stored default is wrong', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -20,1 +30,0 @@',
      '-removed20',
    ].join('\n');
    const index = buildDiffIndex(diff);

    const issues: ReviewIssueForSubmission[] = [
      {
        id: 1,
        file: 'src/a.ts',
        line: '20',
        start_line: null,
        side: 'RIGHT',
        source: 'combined',
        content: 'Generated issue on deleted line',
        suggestion: null,
      },
      {
        id: 2,
        file: 'src/a.ts',
        line: '20',
        start_line: null,
        side: 'RIGHT',
        source: null,
        content: 'Manual issue with explicit right side',
        suggestion: null,
      },
    ];

    const result = partitionIssuesForSubmission(issues, index);
    expect(result.inlineable.map((issue) => [issue.id, issue.side])).toEqual([[1, 'LEFT']]);
    expect(result.appendToBody.map((issue) => issue.id)).toEqual([2]);
  });

  test('partitionIssuesForSubmission allows explicit side anchors on diff context lines', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -10,2 +20,3 @@',
      ' shared context',
      '-old11',
      '+new21',
      '+new22',
    ].join('\n');
    const index = buildDiffIndex(diff);

    const issues: ReviewIssueForSubmission[] = [
      {
        id: 1,
        file: 'src/a.ts',
        line: '20',
        start_line: null,
        side: 'RIGHT',
        content: 'Right-side context line',
        suggestion: null,
      },
      {
        id: 2,
        file: 'src/a.ts',
        line: '10',
        start_line: null,
        side: 'LEFT',
        content: 'Left-side context line',
        suggestion: null,
      },
    ];

    const result = partitionIssuesForSubmission(issues, index);
    expect(result.inlineable.map((issue) => [issue.id, issue.side])).toEqual([
      [1, 'RIGHT'],
      [2, 'LEFT'],
    ]);
    expect(result.appendToBody).toHaveLength(0);
  });

  test('partitionIssuesForSubmission allows multi-line ranges with unchanged interior context when endpoints are in diff', () => {
    const diff = [
      'diff --git a/src/range.ts b/src/range.ts',
      '--- a/src/range.ts',
      '+++ b/src/range.ts',
      '@@ -10,3 +10,3 @@',
      '-old start',
      '+new start',
      ' unchanged interior',
      '-old end',
      '+new end',
    ].join('\n');
    const index = buildDiffIndex(diff);

    const issues: ReviewIssueForSubmission[] = [
      {
        id: 1,
        file: 'src/range.ts',
        line: '12',
        start_line: '10',
        side: 'RIGHT',
        content: 'Changed endpoints with unchanged middle',
        suggestion: null,
      },
      {
        id: 2,
        file: 'src/range.ts',
        line: '13',
        start_line: '10',
        side: 'RIGHT',
        content: 'End line outside diff',
        suggestion: null,
      },
    ];

    const result = partitionIssuesForSubmission(issues, index);
    expect(result.inlineable.map((issue) => issue.id)).toEqual([1]);
    expect(result.appendToBody.map((issue) => issue.id)).toEqual([2]);
  });

  test('partitionIssuesForSubmission tries comma-separated line ranges until one can be inlined', () => {
    const diff = [
      'diff --git a/src/range.ts b/src/range.ts',
      '--- a/src/range.ts',
      '+++ b/src/range.ts',
      '@@ -73,1 +73,1 @@',
      '-old73',
      '+new73',
    ].join('\n');
    const index = buildDiffIndex(diff);

    const issues: ReviewIssueForSubmission[] = [
      {
        id: 1,
        file: 'src/range.ts',
        line: '25-52, 73, 100-110',
        start_line: null,
        side: 'RIGHT',
        content: 'One of these ranges is commentable',
        suggestion: null,
      },
    ];

    const result = partitionIssuesForSubmission(issues, index);
    expect(result.appendToBody).toHaveLength(0);
    expect(result.inlineable).toEqual([
      expect.objectContaining({
        id: 1,
        line: '73',
        start_line: null,
        bodyLocation: 'src/range.ts:25-52, 73, 100-110',
      }),
    ]);
  });

  test('buildReviewComments emits single-line and multi-line comment shapes', () => {
    const comments = buildReviewComments([
      {
        id: 1,
        file: 'src/a.ts',
        line: '12',
        start_line: null,
        side: 'RIGHT',
        content: 'Single',
        suggestion: 'replaceValue()',
      },
      {
        id: 2,
        file: 'src/b.ts',
        line: '20',
        start_line: '18',
        side: 'LEFT',
        content: 'Multi',
        suggestion: null,
      },
    ]);

    expect(comments[0]).toEqual({
      path: 'src/a.ts',
      line: 12,
      side: 'RIGHT',
      body: 'Single\n\nSuggestion: replaceValue()',
    });
    expect(comments[1]).toEqual({
      path: 'src/b.ts',
      start_line: 18,
      start_side: 'LEFT',
      line: 20,
      side: 'LEFT',
      body: 'Multi',
    });
  });

  test('buildReviewComments includes the original full location when a fallback range was selected', () => {
    const comments = buildReviewComments([
      {
        id: 1,
        file: 'src/range.ts',
        line: '73',
        start_line: null,
        side: 'RIGHT',
        content: 'Comment on the first working anchor',
        suggestion: null,
        bodyLocation: 'src/range.ts:25-52, 73, 100-110',
      },
    ]);

    expect(comments[0]).toEqual({
      path: 'src/range.ts',
      line: 73,
      side: 'RIGHT',
      body: 'Location: src/range.ts:25-52, 73, 100-110\n\nComment on the first working anchor',
    });
  });

  test('buildReviewComments throws when inline issues are missing required anchors', () => {
    expect(() =>
      buildReviewComments([
        {
          id: 1,
          file: null,
          line: '12',
          start_line: null,
          side: 'RIGHT',
          content: 'Missing file',
          suggestion: null,
        },
      ])
    ).toThrow('Issue 1 is missing required inline comment fields');
  });

  test('buildReviewComments throws when inline issues are missing side', () => {
    expect(() =>
      buildReviewComments([
        {
          id: 2,
          file: 'src/a.ts',
          line: '5',
          start_line: null,
          side: null,
          content: 'Missing side',
          suggestion: null,
        },
      ])
    ).toThrow('Issue 2 is missing required inline comment field (side)');
  });

  test('isAutoReviewBodyWithoutIssues is true only for an automatic review without issues', () => {
    const body = `${AUTO_REVIEW_MARKER}\nNo issues found`;
    const issue: ReviewIssueForSubmission = {
      id: 1,
      severity: 'minor',
      file: null,
      line: null,
      start_line: null,
      side: 'RIGHT',
      content: 'An issue without a file',
      suggestion: null,
    };
    expect(isAutoReviewBodyWithoutIssues(body)).toBe(true);
    expect(isAutoReviewBodyWithoutIssues(appendIssuesToBody(body, [issue]))).toBe(false);
    expect(isAutoReviewBodyWithoutIssues('No issues found')).toBe(false);
    expect(isAutoReviewBodyWithoutIssues(null)).toBe(false);
  });

  test('appendIssuesToBody returns unchanged text when there are no extras', () => {
    const body = 'Review body';
    expect(appendIssuesToBody(body, [])).toBe(body);
  });

  test('appendIssuesToBody appends additional-note sections with file and suggestion', () => {
    const body = 'Review body';
    const updated = appendIssuesToBody(body, [
      {
        id: 1,
        file: 'src/a.ts',
        line: '22',
        start_line: null,
        side: 'RIGHT',
        content: 'Needs follow-up',
        suggestion: 'Add test coverage',
      },
      {
        id: 2,
        file: null,
        line: null,
        start_line: null,
        side: 'RIGHT',
        content: 'General note',
        suggestion: null,
      },
    ]);

    expect(updated).toContain('## Comments not linked to a diff line');
    expect(updated).toContain(
      '### src/a.ts:22\n\nNeeds follow-up\n\n- Suggestion: Add test coverage'
    );
    expect(updated).toContain('### General\n\nGeneral note');
  });

  test('submitPrReview calls octokit pulls.createReview and returns id/url', async () => {
    vi.mocked(identifiersModule.parsePrOrIssueNumber).mockResolvedValue({
      owner: 'example',
      repo: 'repo',
      number: 42,
    });

    const createReview = vi.fn(async () => ({
      data: {
        id: 9001,
        html_url: 'https://github.com/example/repo/pull/42#pullrequestreview-9001',
      },
    }));

    vi.mocked(octokitModule.getOctokit).mockReturnValue({
      rest: {
        pulls: {
          createReview,
        },
      },
    } as never);

    const result = await submitPrReview({
      prUrl: 'https://github.com/example/repo/pull/42',
      commitSha: 'abc123',
      event: 'COMMENT',
      body: 'Body',
      comments: [{ path: 'src/a.ts', body: 'comment', line: 10, side: 'RIGHT' }],
    });

    expect(createReview).toHaveBeenCalledWith({
      owner: 'example',
      repo: 'repo',
      pull_number: 42,
      commit_id: 'abc123',
      event: 'COMMENT',
      body: 'Body',
      comments: [{ path: 'src/a.ts', body: 'comment', line: 10, side: 'RIGHT' }],
    });
    expect(result).toEqual({
      id: 9001,
      html_url: 'https://github.com/example/repo/pull/42#pullrequestreview-9001',
      user_login: null,
    });
  });
});
