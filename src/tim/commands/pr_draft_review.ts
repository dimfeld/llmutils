// `tim pr draft-review`: the review of a draft preparation on a runner host. It generates the guide
// text and the review issues, and posts nothing. The tim server posts them with its GitHub App.

import type { Database } from 'bun:sqlite';

import { getGitRoot } from '../../common/git.js';
import { warn } from '../../logging.js';
import { isTunnelActive } from '../../logging/tunnel_client.js';
import { getDatabase } from '../db/database.js';
import { getReviewById } from '../db/review.js';
import { runWithHeadlessAdapterIfEnabled } from '../headless.js';
import type { DraftReviewResult } from '../plan_server/api_schema.js';
import { saveDraftReviewResult } from '../results/draft_review_result.js';
import { sendPendingResults } from '../results/send.js';
import { consumeLaunchRequestId } from '../session_environment.js';
import { gatherPrContext } from '../utils/pr_context_gathering.js';
import { generateAutomaticPrReview } from './review_guide_auto_review.js';
import {
  generateGuideText,
  loadJjNonTestChangeStats,
  loadReviewCommandConfig,
  preparePrReviewCheckout,
  resolveCommentExecutor,
  resolvePrReviewProject,
  updateReviewGuideCommentSessionInfo,
} from './review_guide_comment.js';
import { withReviewQueue } from './review_queue.js';

export interface PrDraftReviewOptions {
  guide?: boolean;
  review?: boolean;
  autoWorkspace?: boolean;
}

interface RootCommandLike {
  parent?: RootCommandLike;
  opts?: () => { config?: string };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function generate(
  db: Database,
  prUrl: string,
  options: PrDraftReviewOptions,
  configPath: string | undefined,
  result: DraftReviewResult
): Promise<void> {
  const initialRepoRoot = await getGitRoot(process.cwd());
  const config = await loadReviewCommandConfig(configPath, initialRepoRoot);
  const prContext = await gatherPrContext({ db, prUrlOrNumber: prUrl, cwd: initialRepoRoot });
  updateReviewGuideCommentSessionInfo(db, prContext);
  const { projectId } = await resolvePrReviewProject(db, initialRepoRoot, prContext);
  const { baseDir, reviewedSha, baseSha, metadata, customInstructions } =
    await preparePrReviewCheckout({
      config,
      initialRepoRoot,
      prContext,
      autoWorkspace: options.autoWorkspace === true,
      interactive: false,
    });
  result.reviewedSha = reviewedSha;
  result.baseSha = baseSha;

  const review = async (): Promise<void> => {
    try {
      const reviewId = await withReviewQueue({
        concurrency: config.reviewGuideComments?.reviewConcurrency ?? 2,
        onStart: (): void => {},
        run: async (): Promise<number> =>
          generateAutomaticPrReview({
            db,
            config,
            baseDir,
            projectId,
            prStatusId: prContext.prStatus.id,
            metadata,
            baseSha,
            reviewedSha,
            customInstructions,
            filesReviewed: prContext.prStatus.changed_files ?? 0,
          }),
      });
      result.reviewUuid = getReviewById(db, reviewId)!.uuid;
    } catch (err) {
      result.errors.review = errorMessage(err);
    }
  };
  const guide = async (): Promise<void> => {
    try {
      result.guide = await generateGuideText({
        config,
        executorName: resolveCommentExecutor(undefined, config.reviewGuideComments?.executor),
        model: undefined,
        baseDir,
        prContext,
        metadata,
        nonTestChangeStats: await loadJjNonTestChangeStats(baseDir, baseSha),
        customInstructions,
      });
    } catch (err) {
      result.errors.guide = errorMessage(err);
    }
  };
  await Promise.all([...(options.review ? [review()] : []), ...(options.guide ? [guide()] : [])]);
}

export async function handlePrDraftReviewCommand(
  prUrl: string,
  options: PrDraftReviewOptions,
  command: RootCommandLike
): Promise<void> {
  if (!options.guide && !options.review) {
    throw new Error('Use --guide, --review, or both.');
  }
  // The preAction hook already removed it from the environment.
  const launchRequestId = consumeLaunchRequestId();
  if (!launchRequestId) {
    throw new Error('`tim pr draft-review` only runs as a launch of the tim server.');
  }
  let root = command;
  while (root.parent) root = root.parent;
  const configPath = root.opts?.().config;
  const db = getDatabase();

  await runWithHeadlessAdapterIfEnabled({
    enabled: !isTunnelActive(),
    command: 'draft-review',
    interactive: false,
    callback: async () => {
      const result: DraftReviewResult = {
        launchRequestId,
        prUrl,
        reviewUuid: null,
        reviewedSha: null,
        baseSha: null,
        guide: null,
        errors: { guide: null, review: null },
      };
      try {
        await generate(db, prUrl, options, configPath, result);
      } catch (err) {
        // The run failed before the parts started.
        if (options.guide) result.errors.guide ??= errorMessage(err);
        if (options.review) result.errors.review ??= errorMessage(err);
      }
      saveDraftReviewResult(db, result);
      await sendPendingResults(db);

      const failures = [result.errors.review, result.errors.guide].filter(
        (error) => error !== null
      );
      for (const failure of failures.slice(1)) warn(failure);
      if (failures.length > 0) throw new Error(failures[0]);
    },
  });
}
