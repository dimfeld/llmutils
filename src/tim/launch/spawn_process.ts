// Start a detached `tim` process through the daemon launcher.
// The web server and `tim runner` both use this module, so it must use relative imports only.

import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

import { resolveConfiguredTimExecutable } from '../../common/tim_executable.js';
import {
  readDaemonProcessStatus,
  TIM_DAEMON_PAYLOAD_ENV,
  type DaemonProcessPayload,
} from '../../common/daemon_process.js';
import { buildWorkspaceCommandEnv } from '../../common/env.js';
import { createLogFile, type LogFileInfo } from '../../common/log_files.js';
import { loadEffectiveConfig } from '../configLoader.js';

/** How long to wait after the launcher exits before reading the daemon status. */
export const EARLY_EXIT_CHECK_DELAY_MS = 2000;

export interface SpawnProcessSuccess {
  success: true;
  planId: number;
  /** True when the process exited with code 0 within the early-exit check window. */
  earlyExit?: boolean;
}

export interface SpawnTargetProcessSuccess {
  success: true;
  planId?: number;
  /** True when the process exited with code 0 within the early-exit check window. */
  earlyExit?: boolean;
}

export interface SpawnProcessFailure {
  success: false;
  error: string;
}

export type SpawnProcessResult = SpawnProcessSuccess | SpawnProcessFailure;
export type SpawnTargetProcessResult = SpawnTargetProcessSuccess | SpawnProcessFailure;

export interface SpawnDetachedTimProcessOptions {
  /** Describes the target in log messages, for example `plan 12`. */
  targetLabel: string;
  /** The plan ID for the log file name and the result. */
  planId?: number | null;
  /** The `tim` arguments, starting with the subcommand. */
  args: string[];
  cwd: string;
  envOverrides?: Record<string, string>;
  /** Prefix for console messages, for example `[web-ui]` or `[runner]`. */
  logPrefix?: string;
}

export type SpawnDetachedTimProcess = (
  options: SpawnDetachedTimProcessOptions
) => Promise<SpawnTargetProcessResult>;

function waitForSpawnWindow(delayMs = EARLY_EXIT_CHECK_DELAY_MS): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

function removeStatusFile(statusPath: string, logPrefix: string): void {
  try {
    fs.unlinkSync(statusPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`${logPrefix} Failed to remove daemon status file ${statusPath}`, error);
    }
  }
}

function describeCommand(args: string[]): string {
  return ['tim', ...args].join(' ');
}

/**
 * Start `tim <args>` detached from this process, through `tim __daemon-launch`. Output goes to a
 * new log file. The function waits for the early-exit window and returns the log contents when the
 * process fails during startup.
 */
export async function spawnDetachedTimProcess(
  options: SpawnDetachedTimProcessOptions
): Promise<SpawnTargetProcessResult> {
  const { targetLabel, args, cwd, envOverrides } = options;
  const planId = options.planId ?? null;
  const logPrefix = options.logPrefix ?? '[web-ui]';
  let proc: ReturnType<typeof Bun.spawn>;
  let logFile: LogFileInfo | undefined;
  let logFileIsOpen = false;
  let statusPath: string | undefined;

  const closeLogFile = (): void => {
    if (logFile && logFileIsOpen) {
      fs.closeSync(logFile.fd);
      logFileIsOpen = false;
    }
  };

  try {
    const command = args[0];
    const projectConfig = await loadEffectiveConfig(undefined, { cwd, quiet: true });
    const configuredTimPath = projectConfig.timPath?.trim();
    const executable = resolveConfiguredTimExecutable(configuredTimPath);
    console.info(`${logPrefix} Starting ${describeCommand(args)} for ${targetLabel} in ${cwd}`);
    logFile = createLogFile(command, planId ?? 0);
    logFileIsOpen = true;
    const env: Record<string, string> = {
      ...(await buildWorkspaceCommandEnv(
        cwd,
        configuredTimPath ? { ...envOverrides, TIM_PATH: executable } : envOverrides
      )),
      ...(configuredTimPath ? { TIM_PATH: executable } : {}),
    };

    statusPath = `${logFile.path}.${randomUUID()}.daemon-status`;
    const payload: DaemonProcessPayload = {
      launcherCommand: [executable],
      workerCommand: [executable, ...args],
      statusPath,
      startupCheckDelayMs: EARLY_EXIT_CHECK_DELAY_MS,
    };
    env[TIM_DAEMON_PAYLOAD_ENV] = JSON.stringify(payload);

    proc = Bun.spawn([executable, '__daemon-launch'], {
      cwd,
      env,
      stdin: 'ignore',
      stdout: logFile.fd,
      stderr: logFile.fd,
      detached: true,
    });

    // The launcher exits only after the monitor has spawned the real command.
    // At that point the monitor/worker subtree has been reparented away from us.
    const launcherExitCode = await proc.exited;
    if (launcherExitCode !== 0) {
      const logContents = fs.readFileSync(logFile.path, 'utf-8').trim();
      removeStatusFile(statusPath, logPrefix);
      closeLogFile();
      return {
        success: false,
        error: logContents || `Failed to daemonize tim ${args[0]} (exit code ${launcherExitCode})`,
      };
    }

    closeLogFile();
    await waitForSpawnWindow();
    const status = readDaemonProcessStatus(statusPath);
    removeStatusFile(statusPath, logPrefix);

    if (status?.state === 'failed') {
      const logContents = fs.readFileSync(logFile.path, 'utf-8').trim();
      return { success: false, error: logContents || status.error };
    }
    if (status?.state === 'exited') {
      if (status.exitCode === 0) {
        console.info(
          `${logPrefix} ${describeCommand(args)} for ${targetLabel} exited successfully during startup`
        );
        return { success: true, ...(planId == null ? {} : { planId }), earlyExit: true };
      }
      const logContents = fs.readFileSync(logFile.path, 'utf-8').trim();
      return {
        success: false,
        error:
          logContents ||
          (status.exitCode === null
            ? `tim ${args[0]} exited early from signal ${status.signalCode ?? 'unknown'}`
            : `tim ${args[0]} exited early with code ${status.exitCode}`),
      };
    }
  } catch (err) {
    closeLogFile();
    if (statusPath) {
      removeStatusFile(statusPath, logPrefix);
    }
    console.error(`${logPrefix} Failed to start ${describeCommand(args)} for ${targetLabel}`, err);
    return {
      success: false,
      error: `Failed to start tim ${args[0]}: ${err as Error}`,
    };
  }

  console.info(`${logPrefix} ${describeCommand(args)} for ${targetLabel} is running detached`);
  return { success: true, ...(planId == null ? {} : { planId }) };
}
