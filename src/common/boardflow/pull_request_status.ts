import type { PrStatusDetail } from '../../tim/db/pr_status.js';
import {
  getCurrentUserPushedAfterReview,
  getCurrentUserReviewRequestLabel,
} from '../github/current_user_review.js';
import {
  getEffectiveReviewDecision,
  isBotReviewer,
  isChangesRequested,
  isOnlyHumanReviewer,
} from '../github/review_requests.js';
import { normalizeGitHubUsername } from '../github/username.js';

/** What the inbox shows about the pull request of a review request. */
export interface BoardflowPullRequestStatus {
  /** `open`, `merged`, or `closed`. */
  state: string;
  draft: boolean;
  checkRollupState: string | null;
  hasConflicts: boolean;
  /** GitHub's review decision, without approvals that come only from bots. */
  reviewDecision: string | null;
  /** The people who approved the PR. Bots and the current user are not included. */
  approvedBy: string[];
  /** The current user is the only human who was asked to review, and nobody else reviewed. */
  onlyReviewer: boolean;
  /**
   * What the current user did: `requested` when a request waits for an answer, otherwise
   * `approved` or `reviewed` after a review. Null when there is neither, for example when only a
   * team was asked.
   */
  currentUserReview: 'requested' | 'approved' | 'reviewed' | null;
  /** Commits were pushed after the last review of the current user. */
  pushedAfterReview: boolean;
}

export function getBoardflowPullRequestStatus(
  detail: PrStatusDetail,
  username: string | null
): BoardflowPullRequestStatus {
  const me = username === null ? null : normalizeGitHubUsername(username);
  const isMe = (login: string): boolean => normalizeGitHubUsername(login) === me;
  // tim stores the newest review of each author.
  const ownReview = detail.reviews.find(
    (review) => isMe(review.author) && review.state !== 'PENDING'
  );

  let currentUserReview: BoardflowPullRequestStatus['currentUserReview'] = null;
  if (getCurrentUserReviewRequestLabel(detail, username) !== null) {
    currentUserReview = 'requested';
  } else if (ownReview) {
    currentUserReview = ownReview.state === 'APPROVED' ? 'approved' : 'reviewed';
  }

  return {
    state: detail.status.state,
    draft: !!detail.status.draft,
    checkRollupState: detail.status.check_rollup_state,
    hasConflicts: detail.status.state === 'open' && detail.status.mergeable === 'CONFLICTING',
    reviewDecision: isChangesRequested(detail)
      ? 'CHANGES_REQUESTED'
      : getEffectiveReviewDecision(detail),
    approvedBy: detail.reviews
      .filter(
        ({ author, state }) => state === 'APPROVED' && !isBotReviewer(author) && !isMe(author)
      )
      .map((review) => review.author),
    onlyReviewer: username !== null && isOnlyHumanReviewer(detail, username),
    currentUserReview,
    pushedAfterReview: getCurrentUserPushedAfterReview(detail, username),
  };
}
