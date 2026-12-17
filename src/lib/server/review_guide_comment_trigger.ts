import type { Database } from 'bun:sqlite';

import { constructGitHubRepositoryId } from '$common/github/pull_requests.js';
import type { ReadyForReviewPr } from '$common/github/webhook_ingest.js';
import {
  isReviewGuideCommentEnabled,
  isReviewGuideCommentPostReviewEnabled,
  REVIEW_GUIDE_COMMENT_PROJECT_SETTING_KEY,
} from '$common/github/review_guide_comment_setting.js';
import { isWebhookSideEffectAllowed } from '$common/github/webhook_side_effects.js';

import { loadEffectiveConfig } from '../../tim/configLoader.js';
import type { TimConfig } from '../../tim/configSchema.js';
import {
  createPrReviewGuideRun,
  failUnfinishedReviewParts,
  getExistingReviewParts,
  type ReviewParts,
} from '../../tim/db/pr_review_guide_run.js';
import { getProject } from '../../tim/db/project.js';
import { getProjectSetting } from '../../tim/db/project_settings.js';
import { getPrimaryWorkspacePath } from './db_queries.js';
import { spawnPrReviewGuideCommentProcess } from './plan_actions.js';

export type StartReviewPartsResult =
  /** Each wanted part is posted, queued, or running. No process was started. */
  | { status: 'nothing_to_do' }
  | { status: 'started'; runId: number; parts: ReviewParts }
  | { status: 'failed'; runId: number; error: string };

/**
 * Start one detached `tim pr review-guide-comment` process for the wanted parts that do not
 * exist yet. The run row is made before the process starts, so that a second call finds it.
 */
export async function startMissingReviewParts(
  db: Database,
  pr: { prUrl: string; prNumber: number },
  primaryWorkspacePath: string,
  wanted: ReviewParts
): Promise<StartReviewPartsResult> {
  const existing = getExistingReviewParts(db, pr.prUrl);
  const parts: ReviewParts = {
    guide: wanted.guide && !existing.guide,
    review: wanted.review && !existing.review,
  };
  if (!parts.guide && !parts.review) {
    return { status: 'nothing_to_do' };
  }

  const run = createPrReviewGuideRun(db, {
    prUrl: pr.prUrl,
    guideStatus: parts.guide ? 'queued' : null,
    reviewStatus: parts.review ? 'queued' : null,
  });

  let error: string;
  try {
    const result = await spawnPrReviewGuideCommentProcess(pr.prNumber, primaryWorkspacePath, {
      runId: run.id,
      parts,
    });
    if (result.success) {
      return { status: 'started', runId: run.id, parts };
    }
    error = result.error;
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  failUnfinishedReviewParts(db, run.id, error);
  return { status: 'failed', runId: run.id, error };
}

/**
 * The parts that tim generates automatically for a project: none when the machine setting
 * `githubWebhooks.reviewGuideComments` or the project setting is off.
 */
export function getAutomaticReviewParts(
  db: Database,
  projectId: number,
  config: Pick<TimConfig, 'githubWebhooks'>
): ReviewParts {
  const setting = getProjectSetting(db, projectId, REVIEW_GUIDE_COMMENT_PROJECT_SETTING_KEY);
  const enabled =
    config.githubWebhooks?.reviewGuideComments === true && isReviewGuideCommentEnabled(setting);
  return {
    guide: enabled,
    review: enabled && isReviewGuideCommentPostReviewEnabled(setting),
  };
}

/**
 * For each PR that just became ready for review, spawn a detached `tim pr
 * review-guide-comment` process in the project's primary workspace. The spawned
 * command is gated here on the global githubWebhooks.reviewGuideComments config
 * (default false) and the project-level reviewGuideComment setting, so disabled
 * automatic generation does not spawn worker processes. Parts that already exist, for example
 * from the draft phase of the PR, are not generated again.
 */
export async function triggerReviewGuideComments(
  db: Database,
  readyPrs: ReadyForReviewPr[]
): Promise<void> {
  for (const pr of readyPrs) {
    try {
      const project = getProject(db, constructGitHubRepositoryId(pr.owner, pr.repo));
      if (!project) {
        continue;
      }

      const primaryWorkspacePath = getPrimaryWorkspacePath(db, project.id);
      if (!primaryWorkspacePath) {
        console.warn(
          `[review-guide-comment] No primary workspace for ${pr.owner}/${pr.repo}; skipping PR #${pr.prNumber}`
        );
        continue;
      }

      const config = await loadEffectiveConfig(undefined, { cwd: primaryWorkspacePath });
      if (!isWebhookSideEffectAllowed(config, pr.readyForReviewAt)) {
        continue;
      }
      const wanted = getAutomaticReviewParts(db, project.id, config);
      if (!wanted.guide) {
        continue;
      }
      const result = await startMissingReviewParts(db, pr, primaryWorkspacePath, wanted);
      if (result.status === 'nothing_to_do') {
        console.info(
          `[review-guide-comment] ${wanted.review ? 'The guide comment and the review already exist' : 'The guide comment already exists'} for ${pr.prUrl}; nothing to start`
        );
      } else if (result.status === 'started') {
        const names = [
          ...(result.parts.guide ? ['guide comment'] : []),
          ...(result.parts.review ? ['review'] : []),
        ].join(' and ');
        console.info(`[review-guide-comment] Started ${names} for ${pr.prUrl}`);
      } else {
        console.error(
          `[review-guide-comment] Failed to start review guide comment for ${pr.prUrl}: ${result.error}`
        );
      }
    } catch (err) {
      console.error(
        `[review-guide-comment] Error handling PR #${pr.prNumber} for ${pr.owner}/${pr.repo}:`,
        err
      );
    }
  }
}
