import type { Database } from 'bun:sqlite';

import { canonicalizePrUrl } from '../../common/github/identifier_urls.js';
import { AUTO_REVIEW_MARKER } from '../../common/github/review_guide_comment_marker.js';
import { getPrStatusContentByUrl } from './pr_status_content.js';
import { SQL_NOW_ISO_UTC } from './sql_utils.js';
import { isProcessAlive as defaultIsProcessAlive } from './workspace_lock.js';

export type ReviewPartStatus = 'queued' | 'running' | 'posted' | 'failed';

/** One run of `tim pr review-guide-comment`. A part that the run does not do has a null status. */
export interface PrReviewGuideRunRow {
  id: number;
  pr_url: string;
  guide_status: ReviewPartStatus | null;
  review_status: ReviewPartStatus | null;
  /** The process that does the work. Null until the started process takes over the row. */
  pid: number | null;
  /** The runner host of the run. Null for a run of this machine. */
  host_id: string | null;
  /** The launch of a run on a runner host. */
  launch_request_id: string | null;
  /** Why a part failed. The error of the review has priority over the error of the guide. */
  error: string | null;
  created_at: string;
  updated_at: string;
}

/** The two parts of an automatic review of a PR: the guide comment and the review. */
export interface ReviewParts {
  guide: boolean;
  review: boolean;
}

export interface CreatePrReviewGuideRunInput {
  prUrl: string;
  guideStatus: ReviewPartStatus | null;
  reviewStatus: ReviewPartStatus | null;
  pid?: number | null;
  /** Set for a run on a runner host. */
  remote?: { hostId: string; launchRequestId: string };
}

export interface UpdatePrReviewGuideRunInput {
  guideStatus?: ReviewPartStatus | null;
  reviewStatus?: ReviewPartStatus | null;
  pid?: number;
  error?: string | null;
}

export interface ReviewPartsQueryOptions {
  /** Ignore this run, so that a command does not count its own row. */
  excludeRunId?: number;
  now?: Date;
  isProcessAlive?: (pid: number) => boolean;
}

/** A run whose process did not record its pid yet is live for this long after its creation. */
export const PIDLESS_RUN_MAX_AGE_MS = 2 * 60 * 1000;

export function createPrReviewGuideRun(
  db: Database,
  input: CreatePrReviewGuideRunInput
): PrReviewGuideRunRow {
  return db
    .prepare(
      `
      INSERT INTO pr_review_guide_run
        (pr_url, guide_status, review_status, pid, host_id, launch_request_id)
      VALUES (?, ?, ?, ?, ?, ?)
      RETURNING *
    `
    )
    .get(
      canonicalizePrUrl(input.prUrl),
      input.guideStatus,
      input.reviewStatus,
      input.pid ?? null,
      input.remote?.hostId ?? null,
      input.remote?.launchRequestId ?? null
    ) as PrReviewGuideRunRow;
}

export function getPrReviewGuideRun(db: Database, runId: number): PrReviewGuideRunRow | null {
  return db
    .prepare('SELECT * FROM pr_review_guide_run WHERE id = ?')
    .get(runId) as PrReviewGuideRunRow | null;
}

/** Update the given fields of a run. Returns the new row, or null when the run does not exist. */
export function updatePrReviewGuideRun(
  db: Database,
  runId: number,
  input: UpdatePrReviewGuideRunInput
): PrReviewGuideRunRow | null {
  const fields = [`updated_at = ${SQL_NOW_ISO_UTC}`];
  const values: Array<string | number | null> = [];
  if (input.guideStatus !== undefined) {
    fields.push('guide_status = ?');
    values.push(input.guideStatus);
  }
  if (input.reviewStatus !== undefined) {
    fields.push('review_status = ?');
    values.push(input.reviewStatus);
  }
  if (input.pid !== undefined) {
    fields.push('pid = ?');
    values.push(input.pid);
  }
  if (input.error !== undefined) {
    fields.push('error = ?');
    values.push(input.error);
  }

  return db
    .prepare(`UPDATE pr_review_guide_run SET ${fields.join(', ')} WHERE id = ? RETURNING *`)
    .get(...values, runId) as PrReviewGuideRunRow | null;
}

/**
 * Mark each queued or running part of a run as failed. Parts that are posted do not change, and
 * an error that the run already has stays.
 */
export function failUnfinishedReviewParts(db: Database, runId: number, error: string): void {
  db.prepare(
    `
      UPDATE pr_review_guide_run SET
        guide_status = CASE WHEN guide_status IN ('queued', 'running')
          THEN 'failed' ELSE guide_status END,
        review_status = CASE WHEN review_status IN ('queued', 'running')
          THEN 'failed' ELSE review_status END,
        error = COALESCE(error, ?),
        updated_at = ${SQL_NOW_ISO_UTC}
      WHERE id = ?
    `
  ).run(error, runId);
}

/** The latest run that wanted a review of the PR. */
export function getLatestReviewRun(db: Database, prUrl: string): PrReviewGuideRunRow | null {
  return db
    .prepare(
      `
      SELECT * FROM pr_review_guide_run
      WHERE pr_url = ? AND review_status IS NOT NULL
      ORDER BY id DESC
      LIMIT 1
    `
    )
    .get(canonicalizePrUrl(prUrl)) as PrReviewGuideRunRow | null;
}

function isUnfinished(status: ReviewPartStatus | null): boolean {
  return status === 'queued' || status === 'running';
}

function listRuns(
  db: Database,
  canonicalPrUrl: string,
  options: ReviewPartsQueryOptions
): PrReviewGuideRunRow[] {
  return db
    .prepare('SELECT * FROM pr_review_guide_run WHERE pr_url = ? AND id IS NOT ?')
    .all(canonicalPrUrl, options.excludeRunId ?? null) as PrReviewGuideRunRow[];
}

/** A run on a runner host whose job ended can still have its result on the way for this long. */
export const REMOTE_RESULT_GRACE_MS = 2 * 60 * 1000;

export function getPrReviewGuideRunByLaunch(
  db: Database,
  launchRequestId: string
): PrReviewGuideRunRow | null {
  return db
    .prepare('SELECT * FROM pr_review_guide_run WHERE launch_request_id = ?')
    .get(launchRequestId) as PrReviewGuideRunRow | null;
}

/**
 * The process of a run on a runner host cannot be checked here. The run is live while its job
 * runs or its launch is reserved, and for a short time after the server received the end of its job
 * (a host can finish offline long before that). The server marks the parts of a run that did not
 * start as failed.
 */
function isRemoteRunLive(db: Database, run: PrReviewGuideRunRow, now: Date): boolean {
  const jobs = db
    .prepare('SELECT status, updated_at FROM job WHERE launch_request_id = ?')
    .all(run.launch_request_id) as Array<{ status: string; updated_at: string }>;
  if (jobs.some((job) => job.status === 'running')) return true;
  if (jobs.length > 0) {
    return jobs.some((job) => now.getTime() - Date.parse(job.updated_at) < REMOTE_RESULT_GRACE_MS);
  }
  return (
    db
      .prepare('SELECT 1 FROM launch_reservation WHERE request_id = ?')
      .get(run.launch_request_id) != null ||
    now.getTime() - Date.parse(run.created_at) <= PIDLESS_RUN_MAX_AGE_MS
  );
}

function isRunLive(
  db: Database,
  run: PrReviewGuideRunRow,
  options: ReviewPartsQueryOptions
): boolean {
  if (run.host_id !== null) {
    return isRemoteRunLive(db, run, options.now ?? new Date());
  }
  if (run.pid !== null) {
    return (options.isProcessAlive ?? defaultIsProcessAlive)(run.pid);
  }
  const now = options.now ?? new Date();
  return now.getTime() - new Date(run.created_at).getTime() <= PIDLESS_RUN_MAX_AGE_MS;
}

/** The parts that a live run has queued or running for a PR. */
export function getActiveReviewParts(
  db: Database,
  prUrl: string,
  options: ReviewPartsQueryOptions = {}
): ReviewParts {
  const liveRuns = listRuns(db, canonicalizePrUrl(prUrl), options).filter(
    (run) =>
      (isUnfinished(run.guide_status) || isUnfinished(run.review_status)) &&
      isRunLive(db, run, options)
  );
  return {
    guide: liveRuns.some((run) => isUnfinished(run.guide_status)),
    review: liveRuns.some((run) => isUnfinished(run.review_status)),
  };
}

/** True when tim posted an automatic review. Manual reviews do not have the marker. */
export function hasAutomaticReviewSubmission(db: Database, canonicalPrUrl: string): boolean {
  return (
    db
      .prepare(
        `
        SELECT 1
        FROM pr_review_submission
        JOIN review ON review.id = pr_review_submission.review_id
        WHERE review.pr_url = ?
          AND pr_review_submission.error_message IS NULL
          AND instr(pr_review_submission.body, ?) > 0
        LIMIT 1
      `
      )
      .get(canonicalPrUrl, AUTO_REVIEW_MARKER) != null
  );
}

/**
 * The parts that exist for a PR: posted before, or queued or running in a live process. Failed
 * and crashed runs do not count. The head commit of the PR has no effect.
 */
export function getExistingReviewParts(
  db: Database,
  prUrl: string,
  options: ReviewPartsQueryOptions = {}
): ReviewParts {
  const canonicalPrUrl = canonicalizePrUrl(prUrl);
  const active = getActiveReviewParts(db, canonicalPrUrl, options);
  const runs = listRuns(db, canonicalPrUrl, options);

  return {
    guide:
      active.guide ||
      runs.some((run) => run.guide_status === 'posted') ||
      getPrStatusContentByUrl(db, canonicalPrUrl)?.review_guide_comment_id != null,
    review:
      active.review ||
      runs.some((run) => run.review_status === 'posted') ||
      hasAutomaticReviewSubmission(db, canonicalPrUrl),
  };
}
