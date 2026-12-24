// Posts a generated automatic review to GitHub. The `tim` command and the web server use it, so
// this module does not import the commands that generate a review.

import type { Database } from 'bun:sqlite';
import {
  appendIssuesToBody,
  buildDiffIndex,
  buildReviewComments,
  fetchPullRequestCompareDiff,
  filterReviewIssuesForSubmission,
  partitionIssuesForSubmission,
  submitPrReview,
} from '../../common/github/pr_reviews.js';
import { AUTO_REVIEW_MARKER } from '../../common/github/review_guide_comment_marker.js';
import { log, warn } from '../../logging.js';
import {
  createPrReviewSubmission,
  getReviewIssues,
  markIssuesSubmitted,
  type ReviewIssueRow,
} from '../db/review.js';
import type { PrReviewMetadata } from './review_pr_prompt.js';

const SEVERITY_ORDER = ['critical', 'major', 'minor', 'info'] as const;

export interface AutomaticPrReviewResult {
  reviewId: number;
  issueCount: number;
  githubReviewUrl: string | null;
  inlineCount: number;
  appendedCount: number;
}

function buildReviewBody(issues: ReviewIssueRow[]): string {
  const counts = SEVERITY_ORDER.map((severity) => {
    const count = issues.filter((issue) => issue.severity === severity).length;
    return count > 0 ? `${count} ${severity}` : null;
  }).filter((entry): entry is string => entry != null);

  if (issues.length === 0) {
    return `${AUTO_REVIEW_MARKER}\n## Automated review\n\nNo issues found.`;
  }

  const plural = issues.length === 1 ? 'issue' : 'issues';
  return `${AUTO_REVIEW_MARKER}\n## Automated review\n\nFound ${issues.length} ${plural} (${counts.join(', ')}).`;
}

/** The issues of a review that a post must include. */
export function getUnpostedReviewIssues(db: Database, reviewId: number): ReviewIssueRow[] {
  return filterReviewIssuesForSubmission(getReviewIssues(db, reviewId)).filter(
    (issue) => issue.resolved === 0 && issue.submittedInPrReviewId == null
  );
}

export interface PostAutomaticPrReviewOptions {
  db: Database;
  reviewId: number;
  metadata: Pick<PrReviewMetadata, 'prUrl' | 'owner' | 'repo' | 'baseBranch'>;
  /** Inline comments are anchored to this commit. */
  reviewedSha: string;
  /** GitHub App installation token. The review is posted as the App. */
  authToken: string;
}

/**
 * Post all actionable issues of a review to GitHub as a COMMENT review. Issues on lines in the PR
 * diff become inline comments; other issues go into the review body, as in the interactive
 * submission flow. When there are no issues, the review body says so.
 */
export async function postAutomaticPrReview(
  options: PostAutomaticPrReviewOptions
): Promise<AutomaticPrReviewResult> {
  const { db, metadata, reviewId } = options;

  const issues = getUnpostedReviewIssues(db, reviewId);

  let inlineable: ReviewIssueRow[] = [];
  let appendToBody: ReviewIssueRow[] = [];
  if (issues.length > 0) {
    const diff = await fetchPullRequestCompareDiff({
      owner: metadata.owner,
      repo: metadata.repo,
      baseBranch: metadata.baseBranch,
      commitSha: options.reviewedSha,
      authToken: options.authToken,
    });
    ({ inlineable, appendToBody } = partitionIssuesForSubmission(issues, buildDiffIndex(diff)));
  }
  const comments = buildReviewComments(inlineable);
  const body = appendIssuesToBody(buildReviewBody(issues), appendToBody);

  let submitted: Awaited<ReturnType<typeof submitPrReview>>;
  try {
    submitted = await submitPrReview({
      prUrl: metadata.prUrl,
      commitSha: options.reviewedSha,
      event: 'COMMENT',
      body,
      comments,
      authToken: options.authToken,
    });
  } catch (err) {
    try {
      createPrReviewSubmission(db, {
        reviewId,
        githubReviewId: null,
        githubReviewUrl: null,
        event: 'COMMENT',
        body,
        commitSha: options.reviewedSha,
        submittedBy: null,
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    } catch (recordErr) {
      warn(`Failed to record failed automatic review submission: ${String(recordErr)}`);
    }
    throw err;
  }

  // The review now exists on GitHub. A local persistence failure must not hide that.
  try {
    db.transaction(() => {
      const created = createPrReviewSubmission(db, {
        reviewId,
        githubReviewId: submitted.id,
        githubReviewUrl: submitted.html_url,
        event: 'COMMENT',
        body,
        commitSha: options.reviewedSha,
        submittedBy: submitted.user_login,
        errorMessage: null,
      });
      markIssuesSubmitted(
        db,
        [...inlineable, ...appendToBody].map((issue) => issue.id),
        created.id
      );
    }).immediate();
  } catch (persistErr) {
    warn(
      `Posted automatic review ${submitted.html_url ?? `#${submitted.id}`}, but failed to record it locally: ${String(persistErr)}`
    );
  }

  log(
    `Posted automatic review to ${metadata.prUrl} (${inlineable.length} inline, ${appendToBody.length} in the review body): ${submitted.html_url ?? `review #${submitted.id}`}`
  );

  return {
    reviewId,
    issueCount: issues.length,
    githubReviewUrl: submitted.html_url,
    inlineCount: inlineable.length,
    appendedCount: appendToBody.length,
  };
}
