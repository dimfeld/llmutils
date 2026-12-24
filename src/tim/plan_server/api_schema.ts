// The requests and answers of the plan actions of the runner HTTP API
// (`POST /tim-runner/api/plan-manifest`, `plan-snapshots`, `plan-write`, `reserve-plan-ids`,
// `result-write`, `proof-state`, `review-list`, `review-issue-resolve`, `plan-pr-links`, `pr-state`,
// `pr-fix-items-write`, and `draft-preparation`). The server and the CLI on a remote host both use this module, so it
// must use relative imports only.

import * as z from 'zod/v4';

import { REVIEW_FILE_CHANGE_TYPES } from '../../common/review_guide_patch.js';
import { PROJECT_HOST_LOCATION_STATES } from '../db/project_host_location.js';
import {
  REVIEW_ANNOTATION_KINDS,
  REVIEW_CATEGORIES,
  REVIEW_ISSUE_SIDES,
  REVIEW_ISSUE_SOURCES,
  REVIEW_SEVERITIES,
  REVIEW_STATUSES,
} from '../db/review.js';
import { PR_FIX_OUTCOMES } from '../db/pr_fix_item.js';
import { REVIEW_FILE_KINDS } from '../db/review_file.js';
import { planTimestampSchema } from '../planSchema.js';
import { storedProofResultSchema } from '../proof/results_schema.js';
import { REVIEW_GUIDE_SELECTIONS, type ReviewGuideLookup } from '../review_guides/lookup.js';
import { RUNNER_API_PATH_PREFIX } from '../runner/protocol.js';
import { syncWriteErrorDataSchema } from '../sync/errors.js';
import {
  PlanSnapshotSchema,
  ProjectSettingSetSnapshotSchema,
  ProjectSettingSnapshotSchema,
  ProjectSnapshotSchema,
} from '../sync/snapshots.js';

/**
 * Increase this number for each change of a request, a response, or a snapshot. The server refuses
 * a client with a different version. The number is also in all version values, so an increase makes
 * each client get all its tracked plans again, with the new snapshot fields.
 */
export const PLAN_API_VERSION = 8;

/** The maximum number of plans in one `plan-snapshots` request. */
export const MAX_PLAN_SNAPSHOTS = 100;

/** The maximum number of IDs in one `reserve-plan-ids` request. */
export const MAX_RESERVED_PLAN_IDS = 1000;

/**
 * The path of an artifact file below the path of the API, before the artifact UUID. `PUT` uploads
 * the file, and `GET` downloads it. The body is the content of the file.
 */
export const ARTIFACT_ACTION_PREFIX = 'artifact/';
export const RUNNER_ARTIFACT_PATH_PREFIX = `${RUNNER_API_PATH_PREFIX}${ARTIFACT_ACTION_PREFIX}`;

/** The headers of an upload. */
export const ARTIFACT_UPLOAD_HEADERS = {
  projectUuid: 'X-Tim-Project-Uuid',
  planUuid: 'X-Tim-Plan-Uuid',
  /** With `encodeURIComponent()`, because an extension can have characters that a header cannot. */
  extension: 'X-Tim-Artifact-Extension',
  size: 'X-Tim-Artifact-Size',
  sha256: 'X-Tim-Artifact-Sha256',
} as const;

/** The project version of the last complete refresh. `null` asks for the full list. */
const knownVersionSchema = z.string().nullable();

const trackedProjectSchema = z.union(
  [
    z.strictObject({ projectUuid: z.string().min(1), knownVersion: knownVersionSchema }),
    z.strictObject({ repositoryId: z.string().min(1), knownVersion: knownVersionSchema }),
  ],
  { error: 'must have knownVersion, and either projectUuid or repositoryId' }
);

export const planManifestRequestSchema = z.strictObject({
  apiVersion: z.int(),
  trackedProjects: z.array(trackedProjectSchema),
});

export const manifestProjectSchema = z.object({
  project: ProjectSnapshotSchema,
  /** The location on the host of the token. The path can be empty when the state is not `ready`. */
  location: z.object({ path: z.string(), state: z.enum(PROJECT_HOST_LOCATION_STATES) }).nullable(),
});

const trackedProjectResultSchema = z.discriminatedUnion('status', [
  /** The server does not have this project. */
  z.object({ status: z.literal('missing') }),
  /** `version` is equal to the `knownVersion` of the request. */
  z.object({ status: z.literal('unchanged'), projectUuid: z.string(), version: z.string() }),
  /** Both lists are complete. A setting or plan that is not in them is not on the server. */
  z.object({
    status: z.literal('changed'),
    projectUuid: z.string(),
    version: z.string(),
    settings: z.array(ProjectSettingSetSnapshotSchema),
    plans: z.array(z.object({ uuid: z.string(), version: z.string() })),
  }),
]);

export const planManifestResponseSchema = z.object({
  ok: z.literal(true),
  /** All projects that are not `discovered`, and the tracked projects. */
  projects: z.array(manifestProjectSchema),
  /** One result for each tracked project of the request, in the same order. */
  trackedProjects: z.array(trackedProjectResultSchema),
});

export const planSnapshotsRequestSchema = z.strictObject({
  apiVersion: z.int(),
  projectUuid: z.string().min(1),
  planUuids: z.array(z.string().min(1)).min(1).max(MAX_PLAN_SNAPSHOTS),
});

export const versionedPlanSnapshotSchema = z.object({
  /** The version token of exactly this snapshot. Compare tokens only for equality. */
  version: z.string(),
  snapshot: PlanSnapshotSchema,
});

export const planSnapshotsResponseSchema = z.object({
  ok: z.literal(true),
  plans: z.array(versionedPlanSnapshotSchema),
  /** The requested plans that the project does not have now. */
  missingPlanUuids: z.array(z.string()),
});

export const planWriteRequestSchema = z.strictObject({
  apiVersion: z.int(),
  /** The server validates the envelope with `assertValidBatchEnvelope()`, for the correct error. */
  batch: z.unknown(),
  applyOptions: z
    .strictObject({
      skipUpdatedAt: z.boolean().optional(),
      sourceCreatedAt: planTimestampSchema.nullable().optional(),
      sourceUpdatedAt: planTimestampSchema.nullable().optional(),
    })
    .optional(),
});

/** The state after the write. All values are from the transaction of the write. */
export const planWriteResponseSchema = z.object({
  ok: z.literal(true),
  /** One result for each operation, in the order of the batch. */
  results: z.array(
    z.object({ operationUuid: z.string(), resolvedNumericPlanId: z.number().optional() })
  ),
  project: ProjectSnapshotSchema,
  /** Each plan that the write changed, and each plan that an operation names and that exists. */
  plans: z.array(versionedPlanSnapshotSchema),
  /** Each plan that the write deleted, and each named plan that does not exist. */
  deletedPlanUuids: z.array(z.string()),
  /** Each setting that an operation names. */
  settings: z.array(ProjectSettingSnapshotSchema),
});

/** A write that the operation engine refused (status 409 or 422). The server saved nothing. */
export const planWriteErrorSchema = z.object({
  ok: z.literal(false),
  error: z.string(),
  writeError: syncWriteErrorDataSchema,
});

export const reservePlanIdsRequestSchema = z.strictObject({
  apiVersion: z.int(),
  projectUuid: z.string().min(1),
  count: z.int().min(1).max(MAX_RESERVED_PLAN_IDS),
});

/** The first and the last ID of the reserved range. */
export const reservePlanIdsResponseSchema = z.object({
  ok: z.literal(true),
  startId: z.number(),
  endId: z.number(),
});

/** The complete state of a job. It has no `pid` and no integer ID of the host. */
export const jobResultRecordSchema = z.strictObject({
  kind: z.literal('job'),
  uuid: z.uuid(),
  projectUuid: z.string().nullable(),
  jobType: z.string().min(1),
  /** The number of the plan in its project. It is the same on each machine. */
  planId: z.int().nullable(),
  planUuid: z.string().nullable(),
  planTitle: z.string().nullable(),
  prUrl: z.string().nullable(),
  prNumber: z.int().nullable(),
  workspacePath: z.string().nullable(),
  gitRemote: z.string().nullable(),
  buildSha: z.string().nullable(),
  buildTime: z.string().nullable(),
  binaryPath: z.string().nullable(),
  /** Absent for a job that no launch started. */
  launchRequestId: z.string().min(1).max(200).optional(),
  status: z.enum(['running', 'completed', 'failed']),
  startedAt: planTimestampSchema,
  finishedAt: planTimestampSchema.nullable(),
});

const reviewResultIssueSchema = z.strictObject({
  severity: z.enum(REVIEW_SEVERITIES),
  category: z.enum(REVIEW_CATEGORIES),
  content: z.string(),
  file: z.string().nullable(),
  line: z.string().nullable(),
  startLine: z.string().nullable(),
  suggestion: z.string().nullable(),
  source: z.enum(REVIEW_ISSUE_SOURCES).nullable(),
  side: z.enum(REVIEW_ISSUE_SIDES).nullable(),
  annotationKind: z.enum(REVIEW_ANNOTATION_KINDS).nullable(),
  resolved: z.boolean(),
});

const reviewResultFileSchema = z.strictObject({
  path: z.string(),
  oldPath: z.string().nullable(),
  kind: z.enum(REVIEW_FILE_KINDS),
  changeType: z.enum(REVIEW_FILE_CHANGE_TYPES).nullable(),
  patch: z.string().nullable(),
  /** The contents are null when the host has none, or when the request would be too large. */
  oldContent: z.string().nullable(),
  newContent: z.string().nullable(),
});

/** The state of a generated review guide. It has no integer IDs of the host. */
export const reviewResultRecordSchema = z.strictObject({
  kind: z.literal('review'),
  uuid: z.uuid(),
  projectUuid: z.string(),
  planUuid: z.string().nullable(),
  prUrl: z.string().nullable(),
  branch: z.string().nullable(),
  baseBranch: z.string().nullable(),
  reviewedSha: z.string().nullable(),
  status: z.enum(REVIEW_STATUSES),
  errorMessage: z.string().nullable(),
  createdAt: planTimestampSchema,
  updatedAt: planTimestampSchema,
  /**
   * Null until the review has its results. The guide text is null when only the guide failed: the
   * review is then complete with its issues.
   */
  content: z
    .strictObject({
      reviewGuide: z.string().nullable(),
      issues: z.array(reviewResultIssueSchema),
      files: z.array(reviewResultFileSchema),
    })
    .nullable(),
});

/** The complete state of a proof run, with commit identity and the host's clock time. */
export const proofRunResultRecordSchema = z.strictObject({
  kind: z.literal('proof-run'),
  runId: z.uuid(),
  planUuid: z.string().min(1),
  projectUuid: z.string().min(1),
  overall: z.enum(['failed', 'not_verified', 'passed_with_gaps', 'passed']),
  result: storedProofResultSchema,
  checkedCommit: z.string().nullable(),
  baseCommit: z.string().nullable(),
  patchFiles: z.record(z.string(), z.string()).nullable(),
  createdAt: planTimestampSchema,
});

/** The result records that a host can send. All their times are from the clock of the host. */
export const resultRecordSchema = z.discriminatedUnion('kind', [
  jobResultRecordSchema,
  reviewResultRecordSchema,
  proofRunResultRecordSchema,
]);

export const resultWriteRequestSchema = z.strictObject({
  apiVersion: z.int(),
  /** The clock of the host at this attempt. The server uses it to correct the times. */
  sentAt: planTimestampSchema,
  record: resultRecordSchema,
});

export const resultWriteResponseSchema = z.object({ ok: z.literal(true) });

export const proofStateRequestSchema = z.strictObject({
  apiVersion: z.int(),
  planUuid: z.string().min(1),
});

const proofRunServerStateSchema = proofRunResultRecordSchema
  .omit({ kind: true, planUuid: true, projectUuid: true })
  .extend({ runError: z.string().nullable() });
const proofStateRunSchema = proofRunServerStateSchema;
const proofStateRunTimeSchema = proofRunServerStateSchema.pick({ runId: true, createdAt: true });

const proofStateManualCheckSchema = z.strictObject({
  planUuid: z.string(),
  scenarioId: z.string(),
  checkTitle: z.string(),
  kind: z.enum(['checked', 'accepted']),
  note: z.string(),
  runId: z.string(),
  scenarioCheckedByRunId: z.string().nullable(),
  headCommit: z.string().nullable(),
  baseCommit: z.string().nullable(),
  patchFiles: z.record(z.string(), z.string()).nullable(),
  createdAt: planTimestampSchema,
});

export const proofStateResponseSchema = z.strictObject({
  ok: z.literal(true),
  run: proofStateRunSchema.nullable(),
  runTimes: z.array(proofStateRunTimeSchema),
  manualChecks: z.array(proofStateManualCheckSchema),
});

/** The server finds the target in its own database, because a host can have no data of the PR. */
const reviewTargetSchema = z.union(
  [
    z.strictObject({
      /** The canonical URL. */
      prUrl: z.string().min(1),
      /** The server ignores a project that it does not have. */
      projectUuid: z.string().min(1).optional(),
    }),
    z.strictObject({ projectUuid: z.string().min(1), planId: z.int().positive() }),
    z.strictObject({ projectUuid: z.string().min(1), branch: z.string().min(1) }),
  ],
  { error: 'must have prUrl, or projectUuid with either planId or branch' }
);

export const reviewListRequestSchema = z.strictObject({
  apiVersion: z.int(),
  target: reviewTargetSchema,
  selection: z.enum(REVIEW_GUIDE_SELECTIONS),
});

/** The names of the issue fields are those of the database, so that the commands need one format. */
const reviewGuideLookupSchema: z.ZodType<ReviewGuideLookup> = z.object({
  label: z.string(),
  title: z.string(),
  linkedSummary: z.string(),
  review: z
    .object({
      id: z.int(),
      reviewGuide: z.string().nullable(),
      issueCount: z.int(),
      unresolvedCount: z.int(),
    })
    .nullable(),
  issues: z.array(
    z.object({
      id: z.int(),
      severity: z.enum(REVIEW_SEVERITIES),
      category: z.enum(REVIEW_CATEGORIES),
      content: z.string(),
      file: z.string().nullable(),
      line: z.string().nullable(),
      start_line: z.string().nullable(),
      suggestion: z.string().nullable(),
      source: z.enum(REVIEW_ISSUE_SOURCES).nullable(),
      resolved: z.literal([0, 1]),
    })
  ),
  changedPaths: z.array(z.string()),
});

/** `review` in the result is null when the target has no review. This is not an error. */
export const reviewListResponseSchema = z.object({
  ok: z.literal(true),
  result: reviewGuideLookupSchema,
});

export const reviewIssueResolveRequestSchema = z.strictObject({
  apiVersion: z.int(),
  /** The integer ID on the server. The web interface shows the same ID. */
  issueId: z.int().positive(),
  resolved: z.boolean(),
  /** When present, the issue must be in the latest guide of this target. */
  target: reviewTargetSchema.optional(),
});

/** The new state of the issue. */
export const reviewIssueResolveResponseSchema = z.object({
  ok: z.literal(true),
  issue: z.object({ id: z.int(), resolved: z.literal([0, 1]) }),
});

const planPrLinkSchema = z.strictObject({
  prUrl: z.string().min(1),
  source: z.enum(['explicit', 'auto']),
});

const prFixItemDataSchema = z.strictObject({
  sourceKey: z.string().min(1),
  itemNumber: z.int().positive(),
  outcome: z.enum(PR_FIX_OUTCOMES),
  sourceUpdatedAt: planTimestampSchema.nullable(),
  fixBranch: z.string(),
  author: z.string().nullable(),
  path: z.string().nullable(),
  line: z.int().nullable(),
  title: z.string(),
  originalText: z.string().nullable(),
  action: z.string().nullable(),
  behaviorChange: z.boolean(),
  options: z.array(z.string()),
  recommendation: z.string().nullable(),
  context: z.string().nullable(),
  duplicateOf: z.string().nullable(),
});

export const planPrLinksRequestSchema = z.strictObject({
  apiVersion: z.int(),
  planUuid: z.string().min(1),
  link: z.array(planPrLinkSchema),
  unlink: z.array(z.string().min(1)),
});

export const planPrLinksResponseSchema = z.strictObject({ ok: z.literal(true) });

export const prStateRequestSchema = z.strictObject({
  apiVersion: z.int(),
  prUrls: z.array(z.string().min(1)),
  planUuids: z.array(z.string().min(1)),
});

export const prStateResponseSchema = z.strictObject({
  ok: z.literal(true),
  prs: z.array(
    z.strictObject({
      prUrl: z.string(),
      links: z.array(
        z.strictObject({ planUuid: z.string(), source: z.enum(['explicit', 'auto']) })
      ),
      fixItems: z.array(
        prFixItemDataSchema.extend({
          createdAt: planTimestampSchema,
          updatedAt: planTimestampSchema,
        })
      ),
    })
  ),
});

export const prFixItemsWriteRequestSchema = z.strictObject({
  apiVersion: z.int(),
  prUrl: z.string().min(1),
  items: z.array(prFixItemDataSchema),
  updateItems: z.boolean(),
  jobUuid: z.uuid().optional(),
});

export const prFixItemsWriteResponseSchema = z.strictObject({ ok: z.literal(true) });

export const draftPreparationRequestSchema = z.strictObject({
  apiVersion: z.int(),
  projectUuid: z.string().min(1),
  prUrls: z.array(z.string().min(1)).min(1),
  planUuid: z.string().min(1).nullable(),
  /** True for `tim pr prepare`, which does not depend on the project setting. */
  manual: z.boolean(),
});

export const draftPreparationResponseSchema = z.strictObject({
  ok: z.literal(true),
  /** The number of new preparations. A preparation that exists is not counted. */
  count: z.int().nonnegative(),
  /** True when the project has a location on the server. Older clients print it. */
  hasServerLocation: z.boolean(),
  /** Where the preparation runs. Only for a host whose version can read it. */
  execution: z
    .strictObject({
      hostName: z.string(),
      /** False when the preparation must wait. */
      ready: z.boolean(),
      reason: z.string().optional(),
    })
    .optional(),
});

/**
 * The result of `tim pr draft-review` on a runner host. The review and its issues go before it as
 * a `review` result record. The server posts both to GitHub.
 */
export const draftReviewResultRequestSchema = z.strictObject({
  apiVersion: z.int(),
  launchRequestId: z.string().min(1).max(200),
  prUrl: z.string().min(1),
  /** Null when the run made no review. */
  reviewUuid: z.string().min(1).nullable(),
  reviewedSha: z.string().min(1).nullable(),
  baseSha: z.string().min(1).nullable(),
  /** The text of the guide comment, or null. */
  guide: z.string().max(200_000).nullable(),
  errors: z.strictObject({ guide: z.string().nullable(), review: z.string().nullable() }),
});
export const draftReviewResultResponseSchema = z.object({ ok: z.literal(true) });

export type PlanManifestRequest = z.infer<typeof planManifestRequestSchema>;
export type PlanManifestResponse = z.infer<typeof planManifestResponseSchema>;
export type ManifestProject = z.infer<typeof manifestProjectSchema>;
export type TrackedProject = z.infer<typeof trackedProjectSchema>;
export type TrackedProjectResult = z.infer<typeof trackedProjectResultSchema>;
export type ProjectSettingSetSnapshot = z.infer<typeof ProjectSettingSetSnapshotSchema>;
export type PlanSnapshotsRequest = z.infer<typeof planSnapshotsRequestSchema>;
export type PlanSnapshotsResponse = z.infer<typeof planSnapshotsResponseSchema>;
export type VersionedPlanSnapshot = z.infer<typeof versionedPlanSnapshotSchema>;
export type PlanWriteRequest = z.infer<typeof planWriteRequestSchema>;
export type PlanWriteResponse = z.infer<typeof planWriteResponseSchema>;
export type PlanWriteError = z.infer<typeof planWriteErrorSchema>;
export type ReservePlanIdsRequest = z.infer<typeof reservePlanIdsRequestSchema>;
export type ReservePlanIdsResponse = z.infer<typeof reservePlanIdsResponseSchema>;
export type JobResultRecord = z.infer<typeof jobResultRecordSchema>;
export type ReviewResultRecord = z.infer<typeof reviewResultRecordSchema>;
export type ProofRunResultRecord = z.infer<typeof proofRunResultRecordSchema>;
export type ResultRecord = z.infer<typeof resultRecordSchema>;
export type ResultWriteRequest = z.infer<typeof resultWriteRequestSchema>;
export type ResultWriteResponse = z.infer<typeof resultWriteResponseSchema>;
export type ProofStateRequest = z.infer<typeof proofStateRequestSchema>;
export type ProofStateResponse = z.infer<typeof proofStateResponseSchema>;
export type ReviewTarget = z.infer<typeof reviewTargetSchema>;
export type ReviewListRequest = z.infer<typeof reviewListRequestSchema>;
export type ReviewListResponse = z.infer<typeof reviewListResponseSchema>;
export type ReviewIssueResolveRequest = z.infer<typeof reviewIssueResolveRequestSchema>;
export type ReviewIssueResolveResponse = z.infer<typeof reviewIssueResolveResponseSchema>;
export type PlanPrLinksRequest = z.infer<typeof planPrLinksRequestSchema>;
export type PlanPrLinksResponse = z.infer<typeof planPrLinksResponseSchema>;
export type PrStateRequest = z.infer<typeof prStateRequestSchema>;
export type PrStateResponse = z.infer<typeof prStateResponseSchema>;
export type PrFixItemsWriteRequest = z.infer<typeof prFixItemsWriteRequestSchema>;
export type PrFixItemsWriteResponse = z.infer<typeof prFixItemsWriteResponseSchema>;
export type DraftPreparationRequest = z.infer<typeof draftPreparationRequestSchema>;
export type DraftPreparationResponse = z.infer<typeof draftPreparationResponseSchema>;
export type DraftReviewResultRequest = z.infer<typeof draftReviewResultRequestSchema>;
export type DraftReviewResultResponse = z.infer<typeof draftReviewResultResponseSchema>;
export type DraftReviewResult = Omit<DraftReviewResultRequest, 'apiVersion'>;
