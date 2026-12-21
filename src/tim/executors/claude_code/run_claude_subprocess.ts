/**
 * @fileoverview Shared infrastructure for running Claude Code as a subprocess.
 *
 * This module consolidates the common execution patterns used by both:
 * - `executeWithClaude()` in `tim subagent` command
 * - `executeReviewMode()` in `ClaudeCodeExecutor`
 *
 * It handles: allowed tools setup, permissions MCP, tunnel server,
 * CLI arg construction, subprocess spawning, stdout parsing, and cleanup.
 */

import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs/promises';
import { debugLog, error, log, sendStructured, warn } from '../../../logging.js';
import { spawnWithStreamingIO, type StreamingProcess } from '../../../common/process.js';
import {
  getCurrentSessionProcessOwner,
  type SessionExecutorLifecycle,
} from '../../../common/session_process_control.js';
import type { TimWorkspaceCommandEnvironmentOptions } from '../../../common/env.js';
import {
  withAgentEnvironmentIdentity,
  type AgentEnvironmentIdentity,
} from '../../agent_messaging/environment.js';
import {
  normalizeSubprocessMonitorRules,
  startSubprocessMonitor,
  type SubprocessMonitorHandle,
} from '../../../common/subprocess_monitor.js';
import type { FormattedClaudeMessage } from './format.js';
import { createClaudeOutputStreamFormatter } from './output_stream_formatter.js';
import { executeWithTerminalInput } from './terminal_input_lifecycle.js';
import { createOrderedClaudeCleanup } from './claude_execution_cleanup.js';
import { PersistentClaudeSessionRuntime } from './persistent_claude_session.js';
import { safeEndStdin } from './streaming_input.js';
import { loadClaudeProjectPermissionSettings } from './project_permission_settings.js';
import { isTunnelActive } from '../../../logging/tunnel_client.js';
import { createExecutorTunnelServer, type TunnelServer } from '../../../logging/tunnel_server.js';
import { createPromptRequestHandler } from '../../../logging/tunnel_prompt_handler.js';
import { TIM_OUTPUT_SOCKET } from '../../../logging/tunnel_protocol.js';
import { getRepositoryIdentity } from '../../assignments/workspace_identifier.js';
import { getDatabase } from '../../db/database.js';
import { getPermissions } from '../../db/permission.js';
import { getOrCreateProject } from '../../db/project.js';
import type { AgentProviderLifecycleObserver } from '../../agent_messaging/agent_manager_types.js';
import type {
  ClaudeAgentToolContext,
  ClaudePermissionPromptCoordinator,
} from './claude_mcp_protocol.js';
import {
  applyClaudeMcpLaunchArgs,
  prepareClaudeMcpLaunch,
  type ClaudeMcpLaunchResult,
} from './claude_mcp_launch.js';
import type { TimConfig } from '../../configSchema.js';
import type { AgentProcessLabel } from '../../agent_messaging/agent_process_labels.js';
import type {
  ClaudePersistentAgentLaunchHandle,
  ClaudePersistentAgentMode,
} from './persistent_agent_contract.js';
import { isRecognizedClaudeModel, parseClaudeModel } from './model.js';
const DEFAULT_CLAUDE_MODEL = 'opus';

const JS_TASK_RUNNERS = ['npm', 'pnpm', 'yarn', 'bun'];

/**
 * Returns the canonical default allowed tools list for Claude Code subprocesses.
 * This is the single source of truth, eliminating duplication across callers.
 */
export function getDefaultAllowedTools(): string[] {
  return [
    'Read',
    'Edit',
    'MultiEdit',
    'Write',
    'Glob',
    'Grep',
    'WebFetch',
    'WebSearch',
    'Bash(cat:*)',
    'Bash(cd:*)',
    'Bash(cp:*)',
    'Bash(find:*)',
    'Bash(grep:*)',
    'Bash(ls:*)',
    'Bash(mkdir:*)',
    'Bash(mv:*)',
    'Bash(pwd)',
    'Bash(rg:*)',
    'Bash(sed:*)',
    'Bash(awk:*)',
    'Bash(rm test-:*)',
    'Bash(rm -f test-:*)',
    'Bash(git diff:*)',
    'Bash(git status:*)',
    'Bash(git log:*)',
    'Bash(git commit:*)',
    'Bash(git add:*)',
    'Bash(jj diff:*)',
    'Bash(jj status)',
    'Bash(jj log:*)',
    'Bash(jj commit:*)',
    'Bash(jj bookmark move:*)',
    ...JS_TASK_RUNNERS.flatMap((name) => [
      `Bash(${name} test:*)`,
      `Bash(${name} run build:*)`,
      `Bash(${name} run check:*)`,
      `Bash(${name} run typecheck:*)`,
      `Bash(${name} run lint:*)`,
      `Bash(${name} install)`,
      `Bash(${name} add:*)`,
    ]),
    'Bash(cargo add:*)',
    'Bash(cargo build)',
    'Bash(cargo test:*)',
    'Bash(tim add:*)',
    'Bash(tim review:*)',
    'Bash(tim set-task-done:*)',
    'Bash(tim subagent:*)',
    'Bash(tim tools update-plan-tasks:*)',
  ];
}

/**
 * Builds the final allowed tools list by merging defaults, config additions,
 * shared permissions, and filtering out disallowed tools.
 */
export function buildAllowedToolsList(options: {
  includeDefaultTools?: boolean;
  configAllowedTools?: string[];
  extraAllowedTools?: string[];
  disallowedTools?: string[];
  sharedPermissions?: string[];
}): string[] {
  const defaultTools = (options.includeDefaultTools ?? true) ? getDefaultAllowedTools() : [];
  let tools = [
    ...defaultTools,
    ...(options.configAllowedTools ?? []),
    ...(options.extraAllowedTools ?? []),
    ...(options.sharedPermissions ?? []),
  ];
  if (options.disallowedTools) {
    const disallowed = options.disallowedTools;
    tools = tools.filter((t) => !disallowed.includes(t));
  }
  return tools;
}

export interface ClaudeCodeSubprocessOptions {
  /** Allow all tools without permission prompts (e.g., from config or env) */
  allowAllTools?: boolean;
  /** Whether to include the default allowed tools list */
  includeDefaultTools?: boolean;
  /** Extra tools to allow beyond the defaults */
  allowedTools?: string[];
  /** Additional tools requested by the caller for this execution only */
  extraAllowedTools?: string[];
  /** Tools to remove from the allowed list */
  disallowedTools?: string[];
  /** Path to an MCP config file to pass to Claude */
  mcpConfigFile?: string;
  /** Reasoning effort to pass to Claude via --effort */
  reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /** Permissions MCP configuration */
  permissionsMcp?: {
    enabled?: boolean;
    defaultResponse?: 'yes' | 'no';
    timeout?: number;
    autoApproveCreatedFileDeletion?: boolean;
  };
  /** Trusted parent-bound Claude agent tools for this execution. */
  agentToolContext?: ClaudeAgentToolContext;
  /** Root-owned coordinator for interactive permission requests. */
  permissionPromptCoordinator?: ClaudePermissionPromptCoordinator;
}

export interface RunClaudeSubprocessOptions {
  /** Existing one-shot behavior. Omitted means one-shot for compatibility. */
  mode?: 'one-shot';

  /** The prompt to send to Claude */
  prompt: string;

  /** Working directory for the subprocess */
  cwd: string;

  /** Claude Code executor options */
  claudeCodeOptions: ClaudeCodeSubprocessOptions;

  /** Effective tim configuration for subprocess monitoring and related runtime behavior. */
  timConfig?: TimConfig;

  /** Project environment rendering options for the subprocess. */
  timEnvironment?: TimWorkspaceCommandEnvironmentOptions;

  /** Trusted agent identity applied after all workspace environment layers. */
  agentEnvironmentIdentity?: AgentEnvironmentIdentity;

  /** Whether the caller is running in non-interactive mode */
  noninteractive: boolean;

  /** Whether to enable live terminal input forwarding to the subprocess */
  terminalInput?: boolean;

  /** Model to use (e.g., 'opus', 'sonnet') */
  model?: string;

  /** Label used in error/timeout messages (e.g., 'subagent', 'review') */
  label: string;

  /** Inactivity timeout in milliseconds. Defaults to 30 * 60 * 1000 (30 min). */
  inactivityTimeoutMs?: number;

  /** Initial inactivity timeout in ms. Defaults to 2 * 60 * 1000 (2 min). */
  initialInactivityTimeoutMs?: number;

  /**
   * Additional CLI args to pass to the claude subprocess.
   * For example, ['--json-schema', schemaString] for review mode.
   */
  extraArgs?: string[];

  /**
   * Additional access directories to pass via --add-dir.
   */
  extraAccessDirs?: string[];

  /**
   * Tracked files set for permissions MCP auto-approval of created file deletion.
   * If not provided, a fresh Set is created internally.
   */
  trackedFiles?: Set<string>;

  /**
   * Callback to process each batch of formatted stdout messages.
   * Called with the array of FormattedClaudeMessage from each stdout chunk.
   * Callers use this to extract their specific output data.
   */
  processFormattedMessages: (messages: FormattedClaudeMessage[]) => void;

  /** Whether to log model selection. Defaults to false. */
  logModelSelection?: boolean;

  /**
   * Optional Claude executable path used by local stream-json integration
   * tests. Production callers leave this unset and continue to run `claude`.
   */
  claudeExecutable?: string;
}

/**
 * Explicit persistent-agent options. This is kept separate from
 * RunClaudeSubprocessOptions so existing one-shot callers do not receive a
 * persistent-handle union as the runner is migrated in a later task.
 */
export interface ClaudePersistentAgentRunOptions extends Omit<RunClaudeSubprocessOptions, 'mode'> {
  readonly mode: ClaudePersistentAgentMode;
  /** Provider output activity callback consumed by the lifecycle owner. */
  readonly onOutputActivity?: () => void | Promise<void>;
  /** Optional named process-tree label supplied by AgentManager. */
  readonly processLabel?: AgentProcessLabel;
  /** Observer installed before provider startup so AgentManager sees lifecycle events. */
  readonly lifecycleObserver?: AgentProviderLifecycleObserver;
  /** Optional short drain grace used by deterministic local integration tests. */
  readonly persistentTurnGraceMs?: number;
}

/** The complete Claude option surface used by the future provider launcher. */
export type ClaudeSubprocessExecutionOptions =
  | RunClaudeSubprocessOptions
  | ClaudePersistentAgentRunOptions;

/** The result type returned by the future persistent launch branch. */
export type ClaudePersistentAgentLaunchResult = ClaudePersistentAgentLaunchHandle;

export interface RunClaudeSubprocessResult {
  /** Whether a successful result message was accepted as final completion. */
  acceptedFinalResult: boolean;
  /** Whether the process was killed by timeout */
  killedByTimeout: boolean;
  /** The exit code of the subprocess */
  exitCode: number;
  /** Whether killed by inactivity (from spawnWithStreamingIO) */
  killedByInactivity: boolean;
}

/**
 * Loads shared permissions from cross-worktree storage.
 */
async function loadSharedPermissions(): Promise<string[]> {
  try {
    const identity = await getRepositoryIdentity();
    const db = getDatabase();
    const project = getOrCreateProject(db, identity.repositoryId, {
      origin: 'discovered',
      remoteUrl: identity.remoteUrl,
    });
    return getPermissions(db, project.id).allow;
  } catch (err) {
    debugLog('Could not load shared permissions:', err);
    return [];
  }
}

/**
 * Runs a Claude Code subprocess with the standard setup pattern:
 * permissions MCP, tunnel server, CLI args, streaming stdout parsing, and cleanup.
 */
export function runClaudeSubprocess(
  options: RunClaudeSubprocessOptions
): Promise<RunClaudeSubprocessResult>;
export function runClaudeSubprocess(
  options: ClaudePersistentAgentRunOptions
): Promise<ClaudePersistentAgentLaunchResult>;
export async function runClaudeSubprocess(
  options: ClaudeSubprocessExecutionOptions
): Promise<RunClaudeSubprocessResult | ClaudePersistentAgentLaunchResult> {
  const {
    prompt,
    cwd,
    claudeCodeOptions,
    noninteractive,
    terminalInput,
    model,
    label,
    extraArgs,
    extraAccessDirs,
    processFormattedMessages,
    logModelSelection,
  } = options;
  const parsedModel = parseClaudeModel(model);
  const persistentAgent = options.mode === 'persistent-agent';

  const inactivityTimeoutMs = options.inactivityTimeoutMs ?? 30 * 60 * 1000;
  const initialInactivityTimeoutMs = options.initialInactivityTimeoutMs ?? 2 * 60 * 1000;
  const trackedFiles = options.trackedFiles ?? new Set<string>();
  // Capture the owner that created this exact executor before any asynchronous
  // setup. Force control must use this owner and the lifecycle's opaque
  // process ID; it must never fall back to the child PID or display label.
  const sessionProcessOwner = persistentAgent ? getCurrentSessionProcessOwner() : undefined;

  // Validate subprocess monitor rules up front, before any resource allocation,
  // so a bad regex fails cleanly without leaking permissions MCP or tunnel resources.
  const subprocessMonitorRules = options.timConfig?.subprocessMonitor?.rules;
  if (subprocessMonitorRules?.length) {
    normalizeSubprocessMonitorRules(subprocessMonitorRules);
  }

  // Resolve allowAllTools
  let allowAllTools = claudeCodeOptions.allowAllTools;
  if (allowAllTools == null) {
    const allowAllToolsValue = process.env.ALLOW_ALL_TOOLS ?? 'false';
    allowAllTools = ['true', '1'].includes(allowAllToolsValue.toLowerCase());
  }

  // Load shared permissions and build final tools list
  const sharedPermissions = await loadSharedPermissions();
  const baseAllowedTools = buildAllowedToolsList({
    includeDefaultTools: claudeCodeOptions.includeDefaultTools,
    configAllowedTools: claudeCodeOptions.allowedTools,
    extraAllowedTools: claudeCodeOptions.extraAllowedTools,
    disallowedTools: claudeCodeOptions.disallowedTools,
    sharedPermissions,
  });

  // Approval prompting and trusted agent tools are independent capabilities.
  let interactiveApprovalEnabled = claudeCodeOptions.permissionsMcp?.enabled === true;
  if (process.env.CLAUDE_CODE_MCP) {
    interactiveApprovalEnabled = process.env.CLAUDE_CODE_MCP === 'true';
  }
  const agentToolContext = claudeCodeOptions.agentToolContext;
  let mcpLaunch: ClaudeMcpLaunchResult;
  try {
    mcpLaunch = await prepareClaudeMcpLaunch({
      cwd,
      allowedTools: baseAllowedTools,
      mcpConfigFile: claudeCodeOptions.mcpConfigFile,
      interactiveApprovalRequested: interactiveApprovalEnabled,
      allowAllTools,
      noninteractive,
      disallowedTools: claudeCodeOptions.disallowedTools,
      permissionsMcp: claudeCodeOptions.permissionsMcp,
      trackedFiles,
      agentToolContext,
      permissionPromptCoordinator: claudeCodeOptions.permissionPromptCoordinator,
    });
  } catch (err) {
    if (agentToolContext !== undefined || claudeCodeOptions.mcpConfigFile !== undefined) throw err;
    error(`Could not set up permissions MCP for ${label}:`, err);
    mcpLaunch = {
      capabilities: {
        interactiveApprovalEnabled: false,
        agentToolsEnabled: false,
        endSessionToolEnabled: false,
        showImageToolEnabled: false,
        internalMcpNeeded: false,
        agentToolIds: [],
      },
      allowedTools: baseAllowedTools,
    };
  }
  const { capabilities } = mcpLaunch;
  interactiveApprovalEnabled = capabilities.interactiveApprovalEnabled;
  const allowedTools = mcpLaunch.allowedTools;
  const permissionsMcpCleanup = mcpLaunch.cleanup;
  const permissionsMcpTempDir = mcpLaunch.tempDir;

  // Set up tunneling for intermediate output
  let acceptedFinalResult = false;
  let killedByTimeout = false;
  let terminalInputResult: ReturnType<typeof executeWithTerminalInput> | undefined;
  let monitorHandle: SubprocessMonitorHandle | undefined;
  let streaming: StreamingProcess | undefined;
  let tunnelServer: TunnelServer | undefined;
  let tunnelTempDir: string | undefined;
  let sessionProcessLifecycle: SessionExecutorLifecycle | undefined;
  let persistentRuntime: PersistentClaudeSessionRuntime | undefined;
  const cleanupState = createOrderedClaudeCleanup([
    (): void => terminalInputResult?.cleanup(),
    (): void => {
      if (persistentRuntime !== undefined) {
        persistentRuntime.clearProcessLifecycleHandler();
      } else {
        sessionProcessLifecycle?.setGracefulEndHandler(undefined);
      }
    },
    (): void => monitorHandle?.stop(),
    (): void => tunnelServer?.close(),
    async (): Promise<void> => {
      if (!permissionsMcpTempDir && tunnelTempDir !== undefined) {
        await fs.rm(tunnelTempDir, { recursive: true, force: true });
      }
    },
    async (): Promise<void> => {
      await permissionsMcpCleanup?.();
    },
  ]);
  const cleanup = (): Promise<void> => cleanupState.cleanup();

  try {
    // Reuse the permissions MCP temp dir if available, otherwise create a
    // separate output tunnel directory. This is inside the guarded setup so a
    // failure here still releases a successfully-created MCP bridge.
    tunnelTempDir =
      permissionsMcpTempDir ?? (await fs.mkdtemp(path.join(os.tmpdir(), `tim-${label}-`)));
    const tunnelSocketPath = path.join(tunnelTempDir, 'output.sock');
    if (!isTunnelActive()) {
      try {
        const promptHandler = createPromptRequestHandler();
        tunnelServer = await createExecutorTunnelServer(tunnelSocketPath, {
          onPromptRequest: promptHandler,
        });
      } catch (err) {
        debugLog(`Could not create tunnel server for ${label} output forwarding:`, err);
      }
    }

    const args = [
      options.claudeExecutable ?? 'claude',
      '--no-session-persistence',
      '--permission-mode',
      'auto',
    ];

    applyClaudeMcpLaunchArgs(args, mcpLaunch, claudeCodeOptions.mcpConfigFile);

    // Claude ignores project permissions in untrusted directories, but applies them from --settings.
    const projectPermissionSettings = await loadClaudeProjectPermissionSettings(options.cwd);
    if (projectPermissionSettings) {
      args.push('--settings', projectPermissionSettings);
    }

    // Add allowed tools
    if (allowedTools.length && !allowAllTools) {
      args.push('--allowedTools', allowedTools.join(','));
    }

    if (allowAllTools) {
      args.push('--dangerously-skip-permissions');
    }

    if (claudeCodeOptions.disallowedTools) {
      args.push('--disallowedTools', claudeCodeOptions.disallowedTools.join(','));
    }

    // Extra access directories
    if (extraAccessDirs) {
      for (const dir of extraAccessDirs) {
        args.push('--add-dir', dir);
      }
    }

    // Model selection
    const modelToUse = parsedModel.model;
    if (isRecognizedClaudeModel(modelToUse)) {
      if (logModelSelection) {
        log(`Using model: ${modelToUse}\n`);
      }
      args.push('--model', modelToUse);
    } else {
      if (logModelSelection) {
        log(`Using default model: ${DEFAULT_CLAUDE_MODEL}\n`);
      }
      args.push('--model', DEFAULT_CLAUDE_MODEL);
    }

    const reasoningEffort = parsedModel.reasoningEffort ?? claudeCodeOptions.reasoningEffort;
    if (reasoningEffort) {
      args.push('--effort', reasoningEffort);
    }

    // Streaming JSON I/O
    args.push('--verbose', '--output-format', 'stream-json', '--input-format', 'stream-json');

    // Extra args (e.g., --json-schema for review mode)
    if (extraArgs) {
      args.push(...extraArgs);
    }

    if (logModelSelection) {
      log(`Interactive permissions MCP is`, interactiveApprovalEnabled ? 'enabled' : 'disabled');
    }

    const sessionProcessLabel =
      persistentAgent && options.processLabel !== undefined
        ? options.processLabel
        : `Claude ${label}`;
    persistentRuntime = persistentAgent
      ? new PersistentClaudeSessionRuntime({
          label,
          processLabel: sessionProcessLabel as AgentProcessLabel,
          debugLog,
          sendStructured,
          agentName: options.agentEnvironmentIdentity?.name,
          onOutputActivity: options.onOutputActivity,
          sessionProcessOwner,
          lifecycleObserver: options.lifecycleObserver,
        })
      : undefined;
    const streamFormatter = createClaudeOutputStreamFormatter(modelToUse);

    streaming = await spawnWithStreamingIO(args, {
      sessionProcessLabel,
      sessionProcessControl: 'both',
      onSessionProcessReady: (lifecycle) => {
        if (persistentRuntime !== undefined) {
          persistentRuntime.attachProcessLifecycle(lifecycle);
        } else {
          sessionProcessLifecycle = lifecycle;
          lifecycle.setGracefulEndHandler(() => terminalInputResult?.endSession?.());
        }
      },
      env: {
        CLAUDECODE: '',
        TIM_EXECUTOR: 'claude',
        TIM_NOTIFY_SUPPRESS: '1',
        TMPDIR: '/tmp/claude/',
        ...(tunnelServer && tunnelSocketPath ? { [TIM_OUTPUT_SOCKET]: tunnelSocketPath } : {}),
        ANTHROPIC_API_KEY: process.env.CLAUDE_API ? (process.env.ANTHROPIC_API_KEY ?? '') : '',
        CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: 'true',
      },
      agentName: options.agentEnvironmentIdentity?.name,
      timEnvironment: options.timEnvironment,
      transformEnvironment: options.agentEnvironmentIdentity
        ? (env: Record<string, string>): Record<string, string> =>
            withAgentEnvironmentIdentity(env, options.agentEnvironmentIdentity!)
        : undefined,
      cwd,
      inactivityTimeoutMs,
      initialInactivityTimeoutMs,
      disableInactivityKill: persistentAgent,
      onInactivityKill: () => {
        killedByTimeout = true;
        error(
          `Claude ${label} timed out after ${Math.round(inactivityTimeoutMs / 60000)} minutes; terminating.`
        );
      },
      onOutputActivity: persistentRuntime
        ? () => persistentRuntime?.notifyOutputActivity()
        : undefined,
      ...(persistentAgent ? { captureStdout: false, captureStderr: false } : {}),
      formatStdout: (output) => {
        if (cleanupState.started || persistentRuntime?.isReleasing) return '';
        const { formattedResults, structuredMessages } = streamFormatter.formatChunk(output);

        // Track complete lifecycle messages and file paths for this execution.
        for (const formatted of formattedResults) {
          if (persistentRuntime !== undefined) {
            persistentRuntime.observeFormattedMessage(formatted);
          } else {
            terminalInputResult?.observeFormattedMessage(formatted);
            if (formatted.type === 'result') {
              terminalInputResult?.onResultMessage(
                formatted.resultInfo?.success !== false,
                formatted.resultText
              );
            }
          }
          if (formatted.filePaths) {
            for (const filePath of formatted.filePaths) {
              const absolutePath = path.isAbsolute(filePath)
                ? filePath
                : path.resolve(cwd, filePath);
              trackedFiles.add(absolutePath);
            }
          }
        }

        // Let the caller extract mode-specific data
        processFormattedMessages(formattedResults);

        if (!persistentAgent) return structuredMessages.length > 0 ? structuredMessages : '';
        return persistentRuntime?.filterStructuredMessages(structuredMessages) ?? '';
      },
    });

    if (subprocessMonitorRules?.length) {
      monitorHandle = startSubprocessMonitor({
        rootPid: streaming.pid,
        rules: subprocessMonitorRules,
        pollIntervalSeconds: options.timConfig?.subprocessMonitor?.pollIntervalSeconds,
        logger: { warn },
      });
    }

    terminalInputResult = executeWithTerminalInput({
      streaming,
      prompt,
      sendStructured,
      debugLog,
      errorLog: error,
      log,
      label,
      tunnelServer,
      terminalInputEnabled: terminalInput === true,
      tunnelForwardingEnabled: isTunnelActive(),
      persistentAgent: persistentAgent
        ? {
            initialPrompt: prompt,
            onTurnComplete: (successful, generation, resultText): void => {
              persistentRuntime?.notifyTurnComplete(successful, generation, resultText);
            },
            ...(options.persistentTurnGraceMs === undefined
              ? {}
              : { graceMs: options.persistentTurnGraceMs }),
          }
        : undefined,
    });

    if (persistentAgent) {
      if (persistentRuntime === undefined) {
        throw new Error('Persistent Claude runner did not create its session runtime');
      }
      const persistentStreaming = streaming;
      persistentRuntime.attach(terminalInputResult, cleanup, async (): Promise<void> => {
        persistentStreaming.kill('SIGTERM');
        await persistentStreaming.result;
      });
      persistentRuntime.startCompletion(terminalInputResult.resultPromise);
      await persistentRuntime.ready;
      if (persistentRuntime.providerState === 'failed') {
        const launchError = persistentRuntime.input.inputWriter.lastError;
        throw launchError instanceof Error
          ? launchError
          : new Error(`Claude ${label} persistent input failed during launch`);
      }
      return persistentRuntime.createHandle();
    }

    const result = await terminalInputResult.resultPromise;
    acceptedFinalResult = terminalInputResult.acceptedSuccessfulFinalResult();

    await cleanup();

    return {
      acceptedFinalResult,
      killedByTimeout,
      exitCode: result.exitCode,
      killedByInactivity: result.killedByInactivity ?? false,
    };
  } catch (error) {
    if (streaming !== undefined && terminalInputResult === undefined) {
      try {
        safeEndStdin(streaming.stdin, debugLog);
        streaming.kill('SIGTERM');
      } catch (cleanupError) {
        debugLog(`Claude ${label} startup cleanup failed:`, cleanupError);
      }
    } else if (streaming !== undefined && persistentAgent) {
      try {
        // The persistent input controller owns stdin once it exists. Its
        // cleanup path has already closed the sink; only terminate the child
        // here so a failed launch cannot leave a live provider behind.
        streaming.kill('SIGTERM');
      } catch (cleanupError) {
        debugLog(`Claude ${label} startup process termination failed:`, cleanupError);
      }
    }
    try {
      await cleanup();
    } catch (cleanupError) {
      debugLog(`Claude ${label} cleanup after failure failed:`, cleanupError);
    }
    throw error;
  }
}
