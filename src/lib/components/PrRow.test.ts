import { render } from 'svelte/server';
import { describe, expect, test } from 'vitest';

import type { EnrichedProjectPr } from '#lib/remote/project_prs.remote.js';
import PrRow from './PrRow.svelte';
import { projectReviewContextKey } from '#lib/utils/pr_review_context.js';

function createPr(): EnrichedProjectPr {
  return {
    projectId: 123,
    requiredCheckNames: [],
    status: {
      id: 1,
      pr_url: 'https://github.com/example/repo/pull/42',
      owner: 'example',
      repo: 'repo',
      pr_number: 42,
      author: 'alice',
      title: 'Add feature X',
      state: 'open',
      draft: 0,
      mergeable: 'MERGEABLE',
      head_sha: 'abc123',
      base_branch: 'main',
      head_branch: 'feature-x',
      requested_reviewers: null,
      review_decision: null,
      check_rollup_state: 'success',
      merged_at: null,
      additions: null,
      deletions: null,
      changed_files: null,
      pr_updated_at: null,
      last_fetched_at: '2026-03-18T10:00:00.000Z',
      created_at: '2026-03-18T10:00:00.000Z',
      updated_at: '2026-03-18T10:00:00.000Z',
    },
    linkedPlans: [],
    currentUserReviewRequestLabel: null,
    currentUserReviewRequestedAt: null,
    currentUserReviewRequestStacked: false,
    checks: [],
    reviews: [],
    reviewRequests: [],
    labels: [],
  };
}

describe('PrRow', () => {
  test('renders a no reviewer badge in place of the review decision', () => {
    const pr = createPr();
    pr.status.review_decision = 'REVIEW_REQUIRED';
    pr.currentUserNeedsReviewRequest = true;

    const { body } = render(PrRow, {
      props: { pr, href: '/projects/123/prs/42', itemId: '123:42' },
    });

    expect(body).toContain('No reviewer');
    expect(body).not.toContain('Review Required');
  });

  test('does not render a no reviewer badge by default', () => {
    const { body } = render(PrRow, {
      props: { pr: createPr(), href: '/projects/123/prs/42', itemId: '123:42' },
    });

    expect(body).not.toContain('No reviewer');
  });

  test('renders a conflicts badge when an open PR has merge conflicts', () => {
    const pr = createPr();
    pr.status.mergeable = 'CONFLICTING';

    const { body } = render(PrRow, {
      props: { pr, href: '/projects/123/prs/42', itemId: '123:42' },
    });

    expect(body).toContain('Conflicts');
  });

  test('renders a merge queue badge only for an open PR in the merge queue', () => {
    const pr = createPr();
    const props = { pr, href: '/projects/123/prs/42', itemId: '123:42' };
    expect(render(PrRow, { props }).body).not.toContain('In merge queue');

    pr.status.merge_queue_enqueued_at = '2026-03-18T10:05:00.000Z';
    expect(render(PrRow, { props }).body).toContain('In merge queue');

    pr.status.state = 'merged';
    expect(render(PrRow, { props }).body).not.toContain('In merge queue');
  });

  test('renders an auto-merge badge for an open PR that is not in the merge queue', () => {
    const pr = createPr();
    const props = { pr, href: '/projects/123/prs/42', itemId: '123:42' };
    expect(render(PrRow, { props }).body).not.toContain('Auto-merge');

    pr.status.auto_merge_enabled_at = '2026-03-18T10:05:00.000Z';
    pr.status.auto_merge_method = 'SQUASH';
    expect(render(PrRow, { props }).body).toContain('Auto-merge');

    // The merge queue badge replaces it once the PR is queued.
    pr.status.merge_queue_enqueued_at = '2026-03-18T10:06:00.000Z';
    const queuedBody = render(PrRow, { props }).body;
    expect(queuedBody).toContain('In merge queue');
    expect(queuedBody).not.toContain('Auto-merge');

    pr.status.merge_queue_enqueued_at = null;
    pr.status.state = 'merged';
    expect(render(PrRow, { props }).body).not.toContain('Auto-merge');
  });

  test('does not render a conflicts badge for mergeable or closed PRs', () => {
    const { body: mergeableBody } = render(PrRow, {
      props: { pr: createPr(), href: '/projects/123/prs/42', itemId: '123:42' },
    });
    expect(mergeableBody).not.toContain('Conflicts');

    const closedPr = createPr();
    closedPr.status.state = 'closed';
    closedPr.status.mergeable = 'CONFLICTING';
    const { body: closedBody } = render(PrRow, {
      props: { pr: closedPr, href: '/projects/123/prs/42', itemId: '123:42' },
    });
    expect(closedBody).not.toContain('Conflicts');
  });

  test('renders a button to open the PR in a new window', () => {
    const { body } = render(PrRow, {
      props: {
        pr: createPr(),
        href: '/projects/123/prs/42',
        itemId: '123:42',
      },
    });

    expect(body).toContain('href="linear://review/example/repo/pull/42"');
    expect(body).toContain('target="_blank"');
    expect(body).toContain('rel="noopener noreferrer"');
    expect(body).toContain('aria-label="Open pull request #42 in Linear Review in new window"');
    expect(body).toContain('title="Open in Linear Review in new window"');
  });

  test('uses the PR project to choose the review site', () => {
    const context = new Map([[projectReviewContextKey, () => [123]]]);
    const props = { pr: createPr(), href: '/projects/123/prs/42', itemId: '123:42' };
    const boardflow = render(PrRow, { props, context }).body;
    expect(boardflow).toContain('href="https://board.deviceflow.com/reviews/example/repo/42"');
    expect(boardflow).toContain('Open in Boardflow in new window');
    props.pr.projectId = 456;
    expect(render(PrRow, { props, context }).body).toContain(
      'href="linear://review/example/repo/pull/42"'
    );
  });

  test('renders a review requested badge when the current user was requested again', () => {
    const pr = createPr();
    pr.currentUserReviewRequestLabel = 'Review Requested';
    pr.currentUserReviewRequestedAt = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();

    const { body } = render(PrRow, {
      props: {
        pr,
        href: '/projects/123/prs/42',
        itemId: '123:42',
      },
    });

    expect(body).toContain('Review Requested');
    expect(body).toContain('5h');
    expect(body).toContain('bg-yellow-200');
    expect(body).toContain('dark:bg-yellow-950/60');
  });

  test('renders the stacked marker alongside the timestamp when the review request is stacked', () => {
    const pr = createPr();
    pr.currentUserReviewRequestLabel = 'Review Requested';
    pr.currentUserReviewRequestedAt = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
    pr.currentUserReviewRequestStacked = true;

    const { body } = render(PrRow, {
      props: {
        pr,
        href: '/projects/123/prs/42',
        itemId: '123:42',
      },
    });

    expect(body).toContain('Review Requested');
    expect(body).toContain('5h');
    expect(body).toContain('Stacked');
  });

  test('renders an approval check mark when a reviewer has approved the PR', () => {
    const pr = createPr();
    pr.currentUserReviewRequestLabel = 'Review Requested';
    pr.reviews = [
      {
        id: 1,
        pr_status_id: 1,
        author: 'another-reviewer',
        state: 'APPROVED',
        body: null,
        submitted_at: '2026-03-18T10:00:00.000Z',
      },
    ];

    const { body } = render(PrRow, {
      props: {
        pr,
        href: '/projects/123/prs/42',
        itemId: '123:42',
      },
    });

    expect(body).toContain('Review Requested');
    expect(body).toContain('Approved by a reviewer');
    expect(body).toContain('text-green-600');
  });

  test('renders a sole reviewer indicator when the user is the only requested reviewer', () => {
    const pr = createPr();
    pr.currentUserReviewRequestLabel = 'Review Requested';
    pr.currentUserIsOnlyReviewer = true;
    const props = { pr, href: '/projects/123/prs/42', itemId: '123:42' };

    expect(render(PrRow, { props }).body).toContain('You are the only reviewer');

    pr.currentUserIsOnlyReviewer = false;
    expect(render(PrRow, { props }).body).not.toContain('You are the only reviewer');
  });

  test('renders the approval check mark instead of the sole reviewer indicator', () => {
    const pr = createPr();
    pr.currentUserReviewRequestLabel = 'Review Requested';
    pr.currentUserIsOnlyReviewer = true;
    pr.reviews = [
      {
        id: 1,
        pr_status_id: 1,
        author: 'another-reviewer',
        state: 'APPROVED',
        body: null,
        submitted_at: '2026-03-18T10:00:00.000Z',
      },
    ];

    const { body } = render(PrRow, {
      props: { pr, href: '/projects/123/prs/42', itemId: '123:42' },
    });

    expect(body).toContain('Approved by a reviewer');
    expect(body).not.toContain('You are the only reviewer');
  });

  test('renders compact diff stats when additions and deletions are available', () => {
    const pr = createPr();
    pr.status.additions = 42;
    pr.status.deletions = 17;

    const { body } = render(PrRow, {
      props: {
        pr,
        href: '/projects/123/prs/42',
        itemId: '123:42',
      },
    });

    expect(body).toContain('+42');
    expect(body).toContain('-17');
  });

  test('does not render diff stats when additions and deletions are null', () => {
    const pr = createPr();
    // additions and deletions are already null in createPr()

    const { body } = render(PrRow, {
      props: {
        pr,
        href: '/projects/123/prs/42',
        itemId: '123:42',
      },
    });

    expect(body).not.toContain('text-green-600');
    expect(body).not.toContain('text-red-600');
  });
});
