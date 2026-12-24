// The client of the runner HTTP API of the tim server. The CLI on a runner machine uses it. It does
// not need a running `tim runner`.

import type * as z from 'zod/v4';

import type { CompleteRunnerConfig } from './config.js';
import { RUNNER_API_PATH_PREFIX, RUNNER_PATH } from './protocol.js';
import {
  githubTokenResponseSchema,
  projectCreateCheckResponseSchema,
  projectCreateResponseSchema,
  projectLocationResponseSchema,
  projectsResponseSchema,
  runnerApiErrorSchema,
  type GithubTokenResponse,
  type ListedServerProject,
  type ProjectCreateCheckResponse,
  type ProjectCreateRequest,
  type ProjectCreateResponse,
  type ProjectLocationRequest,
  type ProjectLocationResponse,
} from './server_api_schema.js';

export const REQUEST_TIMEOUT_MS = 30_000;

const HTTP_PROTOCOLS: Record<string, string> = { 'ws:': 'http:', 'wss:': 'https:' };

/** The base URL of the API, with a `/` at the end, for the WebSocket URL of the server. */
export function runnerApiBaseUrl(serverUrl: string): string {
  const url = new URL(serverUrl);
  const protocol = HTTP_PROTOCOLS[url.protocol];
  if (!protocol) {
    throw new Error(`The runner server URL must start with ws:// or wss://: ${serverUrl}`);
  }
  let basePath = url.pathname.replace(/\/+$/, '');
  if (basePath.endsWith(RUNNER_PATH)) basePath = basePath.slice(0, -RUNNER_PATH.length);
  return `${protocol}//${url.host}${basePath}${RUNNER_API_PATH_PREFIX}`;
}

export type FetchFunction = (url: string, init: RequestInit) => Promise<Response>;

/** The server URL that messages show: without the path of the API. */
export function runnerServerHttpUrl(serverUrl: string): string {
  return runnerApiBaseUrl(serverUrl).slice(0, -RUNNER_API_PATH_PREFIX.length);
}

export interface RunnerApiAnswer {
  status: number;
  /** Undefined when the answer is not JSON, for example from an older server or a proxy. */
  body: unknown;
}

/**
 * Sends one request to the API. Throws only when there is no complete answer: a connection error
 * or a timeout. The caller must check the status and the body. When `signal` aborts the request, this
 * throws the reason of the signal.
 */
export async function postRunnerApi(
  runner: Pick<CompleteRunnerConfig, 'serverUrl' | 'token'>,
  action: string,
  body: object,
  options: { timeoutMs?: number; fetchImpl?: FetchFunction; signal?: AbortSignal } = {}
): Promise<RunnerApiAnswer> {
  const { timeoutMs = REQUEST_TIMEOUT_MS, fetchImpl = fetch, signal } = options;
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(timeoutMs);
  let status: number;
  let text: string;
  try {
    const response = await fetchImpl(runnerApiBaseUrl(runner.serverUrl) + action, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${runner.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    status = response.status;
    text = await response.text();
  } catch (err) {
    signal?.throwIfAborted();
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Cannot reach the tim server at ${runnerServerHttpUrl(runner.serverUrl)}: ${reason}`,
      { cause: err }
    );
  }
  try {
    return { status, body: JSON.parse(text) };
  } catch {
    return { status, body: undefined };
  }
}

/** The message for an answer that is not from the API, or that has a different shape. */
export function unexpectedAnswerMessage(serverUrl: string, status: number): string {
  return `The server at ${serverUrl} gave an unexpected answer (HTTP ${status}). Check the server URL, and that tim on the server is up to date.`;
}

export interface RunnerServerApi {
  listProjects: () => Promise<ListedServerProject[]>;
  addProjectLocation: (body: ProjectLocationRequest) => Promise<ProjectLocationResponse>;
  /** Finds what `createProject()` would do. The server writes nothing. */
  checkProjectCreate: (
    body: Omit<ProjectCreateRequest, 'check'>
  ) => Promise<ProjectCreateCheckResponse>;
  createProject: (body: Omit<ProjectCreateRequest, 'check'>) => Promise<ProjectCreateResponse>;
  /** A short-lived token for the repository of this managed machine. */
  getGithubToken: () => Promise<GithubTokenResponse>;
}

/** Each function throws an error with the message of the server when the server refuses. */
export function createRunnerServerApi(
  runner: CompleteRunnerConfig,
  fetchImpl: FetchFunction = fetch
): RunnerServerApi {
  const serverUrl = runnerServerHttpUrl(runner.serverUrl);

  async function post<T>(action: string, body: object, schema: z.ZodType<T>): Promise<T> {
    const answer = await postRunnerApi(runner, action, body, { fetchImpl });
    const refusal = runnerApiErrorSchema.safeParse(answer.body);
    if (refusal.success) throw new Error(refusal.data.error);
    const parsed = schema.safeParse(answer.body);
    if (!parsed.success) throw new Error(unexpectedAnswerMessage(serverUrl, answer.status));
    return parsed.data;
  }

  return {
    listProjects: async () => (await post('projects', {}, projectsResponseSchema)).projects,
    addProjectLocation: (body) => post('project-location', body, projectLocationResponseSchema),
    checkProjectCreate: (body) =>
      post('project-create', { ...body, check: true }, projectCreateCheckResponseSchema),
    createProject: (body) => post('project-create', body, projectCreateResponseSchema),
    getGithubToken: () => post('github-token', {}, githubTokenResponseSchema),
  };
}
