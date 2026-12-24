import type { Database } from 'bun:sqlite';
import { log } from '../../logging.js';
import type { TimConfig } from '../configSchema.js';
import { createReview } from '../db/review.js';
import { resolveReviewExecutorSelection } from '../review_runner.js';
import {
  getUnpostedReviewIssues,
  postAutomaticPrReview,
  type AutomaticPrReviewResult,
} from './review_guide_auto_review_post.js';
import { formatReviewIssuesMarkdown } from './review_pr.js';
import type { PrReviewMetadata } from './review_pr_prompt.js';
import { runReviewGuideWorkflow } from './review_workflow.js';

export { postAutomaticPrReview, type AutomaticPrReviewResult };

export interface RunAutomaticPrReviewOptions {
  db: Database;
  config: TimConfig;
  baseDir: string;
  projectId: number;
  prStatusId?: number | null;
  metadata: PrReviewMetadata;
  /** Merge base used for the review prompts. */
  baseSha: string;
  /** The checked-out PR head commit. Inline comments are anchored to this commit. */
  reviewedSha: string;
  customInstructions?: string;
  /** GitHub App installation token. The review is posted as the App. */
  authToken: string;
  /** Generate and log issues, but do not post a review. */
  dryRun?: boolean;
  filesReviewed?: number;
}

export type GenerateAutomaticPrReviewOptions = Omit<
  RunAutomaticPrReviewOptions,
  'authToken' | 'dryRun'
>;

/**
 * Run the review-guide issue prompts (without the full guide) for a PR, and store the result as a
 * review. This posts nothing. Returns the ID of the review.
 */
export async function generateAutomaticPrReview(
  options: GenerateAutomaticPrReviewOptions
): Promise<number> {
  const { db, metadata } = options;

  const review = createReview(db, {
    projectId: options.projectId,
    prStatusId: options.prStatusId,
    prUrl: metadata.prUrl,
    branch: metadata.headBranch,
    baseBranch: metadata.baseBranch,
    status: 'in_progress',
  });

  await runReviewGuideWorkflow({
    db,
    config: options.config,
    baseDir: options.baseDir,
    review,
    metadata,
    baseSha: options.baseSha,
    reviewedSha: options.reviewedSha,
    diffCatalog: null,
    executorSelection: resolveReviewExecutorSelection(undefined, options.config),
    executorTerminalInput: false,
    executorNoninteractive: true,
    customInstructions: options.customInstructions,
    filesReviewed: options.filesReviewed,
    completionLabel: metadata.prUrl,
    issuesOnly: true,
  });
  return review.id;
}

/** Generate the review of a PR and post it. */
export async function runAutomaticPrReview(
  options: RunAutomaticPrReviewOptions
): Promise<AutomaticPrReviewResult> {
  const reviewId = await generateAutomaticPrReview(options);
  if (options.dryRun === true) {
    const issues = getUnpostedReviewIssues(options.db, reviewId);
    log(formatReviewIssuesMarkdown(issues));
    log('Dry run: not posting automatic review.');
    return {
      reviewId,
      issueCount: issues.length,
      githubReviewUrl: null,
      inlineCount: 0,
      appendedCount: 0,
    };
  }
  return await postAutomaticPrReview({ ...options, reviewId });
}
