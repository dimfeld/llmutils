import type { PrStatusDetail } from '../../tim/db/pr_status.js';
import { parseRequestedReviewers } from './pr_relevance.js';
import { normalizeGitHubUsername } from './username.js';

/** The time of the newest review that the user submitted, or null. */
export function getLatestSubmittedReviewAt(pr: PrStatusDetail, username: string): string | null {
  const normalizedUsername = normalizeGitHubUsername(username);
  let latest: string | null = null;

  for (const review of pr.reviews) {
    if (review.state === 'PENDING') {
      continue;
    }
    if (normalizeGitHubUsername(review.author) !== normalizedUsername) {
      continue;
    }
    if (review.submitted_at == null) {
      continue;
    }
    if (latest === null || review.submitted_at > latest) {
      latest = review.submitted_at;
    }
  }

  return latest;
}

/** "Review Requested" when the user has a review request that they did not answer, or null. */
export function getCurrentUserReviewRequestLabel(
  pr: PrStatusDetail,
  username: string | null
): string | null {
  if (!username) {
    return null;
  }

  const normalizedUsername = normalizeGitHubUsername(username);
  const request = pr.reviewRequests.find(
    (row) => normalizeGitHubUsername(row.reviewer) === normalizedUsername
  );
  const lastReviewAt = getLatestSubmittedReviewAt(pr, username);
  if (!request) {
    const snapshotRequested = parseRequestedReviewers(pr.status.requested_reviewers).some(
      (reviewer) => normalizeGitHubUsername(reviewer) === normalizedUsername
    );
    if (snapshotRequested && lastReviewAt === null) {
      return 'Review Requested';
    }
    return null;
  }

  if (request.requested_at === null) {
    return null;
  }

  const isCurrentlyRequested =
    request.removed_at === null || request.requested_at > request.removed_at;
  if (!isCurrentlyRequested) {
    return null;
  }

  if (lastReviewAt === null) {
    return 'Review Requested';
  }

  return request.requested_at > lastReviewAt ? 'Review Requested' : null;
}

/** True when commits were pushed after the last review that the user submitted. */
export function getCurrentUserPushedAfterReview(
  pr: PrStatusDetail,
  username: string | null
): boolean {
  if (!username || !pr.status.latest_commit_pushed_at) {
    return false;
  }
  const latestReviewAt = getLatestSubmittedReviewAt(pr, username);
  if (latestReviewAt === null) {
    return false;
  }
  return pr.status.latest_commit_pushed_at > latestReviewAt;
}
