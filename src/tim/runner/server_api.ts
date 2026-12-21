// The client of the runner HTTP API of the tim server. The CLI on a runner machine uses it. It does
// not need a running `tim runner`.

import type * as z from 'zod/v4';

import type { CompleteRunnerConfig } from './config.js';
import { RUNNER_API_PATH_PREFIX, RUNNER_PATH } from './protocol.js';
import {
  projectCreateCheckResponseSchema,
  projectCreateResponseSchema,
  projectLocationResponseSchema,
  projectsResponseSchema,
  runnerApiErrorSchema,
  type ListedServerProject,
  type ProjectCreateCheckResponse,
  type ProjectCreateRequest,
  type ProjectCreateResponse,
  type ProjectLocationRequest,
  type ProjectLocationResponse,
} from './server_api_schema.js';

const REQUEST_TIMEOUT_MS = 30_000;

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

export interface RunnerServerApi {
  listProjects: () => Promise<ListedServerProject[]>;
  addProjectLocation: (body: ProjectLocationRequest) => Promise<ProjectLocationResponse>;
  /** Finds what `createProject()` would do. The server writes nothing. */
  checkProjectCreate: (
    body: Omit<ProjectCreateRequest, 'check'>
  ) => Promise<ProjectCreateCheckResponse>;
  createProject: (body: Omit<ProjectCreateRequest, 'check'>) => Promise<ProjectCreateResponse>;
}

/** Each function throws an error with the message of the server when the server refuses. */
export function createRunnerServerApi(
  runner: CompleteRunnerConfig,
  fetchImpl: FetchFunction = fetch
): RunnerServerApi {
  const baseUrl = runnerApiBaseUrl(runner.serverUrl);
  const serverUrl = baseUrl.slice(0, -RUNNER_API_PATH_PREFIX.length);

  async function post<T>(action: string, body: object, schema: z.ZodType<T>): Promise<T> {
    let status: number;
    let text: string;
    try {
      const response = await fetchImpl(baseUrl + action, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${runner.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      status = response.status;
      text = await response.text();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`Cannot reach the tim server at ${serverUrl}: ${reason}`, { cause: err });
    }

    let answer: unknown;
    try {
      answer = JSON.parse(text);
    } catch {
      // An older server, or a different service, answers with text. The checks below refuse it.
    }
    const refusal = runnerApiErrorSchema.safeParse(answer);
    if (refusal.success) throw new Error(refusal.data.error);
    const parsed = schema.safeParse(answer);
    if (!parsed.success) {
      throw new Error(
        `The server at ${serverUrl} gave an unexpected answer (HTTP ${status}). Check the server URL, and that tim on the server is up to date.`
      );
    }
    return parsed.data;
  }

  return {
    listProjects: async () => (await post('projects', {}, projectsResponseSchema)).projects,
    addProjectLocation: (body) => post('project-location', body, projectLocationResponseSchema),
    checkProjectCreate: (body) =>
      post('project-create', { ...body, check: true }, projectCreateCheckResponseSchema),
    createProject: (body) => post('project-create', body, projectCreateResponseSchema),
  };
}
