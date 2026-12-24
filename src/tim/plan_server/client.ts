// The client of the plan actions of the runner HTTP API. A remote host uses it to get plan data
// from the tim server, and to write plan data.

import { setTimeout as sleep } from 'node:timers/promises';

import type * as z from 'zod/v4';

import { ArtifactVerificationError } from '../artifacts/errors.js';
import { writeVerifiedArtifactFile } from '../artifacts/storage.js';
import type { PlanArtifact } from '../artifacts/types.js';
import type { ReviewGuideLookup, ReviewIssueState } from '../review_guides/lookup.js';
import type { CompleteRunnerConfig } from '../runner/config.js';
import {
  postRunnerApi,
  REQUEST_TIMEOUT_MS,
  runnerApiBaseUrl,
  runnerServerHttpUrl,
  unexpectedAnswerMessage,
  type FetchFunction,
  type RunnerApiAnswer,
} from '../runner/server_api.js';
import { runnerApiErrorSchema } from '../runner/server_api_schema.js';
import { fromSyncWriteErrorData } from '../sync/errors.js';
import {
  ARTIFACT_ACTION_PREFIX,
  ARTIFACT_UPLOAD_HEADERS,
  PLAN_API_VERSION,
  planManifestResponseSchema,
  planPrLinksResponseSchema,
  planSnapshotsResponseSchema,
  planWriteErrorSchema,
  planWriteResponseSchema,
  proofStateResponseSchema,
  prFixItemsWriteResponseSchema,
  prStateResponseSchema,
  draftPreparationResponseSchema,
  draftReviewResultResponseSchema,
  type DraftReviewResult,
  type DraftPreparationRequest,
  type DraftPreparationResponse,
  reservePlanIdsResponseSchema,
  resultWriteResponseSchema,
  reviewIssueResolveResponseSchema,
  reviewListResponseSchema,
  type PlanManifestRequest,
  type PlanManifestResponse,
  type PlanSnapshotsRequest,
  type PlanSnapshotsResponse,
  type PlanWriteRequest,
  type PlanWriteResponse,
  type PlanPrLinksRequest,
  type PrFixItemsWriteRequest,
  type PrStateRequest,
  type PrStateResponse,
  type ProofStateRequest,
  type ProofStateResponse,
  type ReservePlanIdsRequest,
  type ReservePlanIdsResponse,
  type ResultRecord,
  type ReviewIssueResolveRequest,
  type ReviewListRequest,
} from './api_schema.js';
import {
  SCHEDULED_TASK_ACTIONS,
  type ScheduledTaskAction,
  type ScheduledTaskRequest,
  type ScheduledTaskResponse,
} from './scheduled_task_schema.js';

const UNAVAILABLE_STATUSES = [502, 503, 504];

/**
 * The time limit of an action that starts a process, also on a runner host. The server permits 120
 * seconds without traffic for a request of this API.
 */
const START_TIMEOUT_MS = 110_000;

/** The error codes of `fetch` when it could not connect, so it did not send the request. */
const NOT_SENT_ERROR_CODES = ['ECONNREFUSED', 'ConnectionRefused', 'ENOTFOUND'];

/** The server gave no answer, or it cannot work now. A later attempt can succeed. */
export class PlanServerUnavailableError extends Error {
  /** False only when the server certainly did not do the request. */
  readonly mayHaveBeenSaved: boolean;

  constructor(message: string, options: ErrorOptions & { mayHaveBeenSaved: boolean }) {
    super(message, options);
    this.name = 'PlanServerUnavailableError';
    this.mayHaveBeenSaved = options.mayHaveBeenSaved;
  }
}

/** The server refused the request. The message is from the server. */
export class PlanServerRefusedError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'PlanServerRefusedError';
  }
}

export interface PlanServerRequestOptions {
  /** The time limit of each attempt. The default is 30 seconds. */
  timeoutMs?: number;
  /** The wait before each new attempt when the server is not available. The default is no retry. */
  retryDelaysMs?: number[];
  /** Stops the request and the waits. The error is then not a `PlanServerUnavailableError`. */
  signal?: AbortSignal;
}

/** How a write tries again when the server is not available. */
export interface PlanServerWriteRetry {
  /** The time limit of all attempts and waits together. No attempt starts after it. */
  totalMs: number;
  /** The time limit of one attempt. An attempt also stops at the total limit. */
  timeoutMs: number;
  /** The wait before each new attempt. The last value repeats until the total limit. */
  retryDelaysMs: number[];
  /**
   * For large requests: an attempt that is in progress can continue after the total limit. Only
   * `timeoutMs` limits it.
   */
  attemptCanExceedTotal?: boolean;
}

/** An attempt has more time than the 5 seconds that a busy server waits for its database. */
const DEFAULT_WRITE_RETRY: PlanServerWriteRetry = {
  totalMs: 30_000,
  timeoutMs: 10_000,
  retryDelaysMs: [500, 1000, 2000, 4000, 5000],
};

/**
 * The total retry time of a plan write. A command cannot continue without it, and the server can be
 * away for some minutes, for example while a laptop sleeps.
 */
const PLAN_WRITE_TOTAL_MS = 5 * 60_000;

/** The time source of the retries. A test can replace it with a simulated clock. */
export interface PlanServerClock {
  now: () => number;
  /** Rejects when the signal aborts. */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const SYSTEM_CLOCK: PlanServerClock = {
  now: () => Date.now(),
  sleep: (ms, signal) => sleep(ms, undefined, { signal }),
};

export interface ResultWriteOptions {
  /** Stops the request and the waits. The error is then not a `PlanServerUnavailableError`. */
  signal?: AbortSignal;
  /** Replaces values of the write retry. An empty `retryDelaysMs` makes only one attempt. */
  retry?: Partial<PlanServerWriteRetry>;
}

/** How the transfer of an artifact file tries again when the server is not available. */
export interface PlanServerTransferRetry {
  /** No new attempt starts after this time. An attempt that is in progress can continue. */
  totalMs: number;
  /** The time limit of one attempt, with the complete file. */
  timeoutMs: number;
  /** The wait before each new attempt. The last value repeats until the total limit. */
  retryDelaysMs: number[];
}

const DEFAULT_TRANSFER_RETRY: PlanServerTransferRetry = {
  totalMs: 30_000,
  timeoutMs: 10 * 60_000,
  retryDelaysMs: DEFAULT_WRITE_RETRY.retryDelaysMs,
};

export interface PlanServerClientOptions {
  /** Replaces values of the default write retry, for example in tests. */
  writeRetry?: Partial<PlanServerWriteRetry>;
  /** Replaces values of the default retry of artifact files, for example in tests. */
  transferRetry?: Partial<PlanServerTransferRetry>;
  clock?: PlanServerClock;
}

interface Answer<T> {
  data: T;
  /** The number of requests that were necessary. */
  attempts: number;
}

export interface PlanWriteAnswer {
  response: PlanWriteResponse;
  /** With more than one attempt, the response can be the recorded result of an earlier attempt. */
  attempts: number;
}

export interface ArtifactFileUpload extends Pick<
  PlanArtifact,
  'uuid' | 'projectUuid' | 'planUuid' | 'size' | 'sha256' | 'storagePath'
> {
  /** The extension of the filename of the artifact. The server uses it for its own path. */
  extension: string;
}

export type ArtifactFileDownload = Pick<PlanArtifact, 'uuid' | 'size' | 'sha256' | 'storagePath'>;

export interface PlanServerClient {
  /** The HTTP URL of the server, for messages. */
  readonly serverUrl: string;
  getManifest: (
    request: Omit<PlanManifestRequest, 'apiVersion'>,
    options?: PlanServerRequestOptions
  ) => Promise<PlanManifestResponse>;
  getSnapshots: (
    request: Omit<PlanSnapshotsRequest, 'apiVersion'>,
    options?: PlanServerRequestOptions
  ) => Promise<PlanSnapshotsResponse>;
  /** Gets the newest proof run and manual checks of a plan. */
  getProofState: (
    request: Omit<ProofStateRequest, 'apiVersion'>,
    options?: PlanServerRequestOptions
  ) => Promise<ProofStateResponse>;
  /** Gets links and fix items for PRs and their open stacks. */
  getPrState: (request: Omit<PrStateRequest, 'apiVersion'>) => Promise<PrStateResponse>;
  /** Adds and removes links owned by the server. */
  writePlanPrLinks: (request: Omit<PlanPrLinksRequest, 'apiVersion'>) => Promise<void>;
  /** Sends the checked decisions for one PR. */
  writePrFixItems: (request: Omit<PrFixItemsWriteRequest, 'apiVersion'>) => Promise<void>;
  /** Asks the server to prepare draft PRs. A repeated request adds nothing. */
  requestDraftPreparation: (
    request: Omit<DraftPreparationRequest, 'apiVersion'>
  ) => Promise<DraftPreparationResponse>;
  /**
   * Sends the result of a draft review, so that the server posts it. A repeated request posts
   * nothing again.
   */
  sendDraftReviewResult: (result: DraftReviewResult, options?: ResultWriteOptions) => Promise<void>;
  /**
   * Sends one batch of operations, and tries again when the server is not available. Each attempt
   * sends the same operation UUIDs, so the server applies the batch only one time.
   *
   * Throws the error class of the operation engine when the engine refuses the batch.
   */
  writePlans: (request: Omit<PlanWriteRequest, 'apiVersion'>) => Promise<PlanWriteAnswer>;
  /**
   * Reserves plan IDs of a project, and tries again when the server is not available. After a lost
   * answer, the new attempt reserves a second range. This only makes a gap in the IDs.
   */
  reservePlanIds: (
    request: Omit<ReservePlanIdsRequest, 'apiVersion'>
  ) => Promise<ReservePlanIdsResponse>;
  /**
   * Sends the newest state of a result record, and tries again when the server is not available. The
   * server finds the record by its UUID, so a repeated request is harmless.
   */
  writeResult: (record: ResultRecord, options?: ResultWriteOptions) => Promise<void>;
  /** Finds a review of the server. The IDs in the answer are those of the server. */
  getReviewGuide: (
    request: Omit<ReviewListRequest, 'apiVersion'>,
    options?: PlanServerRequestOptions
  ) => Promise<ReviewGuideLookup>;
  /**
   * Resolves an issue of the server, and tries again when the server is not available. The request
   * has the definite new state, so a repeated request is harmless.
   */
  resolveReviewIssue: (
    request: Omit<ReviewIssueResolveRequest, 'apiVersion'>
  ) => Promise<ReviewIssueState>;
  /**
   * Sends the file of an artifact to the server, and tries again when the server is not available.
   * Do this before the attach operation. A repeated upload replaces the file with the same content.
   */
  uploadArtifact: (upload: ArtifactFileUpload) => Promise<void>;
  /**
   * Gets the file of an artifact and puts it at `storagePath`. Returns false when the server does
   * not have the file. Throws `ArtifactVerificationError` when the content is not correct.
   */
  downloadArtifact: (artifact: ArtifactFileDownload) => Promise<boolean>;
  /**
   * Sends one scheduled task action. An action that changes data gets only one attempt, because a
   * second attempt can make a second scheduled task, run, chat, or issue.
   */
  requestScheduledTask: <A extends ScheduledTaskAction>(
    action: A,
    request: ScheduledTaskRequest<A>
  ) => Promise<ScheduledTaskResponse<A>>;
}

/** `fetch` errors are the cause of the error that `postRunnerApi()` throws. */
function wasNotSent(err: unknown): boolean {
  for (let cause = err; cause instanceof Error; cause = cause.cause) {
    if (NOT_SENT_ERROR_CODES.includes((cause as { code?: unknown }).code as string)) return true;
  }
  return false;
}

/** The message of a refusal, or undefined when the answer is not from the runner API. */
function parseRefusal(text: string): string | undefined {
  try {
    return runnerApiErrorSchema.safeParse(JSON.parse(text)).data?.error;
  } catch {
    return undefined;
  }
}

/** Adds the result of a failed write to the message of its last error. */
function addWriteResult(
  err: unknown,
  mayHaveBeenSaved: boolean,
  results: { saved: string; notSaved: string }
): unknown {
  const isUnavailable = err instanceof PlanServerUnavailableError;
  if (!isUnavailable && !(err instanceof PlanServerRefusedError)) return err;
  // The server refused the last attempt, and no earlier attempt can have saved the change.
  if (!isUnavailable && !mayHaveBeenSaved) return err;

  const result = mayHaveBeenSaved ? results.saved : results.notSaved;
  const message = `${err.message.replace(/\.$/, '')}. ${result}`;
  return isUnavailable
    ? new PlanServerUnavailableError(message, { cause: err, mayHaveBeenSaved })
    : new PlanServerRefusedError(err.status, message);
}

function describeWriteFailure(err: unknown, mayHaveBeenSaved: boolean): unknown {
  return addWriteResult(err, mayHaveBeenSaved, {
    saved:
      'The server can have saved the change. The local copy did not change. Check the plan on the server before you try again.',
    notSaved: 'The change was not saved, and the local copy did not change.',
  });
}

function describePrWriteFailure(err: unknown, mayHaveBeenSaved: boolean): unknown {
  return addWriteResult(err, mayHaveBeenSaved, {
    saved: 'The server may have saved the PR data. Check it before you try again.',
    notSaved: 'The PR data was not saved.',
  });
}

function describeScheduledTaskFailure(err: unknown, mayHaveBeenSaved: boolean): unknown {
  return addWriteResult(err, mayHaveBeenSaved, {
    saved:
      'The server possibly did the change. Check with `tim scheduled-task list`, `tim scheduled-task show`, or `tim scheduled-task proposals` before you try again.',
    notSaved: 'Nothing changed.',
  });
}

/** A failed reservation never changes a plan, also when the server reserved the IDs. */
function describeReservationFailure(err: unknown, mayHaveBeenSaved: boolean): unknown {
  if (!(err instanceof PlanServerUnavailableError)) return err;
  return new PlanServerUnavailableError(
    `${err.message.replace(/\.$/, '')}. tim got no ID for the new plan, so it did not create the plan.`,
    { cause: err, mayHaveBeenSaved }
  );
}

/**
 * Sends one attempt of a request, and a new attempt while the server is not available. `attempt`
 * gets the time until the total limit. Without `totalMs`, there is one new attempt for each delay.
 */
async function withRetry<T>(
  attempt: (remainingMs: number) => Promise<T>,
  {
    totalMs = Infinity,
    retryDelaysMs,
    signal,
  }: { totalMs?: number; retryDelaysMs: number[]; signal?: AbortSignal },
  clock: PlanServerClock,
  onError: (err: unknown) => void = () => undefined
): Promise<Answer<T>> {
  const deadline = clock.now() + totalMs;
  for (let attempts = 1; ; attempts += 1) {
    try {
      return { data: await attempt(deadline - clock.now()), attempts };
    } catch (err) {
      onError(err);
      const delayMs =
        retryDelaysMs[attempts - 1] ?? (totalMs === Infinity ? undefined : retryDelaysMs.at(-1));
      if (
        !(err instanceof PlanServerUnavailableError) ||
        delayMs === undefined ||
        clock.now() + delayMs >= deadline
      ) {
        throw err;
      }
      await clock.sleep(delayMs, signal);
    }
  }
}

export function createPlanServerClient(
  runner: CompleteRunnerConfig,
  fetchImpl: FetchFunction = fetch,
  options: PlanServerClientOptions = {}
): PlanServerClient {
  const serverUrl = runnerServerHttpUrl(runner.serverUrl);
  const writeRetry = { ...DEFAULT_WRITE_RETRY, ...options.writeRetry };
  const transferRetry = { ...DEFAULT_TRANSFER_RETRY, ...options.transferRetry };
  const clock = options.clock ?? SYSTEM_CLOCK;
  /** For the writes of plan data only. */
  const planWriteRetry = { totalMs: PLAN_WRITE_TOTAL_MS, ...options.writeRetry };

  async function postOnce<T>(
    action: string,
    body: object,
    schema: z.ZodType<T>,
    { timeoutMs, signal }: { timeoutMs: number; signal?: AbortSignal }
  ): Promise<T> {
    let answer: RunnerApiAnswer;
    try {
      answer = await postRunnerApi(runner, action, body, { timeoutMs, signal, fetchImpl });
    } catch (err) {
      signal?.throwIfAborted();
      // `postRunnerApi()` throws only for a connection error or a timeout, and names the server.
      const message = err instanceof Error ? err.message : String(err);
      throw new PlanServerUnavailableError(message, {
        cause: err,
        mayHaveBeenSaved: !wasNotSent(err),
      });
    }

    const { status } = answer;
    // Status 409 is also for other refusals, so only the body shows an error of the engine.
    const writeFailure = planWriteErrorSchema.safeParse(answer.body);
    if (writeFailure.success) {
      throw fromSyncWriteErrorData(writeFailure.data.error, writeFailure.data.writeError);
    }
    const refusal = runnerApiErrorSchema.safeParse(answer.body);
    if (UNAVAILABLE_STATUSES.includes(status)) {
      const reason = refusal.success ? `: ${refusal.data.error}` : '.';
      throw new PlanServerUnavailableError(
        `The tim server at ${serverUrl} is not available (HTTP ${status})${reason}`,
        // The server itself gives only status 503, and only when it did nothing.
        { mayHaveBeenSaved: status !== 503 }
      );
    }
    if (refusal.success) throw new PlanServerRefusedError(status, refusal.data.error);
    const parsed = schema.safeParse(answer.body);
    if (!parsed.success) {
      throw new PlanServerRefusedError(status, unexpectedAnswerMessage(serverUrl, status));
    }
    return parsed.data;
  }

  /**
   * Sends a request, and sends it again while the server is not available. Without `totalMs`, there
   * is one new attempt for each delay. `describeFailure` can replace the error of the last attempt.
   * It also gets the information if one of the attempts can have saved a change. `buildRequest` runs
   * for each attempt.
   */
  async function post<T>(
    action: string,
    buildRequest: () => object,
    schema: z.ZodType<T>,
    {
      totalMs = Infinity,
      timeoutMs = REQUEST_TIMEOUT_MS,
      retryDelaysMs = [],
      attemptCanExceedTotal = false,
      signal,
    }: PlanServerRequestOptions &
      Partial<Pick<PlanServerWriteRetry, 'totalMs' | 'attemptCanExceedTotal'>> = {},
    describeFailure: (err: unknown, mayHaveBeenSaved: boolean) => unknown = (err) => err
  ): Promise<Answer<T>> {
    let mayHaveBeenSaved = false;
    try {
      return await withRetry(
        (remainingMs) =>
          postOnce(action, { apiVersion: PLAN_API_VERSION, ...buildRequest() }, schema, {
            timeoutMs: attemptCanExceedTotal
              ? timeoutMs
              : Math.max(1, Math.min(timeoutMs, remainingMs)),
            signal,
          }),
        { totalMs, retryDelaysMs, signal },
        clock,
        (err) => {
          // Status 200 with an unexpected answer: the server did the request.
          mayHaveBeenSaved ||=
            err instanceof PlanServerUnavailableError
              ? err.mayHaveBeenSaved
              : err instanceof PlanServerRefusedError && err.status === 200;
        }
      );
    } catch (err) {
      throw describeFailure(err, mayHaveBeenSaved);
    }
  }

  /** For each action that changes server data. */
  function postWrite<T>(
    action: string,
    buildRequest: () => object,
    schema: z.ZodType<T>,
    describeFailure?: (err: unknown, mayHaveBeenSaved: boolean) => unknown,
    { signal, retry }: ResultWriteOptions = {}
  ): Promise<Answer<T>> {
    const options = { ...writeRetry, ...retry, signal };
    return post(action, buildRequest, schema, options, describeFailure);
  }

  /** A transfer never changes plan data. */
  function transferUnavailable(reason: string, cause?: unknown): PlanServerUnavailableError {
    return new PlanServerUnavailableError(reason, { cause, mayHaveBeenSaved: false });
  }

  function connectionFailed(err: unknown): PlanServerUnavailableError {
    const reason = err instanceof Error ? err.message : String(err);
    return transferUnavailable(
      `The connection to the tim server at ${serverUrl} failed during the transfer of an artifact file: ${reason}`,
      err
    );
  }

  /**
   * Sends one request for an artifact file. The time limit also applies to the body of the response.
   * Returns null when the server does not have the file.
   */
  async function fetchArtifact(
    method: 'GET' | 'PUT',
    uuid: string,
    { headers, body }: { headers?: Record<string, string>; body?: Blob } = {}
  ): Promise<Response | null> {
    const url = runnerApiBaseUrl(runner.serverUrl) + ARTIFACT_ACTION_PREFIX + uuid;
    let response: Response;
    let text: string;
    try {
      response = await fetchImpl(url, {
        method,
        body,
        headers: { ...headers, Authorization: `Bearer ${runner.token}` },
        signal: AbortSignal.timeout(transferRetry.timeoutMs),
      });
      if (response.ok) return response;
      text = await response.text();
    } catch (err) {
      throw connectionFailed(err);
    }

    const { status } = response;
    const refusal = parseRefusal(text);
    if (UNAVAILABLE_STATUSES.includes(status)) {
      throw transferUnavailable(
        `The tim server at ${serverUrl} is not available (HTTP ${status})${refusal ? `: ${refusal}` : '.'}`
      );
    }
    if (!refusal) {
      throw new PlanServerRefusedError(status, unexpectedAnswerMessage(serverUrl, status));
    }
    if (status === 404 && method === 'GET') return null;
    throw new PlanServerRefusedError(
      status,
      `The tim server at ${serverUrl} refused the transfer of an artifact file: ${refusal}`
    );
  }

  /** Makes a lost connection different from an error of the local disk. */
  async function* readBody(body: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
    try {
      yield* body;
    } catch (err) {
      throw connectionFailed(err);
    }
  }

  async function uploadOnce(upload: ArtifactFileUpload): Promise<void> {
    const headers = ARTIFACT_UPLOAD_HEADERS;
    const response = await fetchArtifact('PUT', upload.uuid, {
      headers: {
        'Content-Type': 'application/octet-stream',
        [headers.projectUuid]: upload.projectUuid,
        [headers.planUuid]: upload.planUuid,
        [headers.extension]: encodeURIComponent(upload.extension),
        [headers.size]: String(upload.size),
        [headers.sha256]: upload.sha256,
      },
      // Bun streams the file. Each attempt starts at its beginning.
      body: Bun.file(upload.storagePath),
    });
    await response?.body?.cancel();
  }

  async function downloadOnce({
    uuid,
    storagePath,
    size,
    sha256,
  }: ArtifactFileDownload): Promise<boolean> {
    const response = await fetchArtifact('GET', uuid);
    if (!response) return false;
    try {
      const body = response.body ? readBody(response.body) : [];
      await writeVerifiedArtifactFile(body, storagePath, { size, sha256 });
    } catch (err) {
      if (!(err instanceof ArtifactVerificationError)) throw err;
      throw new ArtifactVerificationError(
        `The file of artifact ${uuid} from the tim server at ${serverUrl} is damaged. ${err.message}`,
        { cause: err }
      );
    }
    return true;
  }

  return {
    serverUrl,
    requestScheduledTask: async <A extends ScheduledTaskAction>(
      action: A,
      request: ScheduledTaskRequest<A>
    ) => {
      const { kind, response } = SCHEDULED_TASK_ACTIONS[action];
      const schema = response as unknown as z.ZodType<ScheduledTaskResponse<A>>;
      const { data } = await post(
        action,
        () => request,
        schema,
        { timeoutMs: kind === 'start' ? START_TIMEOUT_MS : REQUEST_TIMEOUT_MS },
        kind === 'read' ? undefined : describeScheduledTaskFailure
      );
      return data;
    },
    getManifest: async (request, requestOptions) =>
      (await post('plan-manifest', () => request, planManifestResponseSchema, requestOptions)).data,
    getSnapshots: async (request, requestOptions) =>
      (await post('plan-snapshots', () => request, planSnapshotsResponseSchema, requestOptions))
        .data,
    getProofState: async (request, requestOptions) =>
      (await post('proof-state', () => request, proofStateResponseSchema, requestOptions)).data,
    getPrState: async (request) =>
      (await post('pr-state', () => request, prStateResponseSchema)).data,
    writePlanPrLinks: async (request) => {
      await postWrite(
        'plan-pr-links',
        () => request,
        planPrLinksResponseSchema,
        describePrWriteFailure,
        { retry: { totalMs: 90_000, timeoutMs: 60_000 } }
      );
    },
    writePrFixItems: async (request) => {
      await postWrite(
        'pr-fix-items-write',
        () => request,
        prFixItemsWriteResponseSchema,
        describePrWriteFailure,
        { retry: { totalMs: 90_000, timeoutMs: 60_000 } }
      );
    },
    requestDraftPreparation: async (request) =>
      (
        await postWrite(
          'draft-preparation',
          () => request,
          draftPreparationResponseSchema,
          (err, mayHaveBeenSaved) =>
            addWriteResult(err, mayHaveBeenSaved, {
              saved:
                'The server can have added the draft preparation. You can safely request it again.',
              notSaved: 'The draft preparation was not requested.',
            }),
          // The server waits for GitHub for each PR.
          { retry: { totalMs: 90_000, timeoutMs: 60_000, ...options.writeRetry } }
        )
      ).data,
    sendDraftReviewResult: async (result, options) => {
      await postWrite(
        'draft-review-result',
        () => result,
        draftReviewResultResponseSchema,
        undefined,
        // The server waits for GitHub.
        { ...options, retry: { timeoutMs: 90_000, ...options?.retry } }
      );
    },
    writePlans: async (request) => {
      const { data, attempts } = await postWrite(
        'plan-write',
        () => request,
        planWriteResponseSchema,
        describeWriteFailure,
        { retry: planWriteRetry }
      );
      return { response: data, attempts };
    },
    reservePlanIds: async (request) =>
      (
        await postWrite(
          'reserve-plan-ids',
          () => request,
          reservePlanIdsResponseSchema,
          describeReservationFailure,
          { retry: planWriteRetry }
        )
      ).data,
    writeResult: async (record, options) => {
      await postWrite(
        'result-write',
        // A wait between two attempts must not change the corrected times.
        () => ({ sentAt: new Date().toISOString(), record }),
        resultWriteResponseSchema,
        undefined,
        options
      );
    },
    getReviewGuide: async (request, requestOptions) =>
      (await post('review-list', () => request, reviewListResponseSchema, requestOptions)).data
        .result,
    resolveReviewIssue: async (request) =>
      (
        await postWrite(
          'review-issue-resolve',
          () => request,
          reviewIssueResolveResponseSchema,
          (err, mayHaveBeenSaved) =>
            addWriteResult(err, mayHaveBeenSaved, {
              saved: `The server can have saved the change of review issue ${request.issueId}. You can safely run the command again.`,
              notSaved: `The change of review issue ${request.issueId} was not saved.`,
            })
        )
      ).data.issue,
    uploadArtifact: async (upload) => {
      await withRetry(() => uploadOnce(upload), transferRetry, clock);
    },
    downloadArtifact: async (artifact) =>
      (await withRetry(() => downloadOnce(artifact), transferRetry, clock)).data,
  };
}
