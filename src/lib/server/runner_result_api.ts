// The action `result-write` of the runner HTTP API. A remote host sends its result records with it:
// records that only one process of the host writes, for example a job or a review guide. See
// `docs/runner.md`.
//
// Use only the `db` of the context here, and never `getDatabase()`.

import { storeRemoteJob } from '$tim/db/job.js';
import { getPlanByUuid } from '$tim/db/plan.js';
import { getPrStatusByUrl } from '$tim/db/pr_status.js';
import { getProjectByUuid } from '$tim/db/project.js';
import {
  createReview,
  getReviewByUuid,
  insertReviewIssues,
  updateReview,
  type ReviewStatus,
} from '$tim/db/review.js';
import { replaceReviewFiles } from '$tim/db/review_file.js';
import type {
  JobResultRecord,
  ResultWriteRequest,
  ResultWriteResponse,
  ReviewResultRecord,
} from '$tim/plan_server/api_schema.js';
import { enqueueShepherdBotTriggerForRemoteJob } from '$tim/shepherd_bot/triggers.js';

import type { RunnerApiContext } from './runner_api.js';
import { RunnerApiError } from './runner_api_error.js';

type ToServerTime = (hostTime: string) => string;

/**
 * Returns a function that changes a time of the host clock to a time of the server clock. The host
 * sets `sentAt` immediately before the request, so the difference to `now` is the error of its clock.
 * This also makes the times of a late send correct.
 */
export function createServerTimeConverter(sentAt: string, now: Date = new Date()): ToServerTime {
  const differenceMs = now.getTime() - Date.parse(sentAt);
  return (hostTime) => new Date(Date.parse(hostTime) + differenceMs).toISOString();
}

/** Stores one record in one transaction. A repeated request changes nothing. */
export function writeResult(
  context: RunnerApiContext,
  { sentAt, record }: ResultWriteRequest
): ResultWriteResponse {
  const toServerTime = createServerTimeConverter(sentAt);
  context.db
    .transaction(() => {
      switch (record.kind) {
        case 'job':
          return writeJob(context, record, toServerTime);
        case 'review':
          return writeReview(context, record, toServerTime);
      }
    })
    .immediate();
  return { ok: true };
}

function writeJob(
  { db, host }: RunnerApiContext,
  record: JobResultRecord,
  toServerTime: ToServerTime
): void {
  const stored = storeRemoteJob(db, host.host_id, {
    ...record,
    startedAt: toServerTime(record.startedAt),
    finishedAt: record.finishedAt && toServerTime(record.finishedAt),
  });
  if (!stored) {
    throw new RunnerApiError(409, `Job ${record.uuid} belongs to a different machine.`);
  }
  if (!stored.justEnded) return;
  // The job is more important than the trigger, so an error here must not reject the request.
  try {
    enqueueShepherdBotTriggerForRemoteJob(db, stored.job);
  } catch (err) {
    console.warn(
      `[runner_api] Failed to queue a shepherd bot trigger for job ${stored.job.id}`,
      err
    );
  }
}

function hasEnded(status: ReviewStatus): boolean {
  return status === 'complete' || status === 'error';
}

/**
 * The content of a review is stored only one time: with the first request in which the review ended.
 * After that, the server owns the review. The user can edit and delete its issues, so a later request
 * changes only the status and the error.
 */
function writeReview(
  { db }: RunnerApiContext,
  record: ReviewResultRecord,
  toServerTime: ToServerTime
): void {
  const project = getProjectByUuid(db, record.projectUuid);
  if (!project) {
    throw new RunnerApiError(404, `The project of review ${record.uuid} is not on the server.`);
  }
  const plan = record.planUuid === null ? null : getPlanByUuid(db, record.planUuid);
  const planUuid = plan?.project_id === project.id ? plan.uuid : null;
  if (planUuid === null && record.prUrl === null) {
    throw new RunnerApiError(404, `The plan of review ${record.uuid} is not on the server.`);
  }

  const { uuid, status, errorMessage, branch, baseBranch, reviewedSha, content } = record;
  const existing = getReviewByUuid(db, uuid);
  if (existing?.kind === 'manual') {
    throw new RunnerApiError(409, `Review ${uuid} is a manual review of the server.`);
  }
  const createdAt = existing?.created_at ?? toServerTime(record.createdAt);
  const hostUpdatedAt = toServerTime(record.updatedAt);
  const updatedAt = hostUpdatedAt < createdAt ? createdAt : hostUpdatedAt;

  if (existing && hasEnded(existing.status)) {
    if (hasEnded(status)) updateReview(db, existing.id, { status, errorMessage, updatedAt });
    return;
  }

  const values = {
    status,
    errorMessage,
    branch,
    baseBranch,
    reviewedSha,
    reviewGuide: content?.reviewGuide ?? null,
    updatedAt,
  };
  const review = existing
    ? updateReview(db, existing.id, values)!
    : createReview(db, {
        ...values,
        uuid,
        projectId: project.id,
        planUuid,
        prUrl: record.prUrl,
        prStatusId: record.prUrl === null ? null : getPrStatusByUrl(db, record.prUrl)?.status.id,
        createdAt,
      });
  if (content) {
    insertReviewIssues(db, { reviewId: review.id, issues: content.issues });
    replaceReviewFiles(db, review.id, content.files);
  }
}
