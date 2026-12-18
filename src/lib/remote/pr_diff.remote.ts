import { command, query } from '$app/server';
import { error } from '@sveltejs/kit';
import type { Database } from 'bun:sqlite';
import * as z from 'zod';

import { tryCanonicalizePrUrl } from '$common/github/identifiers.js';
import { constructGitHubRepositoryId } from '$common/github/pull_requests.js';
import { getGitHubUsername } from '$common/github/user.js';
import { normalizeGitHubUsername } from '$common/github/username.js';
import { getServerContext } from '$lib/server/init.js';
import { loadPrDiff, type PrDiffFile } from '$lib/server/pr_diff.js';
import { getStackDiffPrs, type StackDiffPr } from '$lib/server/pr_stack_diff.js';
import { getPrStatusByUrl, type PrStatusRow } from '$tim/db/pr_status.js';
import { getPrViewedFiles, setPrFileViewed as storePrFileViewed } from '$tim/db/pr_viewed_file.js';
import { getProject } from '$tim/db/project.js';
import {
  getManualReviews,
  getOrCreateManualReview,
  getReviewIssues,
  type ReviewIssueRow,
} from '$tim/db/review.js';
import { getPreferredProjectGitRoot } from '$tim/workspace/workspace_info.js';

export interface PrDiff {
  headSha: string;
  files: PrDiffFile[];
  /** Files marked as viewed that did not change after that. */
  viewedPaths: string[];
}

function requirePrStatus(db: Database, prUrl: string): PrStatusRow {
  const canonicalPrUrl = tryCanonicalizePrUrl(prUrl);
  const status = canonicalPrUrl ? getPrStatusByUrl(db, canonicalPrUrl)?.status : null;
  if (!status) {
    error(404, 'Pull request not found');
  }
  return status;
}

export interface PrDiffTarget {
  /** The canonical PR URL. */
  prUrl: string;
  /** The newest known head commit. */
  headSha: string | null;
  username: string | null;
  /** True when the current user is the author of the PR. */
  isOwnPr: boolean;
}

/** What a view that knows only the PR URL needs to show the diff. Null when the PR is not cached. */
export const getPrDiffTarget = query(
  z.object({ prUrl: z.string().url() }),
  async ({ prUrl }): Promise<PrDiffTarget | null> => {
    const { db, config } = await getServerContext();
    const status = getPrStatusByUrl(db, prUrl)?.status;
    if (!status) return null;
    const username = await getGitHubUsername({ githubUsername: config.githubUsername });
    return {
      prUrl: status.pr_url,
      headSha: status.head_sha,
      username,
      isOwnPr:
        username != null &&
        status.author != null &&
        normalizeGitHubUsername(status.author) === normalizeGitHubUsername(username),
    };
  }
);

const prDiffSchema = z.object({
  prUrl: z.string().url(),
  headSha: z.string().regex(/^[0-9a-f]{40,64}$/),
});

/** The full diff of a PR at one head commit. */
export const getPrDiff = query(prDiffSchema, async ({ prUrl, headSha }): Promise<PrDiff> => {
  const { db } = await getServerContext();
  const status = requirePrStatus(db, prUrl);
  const project = getProject(db, constructGitHubRepositoryId(status.owner, status.repo));

  let files: PrDiffFile[];
  try {
    files = await loadPrDiff({
      gitRoot: project ? getPreferredProjectGitRoot(db, project.id) : null,
      owner: status.owner,
      repo: status.repo,
      baseSha: status.base_sha,
      baseBranch: status.base_branch,
      headSha,
    });
  } catch (err) {
    error(502, err instanceof Error ? err.message : String(err));
  }

  const viewed = getPrViewedFiles(db, status.id);
  return {
    headSha,
    files,
    viewedPaths: files
      .filter((file) => viewed.get(file.path) === file.patchHash)
      .map((file) => file.path),
  };
});

/**
 * The PRs of the linear stack that contains the PR, bottom first. Only the PR itself when it is
 * not in a stack. Null when the PR is not cached.
 */
export const getPrStackDiffTarget = query(
  z.object({ prUrl: z.string().url() }),
  async ({ prUrl }): Promise<StackDiffPr[] | null> => {
    const { db } = await getServerContext();
    return getStackDiffPrs(db, prUrl);
  }
);

/**
 * The combined diff of a stack: from the base of the bottom PR to one head commit of the tip PR.
 * It is read-only, so it has no viewed marks.
 */
export const getPrStackDiff = query(
  z.object({
    bottomPrUrl: z.string().url(),
    tipPrUrl: z.string().url(),
    headSha: z.string().regex(/^[0-9a-f]{40,64}$/),
  }),
  async ({ bottomPrUrl, tipPrUrl, headSha }): Promise<PrDiff> => {
    const { db } = await getServerContext();
    const bottom = requirePrStatus(db, bottomPrUrl);
    const tip = requirePrStatus(db, tipPrUrl);
    if (
      bottom.owner.toLowerCase() !== tip.owner.toLowerCase() ||
      bottom.repo.toLowerCase() !== tip.repo.toLowerCase()
    ) {
      error(400, 'The PRs of a stack must be in the same repository');
    }
    const project = getProject(db, constructGitHubRepositoryId(tip.owner, tip.repo));

    try {
      const files = await loadPrDiff({
        gitRoot: project ? getPreferredProjectGitRoot(db, project.id) : null,
        owner: tip.owner,
        repo: tip.repo,
        baseSha: bottom.base_sha,
        baseBranch: bottom.base_branch,
        headSha,
      });
      return { headSha, files, viewedPaths: [] };
    } catch (err) {
      error(502, err instanceof Error ? err.message : String(err));
    }
  }
);

/** Comments that the user wrote on the diff at one commit and did not send to GitHub yet. */
export interface PrDraftReview {
  reviewId: number;
  headSha: string;
  comments: ReviewIssueRow[];
}

/** Draft reviews that have comments to send, newest first. */
export const getPrDraftReviews = query(
  z.object({ prUrl: z.string().url() }),
  async ({ prUrl }): Promise<PrDraftReview[]> => {
    const { db } = await getServerContext();
    const status = requirePrStatus(db, prUrl);
    return getManualReviews(db, status.pr_url).flatMap((review) => {
      const comments = getReviewIssues(db, review.id).filter(
        (issue) => issue.submittedInPrReviewId == null && !issue.resolved
      );
      return review.reviewed_sha && comments.length > 0
        ? [{ reviewId: review.id, headSha: review.reviewed_sha, comments }]
        : [];
    });
  }
);

/** Get the review that holds the user's comments on the diff at one commit. */
export const openPrDraftReview = command(
  prDiffSchema,
  async ({ prUrl, headSha }): Promise<{ reviewId: number }> => {
    const { db } = await getServerContext();
    const status = requirePrStatus(db, prUrl);
    const project = getProject(db, constructGitHubRepositoryId(status.owner, status.repo));
    if (!project) {
      error(404, 'This repository is not a tim project');
    }
    const review = getOrCreateManualReview(db, {
      projectId: project.id,
      prStatusId: status.id,
      prUrl: status.pr_url,
      branch: status.head_branch,
      baseBranch: status.base_branch,
      reviewedSha: headSha,
    });
    return { reviewId: review.id };
  }
);

const viewedFileSchema = z.object({
  prUrl: z.string().url(),
  path: z.string().min(1).max(4096),
  patchHash: z.string().min(1).max(128),
  viewed: z.boolean(),
});

export const setPrFileViewed = command(
  viewedFileSchema,
  async ({ prUrl, path, patchHash, viewed }) => {
    const { db } = await getServerContext();
    const status = requirePrStatus(db, prUrl);
    storePrFileViewed(db, { prStatusId: status.id, path, patchHash, viewed });
    return { viewed };
  }
);
