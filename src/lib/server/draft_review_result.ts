// The `draft-review-result` action of the runner HTTP API: the server posts the review that a runner
// host generated. The GitHub App key and its tokens stay on the server.

import type { Database } from 'bun:sqlite';

import { getGitHubAppInstallationTokenForOwner } from '$common/github/app_auth.js';
import { canonicalizePrUrl } from '$common/github/identifiers.js';
import {
  findPullRequestCommentByMarker,
  postPullRequestComment,
} from '$common/github/pull_requests.js';
import { REVIEW_GUIDE_COMMENT_MARKER } from '$common/github/review_guide_comment_marker.js';
import {
  getPrReviewGuideRunByLaunch,
  hasAutomaticReviewSubmission,
  updatePrReviewGuideRun,
  type PrReviewGuideRunRow,
  type ReviewPartStatus,
} from '$tim/db/pr_review_guide_run.js';
import { getPrStatusByUrl } from '$tim/db/pr_status.js';
import { getReviewByUuid } from '$tim/db/review.js';
import {
  postAutomaticPrReview,
  type AutomaticPrReviewResult,
} from '$tim/commands/review_guide_auto_review_post.js';
import {
  buildGuideCommentBody,
  formatAutoReviewStatus,
} from '$tim/commands/review_guide_comment_body.js';
import type {
  DraftReviewResultRequest,
  DraftReviewResultResponse,
} from '$tim/plan_server/api_schema.js';

import type { RunnerApiContext } from './runner_api.js';
import { RunnerApiError } from './runner_api_error.js';

/** The posts that run now, so that a new attempt of a request waits for the first one. */
const posting = new Map<string, Promise<void>>();

function isOpenPart(status: ReviewPartStatus | null): boolean {
  // A late result of a run that was taken as dead is still posted.
  return status !== null && status !== 'posted';
}

async function post(
  db: Database,
  run: PrReviewGuideRunRow,
  request: DraftReviewResultRequest
): Promise<void> {
  const detail = getPrStatusByUrl(db, run.pr_url);
  if (!detail?.status.base_branch) {
    throw new RunnerApiError(404, `The server has no data of ${run.pr_url}.`);
  }
  const { owner, repo, pr_number: prNumber, base_branch: baseBranch } = detail.status;
  const metadata = { prUrl: run.pr_url, owner, repo, baseBranch };

  const review = request.reviewUuid === null ? null : getReviewByUuid(db, request.reviewUuid);
  if (isOpenPart(run.review_status) && request.errors.review === null) {
    if (!review || review.pr_url !== run.pr_url || review.kind === 'manual') {
      throw new RunnerApiError(404, 'The server does not have the review of this result.');
    }
    if (review.status !== 'complete' || !request.reviewedSha) {
      throw new RunnerApiError(409, 'The review of this result is not complete.');
    }
  }

  const appToken = async (): Promise<string> => {
    const token = await getGitHubAppInstallationTokenForOwner(owner);
    if (!token) throw new Error(`GitHub App installation token is not configured for ${owner}.`);
    return token;
  };
  let posted: AutomaticPrReviewResult | null = null;
  let reviewFailed = false;
  if (isOpenPart(run.review_status)) {
    try {
      if (request.errors.review !== null) throw new Error(request.errors.review);
      if (!hasAutomaticReviewSubmission(db, run.pr_url)) {
        posted = await postAutomaticPrReview({
          db,
          reviewId: review!.id,
          metadata,
          reviewedSha: request.reviewedSha!,
          authToken: await appToken(),
        });
      }
      updatePrReviewGuideRun(db, run.id, { reviewStatus: 'posted', error: null });
    } catch (err) {
      reviewFailed = true;
      updatePrReviewGuideRun(db, run.id, {
        reviewStatus: 'failed',
        error: (err as Error).message,
      });
    }
  }

  if (isOpenPart(run.guide_status)) {
    try {
      if (request.guide === null) {
        throw new Error(request.errors.guide ?? 'The run made no review guide.');
      }
      const authToken = await appToken();
      // A comment with the marker is the guide of an earlier attempt or run.
      const existing = await findPullRequestCommentByMarker(
        owner,
        repo,
        prNumber,
        REVIEW_GUIDE_COMMENT_MARKER,
        { authToken }
      );
      if (!existing) {
        const state = posted
          ? formatAutoReviewStatus({ kind: 'posted', result: posted })
          : reviewFailed
            ? formatAutoReviewStatus({ kind: 'failed' })
            : null;
        await postPullRequestComment(
          owner,
          repo,
          prNumber,
          buildGuideCommentBody({ guide: request.guide, reviewStatus: state, updatedAt: null }),
          { authToken }
        );
      }
      updatePrReviewGuideRun(db, run.id, { guideStatus: 'posted' });
    } catch (err) {
      updatePrReviewGuideRun(db, run.id, {
        guideStatus: 'failed',
        // The error of the guide must not replace the error of the review.
        ...(reviewFailed ? {} : { error: (err as Error).message }),
      });
    }
  }
}

/**
 * Post the result of a draft review. The launch of the result must be a review run of this PR on
 * the host that sends it. A repeated request posts nothing again.
 */
export async function writeDraftReviewResult(
  { db, host, onPrsUpdated }: RunnerApiContext,
  request: DraftReviewResultRequest
): Promise<DraftReviewResultResponse> {
  const { launchRequestId } = request;
  const earlier = posting.get(launchRequestId);
  if (earlier) await earlier.catch(() => undefined);

  // Read after the wait, because the earlier attempt changed the run.
  const run = getPrReviewGuideRunByLaunch(db, launchRequestId);
  if (!run || run.host_id !== host.host_id || run.pr_url !== canonicalizePrUrl(request.prUrl)) {
    throw new RunnerApiError(403, 'This host has no draft review run with this launch.');
  }
  const current = post(db, run, request);
  posting.set(launchRequestId, current);
  try {
    await current;
  } finally {
    posting.delete(launchRequestId);
  }
  onPrsUpdated?.([run.pr_url]);
  return { ok: true };
}
