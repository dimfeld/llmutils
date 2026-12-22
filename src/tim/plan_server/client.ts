// The client of the plan actions of the runner HTTP API. A remote host uses it to get plan data
// from the tim server.

import type * as z from 'zod/v4';

import type { CompleteRunnerConfig } from '../runner/config.js';
import {
  postRunnerApi,
  runnerServerHttpUrl,
  unexpectedAnswerMessage,
  type FetchFunction,
  type RunnerApiAnswer,
} from '../runner/server_api.js';
import { runnerApiErrorSchema } from '../runner/server_api_schema.js';
import {
  PLAN_API_VERSION,
  planManifestResponseSchema,
  planSnapshotsResponseSchema,
  type PlanManifestRequest,
  type PlanManifestResponse,
  type PlanSnapshotsRequest,
  type PlanSnapshotsResponse,
} from './api_schema.js';

const UNAVAILABLE_STATUSES = [502, 503, 504];

/** The server gave no answer, or it cannot work now. A later attempt can succeed. */
export class PlanServerUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PlanServerUnavailableError';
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
}

export function createPlanServerClient(
  runner: CompleteRunnerConfig,
  fetchImpl: FetchFunction = fetch
): PlanServerClient {
  const serverUrl = runnerServerHttpUrl(runner.serverUrl);

  async function postOnce<T>(
    action: string,
    body: object,
    schema: z.ZodType<T>,
    timeoutMs: number | undefined
  ): Promise<T> {
    let answer: RunnerApiAnswer;
    try {
      answer = await postRunnerApi(runner, action, body, { timeoutMs, fetchImpl });
    } catch (err) {
      // `postRunnerApi()` throws only for a connection error or a timeout, and names the server.
      const message = err instanceof Error ? err.message : String(err);
      throw new PlanServerUnavailableError(message, { cause: err });
    }

    const { status } = answer;
    const refusal = runnerApiErrorSchema.safeParse(answer.body);
    if (UNAVAILABLE_STATUSES.includes(status)) {
      const reason = refusal.success ? `: ${refusal.data.error}` : '.';
      throw new PlanServerUnavailableError(
        `The tim server at ${serverUrl} is not available (HTTP ${status})${reason}`
      );
    }
    if (refusal.success) throw new PlanServerRefusedError(status, refusal.data.error);
    const parsed = schema.safeParse(answer.body);
    if (!parsed.success) {
      throw new PlanServerRefusedError(status, unexpectedAnswerMessage(serverUrl, status));
    }
    return parsed.data;
  }

  async function post<T>(
    action: string,
    request: object,
    schema: z.ZodType<T>,
    { timeoutMs, retryDelaysMs = [] }: PlanServerRequestOptions = {}
  ): Promise<T> {
    const body = { apiVersion: PLAN_API_VERSION, ...request };
    for (const delayMs of retryDelaysMs) {
      try {
        return await postOnce(action, body, schema, timeoutMs);
      } catch (err) {
        if (!(err instanceof PlanServerUnavailableError)) throw err;
      }
      await Bun.sleep(delayMs);
    }
    return postOnce(action, body, schema, timeoutMs);
  }

  return {
    serverUrl,
    getManifest: (request, options) =>
      post('plan-manifest', request, planManifestResponseSchema, options),
    getSnapshots: (request, options) =>
      post('plan-snapshots', request, planSnapshotsResponseSchema, options),
  };
}
