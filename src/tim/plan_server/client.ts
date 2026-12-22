// The client of the plan actions of the runner HTTP API. A remote host uses it to get plan data
// from the tim server, and to write plan data.

import type * as z from 'zod/v4';

import type { CompleteRunnerConfig } from '../runner/config.js';
import {
  postRunnerApi,
  REQUEST_TIMEOUT_MS,
  runnerServerHttpUrl,
  unexpectedAnswerMessage,
  type FetchFunction,
  type RunnerApiAnswer,
} from '../runner/server_api.js';
import { runnerApiErrorSchema } from '../runner/server_api_schema.js';
import { fromSyncWriteErrorData } from '../sync/errors.js';
import {
  PLAN_API_VERSION,
  planManifestResponseSchema,
  planSnapshotsResponseSchema,
  planWriteErrorSchema,
  planWriteResponseSchema,
  reservePlanIdsResponseSchema,
  type PlanManifestRequest,
  type PlanManifestResponse,
  type PlanSnapshotsRequest,
  type PlanSnapshotsResponse,
  type PlanWriteRequest,
  type PlanWriteResponse,
  type ReservePlanIdsRequest,
  type ReservePlanIdsResponse,
} from './api_schema.js';

const UNAVAILABLE_STATUSES = [502, 503, 504];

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
}

/** How a write tries again when the server is not available. */
export interface PlanServerWriteRetry {
  /** The time limit of all attempts and waits together. No attempt starts after it. */
  totalMs: number;
  /** The time limit of one attempt. An attempt also stops at the total limit. */
  timeoutMs: number;
  /** The wait before each new attempt. The last value repeats until the total limit. */
  retryDelaysMs: number[];
}

/** An attempt has more time than the 5 seconds that a busy server waits for its database. */
const DEFAULT_WRITE_RETRY: PlanServerWriteRetry = {
  totalMs: 30_000,
  timeoutMs: 10_000,
  retryDelaysMs: [500, 1000, 2000, 4000, 5000],
};

export interface PlanServerClientOptions {
  /** Replaces values of the default write retry, for example in tests. */
  writeRetry?: Partial<PlanServerWriteRetry>;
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
}

/** `fetch` errors are the cause of the error that `postRunnerApi()` throws. */
function wasNotSent(err: unknown): boolean {
  for (let cause = err; cause instanceof Error; cause = cause.cause) {
    if (NOT_SENT_ERROR_CODES.includes((cause as { code?: unknown }).code as string)) return true;
  }
  return false;
}

/** Adds the result of a failed write to the message of its last error. */
function describeWriteFailure(err: unknown, mayHaveBeenSaved: boolean): unknown {
  const isUnavailable = err instanceof PlanServerUnavailableError;
  if (!isUnavailable && !(err instanceof PlanServerRefusedError)) return err;
  // The server refused the last attempt, and no earlier attempt can have saved the change.
  if (!isUnavailable && !mayHaveBeenSaved) return err;

  const result = mayHaveBeenSaved
    ? 'The server can have saved the change. The local copy did not change. Check the plan on the server before you try again.'
    : 'The change was not saved, and the local copy did not change.';
  const message = `${err.message.replace(/\.$/, '')}. ${result}`;
  return isUnavailable
    ? new PlanServerUnavailableError(message, { cause: err, mayHaveBeenSaved })
    : new PlanServerRefusedError(err.status, message);
}

/** A failed reservation never changes a plan, also when the server reserved the IDs. */
function describeReservationFailure(err: unknown, mayHaveBeenSaved: boolean): unknown {
  if (!(err instanceof PlanServerUnavailableError)) return err;
  return new PlanServerUnavailableError(
    `${err.message.replace(/\.$/, '')}. tim got no ID for the new plan, so it did not create the plan.`,
    { cause: err, mayHaveBeenSaved }
  );
}

export function createPlanServerClient(
  runner: CompleteRunnerConfig,
  fetchImpl: FetchFunction = fetch,
  options: PlanServerClientOptions = {}
): PlanServerClient {
  const serverUrl = runnerServerHttpUrl(runner.serverUrl);
  const writeRetry = { ...DEFAULT_WRITE_RETRY, ...options.writeRetry };

  async function postOnce<T>(
    action: string,
    body: object,
    schema: z.ZodType<T>,
    timeoutMs: number
  ): Promise<T> {
    let answer: RunnerApiAnswer;
    try {
      answer = await postRunnerApi(runner, action, body, { timeoutMs, fetchImpl });
    } catch (err) {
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
   * It also gets the information if one of the attempts can have saved a change.
   */
  async function post<T>(
    action: string,
    request: object,
    schema: z.ZodType<T>,
    {
      totalMs = Infinity,
      timeoutMs = REQUEST_TIMEOUT_MS,
      retryDelaysMs = [],
    }: PlanServerRequestOptions & { totalMs?: number } = {},
    describeFailure: (err: unknown, mayHaveBeenSaved: boolean) => unknown = (err) => err
  ): Promise<Answer<T>> {
    const body = { apiVersion: PLAN_API_VERSION, ...request };
    const deadline = Date.now() + totalMs;
    let mayHaveBeenSaved = false;
    for (let attempts = 1; ; attempts += 1) {
      const attemptMs = Math.max(1, Math.min(timeoutMs, deadline - Date.now()));
      try {
        return { data: await postOnce(action, body, schema, attemptMs), attempts };
      } catch (err) {
        const isUnavailable = err instanceof PlanServerUnavailableError;
        // Status 200 with an unexpected answer: the server did the request.
        mayHaveBeenSaved ||= isUnavailable
          ? err.mayHaveBeenSaved
          : err instanceof PlanServerRefusedError && err.status === 200;
        const delayMs =
          retryDelaysMs[attempts - 1] ?? (totalMs === Infinity ? undefined : retryDelaysMs.at(-1));
        if (!isUnavailable || delayMs === undefined || Date.now() + delayMs >= deadline) {
          throw describeFailure(err, mayHaveBeenSaved);
        }
        await Bun.sleep(delayMs);
      }
    }
  }

  /** For each action that changes server data. */
  function postWrite<T>(
    action: string,
    request: object,
    schema: z.ZodType<T>,
    describeFailure: (err: unknown, mayHaveBeenSaved: boolean) => unknown
  ): Promise<Answer<T>> {
    return post(action, request, schema, writeRetry, describeFailure);
  }

  return {
    serverUrl,
    getManifest: async (request, requestOptions) =>
      (await post('plan-manifest', request, planManifestResponseSchema, requestOptions)).data,
    getSnapshots: async (request, requestOptions) =>
      (await post('plan-snapshots', request, planSnapshotsResponseSchema, requestOptions)).data,
    writePlans: async (request) => {
      const { data, attempts } = await postWrite(
        'plan-write',
        request,
        planWriteResponseSchema,
        describeWriteFailure
      );
      return { response: data, attempts };
    },
    reservePlanIds: async (request) =>
      (
        await postWrite(
          'reserve-plan-ids',
          request,
          reservePlanIdsResponseSchema,
          describeReservationFailure
        )
      ).data,
  };
}
