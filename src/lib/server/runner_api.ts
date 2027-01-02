// The HTTP API for the tim CLI on a runner machine: `POST /tim-runner/api/<action>`, and `PUT` and
// `GET /tim-runner/api/artifact/<uuid>` for the files of artifacts.
//
// This is a machine API. Its client is the CLI, which has a host token and no web session. The
// WebSocket server serves it (`ws_server.ts`), outside SvelteKit, on the URL that the runner already
// uses. Thus it is an allowed exception to the "remote functions only" rule. See `docs/runner.md`.

import type { Database } from 'bun:sqlite';
import * as z from 'zod/v4';

import type { TimConfig } from '$tim/configSchema.js';
import { getHost, recordHostError, type HostRow } from '$tim/db/host.js';
import {
  getProjectHostLocation,
  listLocationsForHost,
  setProjectHostLocation,
} from '$tim/db/project_host_location.js';
import { listProjects, type Project } from '$tim/db/project.js';
import { isSqliteBusyError } from '$tim/db/sqlite_retry.js';
import {
  draftPreparationRequestSchema,
  draftReviewResultRequestSchema,
  PLAN_API_VERSION,
  planManifestRequestSchema,
  planSnapshotsRequestSchema,
  planWriteRequestSchema,
  planPrLinksRequestSchema,
  proofStateRequestSchema,
  prFixItemsWriteRequestSchema,
  prStateRequestSchema,
  reservePlanIdsRequestSchema,
  resultWriteRequestSchema,
  reviewIssueResolveRequestSchema,
  reviewListRequestSchema,
  RUNNER_ARTIFACT_PATH_PREFIX,
  type PlanWriteError,
} from '$tim/plan_server/api_schema.js';
import { SCHEDULED_TASK_ACTIONS } from '$tim/plan_server/scheduled_task_schema.js';
import { ProjectCreateRefusedError, validateProjectName } from '$tim/projects/create_project.js';
import type { HostPolicy } from '$tim/projects/host_policy.js';
import { resolveProjectReference } from '$tim/projects/project_management.js';
import type { SourceFacts } from '$tim/projects/source_facts.js';
import { RUNNER_API_PATH_PREFIX } from '$tim/runner/protocol.js';
import {
  projectCreateRequestSchema,
  projectLocationRequestSchema,
  projectsRequestSchema,
  githubTokenRequestSchema,
  type ProjectCreateCheckResponse,
  type ProjectCreateRequest,
  type ProjectCreateResponse,
  type ProjectLocationRequest,
  type ProjectLocationResponse,
  type ProjectsResponse,
  type RunnerHostPolicyMode,
  type ServerProject,
} from '$tim/runner/server_api_schema.js';
import {
  SyncWriteConflictError,
  SyncWriteRejectedError,
  toSyncWriteErrorData,
} from '$tim/sync/errors.js';

import { getBearerToken } from '../../webhooks/security.js';
import { evaluateFacts, writeProjectOnHost } from './project_host_create.js';
import { checkDirectory, ProjectHostSetupError } from './project_host_setup.js';
import { parseRequest, RunnerApiError } from './runner_api_error.js';
import { writeDraftReviewResult } from './draft_review_result.js';
import { ARTIFACT_METHODS, handleArtifactRequest } from './runner_artifact_api.js';
import type { RunnerHub } from './runner_hub.js';
import {
  getPlanManifest,
  getPlanSnapshots,
  reservePlanIds,
  writePlanData,
} from './runner_plan_api.js';
import {
  getProofState,
  getReviewGuide,
  requestRemoteDraftPreparation,
  setReviewIssueResolved,
  writeResult,
} from './runner_result_api.js';
import { getPrState, writePlanPrLinks, writePrFixItems } from './runner_pr_api.js';
import {
  addServerScheduledTask,
  applyServerProposal,
  dismissServerProposal,
  editServerProposal,
  listServerProposals,
  listServerScheduledTasks,
  removeServerScheduledTask,
  runServerScheduledTask,
  setServerScheduledTask,
  showServerProposal,
  showServerScheduledTask,
} from './runner_scheduled_task_api.js';
import { getGithubToken, type MintRepositoryToken } from './runner_github_api.js';

export interface RunnerApiDeps {
  db: Database;
  config: TimConfig;
  hub: RunnerHub;
  /** Called after a change of a host or its locations, so that open pages can refresh. */
  onHostUpdated?: (hostId: string) => void;
  /** Called after server-owned PR links or fix items change. */
  onPrsUpdated?: (prUrls: string[]) => void;
  /** Called after a change of scheduled tasks or proposals that open inbox pages show. */
  onInboxUpdated?: (projectId: number) => void;
  /** Only for tests: creates the GitHub App tokens of managed machines. */
  mintRepositoryToken?: MintRepositoryToken;
}

export interface RunnerApiContext extends RunnerApiDeps {
  /** The host of the token. A request can never name a host. */
  host: HostRow;
}

type RunnerApiAction = (context: RunnerApiContext, body: unknown) => object | Promise<object>;

/** Combines the body schema of an action with its function. */
function defineAction<T>(
  schema: z.ZodType<T>,
  run: (context: RunnerApiContext, body: T) => object | Promise<object>
): RunnerApiAction {
  return (context, body) => run(context, parseRequest(schema, body));
}

const planApiVersionSchema = z.object({ apiVersion: z.int() });

/**
 * An action of the plan API. It checks the version before the other fields, because the body of a
 * different version can have a different shape. The normal validation refuses an invalid version.
 */
function definePlanAction<T>(
  schema: z.ZodType<T>,
  run: (context: RunnerApiContext, body: T) => object | Promise<object>
): RunnerApiAction {
  const action = defineAction(schema, run);
  return (context, body) => {
    const versioned = planApiVersionSchema.safeParse(body);
    if (versioned.success && versioned.data.apiVersion !== PLAN_API_VERSION) {
      const { apiVersion } = versioned.data;
      const machine =
        apiVersion < PLAN_API_VERSION ? `on host ${context.host.name}` : 'on the server';
      throw new RunnerApiError(
        400,
        `The plan API versions are different: the host has version ${apiVersion}, and the server has version ${PLAN_API_VERSION}. Update tim ${machine}.`
      );
    }
    return action(context, body);
  };
}

const actions = new Map<string, RunnerApiAction>([
  ['github-token', defineAction(githubTokenRequestSchema, getGithubToken)],
  ['projects', defineAction(projectsRequestSchema, listServerProjects)],
  ['project-location', defineAction(projectLocationRequestSchema, setLocation)],
  ['project-create', defineAction(projectCreateRequestSchema, checkOrCreateProject)],
  ['plan-manifest', definePlanAction(planManifestRequestSchema, getPlanManifest)],
  ['plan-snapshots', definePlanAction(planSnapshotsRequestSchema, getPlanSnapshots)],
  ['plan-write', definePlanAction(planWriteRequestSchema, writePlanData)],
  ['reserve-plan-ids', definePlanAction(reservePlanIdsRequestSchema, reservePlanIds)],
  ['result-write', definePlanAction(resultWriteRequestSchema, writeResult)],
  ['proof-state', definePlanAction(proofStateRequestSchema, getProofState)],
  ['review-list', definePlanAction(reviewListRequestSchema, getReviewGuide)],
  [
    'review-issue-resolve',
    definePlanAction(reviewIssueResolveRequestSchema, setReviewIssueResolved),
  ],
  ['plan-pr-links', definePlanAction(planPrLinksRequestSchema, writePlanPrLinks)],
  ['pr-state', definePlanAction(prStateRequestSchema, getPrState)],
  ['pr-fix-items-write', definePlanAction(prFixItemsWriteRequestSchema, writePrFixItems)],
  ['draft-review-result', definePlanAction(draftReviewResultRequestSchema, writeDraftReviewResult)],
  [
    'draft-preparation',
    definePlanAction(draftPreparationRequestSchema, requestRemoteDraftPreparation),
  ],
  [
    'scheduled-task-list',
    definePlanAction(
      SCHEDULED_TASK_ACTIONS['scheduled-task-list'].request,
      listServerScheduledTasks
    ),
  ],
  [
    'scheduled-task-show',
    definePlanAction(
      SCHEDULED_TASK_ACTIONS['scheduled-task-show'].request,
      showServerScheduledTask
    ),
  ],
  [
    'scheduled-task-add',
    definePlanAction(SCHEDULED_TASK_ACTIONS['scheduled-task-add'].request, addServerScheduledTask),
  ],
  [
    'scheduled-task-set',
    definePlanAction(SCHEDULED_TASK_ACTIONS['scheduled-task-set'].request, setServerScheduledTask),
  ],
  [
    'scheduled-task-remove',
    definePlanAction(
      SCHEDULED_TASK_ACTIONS['scheduled-task-remove'].request,
      removeServerScheduledTask
    ),
  ],
  [
    'scheduled-task-run',
    definePlanAction(SCHEDULED_TASK_ACTIONS['scheduled-task-run'].request, runServerScheduledTask),
  ],
  [
    'scheduled-task-proposal-list',
    definePlanAction(
      SCHEDULED_TASK_ACTIONS['scheduled-task-proposal-list'].request,
      listServerProposals
    ),
  ],
  [
    'scheduled-task-proposal-show',
    definePlanAction(
      SCHEDULED_TASK_ACTIONS['scheduled-task-proposal-show'].request,
      showServerProposal
    ),
  ],
  [
    'scheduled-task-proposal-edit',
    definePlanAction(
      SCHEDULED_TASK_ACTIONS['scheduled-task-proposal-edit'].request,
      editServerProposal
    ),
  ],
  [
    'scheduled-task-proposal-apply',
    definePlanAction(
      SCHEDULED_TASK_ACTIONS['scheduled-task-proposal-apply'].request,
      applyServerProposal
    ),
  ],
  [
    'scheduled-task-proposal-dismiss',
    definePlanAction(
      SCHEDULED_TASK_ACTIONS['scheduled-task-proposal-dismiss'].request,
      dismissServerProposal
    ),
  ],
]);

/** Longer response texts are compressed, if the client accepts gzip. */
const GZIP_MIN_LENGTH = 16 * 1024;

export async function handleRunnerApiRequest(
  request: Request,
  deps: RunnerApiDeps
): Promise<Response> {
  const { pathname } = new URL(request.url);
  const isArtifact = pathname.startsWith(RUNNER_ARTIFACT_PATH_PREFIX);
  const methods = isArtifact ? ARTIFACT_METHODS : ['POST'];
  if (!methods.includes(request.method)) {
    return errorResponse(405, `Method not allowed. Use ${methods.join(' or ')}.`, {
      Allow: methods.join(', '),
    });
  }
  try {
    const host = authenticate(request, deps);
    if (isArtifact) {
      const artifactUuid = pathname.slice(RUNNER_ARTIFACT_PATH_PREFIX.length);
      return await handleArtifactRequest(request, { ...deps, host }, artifactUuid);
    }
    const actionName = pathname.slice(RUNNER_API_PATH_PREFIX.length);
    const action = actions.get(actionName);
    if (!action) {
      throw new RunnerApiError(404, `Unknown runner API action: ${actionName}`);
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      throw new RunnerApiError(400, 'The request body is not valid JSON.');
    }
    return successResponse(request, await action({ ...deps, host }, body));
  } catch (err) {
    if (err instanceof RunnerApiError) return errorResponse(err.status, err.message);
    if (err instanceof ProjectHostSetupError) return errorResponse(400, err.message);
    if (err instanceof ProjectCreateRefusedError) {
      return errorResponse(err.conflict ? 409 : 400, err.message);
    }
    if (err instanceof SyncWriteConflictError) return writeErrorResponse(409, err);
    if (err instanceof SyncWriteRejectedError) return writeErrorResponse(422, err);
    if (isSqliteBusyError(err)) {
      return errorResponse(503, 'The database of the server is busy. Try again.');
    }
    console.error('[runner_api] A request failed', err);
    return errorResponse(500, 'The server had an internal error. See the server log.');
  }
}

function successResponse(request: Request, body: object): Response {
  const text = JSON.stringify(body);
  // An answer can contain a token.
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  const acceptsGzip = request.headers.get('Accept-Encoding')?.includes('gzip') ?? false;
  if (text.length <= GZIP_MIN_LENGTH || !acceptsGzip) {
    return new Response(text, { headers });
  }
  return new Response(Bun.gzipSync(text), {
    headers: { ...headers, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' },
  });
}

function errorResponse(
  status: number,
  error: string,
  headers: Record<string, string> = {}
): Response {
  return Response.json({ ok: false, error }, { status, headers });
}

function writeErrorResponse(
  status: number,
  err: SyncWriteConflictError | SyncWriteRejectedError
): Response {
  const body: PlanWriteError = {
    ok: false,
    error: err.message,
    writeError: toSyncWriteErrorData(err),
  };
  return Response.json(body, { status });
}

/** Returns the host of the token. Only the Authorization header is accepted. */
function authenticate(request: Request, { db, hub, onHostUpdated }: RunnerApiDeps): HostRow {
  const token = getBearerToken(request);
  const auth = token ? hub.authenticateToken(token) : null;
  const host = auth && auth.status !== 'unknown' ? getHost(db, auth.hostId) : null;
  if (!auth || !host) {
    throw new RunnerApiError(401, 'The host token is not valid. Register this host again.');
  }
  if (auth.status === 'revoked') {
    recordHostError(db, host.host_id, 'A revoked token was used');
    onHostUpdated?.(host.host_id);
    throw new RunnerApiError(
      403,
      `The token of host ${host.name} was revoked. Remove the host on the server and register it again.`
    );
  }
  return host;
}

function toServerProject(project: Project): ServerProject {
  return {
    id: project.id,
    uuid: project.uuid,
    name: project.name,
    repositoryId: project.repository_id,
    kind: project.kind,
  };
}

/** The same projects as `tim project list` without `--all`. */
function listServerProjects({ db, host }: RunnerApiContext): ProjectsResponse {
  const locations = new Map(
    listLocationsForHost(db, host.host_id).map((location) => [location.project_id, location])
  );
  return {
    ok: true,
    projects: listProjects(db)
      .filter((project) => project.origin !== 'discovered' && !project.archived_at)
      .map((project) => {
        const location = locations.get(project.id);
        return {
          ...toServerProject(project),
          remoteUrl: project.remote_url,
          location: location ? { path: location.path, state: location.state } : null,
        };
      }),
  };
}

function setLocation(
  { db, host, onHostUpdated }: RunnerApiContext,
  body: ProjectLocationRequest
): ProjectLocationResponse {
  const project = resolveProjectReference(db, body.project);
  if (!project) throw new RunnerApiError(404, `Project not found: ${body.project}`);

  const gitRoot = body.gitRoot ?? (body.repositoryId ? body.path : undefined);
  const checked = checkDirectory(
    { project, host },
    {
      path: body.path,
      exists: true,
      isGitRepository: gitRoot !== undefined,
      gitRoot,
      repositoryId: body.repositoryId,
      remoteUrl: body.remoteUrl,
      created: false,
    }
  );
  const previous = getProjectHostLocation(db, project.id, host.host_id);
  if (previous?.state === 'setting_up') {
    throw new RunnerApiError(
      409,
      `A setup of this project on host ${host.name} is in progress. Wait until it ends, or remove the location in the project settings.`
    );
  }
  setProjectHostLocation(db, {
    projectId: project.id,
    hostId: host.host_id,
    path: checked.path,
    state: 'ready',
  });
  onHostUpdated?.(host.host_id);
  return {
    ok: true,
    project: toServerProject(project),
    path: checked.path,
    // A failed setup can have an empty path.
    previousPath: previous?.path || null,
    ...(checked.note ? { note: checked.note } : {}),
  };
}

/** The runner already checked its directory, so the facts come from the request. */
function factsFromRequest(body: ProjectCreateRequest): SourceFacts {
  const isRepository = body.kind === 'repository';
  const gitRoot = isRepository ? (body.gitRoot ?? body.path) : null;
  return {
    kind: body.kind,
    repositoryId: (isRepository && body.repositoryId) || null,
    remoteUrl: (isRepository && body.remoteUrl) || null,
    gitRoot,
    targetDirectory: gitRoot ?? body.path,
    pathExists: true,
    insideGitRepository: false,
    problems: [],
  };
}

function toHostPolicy(mode: RunnerHostPolicyMode, hostId: string): HostPolicy {
  return mode === 'any' ? { mode } : { mode, hostId };
}

async function checkOrCreateProject(
  { db, config, host, onHostUpdated }: RunnerApiContext,
  body: ProjectCreateRequest
): Promise<ProjectCreateCheckResponse | ProjectCreateResponse> {
  const facts = factsFromRequest(body);
  if (body.check) return checkProjectCreate(db, host, body, facts);

  const result = await writeProjectOnHost(
    db,
    config,
    { onLocationsChanged: onHostUpdated },
    {
      host,
      source: body.source,
      facts,
      name: body.name,
      description: body.description,
      projectAgent: body.projectAgent,
      hostPolicy: toHostPolicy(body.hostPolicy?.mode ?? 'required', host.host_id),
    }
  );
  return {
    ok: true,
    project: toServerProject(result.project),
    action: result.action,
    path: result.path,
  };
}

function checkProjectCreate(
  db: Database,
  host: HostRow,
  body: ProjectCreateRequest,
  facts: SourceFacts
): ProjectCreateCheckResponse {
  const detection = evaluateFacts(db, host, body.source, facts);
  const problems = [...detection.problems];
  let name = (body.name ?? detection.suggestedName).trim();
  try {
    name = validateProjectName(db, body.name, detection);
  } catch (err) {
    if (!(err instanceof ProjectCreateRefusedError)) throw err;
    problems.push(err.message);
  }
  return {
    ok: true,
    action: problems.length > 0 ? 'refuse' : detection.existingProject ? 'adopt' : 'create',
    name,
    existingProject: detection.existingProject,
    problems,
  };
}
