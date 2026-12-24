import type { Database } from 'bun:sqlite';
import * as os from 'node:os';

import { CleanupRegistry } from '../../common/cleanup_registry.js';
import { getProjectDisplayName } from '../../common/project_display.js';
import { error, log, writeStderr } from '../../logging.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { runnerConfigSchema, type RunnerConfig } from '../configSchema.js';
import { hashToken } from '../../common/token_hash.js';
import { getDatabase } from '../db/database.js';
import { reconcileDeadJobs } from '../db/job.js';
import { isProcessAlive } from '../db/workspace_lock.js';
import { readGlobalConfigFile, writeGlobalConfigFile } from '../global_config_file.js';
import {
  createPlanServerClient,
  PlanServerRefusedError,
  PlanServerUnavailableError,
} from '../plan_server/client.js';
import { attachPlanServer } from '../plan_server/mode.js';
import {
  PlanRefreshInterruptedError,
  refreshPlanData,
  type ProjectRefreshResult,
} from '../plan_server/refresh.js';
import { sendPendingResults, sendResultsInBackground } from '../results/send.js';
import {
  RunnerClient,
  type RunnerClientOptions,
  type RunnerClientResult,
  type RunnerClientState,
} from '../runner/client.js';
import { RunnerDeliveryHandler, withLaunchRecord } from '../runner/launch_delivery.js';
import { withManagedSessionEnv } from '../runner/managed_session_env.js';
import type { SpawnDetachedTimProcess } from '../launch/spawn_process.js';
import type { RunnerCheckStatus } from '../runner/check_status.js';
import type { RunnerToServerMessage } from '../runner/protocol.js';
import { RunnerLaunchHandler, type RunnerLaunchHandlerOptions } from '../runner/launch_handler.js';
import {
  requireRunnerConfig,
  resolveRunnerConfig,
  RUNNER_ENV,
  type CompleteRunnerConfig,
} from '../runner/config.js';
import { buildRunnerReport } from '../runner/report.js';
import { RunnerResultCommandHandler } from '../runner/result_command_handler.js';
import {
  RunnerScheduledTaskRuns,
  type RunnerScheduledTaskRunsOptions,
} from '../runner/scheduled_task_runs.js';
import { RunnerSetupHandler } from '../runner/setup_handler.js';
import { SessionRelay, type SessionRelayOptions } from '../runner/session_relay.js';
import { getRootCommand } from './project_create_shared.js';

/** The time between two checks for dead jobs and pending results. */
const RESULT_INTERVAL_MS = 30_000;

/** Throws an error that shows the configure command when this machine has no runner config. */
export async function loadRunnerConfig(command: any): Promise<CompleteRunnerConfig> {
  const globalOptions = getRootCommand(command).opts();
  const config = await loadEffectiveConfig(globalOptions.config, { quiet: true });
  return requireRunnerConfig(resolveRunnerConfig(config));
}

export interface RunnerConfigureOptions {
  server: string;
  hostId: string;
  token: string;
  name?: string;
  managed?: boolean;
}

/**
 * Writes the `runner` section of the global config. The section is replaced; other keys stay.
 * The file gets mode 0600, because it holds the host token.
 */
export async function writeRunnerConfig(options: RunnerConfigureOptions): Promise<{
  configPath: string;
  runner: RunnerConfig;
}> {
  const result = runnerConfigSchema.safeParse({
    serverUrl: options.server.trim(),
    hostId: options.hostId.trim(),
    token: options.token.trim(),
    name: options.name?.trim() || os.hostname(),
    ...(options.managed ? { managed: true } : {}),
  });
  if (!result.success) {
    const problems = result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid runner settings: ${problems}`);
  }

  const globalConfig = await readGlobalConfigFile();
  const configPath = await writeGlobalConfigFile(
    { ...globalConfig, runner: result.data },
    { mode: 0o600 }
  );
  return { configPath, runner: result.data };
}

export async function handleRunnerConfigureCommand(
  options: Omit<RunnerConfigureOptions, 'token'> & { token?: string }
): Promise<void> {
  const token = options.token ?? process.env[RUNNER_ENV.token]?.trim();
  if (!token) {
    throw new Error(`Give the host token with --token or in ${RUNNER_ENV.token}`);
  }
  const { configPath, runner } = await writeRunnerConfig({ ...options, token });
  log(`Saved the runner settings for host "${runner.hostId}" (${runner.name}) to ${configPath}.`);
  log('Start the runner with `tim runner`.');
}

export interface RunnerCheckResult {
  status: RunnerCheckStatus;
  hostId: string | null;
  serverUrl: string | null;
  /** The hash that the server stores for the token. */
  tokenHash: string | null;
  managed: boolean;
  message: string;
}

/** The check makes one attempt. */
const CHECK_TIMEOUT_MS = 10_000;

/**
 * Tests the runner settings with one authenticated request of the plan API, which also compares
 * the API versions. The result never contains the token.
 */
export async function checkRunner(
  globalOptions: { config?: string },
  { timeoutMs = CHECK_TIMEOUT_MS }: { timeoutMs?: number } = {}
): Promise<RunnerCheckResult> {
  let runner: RunnerConfig = {};
  const result = (status: RunnerCheckStatus, message: string): RunnerCheckResult => ({
    status,
    hostId: runner.hostId ?? null,
    serverUrl: runner.serverUrl ?? null,
    tokenHash: runner.token ? hashToken(runner.token) : null,
    managed: runner.managed ?? false,
    message,
  });

  let complete: CompleteRunnerConfig;
  try {
    const config = await loadEffectiveConfig(globalOptions.config, { quiet: true });
    runner = resolveRunnerConfig(config);
    complete = requireRunnerConfig(runner);
  } catch (err) {
    return result('not_configured', (err as Error).message);
  }

  const client = createPlanServerClient(complete);
  try {
    await client.getManifest({ trackedProjects: [] }, { timeoutMs });
  } catch (err) {
    if (err instanceof PlanServerUnavailableError) return result('unreachable', err.message);
    if (err instanceof PlanServerRefusedError) return result('refused', err.message);
    throw err;
  }
  return result('ok', `The tim server at ${client.serverUrl} accepts this host.`);
}

export async function handleRunnerCheckCommand(
  options: { json?: boolean },
  command: any
): Promise<void> {
  const result = await checkRunner(getRootCommand(command).opts());
  log(options.json ? JSON.stringify(result) : `${result.status}: ${result.message}`);
  if (result.status !== 'ok') process.exitCode = 1;
}

export function formatRunnerState(state: RunnerClientState): string {
  switch (state.status) {
    case 'connecting':
      return `Connecting to ${state.url}`;
    case 'connected':
      return `Connected (server version ${state.serverVersion})`;
    case 'disconnected':
      return `Disconnected (code ${state.code}${state.reason ? `: ${state.reason}` : ''})`;
    case 'reconnecting':
      return `Reconnecting in ${(state.delayMs / 1000).toFixed(1)} s (attempt ${state.attempt})`;
    case 'fatal':
      return `Stopped: ${state.reason}`;
    case 'stopped':
      return 'Stopped';
  }
}

export interface RunnerCommandOptions {
  /** Only for tests: more client options, for example short intervals. */
  clientOptions?: Partial<RunnerClientOptions>;
  /** Called with the client after it was created, so that tests can stop it. */
  onClient?: (client: RunnerClient) => void;
  /** Only for tests: more session relay options. */
  relayOptions?: Partial<Omit<SessionRelayOptions, 'send'>>;
  /** Only for tests: more launch handler options, for example a fake spawn. */
  launchOptions?: Partial<Omit<RunnerLaunchHandlerOptions, 'send' | 'db'>>;
  /** Only for tests: more options for the scheduled task runs, for example a fake spawn. */
  scheduledTaskOptions?: Partial<Omit<RunnerScheduledTaskRunsOptions, 'send'>>;
  /** Only for tests: the time between two checks for dead jobs and pending results. */
  resultIntervalMs?: number;
}

/**
 * Sends the pending results of this machine to the server, now and at each interval. A killed
 * command cannot record its end, so this first marks its job as failed.
 */
class RunnerResultSender {
  private readonly controller = new AbortController();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly db: Database) {}

  start(intervalMs: number): void {
    this.timer = setInterval(() => this.send(), intervalMs);
  }

  send(): void {
    try {
      reconcileDeadJobs(this.db, { isProcessAlive });
    } catch (err) {
      writeStderr(`[runner] Failed to check for dead jobs: ${String(err)}\n`);
    }
    void sendResultsInBackground(this.db, { signal: this.controller.signal });
  }

  stop(): void {
    clearInterval(this.timer);
    this.controller.abort();
  }
}

/**
 * Runs `tim runner` until it is stopped or a fatal error occurs. Throws before any connection
 * when the runner settings are missing or invalid.
 */
export async function handleRunnerCommand(
  globalOptions: { config?: string },
  commandOptions: RunnerCommandOptions = {}
): Promise<RunnerClientResult> {
  const config = await loadEffectiveConfig(globalOptions.config, { quiet: true });
  const runner = requireRunnerConfig(resolveRunnerConfig(config));
  const db = getDatabase();

  // The relay and the client refer to each other; the client exists before any message arrives.
  let client: RunnerClient | null = null;
  // A launch or a session can change which workspaces are locked.
  const sendAndReport = (message: RunnerToServerMessage): boolean => {
    const sent = client?.sendRelayMessage(message) ?? false;
    if (
      message.type === 'launch_result' ||
      message.type === 'session_open' ||
      message.type === 'session_closed'
    ) {
      client?.scheduleReport();
    }
    return sent;
  };
  const relay = new SessionRelay({
    send: sendAndReport,
    ...commandOptions.relayOptions,
  });
  // Only a managed machine gives credentials and all permissions to its sessions, and records its
  // launches for the delivery check.
  const managedSpawn = (spawn?: SpawnDetachedTimProcess): SpawnDetachedTimProcess | undefined =>
    runner.managed ? withLaunchRecord(db, withManagedSessionEnv(spawn)) : spawn;
  const scheduledTaskRuns = new RunnerScheduledTaskRuns({
    send: (message) => client?.sendRelayMessage(message) ?? false,
    ...commandOptions.scheduledTaskOptions,
    spawn: managedSpawn(commandOptions.scheduledTaskOptions?.spawn),
  });
  const launchHandler = new RunnerLaunchHandler({
    db,
    send: sendAndReport,
    startScheduledTaskRun: (spec) => scheduledTaskRuns.start(spec),
    ...commandOptions.launchOptions,
    spawn: managedSpawn(commandOptions.launchOptions?.spawn),
  });
  const deliveryHandler = new RunnerDeliveryHandler({
    db,
    send: (message) => client?.sendRelayMessage(message) ?? false,
  });
  const setupHandler = new RunnerSetupHandler({
    db,
    send: (message) => client?.sendRelayMessage(message) ?? false,
  });
  const resultCommandHandler = new RunnerResultCommandHandler({
    send: (message) => client?.sendRelayMessage(message) ?? false,
  });

  const resultSender = new RunnerResultSender(db);

  client = new RunnerClient({
    serverUrl: runner.serverUrl,
    token: runner.token,
    hostId: runner.hostId,
    name: runner.name || os.hostname(),
    buildReport: () => buildRunnerReport(db),
    onStateChange: (state) => {
      if (state.status !== 'fatal') {
        writeStderr(`[runner] ${formatRunnerState(state)}\n`);
      }
    },
    onWelcome: () => {
      relay.handleWelcome();
      scheduledTaskRuns.resendPending();
      launchHandler.handleWelcome();
      resultSender.send();
    },
    onScheduledTaskResultAck: (message) => scheduledTaskRuns.handleAck(message.runId),
    onScheduledTaskResultCommand: (message) => {
      resultCommandHandler.handleResultCommand(message).catch((err: unknown) => {
        writeStderr(`[runner] Failed to answer a result command request: ${String(err)}\n`);
      });
    },
    onSessionCommand: (message) => relay.handleSessionCommand(message),
    onImageRequest: (message) => {
      relay.handleImageRequest(message).catch((err: unknown) => {
        writeStderr(`[runner] Failed to answer an image request: ${String(err)}\n`);
      });
    },
    onLaunchRequest: (message) => {
      launchHandler.handleLaunchRequest(message).catch((err: unknown) => {
        writeStderr(`[runner] Failed to answer a launch request: ${String(err)}\n`);
      });
    },
    onLaunchDeliveryRequest: (message) => {
      deliveryHandler.handleRequest(message).catch((err: unknown) => {
        writeStderr(`[runner] Failed to answer a delivery request: ${String(err)}\n`);
      });
    },
    onLaunchStatusRequest: (message) => {
      try {
        launchHandler.handleLaunchStatusRequest(message);
      } catch (err) {
        writeStderr(`[runner] Failed to answer a launch status request: ${String(err)}\n`);
      }
    },
    onListDirectories: (message) => {
      launchHandler.handleListDirectories(message).catch((err: unknown) => {
        writeStderr(`[runner] Failed to answer a directory listing request: ${String(err)}\n`);
      });
    },
    onGetActionConfig: (message) => {
      launchHandler.handleGetActionConfig(message).catch((err: unknown) => {
        writeStderr(`[runner] Failed to answer a settings request: ${String(err)}\n`);
      });
    },
    onInspectDirectory: (message) => {
      setupHandler.handleInspectDirectory(message).catch((err: unknown) => {
        writeStderr(`[runner] Failed to answer a directory check request: ${String(err)}\n`);
      });
    },
    onCloneRepository: (message) => {
      setupHandler.handleCloneRepository(message).catch((err: unknown) => {
        writeStderr(`[runner] Failed to answer a clone request: ${String(err)}\n`);
      });
    },
    ...commandOptions.clientOptions,
  });
  const runnerClient = client;
  commandOptions.onClient?.(runnerClient);
  const unregister = CleanupRegistry.getInstance().register(() => {
    runnerClient.stop();
    relay.stop();
    scheduledTaskRuns.stopWatching();
    resultCommandHandler.stop();
    resultSender.stop();
  });

  try {
    await relay.start();
    scheduledTaskRuns.startWatching();
    resultSender.start(commandOptions.resultIntervalMs ?? RESULT_INTERVAL_MS);
    const result = await runnerClient.run();
    if (result.kind === 'fatal') {
      error(result.message);
    }
    return result;
  } finally {
    resultSender.stop();
    scheduledTaskRuns.stopWatching();
    resultCommandHandler.stop();
    relay.stop();
    unregister();
  }
}

function formatPlanCount(count: number): string {
  return `${count} ${count === 1 ? 'plan' : 'plans'}`;
}

function formatRefreshResult(result: ProjectRefreshResult): string {
  const id = result.repositoryId ?? result.projectUuid ?? 'unknown project';
  const name = getProjectDisplayName({ name: result.name, repository_id: id });
  const stored = `stored ${formatPlanCount(result.storedPlans)}`;
  const deleted = `deleted ${formatPlanCount(result.deletedPlans)}`;
  switch (result.state) {
    case 'unchanged':
      return `${name}: no changes`;
    case 'updated':
      return `${name}: ${stored}, ${deleted}`;
    case 'partial':
      return `${name}: ${stored}. The copy is not complete, because other processes changed it during the refresh. Run the command again.`;
    case 'missing':
      return `${name}: not on the server. Its local plans were removed (${deleted}). To create the project on the server, run \`tim project create --server\`.`;
  }
}

/** Makes the plan data of this machine equal to the data of the server. */
export async function handleRunnerRefreshCommand(
  options: { full?: boolean },
  command: any
): Promise<void> {
  const runner = await loadRunnerConfig(command);
  const db = getDatabase();
  attachPlanServer(db, createPlanServerClient(runner));

  log(
    `Refreshing from ${runner.serverUrl}. This replaces the local plan data on this machine with the data of the server. Local changes are lost.`
  );
  // One attempt, because the refresh also does not try again. The send itself warns about each
  // refused record, and the refresh gives the error when the server is not available.
  const { sent, pending, refused } = await sendPendingResults(db, { retry: false });
  log(`Results of this machine: ${sent} sent, ${pending} pending, ${refused} refused.`);
  let results: ProjectRefreshResult[];
  try {
    results = await refreshPlanData(db, { cwd: process.cwd(), full: options.full });
  } catch (err) {
    if (!(err instanceof PlanRefreshInterruptedError)) throw err;
    const refreshCommand = `tim runner refresh${options.full ? ' --full' : ''}`;
    throw new Error(`${err.message}\nRun \`${refreshCommand}\` again to complete it.`, {
      cause: err,
    });
  }
  for (const result of results) log(formatRefreshResult(result));
  if (results.length === 0) {
    log('This machine uses no project, so no plans were copied.');
  }
}
