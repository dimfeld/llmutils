// The text of the review-guide comment. The `tim` command and the web server both post it.

import { REVIEW_GUIDE_COMMENT_MARKER } from '../../common/github/review_guide_comment_marker.js';
import type { AutomaticPrReviewResult } from './review_guide_auto_review_post.js';

const UPDATED_AT_FOOTER_PREFIX = 'Updated at';

/** State of the automatic review that runs next to the guide comment. */
export type AutoReviewState =
  | { kind: 'queued' }
  | { kind: 'running' }
  | { kind: 'posted'; result: AutomaticPrReviewResult }
  | { kind: 'failed' };

export function formatAutoReviewStatus(state: AutoReviewState): string {
  if (state.kind === 'queued') {
    return '⏳ The automated review is queued. This comment will update when the review starts.';
  }
  if (state.kind === 'running') {
    return '⏳ An automated review is in progress. This comment will update when the review is posted.';
  }
  if (state.kind === 'failed') {
    return '⚠️ The automated review failed.';
  }

  const { issueCount, githubReviewUrl } = state.result;
  const link = githubReviewUrl ? ` [View the review](${githubReviewUrl}).` : '';
  if (issueCount === 0) {
    return `✅ The automated review found no issues.${link}`;
  }
  return `🔎 The automated review found ${issueCount} ${issueCount === 1 ? 'issue' : 'issues'}.${link}`;
}

export function buildGuideCommentBody(options: {
  guide: string;
  reviewStatus: string | null;
  updatedAt: string | null;
}): string {
  const status = options.reviewStatus ? `> ${options.reviewStatus}\n\n` : '';
  const footer = options.updatedAt
    ? `\n\n---\n<sub>${UPDATED_AT_FOOTER_PREFIX} ${options.updatedAt}</sub>`
    : '';
  return `${REVIEW_GUIDE_COMMENT_MARKER}\n${status}${options.guide}${footer}\n`;
}
