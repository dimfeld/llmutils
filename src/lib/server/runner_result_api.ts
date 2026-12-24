// The actions for results of the runner HTTP API. See `docs/runner.md`.
//
// - `result-write`: a remote host sends its result records with it. Only one process of the host
//   writes such a record, for example a job or a review guide.
// - `review-list` and `review-issue-resolve`: the review guide commands of a remote host use the
//   review guides of the server.
// - `draft-preparation`: a remote host asks the server to prepare its draft PRs.
//
// Use only the `db` of the context here, and never `getDatabase()`.

import {
  addDraftPreparation,
  DraftPreparationGitHubError,
  DraftPreparationRefusedError,
} from '$tim/draft_preparation/request.js';
import { storeRemoteJob } from '$tim/db/job.js';
import { getPlanByUuid } from '$tim/db/plan.js';
import { getPrStatusByUrl } from '$tim/db/pr_status.js';
import { listProofManualChecks } from '$tim/db/proof_manual_check.js';
import { getProjectByUuid } from '$tim/db/project.js';
import { getLatestProofRun, storeRemoteProofRun } from '$tim/db/proof_run.js';
import {
  createReview,
  getReviewByUuid,
  insertReviewIssues,
  updateReview,
  type ReviewStatus,
} from '$tim/db/review.js';
import { replaceReviewFiles } from '$tim/db/review_file.js';
import { getPrimaryWorkspacePath } from '$tim/db/workspace.js';
import type {
  DraftPreparationRequest,
  DraftPreparationResponse,
  JobResultRecord,
  ProofRunResultRecord,
  ProofStateRequest,
  ProofStateResponse,
  ResultWriteRequest,
  ResultWriteResponse,
  ReviewIssueResolveRequest,
  ReviewIssueResolveResponse,
  ReviewListRequest,
  ReviewListResponse,
  ReviewResultRecord,
  ReviewTarget,
} from '$tim/plan_server/api_schema.js';
import {
  lookupReviewGuide,
  resolveReviewIssue,
  ReviewGuideError,
  type ReviewGuideTarget,
} from '$tim/review_guides/lookup.js';
import { DRAFT_REVIEW_CAPABILITY } from '$tim/runner/protocol.js';
import { enqueueShepherdBotTriggerForRemoteJob } from '$tim/shepherd_bot/triggers.js';

import { selectDraftStepHost } from './draft_step_host.js';

import type { RunnerApiContext } from './runner_api.js';
import { RunnerApiError } from './runner_api_error.js';

interface ProofRunTimeRow {
  run_id: string;
  created_at: string;
}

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
        case 'proof-run':
          return writeProofRun(context, record, toServerTime);
      }
    })
    .immediate();
  return { ok: true };
}

/** Reads the newest proof state in one database snapshot. */
export function getProofState(
  { db }: RunnerApiContext,
  { planUuid }: ProofStateRequest
): ProofStateResponse {
  return db.transaction((): ProofStateResponse => {
    const plan = getPlanByUuid(db, planUuid);
    if (!plan) return { ok: true, run: null, runTimes: [], manualChecks: [] };

    const run = getLatestProofRun(db, planUuid);
    const runTimes = db
      .prepare(
        'SELECT run_id, created_at FROM proof_run WHERE plan_uuid = ? ORDER BY created_at, id'
      )
      .all(planUuid) as ProofRunTimeRow[];
    const manualChecks = listProofManualChecks(db, planUuid).map(
      ({ id: _id, projectId: _projectId, ...check }) => check
    );

    return {
      ok: true,
      run: run && {
        runId: run.runId,
        overall: run.overall,
        result: run.result,
        runError: run.runError,
        checkedCommit: run.checkedCommit,
        baseCommit: run.baseCommit,
        patchFiles: run.patchFiles,
        createdAt: run.createdAt,
      },
      runTimes: runTimes.map(({ run_id, created_at }) => ({
        runId: run_id,
        createdAt: created_at,
      })),
      manualChecks,
    };
  })();
}

/**
 * Adds the draft preparation of a remote host. The time of the request is the end time, so the
 * clock of the host has no effect. A repeated request adds no row.
 */
export async function requestRemoteDraftPreparation(
  { db, onPrsUpdated, hub, host }: RunnerApiContext,
  { projectUuid, prUrls, planUuid, manual }: DraftPreparationRequest
): Promise<DraftPreparationResponse> {
  const endedAt = new Date().toISOString();
  const project = getProjectByUuid(db, projectUuid);
  if (!project) throw new RunnerApiError(404, `Project ${projectUuid} is not on the server.`);
  if (planUuid !== null && getPlanByUuid(db, planUuid)?.project_id !== project.id) {
    throw new RunnerApiError(404, `Plan ${planUuid} is not on the server.`);
  }

  let count: number;
  try {
    count = await addDraftPreparation(db, {
      projectId: project.id,
      prUrls,
      planUuid,
      endedAt,
      manual,
      // A manual request has no agent run, so it uses the policy host.
      hostId: manual ? null : host.host_id,
    });
  } catch (err) {
    if (err instanceof DraftPreparationRefusedError) throw new RunnerApiError(400, err.message);
    if (err instanceof DraftPreparationGitHubError) {
      throw new RunnerApiError(503, `Could not get a pull request from GitHub: ${err.message}`);
    }
    throw err;
  }
  if (count > 0) onPrsUpdated?.(prUrls);
  let execution: DraftPreparationResponse['execution'];
  // An older runner refuses an answer with this field.
  if (hub.hasCapability(host.host_id, DRAFT_REVIEW_CAPABILITY)) {
    const step = selectDraftStepHost(db, hub, project.id, manual ? null : host.host_id);
    execution = {
      hostName: step.hostName,
      ready: step.ready,
      ...(step.ready ? {} : { reason: step.reason }),
    };
  }
  return {
    ok: true,
    count,
    hasServerLocation: getPrimaryWorkspacePath(db, project.id) !== null,
    ...(execution ? { execution } : {}),
  };
}

function writeProofRun(
  { db }: RunnerApiContext,
  record: ProofRunResultRecord,
  toServerTime: ToServerTime
): void {
  const project = getProjectByUuid(db, record.projectUuid);
  if (!project) {
    throw new RunnerApiError(404, `The project of proof run ${record.runId} is not on the server.`);
  }
  const stored = storeRemoteProofRun(db, {
    runId: record.runId,
    planUuid: record.planUuid,
    projectId: project.id,
    overall: record.overall,
    result: record.result,
    checkedCommit: record.checkedCommit,
    baseCommit: record.baseCommit,
    patchFiles: record.patchFiles,
    createdAt: toServerTime(record.createdAt),
  });
  if (!stored) {
    throw new RunnerApiError(409, `Proof run ${record.runId} belongs to a different plan.`);
  }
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

const REVIEW_GUIDE_ERROR_STATUS: Record<ReviewGuideError['kind'], number> = {
  not_found: 404,
  invalid: 400,
  conflict: 409,
};

/** Changes an error of the review guide lookup to a refusal with the same message. */
function withReviewGuideRefusals<T>(run: () => T): T {
  try {
    return run();
  } catch (err) {
    if (!(err instanceof ReviewGuideError)) throw err;
    throw new RunnerApiError(REVIEW_GUIDE_ERROR_STATUS[err.kind], err.message);
  }
}

function toLocalTarget({ db }: RunnerApiContext, target: ReviewTarget): ReviewGuideTarget {
  const { projectUuid } = target;
  const project = projectUuid === undefined ? null : getProjectByUuid(db, projectUuid);
  if ('prUrl' in target) return { prUrl: target.prUrl, projectId: project?.id };
  if (!project) throw new RunnerApiError(404, `Project ${projectUuid} is not on the server.`);
  return 'planId' in target
    ? { projectId: project.id, planId: target.planId }
    : { projectId: project.id, branch: target.branch };
}

export function getReviewGuide(
  context: RunnerApiContext,
  { target, selection }: ReviewListRequest
): ReviewListResponse {
  return withReviewGuideRefusals(() => ({
    ok: true,
    result: lookupReviewGuide(context.db, toLocalTarget(context, target), selection),
  }));
}

/** A repeated request changes nothing. */
export function setReviewIssueResolved(
  context: RunnerApiContext,
  { issueId, resolved, target }: ReviewIssueResolveRequest
): ReviewIssueResolveResponse {
  return withReviewGuideRefusals(() => ({
    ok: true,
    issue: resolveReviewIssue(context.db, {
      issueId,
      resolved,
      target: target && toLocalTarget(context, target),
    }),
  }));
}
