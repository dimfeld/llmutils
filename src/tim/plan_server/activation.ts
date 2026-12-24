// Turns on the use of server plan data for a `tim` command on a remote host, and keeps the local
// copy current while the command runs.
//
// Write messages only with `warn()`. The output of some commands on stdout must be valid JSON or MCP
// protocol data.

import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

import type { Command } from 'commander';
import * as yaml from 'js-yaml';

import { setGitHubTokenProvider } from '../../common/github/token_provider.js';
import { warn } from '../../logging.js';
import { findGlobalConfigPath } from '../configLoader.js';
import { runnerConfigSchema } from '../configSchema.js';
import { getDatabase } from '../db/database.js';
import { sendResultsInBackground } from '../results/send.js';
import {
  missingRunnerConfigKeys,
  resolveRunnerConfig,
  type CompleteRunnerConfig,
} from '../runner/config.js';
import { createManagedGitHubTokenProvider } from '../runner/managed_github.js';
import { runnerServerHttpUrl } from '../runner/server_api.js';
import { createPlanServerClient, PlanServerUnavailableError } from './client.js';
import { attachPlanServer, getPlanServer } from './mode.js';
import { getLastRefreshTime, PlanRefreshInterruptedError, refreshPlanData } from './refresh.js';
import { setManagedMachineMode } from '../runner/managed_machine_mode.js';

/** Internal commands that start before anything else. They must not open the database. */
export const COMMANDS_WITHOUT_PLAN_SERVER = ['__daemon-launch', '__daemon-monitor'];

/**
 * Git and gh of a managed machine run these. They must be fast, and they use only the GitHub token
 * request, so they do not open the database.
 */
export const COMMANDS_FOR_GITHUB_ACCESS = [
  'runner setup-github',
  'runner git-credential',
  'runner gh',
];

/**
 * Commands that do not use plan data, or that must be fast. Their writes still go to the server. An
 * entry also applies to all subcommands of the command. Use the full name, without aliases.
 */
export const COMMANDS_WITHOUT_REFRESH = [
  'shell-integration',
  'config-path',
  'show-config',
  'runner',
  'github-app',
  'slack',
  'storage',
  'workspace list',
  'workspace lock',
  'workspace unlock',
  'scheduled-task agent-run',
  'run-prompt',
  // These two refresh the copy after they changed the server.
  'project create',
  'project location add',
];

/**
 * Commands that use tables that only the server uses. On a remote host they would read or change only
 * the local database, so they stop with an error. An entry also applies to all subcommands of the
 * command, except those in `COMMANDS_ALLOWED_ON_REMOTE_HOST`. Use the full name, without aliases.
 */
export const COMMANDS_ONLY_ON_SERVER = [
  'host',
  'shepherd-bot',
  'triage-bot',
  'correct',
  'boardflow-inbox',
  'boardflow-kb',
  'slack map',
  'slack unmap',
  'slack list',
  'slack mark-closed-notified',
  'slack digest',
  'pr review-guide-comment',
];

/** Subcommands of `COMMANDS_ONLY_ON_SERVER` that work on a remote host. */
export const COMMANDS_ALLOWED_ON_REMOTE_HOST = [
  // These use only project settings, which are part of the plan data.
  'slack digest enable',
  'slack digest disable',
  'pr review-guide-comment enable',
  'pr review-guide-comment disable',
  'pr review-guide-comment status',
];

const MANIFEST_TIMEOUT_MS = 5000;
const REFRESH_INTERVAL_MS = 30_000;
/** How long the end of a command waits for the results that it sends in the background. */
const FINAL_SEND_WAIT_MS = 2000;

export interface ActivationOptions {
  /** How long a refresh waits for the first answer of the server. */
  manifestTimeoutMs?: number;
  /** The time between two background refreshes. */
  refreshIntervalMs?: number;
}

interface RefreshSettings {
  /** The directory of the command. Its project is always refreshed. */
  cwd: string;
  manifestTimeoutMs: number;
  /** True after a warning, until a refresh succeeds. Thus one server problem gives one warning. */
  warned: boolean;
}

/** The settings of the current command, for each database with a plan server. */
const refreshSettings = new WeakMap<Database, RefreshSettings>();

interface BackgroundRefresh {
  timer: ReturnType<typeof setInterval>;
  controller: AbortController;
  /** Settles after the last background send of results. It never rejects. */
  send: Promise<void>;
}

let backgroundRefresh: BackgroundRefresh | null = null;

/** The names of the command and its parents, without the root: `workspace list`. */
export function getFullCommandName(command: Command): string {
  const names: string[] = [];
  for (let current = command; current.parent; current = current.parent) {
    names.unshift(current.name());
  }
  return names.join(' ');
}

function isInCommandList(commandName: string, list: string[]): boolean {
  return list.some((entry) => commandName === entry || commandName.startsWith(`${entry} `));
}

export function skipsRefresh(commandName: string): boolean {
  return isInCommandList(commandName, COMMANDS_WITHOUT_REFRESH);
}

export function runsOnlyOnServer(commandName: string): boolean {
  return (
    isInCommandList(commandName, COMMANDS_ONLY_ON_SERVER) &&
    !isInCommandList(commandName, COMMANDS_ALLOWED_ON_REMOTE_HOST)
  );
}

/**
 * Reads the runner settings from the global config file and the environment. Returns null when this
 * machine is not a remote host.
 *
 * This does not use the config loader. The loader can write project data, and it gives warnings that
 * the command then gives again.
 */
export async function loadMachineRunnerConfig(): Promise<CompleteRunnerConfig | null> {
  const configPath = await findGlobalConfigPath();
  if (!configPath) return null;
  try {
    const config = yaml.load(await fs.readFile(configPath, 'utf8')) as { runner?: unknown } | null;
    const section = runnerConfigSchema.optional().safeParse(config?.runner ?? undefined);
    if (!section.success) {
      const problems = section.error.issues.map(
        ({ path, message }) => `${['runner', ...path].join('.')}: ${message}`
      );
      throw new Error(problems.join('; '));
    }
    const runner = resolveRunnerConfig({ runner: section.data });
    return missingRunnerConfigKeys(runner).length === 0 ? (runner as CompleteRunnerConfig) : null;
  } catch (err) {
    throw new Error(
      `Cannot read the runner settings of this machine from ${configPath}: ${errorMessage(err)}`,
      { cause: err }
    );
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isServerUnavailable(err: unknown): boolean {
  const cause = err instanceof PlanRefreshInterruptedError ? err.cause : err;
  return cause instanceof PlanServerUnavailableError;
}

/**
 * Makes this process use the plan data of the server, when this machine is a remote host. Call it
 * before the command starts. Throws when the command cannot run: the config is damaged, the command
 * works only on the server, the server refuses this host, or there is no server and no copy.
 */
export async function activatePlanServer(
  commandName: string,
  {
    manifestTimeoutMs = MANIFEST_TIMEOUT_MS,
    refreshIntervalMs = REFRESH_INTERVAL_MS,
  }: ActivationOptions = {}
): Promise<void> {
  stopBackgroundRefresh();
  if (isInCommandList(commandName, COMMANDS_WITHOUT_PLAN_SERVER)) return;
  if (isInCommandList(commandName, COMMANDS_FOR_GITHUB_ACCESS)) return;
  setGitHubTokenProvider(null);
  setManagedMachineMode(false);
  const withoutRefresh = skipsRefresh(commandName);
  const onlyOnServer = runsOnlyOnServer(commandName);

  let runner: CompleteRunnerConfig | null;
  try {
    runner = await loadMachineRunnerConfig();
  } catch (err) {
    // `tim runner configure` must be able to correct the config. A command that works only on the
    // server must not continue, because this machine can be a remote host.
    if (withoutRefresh && !onlyOnServer) return;
    throw err;
  }
  if (!runner) return;
  // This makes no request until a command needs a token.
  if (runner.managed) {
    setGitHubTokenProvider(createManagedGitHubTokenProvider(runner));
    setManagedMachineMode(true);
  }
  if (onlyOnServer) {
    throw new Error(
      `\`tim ${commandName}\` works only on the server, because the server has the data. Run it on the server at ${runnerServerHttpUrl(runner.serverUrl)}.`
    );
  }

  const db = getDatabase();
  attachPlanServer(db, createPlanServerClient(runner));
  const settings: RefreshSettings = { cwd: process.cwd(), manifestTimeoutMs, warned: false };
  refreshSettings.set(db, settings);
  if (withoutRefresh) return;

  let isAvailable = true;
  try {
    await refresh(db, settings);
  } catch (err) {
    if (!isServerUnavailable(err)) throw err;
    isAvailable = false;
    // A project that is not in the copy was not on the server at the last refresh. Its directory has
    // no plan data that can be old, so commands in it can run.
    if ((await getLastRefreshTime(db, settings.cwd)) === null) {
      throw new Error(
        `${withoutEndPeriod(errorMessage(err))}. This machine has no complete copy of the plan data, so the command cannot run without the server.`,
        { cause: err }
      );
    }
    await warnAboutOldCopy(db, settings, err);
  }
  const background = startBackgroundRefresh(db, settings, refreshIntervalMs);
  if (isAvailable) sendResults(db, background);
}

function withoutEndPeriod(message: string): string {
  return message.replace(/\.$/, '');
}

async function refresh(
  db: Database,
  settings: RefreshSettings,
  signal?: AbortSignal
): Promise<void> {
  const { cwd, manifestTimeoutMs } = settings;
  await refreshPlanData(db, { cwd, manifestTimeoutMs, signal });
  settings.warned = false;
}

async function warnAboutOldCopy(
  db: Database,
  settings: RefreshSettings,
  err: unknown
): Promise<void> {
  if (settings.warned) return;
  settings.warned = true;
  const lastRefresh = await getLastRefreshTime(db, settings.cwd);
  warn(
    `${withoutEndPeriod(errorMessage(err))}. The plan data on this machine can be old. Last refresh: ${lastRefresh ?? 'never'}.`
  );
}

/** The command does not wait for this. A stopped send keeps its results for a later command. */
function sendResults(db: Database, background: BackgroundRefresh): void {
  background.send = sendResultsInBackground(db, { signal: background.controller.signal });
}

function startBackgroundRefresh(
  db: Database,
  settings: RefreshSettings,
  intervalMs: number
): BackgroundRefresh {
  const controller = new AbortController();
  const { signal } = controller;
  let isRunning = false;

  const run = async (): Promise<void> => {
    if (isRunning) return;
    isRunning = true;
    try {
      await refresh(db, settings, signal);
      if (!signal.aborted) sendResults(db, background);
    } catch (err) {
      // After the stop, the command does not use the data, and the database can be closed.
      if (!signal.aborted) await warnAboutOldCopy(db, settings, err);
    } finally {
      isRunning = false;
    }
  };

  const timer = setInterval(() => void run(), intervalMs);
  timer.unref();
  const background: BackgroundRefresh = { timer, controller, send: Promise.resolve() };
  backgroundRefresh = background;
  return background;
}

/**
 * Stops the background refresh, also a request that is in progress. The request would keep the
 * process alive. `refreshBeforeRead()` continues to work.
 */
export function stopBackgroundRefresh(): void {
  if (!backgroundRefresh) return;
  clearInterval(backgroundRefresh.timer);
  backgroundRefresh.controller.abort();
  backgroundRefresh = null;
}

/**
 * Stops the background refresh at the end of a command. A command can be shorter than one request,
 * so first give a send of results that is in progress a short time. Without pending results, there
 * is no wait.
 */
export async function finishBackgroundRefresh(waitMs: number = FINAL_SEND_WAIT_MS): Promise<void> {
  if (!backgroundRefresh) return;
  clearInterval(backgroundRefresh.timer);
  await Promise.race([backgroundRefresh.send, sleep(waitMs, undefined, { ref: false })]);
  stopBackgroundRefresh();
}

/**
 * Gets the newest plan data on a remote host. Call it before code reads a plan after a long
 * operation. It changes only the database: a plan file gets the changes at its next sync.
 *
 * This never throws. A run that started with a copy can continue with it, and a write gives a
 * definite error.
 */
export async function refreshBeforeRead(): Promise<void> {
  const db = getDatabase();
  if (!getPlanServer(db)) return;
  let settings = refreshSettings.get(db);
  if (!settings) {
    settings = { cwd: process.cwd(), manifestTimeoutMs: MANIFEST_TIMEOUT_MS, warned: false };
    refreshSettings.set(db, settings);
  }
  try {
    await refresh(db, settings);
  } catch (err) {
    await warnAboutOldCopy(db, settings, err);
  }
}
