/**
 * @fileoverview Process spawning and management utilities for the llmutils codebase.
 * This module provides centralized process execution capabilities with logging,
 * debug support, and integration with both Git and Jujutsu version control systems.
 *
 * The module handles the complexity of process spawning while providing consistent
 * logging, error handling, and output formatting across the entire codebase. It
 * includes utilities for streaming output processing and version control operations.
 *
 * Key capabilities:
 * - Controlled process spawning with logging and debug support
 * - Streaming output processing with line splitting utilities
 * - Automatic Git/Jujutsu detection for commit operations
 * - Output suppression and redirection for quiet mode operations
 * - Promise caching utilities for expensive operations
 */

import type { FileSink, SpawnOptions } from 'bun';
import { debugLog, log, sendStructured, writeStderr, writeStdout } from '../logging.js';
import { runWithAgentName } from '../logging/adapter.js';
import { getUsingJj, hasUncommittedChanges } from './git.js';
import { debug, quiet, setDebug, setQuiet } from './process_state.js';
import type { StructuredMessage } from '../logging/structured_messages.js';
import { buildWorkspaceCommandEnv, type TimWorkspaceCommandEnvironmentOptions } from './env.js';
import {
  getCurrentSessionProcessOwner,
  type SessionExecutorLifecycle,
} from './session_process_control.js';
export { debug, quiet, setDebug, setQuiet };

/** The type of executor that may have spawned this process */
export type TimExecutorType = 'claude' | 'codex';

/**
 * Detects if the current process was spawned by a tim executor.
 * This checks for the TIM_EXECUTOR environment variable set by the parent process.
 *
 * @returns The executor type ('claude' or 'codex') if running under an executor, or null otherwise
 */
export function getParentExecutor(): TimExecutorType | null {
  const executor = process.env.TIM_EXECUTOR;
  if (executor === 'claude' || executor === 'codex') {
    return executor;
  }
  return null;
}

/**
 * Checks if the current process is running under any tim executor.
 *
 * @returns true if running under an executor, false otherwise
 */
export function isRunningUnderExecutor(): boolean {
  return getParentExecutor() !== null;
}

/**
 * Spawns a process with integrated logging and output control based on global flags.
 * This function automatically applies debug logging and quiet mode settings to the
 * spawned process, providing consistent behavior across the codebase.
 *
 * @param cmd - Array of command and arguments to execute
 * @param options - Bun spawn options for the process
 * @returns The spawned process instance
 */
export function logSpawn<
  T extends SpawnOptions.OptionsObject<
    SpawnOptions.Writable,
    SpawnOptions.Readable,
    SpawnOptions.Readable
  >,
>(cmd: string[], options?: T) {
  if (debug) {
    log(`[DEBUG] Executing: ${cmd.join(' ')}`);
    if (options?.cwd) {
      log(`[DEBUG] cwd: ${options.cwd}`);
    }
  }

  if (quiet) {
    let opts = options || ({} as T);
    if (opts.stdout !== 'pipe') {
      opts.stdout = 'ignore';
    }

    if (opts.stderr !== 'pipe') {
      opts.stderr = 'ignore';
    }

    if (opts.stdio) {
      if (opts.stdio[0] !== 'pipe') {
        opts.stdio[0] = 'ignore';
      }

      if (opts.stdio[1] !== 'pipe') {
        opts.stdio[1] = 'ignore';
      }
    }
  }

  return Bun.spawn(cmd, options);
}

/**
 * Spawns a process and streams its output to the console with optional formatting.
 * This function provides real-time output streaming with customizable formatters
 * for both stdout and stderr. It's useful for long-running processes where you
 * want to see output as it happens.
 *
 * @param cmd - Array of command and arguments to execute
 * @param options - Configuration options for execution and output formatting
 * @param options.cwd - Working directory for the process
 * @param options.env - Environment variables for the process
 * @param options.quiet - Suppress output to console (still captures for return value)
 * @param options.stdin - Optional input to send to the process
 * @param options.formatStdout - Optional formatter function for stdout chunks
 * @param options.formatStderr - Optional formatter function for stderr chunks
 * @returns Promise resolving to exit code and captured stdout/stderr
 */
export type SpawnAndLogOutputOptions = {
  cwd?: string;
  env?: Record<string, string>;
  timEnvironment?: TimWorkspaceCommandEnvironmentOptions;
  /** Apply trusted process-specific values after workspace environment rendering. */
  transformEnvironment?: (env: Record<string, string>) => Record<string, string>;
  /** Attribute streamed output to this agent. */
  agentName?: string;
  quiet?: boolean;
  stdin?: string;
  /**
   * Start the process in its own process group, so that the caller can stop it with its children.
   * The caller must also stop the group when tim exits.
   */
  detached?: boolean;
  formatStdout?: (output: string) => StructuredMessage | StructuredMessage[] | string;
  formatStderr?: (output: string) => string;
  /**
   * Kill the process if neither stdout nor stderr produce output for this many milliseconds.
   * This is primarily used by Codex runs to avoid hanging indefinitely on silent processes.
   */
  inactivityTimeoutMs?: number;
  /**
   * Kill the process if neither stdout nor stderr produce output for this many milliseconds
   * before the first output is seen. If omitted, uses inactivityTimeoutMs for the initial period.
   * This is useful for processes that may take longer to start up but should produce output
   * relatively quickly once started.
   */
  initialInactivityTimeoutMs?: number;
  /** Callback invoked when the process is killed due to inactivity. */
  onInactivityKill?: (signal: NodeJS.Signals) => void;
  /** Callback invoked for every stdout or stderr chunk. */
  onOutputActivity?: () => void | Promise<void>;
  /** Keep captured stdout in the result. Defaults to true. */
  captureStdout?: boolean;
  /** Keep captured stderr in the result. Defaults to true. */
  captureStderr?: boolean;
  /** Disable the inactivity kill while keeping output streaming enabled. */
  disableInactivityKill?: boolean;
  /** Callback invoked immediately after the process has been spawned. */
  onSpawn?: (pid: number) => void;
  /** Display label used when this process is registered as a session executor. */
  sessionProcessLabel?: string;
  /** Controls available for the registered session executor. */
  sessionProcessControl?: 'terminate' | 'both';
  /** Called after the registered process has been spawned and tracked. */
  onSessionProcessReady?: (lifecycle: SessionExecutorLifecycle) => void;
  /** When true, the SIGTSTP handler will not re-send SIGTSTP to actually suspend the process.
   * Used in tests to avoid suspending the test runner. */
  _skipSelfSuspend?: boolean;
};

/** The signal that ended a process. Bun gives the number when the signal has no known name. */
export type ProcessExitSignal = NodeJS.Signals | number;

export type SpawnAndLogOutputResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
  signal: ProcessExitSignal | null;
  killedByInactivity: boolean;
};

export type StreamingProcess = {
  pid: number;
  stdin: FileSink;
  result: Promise<SpawnAndLogOutputResult>;
  kill: (signal?: NodeJS.Signals) => void;
};

type SpawnOutputProcessingState = {
  result: Promise<SpawnAndLogOutputResult>;
  kill: (signal?: NodeJS.Signals) => void;
};

function setupOutputProcessing(
  proc: Bun.Subprocess<SpawnOptions.Writable, 'pipe', 'pipe'>,
  options?: SpawnAndLogOutputOptions
): SpawnOutputProcessingState {
  const inactivityTimeoutMs = options?.disableInactivityKill
    ? undefined
    : options?.inactivityTimeoutMs;
  const initialInactivityTimeoutMs = options?.initialInactivityTimeoutMs ?? inactivityTimeoutMs;
  const inactivitySignal: NodeJS.Signals = 'SIGTERM';
  let inactivityTimer: ReturnType<typeof setTimeout> | undefined;
  let killedByInactivity = false;
  let hasSeenOutput = false;

  const resetInactivityTimer = () => {
    if (!inactivityTimeoutMs) return;
    if (inactivityTimer) {
      clearTimeout(inactivityTimer);
    }
    // Use the initial timeout if we haven't seen output yet, otherwise use the regular timeout
    const timeout = hasSeenOutput ? inactivityTimeoutMs : initialInactivityTimeoutMs;
    if (!timeout) return;

    inactivityTimer = setTimeout(() => {
      killedByInactivity = true;
      proc.kill(inactivitySignal);
      options?.onInactivityKill?.(inactivitySignal);
    }, timeout);
  };

  const notifyOutputActivity = (): void => {
    if (options?.onOutputActivity === undefined) return;
    try {
      const result = options.onOutputActivity();
      void Promise.resolve(result).catch((error: unknown) => {
        debugLog('Process output activity callback failed: %s', error);
      });
    } catch (error) {
      debugLog('Process output activity callback failed: %s', error);
    }
  };

  const clearInactivityTimer = () => {
    if (inactivityTimer) {
      clearTimeout(inactivityTimer);
      inactivityTimer = undefined;
    }
  };

  // Forward termination signals to the child process so that killing the parent also kills children.
  const forwardSignal = (signal: NodeJS.Signals) => {
    try {
      proc.kill(signal);
    } catch {
      // Process may have already exited
    }
  };
  const handleForwardSigterm = () => forwardSignal('SIGTERM');
  const handleForwardSigint = () => forwardSignal('SIGINT');
  process.on('SIGTERM', handleForwardSigterm);
  process.on('SIGINT', handleForwardSigint);

  // Handle process suspension (Ctrl+Z) and resumption
  const handleSuspend = () => {
    debugLog('Process suspended, clearing inactivity timer');
    clearInactivityTimer();

    if (!options?._skipSelfSuspend) {
      // Remove handler to avoid recursion, then re-send SIGTSTP to actually suspend
      process.off('SIGTSTP', handleSuspend);
      process.kill(process.pid, 'SIGTSTP');
    }
  };

  const handleResume = () => {
    debugLog('Process resumed, restarting inactivity timer');
    if (!options?._skipSelfSuspend) {
      // Re-add the SIGTSTP handler for next suspension
      process.on('SIGTSTP', handleSuspend);
    }
    resetInactivityTimer();
  };

  if (inactivityTimeoutMs) {
    process.on('SIGTSTP', handleSuspend);
    process.on('SIGCONT', handleResume);
  }

  // Start the inactivity timer immediately in case the child never writes output
  resetInactivityTimer();

  const result = (async (): Promise<SpawnAndLogOutputResult> => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const captureStdout = options?.captureStdout !== false;
    const captureStderr = options?.captureStderr !== false;

    async function readStdout() {
      const stdoutDecoder = new TextDecoder();
      for await (const value of proc.stdout) {
        const rawOutput = stdoutDecoder.decode(value, { stream: true });

        const processOutput = (): void => {
          if (options?.formatStdout) {
            const formatted = options.formatStdout(rawOutput);
            if (typeof formatted === 'string') {
              if (captureStdout) stdout.push(formatted);
              if (!options?.quiet) {
                writeStdout(formatted);
              }
            } else {
              const messages = Array.isArray(formatted) ? formatted : [formatted];
              // Keep returned stdout as raw process output for downstream parsers.
              if (captureStdout) stdout.push(rawOutput);
              for (const message of messages) {
                if (!options?.quiet) {
                  sendStructured(message);
                }
              }
            }
          } else {
            if (captureStdout) stdout.push(rawOutput);
            if (!options?.quiet) {
              writeStdout(rawOutput);
            }
          }
        };
        if (options?.agentName) {
          runWithAgentName(options.agentName, processOutput);
        } else {
          processOutput();
        }

        // Activity observed; mark output seen and reset inactivity timer
        hasSeenOutput = true;
        resetInactivityTimer();
        notifyOutputActivity();
      }
    }

    async function readStderr() {
      const stderrDecoder = new TextDecoder();
      for await (const value of proc.stderr) {
        let output = stderrDecoder.decode(value, { stream: true });

        const processOutput = (): void => {
          if (options?.formatStderr) {
            output = options.formatStderr(output);
          }

          if (captureStderr) stderr.push(output);
          if (!options?.quiet) {
            writeStderr(output);
          }
        };
        if (options?.agentName) {
          runWithAgentName(options.agentName, processOutput);
        } else {
          processOutput();
        }

        // Activity observed; mark output seen and reset inactivity timer
        hasSeenOutput = true;
        resetInactivityTimer();
        notifyOutputActivity();
      }
    }

    try {
      await Promise.all([readStdout(), readStderr()]);
      debugLog('finished reading output');

      const exitCode = await proc.exited;
      const signal = proc.signalCode;
      debugLog('exit code', exitCode, 'signal', signal);

      return {
        exitCode,
        stdout: stdout.join(''),
        stderr: stderr.join(''),
        signal,
        killedByInactivity,
      };
    } finally {
      clearInactivityTimer();

      // Clean up signal forwarding listeners
      process.off('SIGTERM', handleForwardSigterm);
      process.off('SIGINT', handleForwardSigint);

      // Clean up suspension listeners
      if (inactivityTimeoutMs) {
        process.off('SIGTSTP', handleSuspend);
        process.off('SIGCONT', handleResume);
      }
    }
  })();

  return {
    result,
    kill: (signal?: NodeJS.Signals) => {
      proc.kill(signal);
    },
  };
}

type TrackedSpawnContext = {
  proc: Bun.Subprocess<SpawnOptions.Writable, 'pipe', 'pipe'>;
  trackResult: (result: Promise<SpawnAndLogOutputResult>) => Promise<SpawnAndLogOutputResult>;
};

/**
 * Performs the lifecycle work shared by both public output-spawn functions.
 * The caller still controls stdio and the returned shape, while this helper
 * owns registration, environment propagation, spawn failure cleanup, and
 * result/exit reporting.
 */
async function spawnTrackedProcess<T>(
  cmd: string[],
  options: SpawnAndLogOutputOptions | undefined,
  stdio: ['pipe' | 'ignore', 'pipe', 'pipe'],
  start: (context: TrackedSpawnContext) => T
): Promise<T> {
  const sessionOwner = getCurrentSessionProcessOwner();
  const lifecycle = options?.sessionProcessLabel
    ? sessionOwner?.prepareExecutor({
        label: options.sessionProcessLabel,
        command: cmd.join(' '),
        control: options.sessionProcessControl,
      })
    : undefined;
  let spawned = false;
  let spawnedProcess:
    | { kill: (signal?: NodeJS.Signals) => void; exited: Promise<number> }
    | undefined;

  const trackResult = (
    result: Promise<SpawnAndLogOutputResult>
  ): Promise<SpawnAndLogOutputResult> =>
    result.then(
      (value) => {
        lifecycle?.markExited(value);
        return value;
      },
      async (error) => {
        try {
          spawnedProcess?.kill('SIGTERM');
          await spawnedProcess?.exited;
        } catch {
          // The child may already have exited while output processing failed.
        }
        lifecycle?.markExited();
        throw error;
      }
    );

  try {
    const env = await buildWorkspaceCommandEnv(
      options?.cwd,
      {
        ...options?.env,
        ...lifecycle?.environment,
      },
      {
        timEnvironment: options?.timEnvironment,
        transformEnvironment: options?.transformEnvironment,
      }
    );
    const proc = Bun.spawn(cmd, {
      cwd: options?.cwd,
      env,
      stdio,
      detached: options?.detached,
    });
    spawned = true;
    spawnedProcess = proc;
    lifecycle?.markSpawned(proc);
    options?.onSpawn?.(proc.pid);
    const result = start({ proc, trackResult });
    if (lifecycle) {
      options?.onSessionProcessReady?.(lifecycle);
    }
    return result;
  } catch (error) {
    if (spawned) {
      try {
        spawnedProcess?.kill('SIGTERM');
      } catch {
        // The child may already have exited.
      }
      lifecycle?.markExited();
    } else {
      lifecycle?.markSpawnFailed();
    }
    throw error;
  }
}

export async function spawnWithStreamingIO(
  cmd: string[],
  options?: SpawnAndLogOutputOptions
): Promise<StreamingProcess> {
  debugLog('Running', cmd, options);
  return spawnTrackedProcess(cmd, options, ['pipe', 'pipe', 'pipe'], ({ proc, trackResult }) => {
    if (!proc.stdin || typeof proc.stdin === 'number') {
      throw new Error('Failed to create stdin pipe for spawned process');
    }
    const outputProcessing = setupOutputProcessing(proc, options);
    return {
      pid: proc.pid,
      stdin: proc.stdin,
      result: trackResult(outputProcessing.result),
      kill: outputProcessing.kill,
    };
  });
}

/**
 * Writes the full input and closes stdin. A process can exit, or close its stdin, before it reads
 * the input. That is not an error here: the exit code tells whether the process succeeded.
 */
async function writeAllToStdin(stdin: StreamingProcess['stdin'], input: string): Promise<void> {
  try {
    await stdin.write(input);
    await stdin.end();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPIPE') {
      throw error;
    }
  }
}

export async function spawnAndLogOutput(
  cmd: string[],
  options?: SpawnAndLogOutputOptions
): Promise<SpawnAndLogOutputResult> {
  if (options?.stdin !== undefined) {
    const streaming = await spawnWithStreamingIO(cmd, options);
    const [result] = await Promise.all([
      streaming.result,
      writeAllToStdin(streaming.stdin, options.stdin),
    ]);
    return result;
  }

  debugLog('Running', cmd, options);
  if (!options?.quiet) {
    log(`> ${cmd.join(' ')}`);
  }
  return spawnTrackedProcess(cmd, options, ['ignore', 'pipe', 'pipe'], ({ proc, trackResult }) =>
    trackResult(setupOutputProcessing(proc, options).result)
  );
}

/**
 * Creates a stateful line splitter function for processing streaming text output.
 * The returned function handles partial lines across multiple chunks, ensuring
 * that lines are only emitted when complete. This is essential for processing
 * streaming output where chunks may not align with line boundaries.
 *
 * @returns A function that takes string chunks and returns complete lines
 */
export function createLineSplitter(): (input: string) => string[] {
  let fragment: string = '';

  return function splitLines(input: string): string[] {
    // Prepend any existing fragment to the input
    const fullInput = fragment + input;
    // Split on newlines
    const lines = fullInput.split('\n');
    // Last element is the new fragment (empty if input ends with newline)
    fragment = lines.pop() || '';
    // Return complete lines
    return lines;
  };
}

/**
 * Commits all changes to the repository using the appropriate version control system.
 * This function automatically detects whether the repository uses Git or Jujutsu (jj)
 * and executes the correct commit command with the provided message.
 *
 * For Git repositories, stages tracked/untracked changes with `git add -A`
 * before committing them with `git commit -m`.
 * For Jujutsu repositories, uses `jj commit -m` (jj automatically includes all changes).
 *
 * @param message - The commit message to use
 * @param cwd - Optional working directory for the commit operation
 * @returns Promise resolving to the exit code of the commit command (0 for success)
 */
export async function commitAll(message: string, cwd?: string): Promise<number> {
  if (!(await hasUncommittedChanges(cwd))) {
    return 0;
  }

  const usingJj = await getUsingJj(cwd);

  if (usingJj) {
    return await logSpawn(['jj', 'commit', '-m', message], {
      cwd,
      stdio: ['ignore', 'inherit', 'inherit'],
    }).exited;
  } else {
    const addExitCode = await logSpawn(['git', 'add', '-A'], {
      cwd,
      stdio: ['ignore', 'inherit', 'inherit'],
    }).exited;
    if (addExitCode !== 0) {
      return addExitCode;
    }

    return await logSpawn(['git', 'commit', '-m', message], {
      cwd,
      stdio: ['ignore', 'inherit', 'inherit'],
    }).exited;
  }
}

/**
 * Type representing a value that may or may not be awaited from a Promise.
 * Used for promise caching where values might be stored as resolved or unresolved.
 */
export type MaybeAwaited<T extends Promise<any>> = Awaited<T> | T;

/**
 * Caches the result of expensive promise-returning functions to avoid redundant work.
 * This utility function helps optimize performance by storing computed results and
 * returning cached values for subsequent calls with the same key.
 *
 * @param cache - Map to store cached results with string keys
 * @param key - Unique key to identify the cached result
 * @param fn - Function that returns a Promise to compute the result
 * @returns Promise resolving to the cached or computed result
 */
export async function cachePromise<T extends Promise<any>>(
  cache: Map<string, MaybeAwaited<T>>,
  key: string,
  fn: () => T
): Promise<T> {
  let p = cache.get(key);
  if (p) return p;

  let result = await fn();
  cache.set(key, result);
  return result;
}

export type FnCache<T extends (...args: any[]) => any> = Map<string, MaybeAwaited<ReturnType<T>>>;
