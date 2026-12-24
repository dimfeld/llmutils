import { getLoggerAdapter, runWithLogger } from '../logging/adapter.js';
import { HeadlessAdapter } from '../logging/headless_adapter.js';
import type { HeadlessSessionInfo } from '../logging/headless_protocol.js';
import { debugLog, warn } from '../logging.js';
import type { TimConfig } from './configSchema.js';
import { getRepositoryIdentity } from './assignments/workspace_identifier.js';
import { describeRemoteForLogging } from './external_storage_utils.js';
import { getDatabase } from './db/database.js';
import { getProject } from './db/project.js';
import { getJobById, markJobFinished, recordJobStart, updateJobFromSessionInfo } from './db/job.js';
import { getPlanServer } from './plan_server/mode.js';
import {
  sendPendingResults,
  sendResultsInBackground,
  warnAboutUnsentResults,
} from './results/send.js';
import { enqueueShepherdBotTriggerForJob } from './shepherd_bot/triggers.js';
import { getBinaryRealPath, getBuildSha, getBuildTime } from './build_info.js';
import {
  consumeLaunchedProjectRepositoryId,
  consumeLaunchRequestId,
  TIM_LINKED_PR_NUMBER_ENV,
  TIM_LINKED_PR_TITLE_ENV,
  TIM_LINKED_PR_URL_ENV,
  TIM_SESSION_RETURN_TO_ENV,
} from './session_environment.js';

export const DEFAULT_HEADLESS_URL = 'ws://localhost:8123/tim-agent';

/**
 * Environment variable set by the web UI when spawning PR-targeted commands.
 * Lets the spawned process include `linkedPrUrl` in its initial session_info
 * so `hasActiveSessionForPr` detects the session before `gatherPrContext`
 * finishes — closing the slow-start race where the 30 s launch lock expires
 * before the command calls `updateHeadlessSessionInfo`.
 */
export {
  TIM_LINKED_PR_NUMBER_ENV,
  TIM_LINKED_PR_TITLE_ENV,
  TIM_LINKED_PR_URL_ENV,
  TIM_SESSION_RETURN_TO_ENV,
};
const warnedInvalidHeadlessUrls = new Set<string>();
const jobIdsByAdapter = new WeakMap<HeadlessAdapter, number>();

export function resetHeadlessWarningStateForTests(): void {
  warnedInvalidHeadlessUrls.clear();
}

export interface HeadlessPlanSummary {
  id?: number;
  uuid?: string;
  title?: string;
}

export type HeadlessCommand =
  | 'agent'
  | 'agent-multi'
  | 'review'
  | 'review-guide'
  | 'review-guide-comment'
  | 'draft-review'
  | 'upload-artifacts'
  | 'run-prompt'
  | 'generate'
  | 'chat'
  | 'autoreview'
  | 'rebase'
  | 'merge'
  | 'update-docs'
  | 'proof'
  | 'pr-create'
  | 'pr-split'
  | 'pr-stack'
  | 'pr-fix'
  | 'pr-decide'
  | 'ci-fix'
  | 'pr-rebase'
  | 'shepherd-bot'
  | 'triage-bot'
  | 'correct'
  | 'boardflow-inbox'
  | 'boardflow-kb'
  | 'scheduled-task'
  | 'shell';

interface RunWithHeadlessOptions<T> {
  enabled: boolean;
  command: HeadlessCommand;
  interactive: boolean;
  plan?: HeadlessPlanSummary;
  sessionInfo?: Partial<HeadlessSessionInfo>;
  callback: () => Promise<T>;
}

interface CreateHeadlessAdapterOptions {
  command: HeadlessCommand;
  interactive: boolean;
  plan?: HeadlessPlanSummary;
  sessionInfo?: Partial<HeadlessSessionInfo>;
  /**
   * When true, the embedded server starts without a bearer token even if
   * TIM_WS_BEARER_TOKEN is set. `tim shell` needs this because
   * SessionDiscoveryClient skips token-authenticated sessions, so the PTY
   * agent must be discoverable without a token.
   */
  disableBearerToken?: boolean;
}

export function resolveHeadlessUrl(config: Pick<TimConfig, 'headless'>): string {
  const envUrl = process.env.TIM_HEADLESS_URL?.trim();
  if (envUrl) {
    if (!isValidHeadlessUrl(envUrl)) {
      warnIfInvalidHeadlessUrl(envUrl);
      return DEFAULT_HEADLESS_URL;
    }
    return envUrl;
  }

  const configUrl = config.headless?.url?.trim();
  if (configUrl) {
    if (!isValidHeadlessUrl(configUrl)) {
      warnIfInvalidHeadlessUrl(configUrl);
      return DEFAULT_HEADLESS_URL;
    }
    return configUrl;
  }

  return DEFAULT_HEADLESS_URL;
}

function isValidHeadlessUrl(url: string): boolean {
  return url.startsWith('ws://') || url.startsWith('wss://');
}

function warnIfInvalidHeadlessUrl(url: string): void {
  if (isValidHeadlessUrl(url)) {
    return;
  }

  if (warnedInvalidHeadlessUrls.has(url)) {
    return;
  }

  warnedInvalidHeadlessUrls.add(url);
  warn(
    `Invalid headless URL "${url}". Headless streaming expects a ws:// or wss:// URL (TIM_HEADLESS_URL or headless.url); falling back to ${DEFAULT_HEADLESS_URL}.`
  );
}

export async function buildHeadlessSessionInfo(
  command: HeadlessCommand,
  interactive: boolean,
  plan?: HeadlessPlanSummary
): Promise<HeadlessSessionInfo> {
  // This value belongs only to the launched chat. Consume it before child tim processes inherit
  // the environment, so a later command in another directory cannot claim the same project.
  const launchedProjectRepositoryId = consumeLaunchedProjectRepositoryId();
  const launchRequestId = consumeLaunchRequestId();

  let workspacePath: string | undefined;
  let gitRemote: string | undefined;
  let repositoryId: string | undefined;
  const weztermPaneId = process.env.WEZTERM_PANE?.trim();

  try {
    const repository = await getRepositoryIdentity();
    workspacePath = repository.gitRoot;
    gitRemote = repository.remoteUrl ? describeRemoteForLogging(repository.remoteUrl) : undefined;
    // A provisional ID matches no project, so leave it out.
    repositoryId =
      launchedProjectRepositoryId ??
      (repository.source === 'unregistered' ? undefined : repository.repositoryId);
  } catch {
    // No-op: headless session metadata is best-effort.
  }
  repositoryId = launchedProjectRepositoryId ?? repositoryId;

  const linkedPrUrl = process.env[TIM_LINKED_PR_URL_ENV]?.trim() || undefined;
  const linkedPrNumberValue = process.env[TIM_LINKED_PR_NUMBER_ENV]?.trim();
  const linkedPrNumber = linkedPrNumberValue ? Number(linkedPrNumberValue) : undefined;
  const linkedPrTitle = process.env[TIM_LINKED_PR_TITLE_ENV]?.trim() || undefined;
  const returnTo = process.env[TIM_SESSION_RETURN_TO_ENV]?.trim() || undefined;

  return {
    command,
    interactive,
    launchRequestId,
    hidePlanDetails: process.env.TIM_HIDE_PLAN_DETAILS === '1' || undefined,
    planId: plan?.id,
    planUuid: plan?.uuid,
    planTitle: plan?.title,
    linkedPrUrl,
    linkedPrNumber: Number.isInteger(linkedPrNumber) ? linkedPrNumber : undefined,
    linkedPrTitle,
    returnTo,
    workspacePath,
    gitRemote,
    repositoryId,
    terminalPaneId: weztermPaneId || undefined,
    terminalType: weztermPaneId ? 'wezterm' : undefined,
    buildSha: getBuildSha(),
    buildTime: getBuildTime(),
    binaryPath: getBinaryRealPath() ?? undefined,
  };
}

/**
 * Whether starting this command's session should be written to the job log.
 *
 * A job is recorded for commands that create a (non-tunneled) session, start
 * an embedded server, and represent standalone plan/project work worth
 * surfacing in the activity feed.
 */
function shouldRecordJob(command: HeadlessCommand): boolean {
  if (
    command === 'agent-multi' ||
    command === 'review' ||
    command === 'chat' ||
    command === 'run-prompt' ||
    command === 'shell' ||
    command === 'review-guide-comment' ||
    command === 'shepherd-bot' ||
    command === 'triage-bot' ||
    command === 'correct' ||
    command === 'boardflow-inbox' ||
    command === 'boardflow-kb' ||
    command === 'scheduled-task'
  ) {
    return false;
  }
  // No server means no discoverable session, so there is nothing to log.
  return process.env.TIM_NO_SERVER !== '1';
}

export function shouldRecordHeadlessJobForTests(command: HeadlessCommand): boolean {
  return shouldRecordJob(command);
}

/**
 * Records the start of a job for a session, resolving the project from the
 * current repository. Best-effort: never throws, so job logging cannot break a
 * command. Returns the new job id, or undefined if nothing was recorded.
 */
async function recordJobStartFromSession(
  command: HeadlessCommand,
  sessionInfo: HeadlessSessionInfo
): Promise<number | undefined> {
  try {
    const db = getDatabase();
    let projectId: number | null = null;
    try {
      const identity = await getRepositoryIdentity();
      projectId = getProject(db, identity.repositoryId)?.id ?? null;
    } catch {
      // Best-effort project resolution; record the job without a project id.
    }

    const jobId = recordJobStart(db, {
      projectId,
      jobType: command,
      planId: sessionInfo.planId ?? null,
      planUuid: sessionInfo.planUuid ?? null,
      planTitle: sessionInfo.planTitle ?? null,
      prUrl: sessionInfo.linkedPrUrl ?? null,
      prNumber: sessionInfo.linkedPrNumber ?? null,
      workspacePath: sessionInfo.workspacePath ?? null,
      gitRemote: sessionInfo.gitRemote ?? null,
      buildSha: sessionInfo.buildSha ?? null,
      buildTime: sessionInfo.buildTime ?? null,
      binaryPath: sessionInfo.binaryPath ?? null,
      pid: process.pid,
      launchRequestId: sessionInfo.launchRequestId ?? null,
    });
    void sendResultsInBackground(db);
    return jobId;
  } catch (err) {
    debugLog(`Failed to record job start for ${command}: ${err as Error}`);
    return undefined;
  }
}

function markJobFinishedSafely(jobId: number, status: 'completed' | 'failed'): void {
  let db: ReturnType<typeof getDatabase>;
  try {
    db = getDatabase();
    markJobFinished(db, jobId, status);
  } catch (err) {
    debugLog(`Failed to mark job ${jobId} as ${status}: ${err as Error}`);
    return;
  }

  // The job log is in the shared DB, so this reaches the shepherd bot even when the web
  // server is not running now. On a remote host, the server adds the trigger when it gets the job.
  try {
    if (getPlanServer(db)) return;
    const job = getJobById(db, jobId);
    if (job) {
      enqueueShepherdBotTriggerForJob(db, job);
    }
  } catch (err) {
    debugLog(`Failed to queue a shepherd bot trigger for job ${jobId}: ${err as Error}`);
  }
}

function updateJobFromSessionInfoSafely(jobId: number, patch: Partial<HeadlessSessionInfo>): void {
  try {
    const db = getDatabase();
    updateJobFromSessionInfo(db, jobId, patch);
    void sendResultsInBackground(db);
  } catch (err) {
    debugLog(`Failed to update job ${jobId} session metadata: ${err as Error}`);
  }
}

/**
 * On a remote host, sends the final state of the results to the server and waits for it. This never
 * throws, because it must not change the result of the command.
 */
async function sendFinalResults(): Promise<void> {
  let reason = '';
  try {
    const { pending } = await sendPendingResults(getDatabase());
    if (pending === 0) return;
  } catch (err) {
    reason = ` (${err as Error})`;
  }
  warnAboutUnsentResults(reason);
}

export async function runWithHeadlessAdapterIfEnabled<T>({
  enabled,
  command,
  interactive,
  plan,
  sessionInfo: sessionInfoPatch,
  callback,
}: RunWithHeadlessOptions<T>): Promise<T> {
  if (!enabled) {
    return callback();
  }

  const sessionInfo = await buildHeadlessSessionInfo(command, interactive, plan);
  Object.assign(sessionInfo, sessionInfoPatch);
  const jobId = shouldRecordJob(command)
    ? await recordJobStartFromSession(command, sessionInfo)
    : undefined;
  const headlessAdapter = createHeadlessAdapter(sessionInfo);
  if (jobId != null) {
    jobIdsByAdapter.set(headlessAdapter, jobId);
  }

  try {
    const result = await runWithLogger(headlessAdapter, callback);
    if (jobId != null) {
      markJobFinishedSafely(jobId, 'completed');
    }
    return result;
  } catch (err) {
    if (jobId != null) {
      markJobFinishedSafely(jobId, 'failed');
    }
    throw err;
  } finally {
    // The session must not close before the server has the final status of its job. A review guide is
    // also a result, and with `TIM_NO_SERVER` it has no job.
    if (jobId != null || command === 'review-guide') {
      await runWithLogger(headlessAdapter, sendFinalResults);
    }
    await headlessAdapter.destroy();
  }
}

export async function createHeadlessAdapterForCommand({
  command,
  interactive,
  plan,
  sessionInfo: sessionInfoPatch,
  disableBearerToken,
}: CreateHeadlessAdapterOptions): Promise<HeadlessAdapter> {
  const sessionInfo = await buildHeadlessSessionInfo(command, interactive, plan);
  Object.assign(sessionInfo, sessionInfoPatch);

  // Commands that manage the adapter lifecycle themselves (review, shell) don't
  // give us a success/failure signal, so mark the job completed when the
  // session is torn down.
  let onDestroy: (() => void) | undefined;
  const jobId = shouldRecordJob(command)
    ? await recordJobStartFromSession(command, sessionInfo)
    : undefined;
  if (jobId != null) {
    onDestroy = () => markJobFinishedSafely(jobId, 'completed');
  }

  const headlessAdapter = createHeadlessAdapter(sessionInfo, { disableBearerToken, onDestroy });
  if (jobId != null) {
    jobIdsByAdapter.set(headlessAdapter, jobId);
  }

  return headlessAdapter;
}

/** The job log entry of the current session, or undefined when the session has none. */
export function getCurrentHeadlessJobId(): number | undefined {
  const adapter = getLoggerAdapter();
  return adapter instanceof HeadlessAdapter ? jobIdsByAdapter.get(adapter) : undefined;
}

export function updateHeadlessSessionInfo(patch: Partial<HeadlessSessionInfo>): void {
  const adapter = getLoggerAdapter();
  if (!(adapter instanceof HeadlessAdapter)) {
    return;
  }

  adapter.updateSessionInfo(patch);
  const jobId = jobIdsByAdapter.get(adapter);
  if (jobId != null) {
    updateJobFromSessionInfoSafely(jobId, patch);
  }
}

function createHeadlessAdapter(
  sessionInfo: HeadlessSessionInfo,
  {
    disableBearerToken = false,
    onDestroy,
  }: { disableBearerToken?: boolean; onDestroy?: () => void } = {}
): HeadlessAdapter {
  const wrappedAdapter = getLoggerAdapter();
  const noServer = process.env.TIM_NO_SERVER === '1';
  const portStr = process.env.TIM_SERVER_PORT?.trim();
  let serverPort: number | undefined;
  if (!noServer) {
    if (portStr) {
      const parsed = Number.parseInt(portStr, 10);
      if (Number.isNaN(parsed) || parsed < 0 || parsed > 65535 || String(parsed) !== portStr) {
        throw new Error(
          `Invalid TIM_SERVER_PORT "${portStr}". Must be an integer between 0 and 65535.`
        );
      }
      serverPort = parsed;
    } else {
      serverPort = 0;
    }
  }
  const bearerToken = disableBearerToken
    ? undefined
    : process.env.TIM_WS_BEARER_TOKEN?.trim() || undefined;
  const serverHostname = process.env.TIM_SERVER_HOSTNAME?.trim() || undefined;
  const options = {
    serverPort,
    serverHostname,
    bearerToken,
    onDestroy,
  };

  return wrappedAdapter
    ? new HeadlessAdapter(sessionInfo, wrappedAdapter, options)
    : new HeadlessAdapter(sessionInfo, undefined, options);
}
