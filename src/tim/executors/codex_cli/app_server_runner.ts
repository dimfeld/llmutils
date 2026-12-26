import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs/promises';
import type { TimConfig } from '../../configSchema';
import { debugLog, error, log, sendStructured, warn } from '../../../logging';
import { getLoggerAdapter, runWithAgentName } from '../../../logging/adapter.js';
import { HeadlessAdapter } from '../../../logging/headless_adapter.js';
import { isTunnelActive, TunnelAdapter } from '../../../logging/tunnel_client.js';
import { createExecutorTunnelServer, type TunnelServer } from '../../../logging/tunnel_server.js';
import { createPromptRequestHandler } from '../../../logging/tunnel_prompt_handler.js';
import { TIM_OUTPUT_SOCKET } from '../../../logging/tunnel_protocol.js';
import {
  AppServerRequestError,
  CodexAppServerConnection,
  type ThreadResult,
  type ThreadStartParams,
} from './app_server_connection';
import { normalizeCodexAppServerNotification } from './app_server_notifications.js';
import {
  normalizeSubprocessMonitorRules,
  startSubprocessMonitor,
  type SubprocessMonitorHandle,
} from '../../../common/subprocess_monitor';
import { createApprovalHandler } from './app_server_approval';
import { createAppServerFormatter } from './app_server_format';
import type { CodexStepOptions, PersistentThreadOptions } from './codex_runner';
import { buildSessionStart } from '../shared/structured_message_builders.js';
import {
  CodexDynamicToolsCompatibilityError,
  validateCodexDynamicToolProvider,
  type CodexDynamicToolProvider,
} from './app_server_dynamic_tools.js';
import {
  buildOutputSchemaConversionPrompt,
  buildOutputSchemaCorrectionPrompt,
  validateJsonOutputAgainstSchema,
} from './schema_output';
import { TerminalInputReader } from '../claude_code/terminal_input.ts';
import {
  getCurrentSessionProcessOwner,
  type SessionLogicalExecutorLifecycle,
} from '../../../common/session_process_control.js';
import type { ProcessExitSignal } from '../../../common/process.js';
import { CodexRootSteeringBridge } from './codex_root_steering_bridge.js';
import { CallbackAgentInputAdapter } from '../../agent_messaging/agent_input_adapter.js';
import { formatAgentInputForProvider } from '../../agent_messaging/provider_input.js';
import {
  createEndSessionToolProvider,
  mergeCodexDynamicToolProviders,
} from './end_session_dynamic_tool.js';
import { END_SESSION_TOOL_NAME } from '../shared/end_session_tool.js';
import { createSessionManagementTools } from '../shared/session_management_handler.js';
import { showImage } from '../shared/show_image_tool.js';
import { createSessionManagementToolProvider } from './session_management_dynamic_tools.js';
import { createShowImageToolProvider } from './show_image_dynamic_tool.js';

class SessionEndedError extends Error {
  constructor() {
    super('Session ended');
  }
}

type AppServerRequestHandler = (method: string, id: number, params: unknown) => Promise<unknown>;

interface CodexTurnAttemptHooks {
  readonly onTurnStarted?: (turnId: string) => void | Promise<void>;
  readonly onAttemptSettled?: (status: string) => void | Promise<void>;
}

export function createAppServerRequestHandler(
  dynamicToolProvider: CodexDynamicToolProvider | undefined,
  approvalHandler: AppServerRequestHandler
): AppServerRequestHandler {
  return async (method, id, params) => {
    if (method === 'item/tool/call') {
      if (!dynamicToolProvider) {
        throw new AppServerRequestError(
          'Codex dynamic tool calls are not supported in this session.',
          -32601
        );
      }
      return await dynamicToolProvider.handler(params);
    }

    return await approvalHandler(method, id, params);
  };
}

export async function startInitialThread(
  connection: CodexAppServerConnection,
  params: ThreadStartParams,
  dynamicToolProvider: CodexDynamicToolProvider | undefined
): Promise<ThreadResult> {
  try {
    return await connection.threadStart(params);
  } catch (error) {
    if (dynamicToolProvider) {
      if (error instanceof CodexDynamicToolsCompatibilityError) {
        throw error;
      }
      throw new CodexDynamicToolsCompatibilityError(error);
    }
    throw error;
  }
}

function isInside(target: string, directory: string): boolean {
  const relative = path.relative(directory, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * Start or resume the thread of an agent conversation. The error also goes to the session, so that
 * the server can show why the conversation could not continue.
 */
async function openPersistentThread(
  connection: CodexAppServerConnection,
  persistentThread: PersistentThreadOptions,
  startParams: ThreadStartParams
): Promise<ThreadResult> {
  const { resumeThreadId, developerInstructions, memoryDirectory } = persistentThread;
  const config: NonNullable<ThreadStartParams['config']> = {
    // The automatic memory of Codex could give back a fact that was deleted from the notes of tim.
    'memories.use_memories': false,
    'memories.generate_memories': false,
  };
  // The sandbox can write in the working directory already. This key replaces the list of the Codex
  // config of the user, so set it only when the notes are outside.
  if (memoryDirectory && !isInside(memoryDirectory, startParams.cwd!)) {
    config['sandbox_workspace_write.writable_roots'] = [memoryDirectory];
  }
  const params = {
    ...startParams,
    config,
    ...(developerInstructions ? { developerInstructions } : {}),
  };
  try {
    if (resumeThreadId === undefined) {
      return await connection.threadStart(params);
    }
    const { dynamicTools: _, ...resumeParams } = params;
    return await connection.threadResume({
      ...resumeParams,
      threadId: resumeThreadId,
      excludeTurns: true,
    });
  } catch (err) {
    const action =
      resumeThreadId === undefined
        ? 'start a Codex thread'
        : `resume Codex thread ${resumeThreadId}`;
    const message = `Could not ${action}: ${err instanceof Error ? err.message : String(err)}`;
    error(message);
    throw new Error(message, { cause: err });
  }
}

function getInactivityTimeoutMs(options?: CodexStepOptions): number {
  const inactivityOverride = Number.parseInt(process.env.CODEX_OUTPUT_TIMEOUT_MS || '', 10);
  return (
    options?.inactivityTimeoutMs ??
    (Number.isFinite(inactivityOverride) && inactivityOverride > 0
      ? inactivityOverride
      : 10 * 60 * 1000)
  );
}

class UserInputQueue {
  private items: string[] = [];
  private waiters: Array<(value: string | undefined) => void> = [];
  private closed = false;

  push(value: string): void {
    if (this.closed) {
      return;
    }

    const waiter = this.waiters.shift();
    if (waiter) {
      waiter(value);
      return;
    }

    this.items.push(value);
  }

  close(): void {
    if (this.closed) {
      return;
    }

    this.closed = true;
    for (const waiter of this.waiters) {
      waiter(undefined);
    }
    this.waiters = [];
  }

  get isClosed(): boolean {
    return this.closed;
  }

  async next(): Promise<string | undefined> {
    const nextValue = this.items.shift();
    if (nextValue != null) {
      return nextValue;
    }

    if (this.closed) {
      return undefined;
    }

    return new Promise<string | undefined>((resolve) => {
      this.waiters.push(resolve);
    });
  }
}

/**
 * Runs a single-step Codex execution via app-server JSON-RPC and returns the final agent message.
 */
async function executeCodexStepViaAppServerInternal(
  prompt: string,
  cwd: string,
  timConfig: TimConfig,
  options?: CodexStepOptions
): Promise<string> {
  const callerDynamicToolProvider = options?.dynamicToolProvider;
  if (callerDynamicToolProvider) {
    validateCodexDynamicToolProvider(callerDynamicToolProvider);
  }

  // Validate subprocess monitor rules up front, before any resource allocation,
  // so a bad regex fails cleanly without leaking tunnel servers or temp dirs.
  const subprocessMonitorRules = timConfig?.subprocessMonitor?.rules;
  if (subprocessMonitorRules?.length) {
    normalizeSubprocessMonitorRules(subprocessMonitorRules);
  }

  const maxAttempts = 3;
  const initialInactivityTimeoutMs = 60 * 1000; // 1 minute before first output
  const inactivityTimeoutMs = getInactivityTimeoutMs(options);
  const persistentThread = options?.persistentThread;
  const allowAllTools =
    !persistentThread && ['true', '1'].includes(process.env.ALLOW_ALL_TOOLS || '');

  const writableRoots = [cwd];
  if (
    timConfig?.isUsingExternalStorage &&
    timConfig.externalRepositoryConfigDir &&
    !writableRoots.includes(timConfig.externalRepositoryConfigDir)
  ) {
    writableRoots.push(timConfig.externalRepositoryConfigDir);
  }
  const memoryDirectory = persistentThread?.memoryDirectory;
  if (memoryDirectory && !writableRoots.includes(memoryDirectory)) {
    writableRoots.push(memoryDirectory);
  }

  const readOnly = options?.readOnly === true;
  let approvalPolicy = allowAllTools || readOnly ? 'never' : undefined;
  let sandbox: ThreadStartParams['sandbox'] = readOnly
    ? 'read-only'
    : allowAllTools
      ? 'danger-full-access'
      : undefined;
  // A resume without these keeps the sandbox of the earlier process.
  if (persistentThread && !readOnly) {
    approvalPolicy = 'on-request';
    sandbox = 'workspace-write';
  }

  const reasoningLevel = options?.reasoningLevel ?? 'medium';
  const model = options?.model;
  const loggerAdapter = getLoggerAdapter();
  const terminalInputEnabled = options?.terminalInput === true;
  const appServerMode = options?.appServerMode ?? 'single-turn';
  const tunnelForwardingEnabled = loggerAdapter instanceof TunnelAdapter;
  const headlessForwardingEnabled = loggerAdapter instanceof HeadlessAdapter;
  const hasInteractiveInputSource =
    terminalInputEnabled || tunnelForwardingEnabled || headlessForwardingEnabled;
  const rootInputRequested = options?.orchestratorInputAdapter !== undefined;
  const keepSessionOpen = appServerMode === 'chat-session' && hasInteractiveInputSource;
  // EndTimSession only makes sense when the session would otherwise wait for more user input.
  const endSessionToolEnabled = options?.endSessionTool === true && keepSessionOpen;
  // Set by the EndTimSession tool. The session closes when the current turn completes.
  let closeAfterTurnRequested = false;
  let closedAfterTurn = false;
  let closeInputAfterTurn: () => void = () => {};
  const endSessionToolProvider = endSessionToolEnabled
    ? createEndSessionToolProvider(({ reason }) => {
        if (!closeAfterTurnRequested) {
          log(`${END_SESSION_TOOL_NAME}: the session will end after this turn. Reason: ${reason}`);
        }
        closeAfterTurnRequested = true;
      })
    : undefined;
  const showImageToolProvider =
    options?.showImageTool === true
      ? createShowImageToolProvider((args) => showImage(args))
      : undefined;
  const sessionManagementTools = createSessionManagementTools(options?.sessionManagementTools);
  const runnerOwnedToolProviders: CodexDynamicToolProvider[] = [
    ...(endSessionToolProvider ? [endSessionToolProvider] : []),
    ...(showImageToolProvider ? [showImageToolProvider] : []),
    ...(sessionManagementTools
      ? [createSessionManagementToolProvider(sessionManagementTools)]
      : []),
  ];
  const runnerOwnedToolNames = runnerOwnedToolProviders.flatMap((provider) =>
    provider.definitions.map((definition) => definition.name)
  );
  const allToolProviders: CodexDynamicToolProvider[] = [
    ...(callerDynamicToolProvider ? [callerDynamicToolProvider] : []),
    ...runnerOwnedToolProviders,
  ];
  // The dynamic tool provider that is currently installed. The compatibility fallback can
  // remove runner-owned providers; a caller provider is never removed.
  const initialDynamicToolProvider: CodexDynamicToolProvider | undefined =
    allToolProviders.length > 1
      ? mergeCodexDynamicToolProviders(allToolProviders)
      : allToolProviders[0];
  let dynamicToolProvider: CodexDynamicToolProvider | undefined = initialDynamicToolProvider;
  const singleTurnSteeringEnabled =
    appServerMode === 'single-turn-with-steering' &&
    (hasInteractiveInputSource || rootInputRequested);
  const hasOutputSchema = !!(options?.outputSchema || options?.outputSchemaPath);
  const outputSchemaForValidation =
    options?.outputSchema ??
    (options?.outputSchemaPath
      ? JSON.parse(await fs.readFile(options.outputSchemaPath, 'utf8'))
      : undefined);

  // Create tunnel server for output forwarding from child processes
  let tunnelServer: TunnelServer | undefined;
  let tunnelTempDir: string | undefined;
  let tunnelSocketPath: string | undefined;
  if (!isTunnelActive()) {
    try {
      tunnelTempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-tunnel-'));
      tunnelSocketPath = path.join(tunnelTempDir, 'output.sock');
      const promptHandler = createPromptRequestHandler();
      tunnelServer = await createExecutorTunnelServer(tunnelSocketPath, {
        onPromptRequest: promptHandler,
      });
    } catch (err) {
      debugLog('Could not create tunnel server for output forwarding:', err);
    }
  }

  const tunnelEnv: Record<string, string> =
    tunnelServer && tunnelSocketPath ? { [TIM_OUTPUT_SOCKET]: tunnelSocketPath } : {};

  const formatter = createAppServerFormatter(model);
  // TODO: Pass configured allowed tools from timConfig when available.
  const approvalHandler = createApprovalHandler({
    sandboxAllowsFileWrites: !allowAllTools && !readOnly,
    writableRoots: readOnly ? [] : writableRoots,
    ...(options?.noninteractive === true ? { noninteractive: true } : {}),
    ...(readOnly ? { declineAll: true } : {}),
    ...(persistentThread ? { ignoreAllowAllTools: true } : {}),
  });

  let connection: CodexAppServerConnection | undefined;
  let connectionClosePromise: Promise<void> | undefined;
  let logicalExecutorLifecycle: SessionLogicalExecutorLifecycle | undefined;
  let monitorHandle: SubprocessMonitorHandle | undefined;
  let activeInputQueue: UserInputQueue | undefined;
  let threadId: string | undefined;
  let currentTurnId: string | undefined;
  let currentAttemptActive = false;
  let sawFirstNotification = false;
  let interruptedByInactivity = false;
  let inactivityTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveTurnCompleted: ((status: string) => void) | undefined;
  let turnCompletedPromise: Promise<string> | undefined;
  let turnStartError: unknown;
  let successfulTurns = 0;
  let chatTurnId: string | undefined;
  let chatTurnCompleted = true;
  // Codex reports the end of a turn two times, in both orders: `turn/completed` and the thread status
  // `idle`. The first one ends the chat turn. The second one can arrive after the next turn started.
  let endedChatTurnId: string | undefined;
  let isIdleStatusExpected = false;
  let connectionExitError: Error | undefined;
  let sessionEndRequested = false;
  let clearHeadlessEndSessionHandlers: () => void = () => {};

  const clearInactivityTimer = () => {
    if (inactivityTimer) {
      clearTimeout(inactivityTimer);
      inactivityTimer = undefined;
    }
  };

  const closeAppServerConnection = async (): Promise<void> => {
    if (!connection) return;
    connectionClosePromise ??= connection.close();
    await connectionClosePromise;
  };

  const resolveCurrentTurnStatus = (status: string) => {
    if (!resolveTurnCompleted) {
      return;
    }
    const resolve = resolveTurnCompleted;
    resolveTurnCompleted = undefined;
    resolve(status);
  };

  const resetTurnTracking = () => {
    turnStartError = undefined;
    turnCompletedPromise = new Promise<string>((resolve) => {
      resolveTurnCompleted = resolve;
    });
  };

  const resetInactivityTimer = () => {
    if (!currentAttemptActive) {
      return;
    }

    clearInactivityTimer();
    const timeout = sawFirstNotification ? inactivityTimeoutMs : initialInactivityTimeoutMs;
    sawFirstNotification = true;

    inactivityTimer = setTimeout(() => {
      if (!currentAttemptActive || !connection?.isAlive || !threadId) {
        return;
      }

      interruptedByInactivity = true;
      const minutes = Math.round(timeout / 60000);
      warn(
        `Codex produced no output for ${minutes} minute${minutes === 1 ? '' : 's'}; interrupting attempt.`
      );

      if (!currentTurnId) {
        // If we never learned a turn id, unblock this attempt and allow retry logic to continue.
        currentAttemptActive = false;
        resolveCurrentTurnStatus('interrupted');
        clearInactivityTimer();
        return;
      }

      resolveCurrentTurnStatus('interrupted');
      currentAttemptActive = false;
      clearInactivityTimer();
      connection.turnInterrupt({ threadId, turnId: currentTurnId }).catch((err) => {
        debugLog('Failed to interrupt inactive app-server turn:', err);
      });
    }, timeout);
  };

  const handleUnexpectedConnectionExit = (exitCode: number, signal?: ProcessExitSignal) => {
    if (connectionExitError) {
      return;
    }

    connectionExitError = new Error(
      `Codex app-server exited unexpectedly with code ${exitCode}${signal ? ` (signal ${signal})` : ''}.`
    );

    if (currentAttemptActive) {
      turnStartError = connectionExitError;
      currentAttemptActive = false;
      resolveCurrentTurnStatus('failed');
    }

    activeInputQueue?.close();
    clearInactivityTimer();
  };

  const throwIfConnectionExited = () => {
    if (connectionExitError) {
      throw connectionExitError;
    }
  };

  const throwIfSessionEndRequested = () => {
    if (sessionEndRequested) {
      throw new SessionEndedError();
    }
  };

  /** Report the end of a chat turn, one time for each turn. */
  const endChatTurn = (status: string, turnId: string | undefined) => {
    if (!keepSessionOpen || chatTurnCompleted) return;
    chatTurnCompleted = true;
    endedChatTurnId = turnId;
    // `endActiveSession()` interrupts the turn, and then the session ends.
    if (sessionEndRequested) return;
    sendStructured({
      type: 'agent_session_end',
      timestamp: new Date().toISOString(),
      success: status.toLowerCase() === 'completed',
      threadId,
      turns: successfulTurns + 1,
      summary: `Codex turn ${status}`,
    });
  };

  const interruptActiveTurn = () => {
    const interruptThreadId = threadId;
    const interruptTurnId = currentTurnId ?? chatTurnId;
    if (!connection?.isAlive || !interruptThreadId || !interruptTurnId) {
      return;
    }

    connection
      .turnInterrupt({ threadId: interruptThreadId, turnId: interruptTurnId })
      .catch((err) => {
        debugLog('Failed to interrupt app-server turn while ending session:', err);
      });
  };

  const endActiveSession = () => {
    if (sessionEndRequested) {
      return;
    }

    sessionEndRequested = true;
    activeInputQueue?.close();
    interruptActiveTurn();

    if (currentAttemptActive) {
      currentAttemptActive = false;
      resolveCurrentTurnStatus('interrupted');
    }

    clearInactivityTimer();
  };

  try {
    if (headlessForwardingEnabled && loggerAdapter instanceof HeadlessAdapter) {
      if (loggerAdapter.hasSessionEndRequest) {
        endActiveSession();
      }
      loggerAdapter.setEndSessionHandler(endActiveSession);
      loggerAdapter.setForceEndSessionHandler(endActiveSession);
      clearHeadlessEndSessionHandlers = () => {
        loggerAdapter.setEndSessionHandler(undefined);
        loggerAdapter.setForceEndSessionHandler(undefined);
      };
    }
    throwIfSessionEndRequested();
    // The experimental API is requested per attempt, so the compatibility fallback can drop it.
    const connectionOptions: Omit<
      Parameters<typeof CodexAppServerConnection.create>[0],
      'experimentalApi'
    > = {
      cwd,
      sessionProcessLabel: 'Codex app-server',
      env: {
        TIM_EXECUTOR: 'codex',
        AGENT: process.env.AGENT || '1',
        TIM_NOTIFY_SUPPRESS: '1',
        ...tunnelEnv,
      },
      timEnvironment: options?.timEnvironment,
      agentEnvironmentIdentity: options?.agentEnvironmentIdentity,
      onExit: ({ exitCode, signal }) => {
        handleUnexpectedConnectionExit(exitCode, signal);
      },
      onNotification: (method, params) => {
        const notification = normalizeCodexAppServerNotification(method, params);
        const message = formatter.handleNotification(method, params);
        // The runner reports the start of a persistent thread itself: a resume has no
        // `thread/started`.
        if (message.structured && !(persistentThread && method === 'thread/started')) {
          if (Array.isArray(message.structured)) {
            for (const structured of message.structured) {
              sendStructured(structured);
            }
          } else {
            sendStructured(message.structured);
          }
        }

        if (!threadId) {
          threadId = formatter.getThreadId();
        }

        if (keepSessionOpen && method === 'thread/status/changed') {
          const isLateIdleStatus = isIdleStatusExpected && notification.threadStatusType === 'idle';
          isIdleStatusExpected = false;
          if (isLateIdleStatus) return;
        }
        if (keepSessionOpen && method === 'turn/completed') {
          if (notification.turnId !== undefined && notification.turnId === endedChatTurnId) return;
          if (!chatTurnCompleted) {
            // Also without an active attempt: an inactive turn was interrupted.
            endChatTurn(notification.turnStatus, notification.turnId ?? chatTurnId);
            isIdleStatusExpected = true;
          }
        }

        if (!currentAttemptActive) {
          return;
        }

        resetInactivityTimer();

        if (method === 'turn/completed') {
          chatTurnCompleted = true;
          chatTurnId = notification.turnId ?? chatTurnId;
          resolveCurrentTurnStatus(notification.turnStatus);
          currentAttemptActive = false;
          clearInactivityTimer();
          closeInputAfterTurn();
        } else if (keepSessionOpen && method === 'thread/status/changed') {
          if (notification.threadStatusType === 'idle') {
            endChatTurn('completed', chatTurnId);
            resolveCurrentTurnStatus('completed');
            currentAttemptActive = false;
            clearInactivityTimer();
            closeInputAfterTurn();
          }
        } else if (method === 'turn/started') {
          currentTurnId = notification.turnId ?? currentTurnId;
          chatTurnCompleted = false;
          chatTurnId = currentTurnId ?? chatTurnId;
        }
      },
      // Read the provider at call time, so the compatibility fallback can remove it.
      onServerRequest: (method, id, params) =>
        createAppServerRequestHandler(dynamicToolProvider, approvalHandler)(method, id, params),
    };
    const createConnection = (): Promise<CodexAppServerConnection> =>
      CodexAppServerConnection.create({
        ...connectionOptions,
        // A resumed thread has the tools of its start, so the calls need the experimental API.
        ...(dynamicToolProvider || persistentThread?.resumeThreadId
          ? { experimentalApi: true }
          : {}),
      });

    const dropEndSessionToolAfterCompatibilityError = (err: unknown): boolean => {
      if (
        persistentThread ||
        !(err instanceof CodexDynamicToolsCompatibilityError) ||
        callerDynamicToolProvider ||
        runnerOwnedToolProviders.length === 0 ||
        dynamicToolProvider === undefined ||
        dynamicToolProvider !== initialDynamicToolProvider
      ) {
        return false;
      }
      warn(
        `Codex app-server does not support experimental dynamic tools; continuing without the ${new Intl.ListFormat('en').format(runnerOwnedToolNames)} tool${runnerOwnedToolNames.length === 1 ? '' : 's'}.`
      );
      debugLog('Codex dynamic tools compatibility failure:', err);
      dynamicToolProvider = undefined;
      return true;
    };

    try {
      connection = await createConnection();
    } catch (err) {
      if (!dropEndSessionToolAfterCompatibilityError(err)) {
        throw err;
      }
      connection = await createConnection();
    }
    throwIfSessionEndRequested();

    connection.setGracefulEndHandler(endActiveSession);

    if (subprocessMonitorRules?.length && connection.pid !== undefined) {
      monitorHandle = startSubprocessMonitor({
        rootPid: connection.pid,
        rules: subprocessMonitorRules,
        pollIntervalSeconds: timConfig?.subprocessMonitor?.pollIntervalSeconds,
        logger: { warn },
      });
    }

    const buildInitialThreadParams = (): ThreadStartParams => ({
      cwd,
      approvalPolicy,
      ...(sandbox ? { sandbox } : {}),
      model,
      ...(dynamicToolProvider ? { dynamicTools: dynamicToolProvider.definitions } : {}),
    });
    let threadResult: ThreadResult;
    if (persistentThread) {
      threadResult = await openPersistentThread(
        connection,
        persistentThread,
        buildInitialThreadParams()
      );
    } else {
      try {
        threadResult = await startInitialThread(
          connection,
          buildInitialThreadParams(),
          dynamicToolProvider
        );
      } catch (err) {
        if (!dropEndSessionToolAfterCompatibilityError(err)) {
          throw err;
        }
        threadResult = await startInitialThread(connection, buildInitialThreadParams(), undefined);
      }
    }
    threadId = threadResult.threadId;
    if (persistentThread) {
      sendStructured(
        buildSessionStart(new Date().toISOString(), 'codex', {
          threadId,
          // The model that Codex runs, so that the server can keep it for a later resume.
          model: typeof threadResult.model === 'string' ? threadResult.model : model,
        })
      );
    }
    connection.updateMetadata({ threadId });
    const activeConnection = connection;
    let activeThreadId = threadId;

    if (connection.pid === undefined) {
      logicalExecutorLifecycle = getCurrentSessionProcessOwner()?.prepareLogicalExecutor({
        label: 'Codex thread',
        command: `codex thread ${threadId}`,
        threadId,
      });
      logicalExecutorLifecycle?.setGracefulEndHandler(endActiveSession);
      logicalExecutorLifecycle?.markStarted();
    }

    const executeTurnWithRetry = async (
      initialInput: string,
      hooks: CodexTurnAttemptHooks = {}
    ): Promise<void> => {
      let promptForAttempt = initialInput;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        let attemptSettlementReported = false;
        const reportAttemptSettlement = async (status: string): Promise<void> => {
          if (attemptSettlementReported) return;
          attemptSettlementReported = true;
          await hooks.onAttemptSettled?.(status);
        };
        try {
          throwIfConnectionExited();
          throwIfSessionEndRequested();
          currentTurnId = undefined;
          sawFirstNotification = false;
          interruptedByInactivity = false;
          currentAttemptActive = true;
          resetTurnTracking();
          resetInactivityTimer();

          void activeConnection
            .turnStart({
              threadId: activeThreadId,
              input: [{ type: 'text', text: promptForAttempt }],
              model,
              effort: reasoningLevel,
              ...(options?.outputSchema ? { outputSchema: options.outputSchema } : {}),
            })
            .then((turnResult) => {
              if (sessionEndRequested) {
                currentTurnId = turnResult.turnId;
                interruptActiveTurn();
                return;
              }
              if (!currentAttemptActive) {
                return;
              }
              currentTurnId = turnResult.turnId;
              resetInactivityTimer();
              void hooks.onTurnStarted?.(turnResult.turnId);
            })
            .catch((err) => {
              if (!currentAttemptActive) {
                return;
              }
              turnStartError = err;
              currentAttemptActive = false;
              clearInactivityTimer();
              resolveCurrentTurnStatus('failed');
            });

          if (!turnCompletedPromise) {
            throw new Error('Codex app-server turn tracking was not initialized.');
          }
          const status = (await turnCompletedPromise) || 'completed';
          throwIfConnectionExited();
          throwIfSessionEndRequested();
          currentAttemptActive = false;
          clearInactivityTimer();
          if (turnStartError != null) {
            throw turnStartError;
          }
          await reportAttemptSettlement(status);

          if (status.toLowerCase() === 'completed') {
            successfulTurns += 1;
            return;
          }

          const inactivitySuffix = interruptedByInactivity ? ' (after inactivity timeout)' : '';
          if (attempt >= maxAttempts) {
            throw new Error(
              `codex failed after ${maxAttempts} attempts (turn status: ${status}${inactivitySuffix}).`
            );
          }
          warn(
            `Codex attempt ${attempt}/${maxAttempts} ended with turn status "${status}"${inactivitySuffix}; retrying...`
          );
          promptForAttempt = 'continue';
        } catch (err) {
          currentAttemptActive = false;
          clearInactivityTimer();
          await reportAttemptSettlement('failed');

          throwIfSessionEndRequested();

          if (attempt >= maxAttempts) {
            throw err;
          }
          warn(`Codex attempt ${attempt}/${maxAttempts} failed; retrying...`);
          debugLog('Codex app-server attempt failure details:', err);
          promptForAttempt = 'continue';
        }
      }
    };

    if (!keepSessionOpen && !singleTurnSteeringEnabled) {
      await executeTurnWithRetry(prompt);
    } else if (singleTurnSteeringEnabled) {
      const inputQueue = new UserInputQueue();
      activeInputQueue = inputQueue;
      let rootSteeringBridge: CodexRootSteeringBridge | undefined;
      let terminalInputReader: TerminalInputReader | undefined;
      let clearTunnelUserInputHandler: () => void = () => {};
      let clearHeadlessUserInputHandler: () => void = () => {};

      if (terminalInputEnabled) {
        terminalInputReader = new TerminalInputReader({
          onLine: (line) => {
            inputQueue.push(line);
            sendStructured({
              type: 'user_terminal_input',
              content: line,
              source: 'terminal',
              timestamp: new Date().toISOString(),
            });

            try {
              tunnelServer?.sendUserInput(line);
            } catch (err) {
              debugLog('Failed to forward terminal input through tunnel:', err);
            }
          },
          onCloseWhileActive: () => {
            inputQueue.close();
          },
          onError: (err) => {
            debugLog('Terminal input reader error during Codex subagent turn:', err);
            inputQueue.close();
          },
        });

        if (terminalInputReader.start()) {
          log('Type a message and press Enter to steer the active Codex turn');
        }
      }

      if (tunnelForwardingEnabled) {
        loggerAdapter.setUserInputHandler((content) => {
          inputQueue.push(content);
        });
        clearTunnelUserInputHandler = () => {
          loggerAdapter.setUserInputHandler(undefined);
        };
      }

      if (headlessForwardingEnabled) {
        loggerAdapter.setUserInputHandler((content) => {
          inputQueue.push(content);

          try {
            tunnelServer?.sendUserInput(content);
          } catch (err) {
            debugLog('Failed to forward headless input through tunnel:', err);
          }
        });
        clearHeadlessUserInputHandler = () => {
          loggerAdapter.setUserInputHandler(undefined);
        };
      }

      const normalizedPrompt = prompt.trim();
      if (!normalizedPrompt) {
        throw new Error('Prompt is required when appServerMode is single-turn-with-steering.');
      }

      if (options?.orchestratorInputAdapter !== undefined) {
        rootSteeringBridge = new CodexRootSteeringBridge({
          orchestratorInputAdapter: options.orchestratorInputAdapter,
          connection: activeConnection,
          threadId: () => activeThreadId,
          turnId: () => currentTurnId,
          isAttemptActive: () => currentAttemptActive,
          closeConnection: closeAppServerConnection,
        });
        rootSteeringBridge.start();
      }

      const steeringPump = (async () => {
        while (true) {
          throwIfConnectionExited();
          const nextInput = await inputQueue.next();
          if (nextInput == null) {
            break;
          }

          const content = nextInput.trim();
          if (!content || !currentTurnId || !currentAttemptActive) {
            continue;
          }

          try {
            await activeConnection.turnSteer({
              threadId: activeThreadId,
              input: [{ type: 'text', text: content }],
              expectedTurnId: currentTurnId,
            });
          } catch (err) {
            debugLog('Failed to send turn/steer input:', err);
          }
        }
      })();

      try {
        await executeTurnWithRetry(normalizedPrompt, {
          onTurnStarted: (): void => {
            rootSteeringBridge?.setActive();
            resetInactivityTimer();
          },
          onAttemptSettled: async (): Promise<void> => {
            rootSteeringBridge?.setTemporarilyUnavailable();
            await rootSteeringBridge?.waitForPending();
          },
        });
      } finally {
        await rootSteeringBridge?.close();
        inputQueue.close();
        activeInputQueue = undefined;
        await steeringPump;
        terminalInputReader?.stop();
        clearTunnelUserInputHandler();
        clearHeadlessUserInputHandler();
      }
    } else {
      const inputQueue = new UserInputQueue();
      activeInputQueue = inputQueue;
      let terminalInputReader: TerminalInputReader | undefined;
      let clearTunnelUserInputHandler: () => void = () => {};
      let clearHeadlessUserInputHandler: () => void = () => {};

      // Messages of subagents go through the same queue as input of the user, so that they do not
      // start a second turn at the same time.
      let rootInputAdapter: CallbackAgentInputAdapter | undefined;

      // Called when a chat turn completes. If EndTimSession was called during the turn, close
      // the input without an interrupt, so the loop below exits with the final agent message.
      closeInputAfterTurn = () => {
        if (!closeAfterTurnRequested || closedAfterTurn) {
          return;
        }
        closedAfterTurn = true;
        inputQueue.close();
      };

      if (prompt.trim().length > 0) {
        inputQueue.push(prompt);
      }

      if (terminalInputEnabled) {
        terminalInputReader = new TerminalInputReader({
          onLine: (line) => {
            inputQueue.push(line);
            sendStructured({
              type: 'user_terminal_input',
              content: line,
              source: 'terminal',
              timestamp: new Date().toISOString(),
            });

            try {
              tunnelServer?.sendUserInput(line);
            } catch (err) {
              debugLog('Failed to forward terminal input through tunnel:', err);
            }
          },
          onCloseWhileActive: () => {
            inputQueue.close();
          },
          onError: (err) => {
            debugLog('Terminal input reader error during Codex chat:', err);
            inputQueue.close();
          },
        });

        if (terminalInputReader.start()) {
          log('Type a message and press Enter to send input to Codex');
        }
      }

      if (tunnelForwardingEnabled) {
        loggerAdapter.setUserInputHandler((content) => {
          inputQueue.push(content);
        });
        clearTunnelUserInputHandler = () => {
          loggerAdapter.setUserInputHandler(undefined);
        };
      }

      if (headlessForwardingEnabled) {
        loggerAdapter.setUserInputHandler((content) => {
          inputQueue.push(content);

          try {
            tunnelServer?.sendUserInput(content);
          } catch (err) {
            debugLog('Failed to forward headless input through tunnel:', err);
          }
        });
        clearHeadlessUserInputHandler = () => {
          loggerAdapter.setUserInputHandler(undefined);
        };
      }

      if (options?.orchestratorInputAdapter !== undefined) {
        rootInputAdapter = new CallbackAgentInputAdapter({
          initialActivity: 'idle',
          onDeliver: (message) => {
            if (inputQueue.isClosed) return 'temporarily-unavailable';
            inputQueue.push(formatAgentInputForProvider(message));
            return 'steered';
          },
        });
        rootInputAdapter.start();
        options.orchestratorInputAdapter.bind(rootInputAdapter);
      }

      try {
        const sendChatInput = async (inputText: string): Promise<void> => {
          const trimmed = inputText.trim();
          if (trimmed.length === 0) {
            return;
          }

          currentAttemptActive = true;
          sawFirstNotification = false;
          interruptedByInactivity = false;
          resetInactivityTimer();

          if (!chatTurnCompleted && chatTurnId) {
            const steerResult = await activeConnection.turnSteer({
              threadId: activeThreadId,
              input: [{ type: 'text', text: trimmed }],
              expectedTurnId: chatTurnId,
            });
            chatTurnId = steerResult.turnId || chatTurnId;
            return;
          }

          chatTurnCompleted = false;
          const startResult = await activeConnection.turnStart({
            threadId: activeThreadId,
            input: [{ type: 'text', text: trimmed }],
            model,
            effort: reasoningLevel,
            ...(options?.outputSchema ? { outputSchema: options.outputSchema } : {}),
          });
          chatTurnId = startResult.turnId;
          if (sessionEndRequested) {
            interruptActiveTurn();
          }
        };

        while (true) {
          throwIfConnectionExited();
          throwIfSessionEndRequested();
          const nextInput = await inputQueue.next();
          // Input that was queued before the tool-requested close is discarded, so it cannot
          // start a new turn and keep the session open.
          if (nextInput == null || closedAfterTurn) {
            break;
          }

          await sendChatInput(nextInput);
          successfulTurns += 1;
        }
        throwIfSessionEndRequested();
      } finally {
        closeInputAfterTurn = () => {};
        if (rootInputAdapter !== undefined) {
          options?.orchestratorInputAdapter?.unbind(rootInputAdapter);
          await rootInputAdapter.release();
        }
        terminalInputReader?.stop();
        clearTunnelUserInputHandler();
        clearHeadlessUserInputHandler();
        inputQueue.close();
        activeInputQueue = undefined;
      }
    }

    throwIfConnectionExited();
    let failedMsg = formatter.getFailedAgentMessage();
    let final = failedMsg || formatter.getFinalAgentMessage();
    if (!final) {
      throwIfConnectionExited();
      if (appServerMode === 'chat-session' && successfulTurns === 0) {
        return '';
      }
      error('Codex returned no final agent message. Enable debug logs for details.');
      throw new Error('No final agent message found in Codex output.');
    }

    if (hasOutputSchema && outputSchemaForValidation) {
      let validation = validateJsonOutputAgainstSchema(final, outputSchemaForValidation);
      if (validation.valid) {
        throwIfConnectionExited();
        return final;
      }
      const firstSchemaInvalidOutput = final;
      const firstSchemaValidationError = validation.error;

      warn(
        'Codex returned output that does not match the schema; requesting corrected JSON output.'
      );
      await executeTurnWithRetry(
        buildOutputSchemaCorrectionPrompt(outputSchemaForValidation, validation.error)
      );
      throwIfConnectionExited();

      failedMsg = formatter.getFailedAgentMessage();
      final = failedMsg || formatter.getFinalAgentMessage();
      if (!final) {
        error('Codex returned no final agent message after schema correction.');
        throw new Error('No final agent message found in Codex output.');
      }
      validation = validateJsonOutputAgainstSchema(final, outputSchemaForValidation);
      if (!validation.valid) {
        warn(
          'Codex schema correction still did not match the schema; starting a fresh JSON conversion run.'
        );
        const conversionThreadResult = await activeConnection.threadStart({
          cwd,
          approvalPolicy,
          ...(sandbox ? { sandbox } : {}),
          model,
          ...(dynamicToolProvider ? { dynamicTools: dynamicToolProvider.definitions } : {}),
        });
        activeThreadId = conversionThreadResult.threadId;
        threadId = activeThreadId;
        connection.updateMetadata({ threadId: activeThreadId });
        logicalExecutorLifecycle?.updateMetadata({
          threadId: activeThreadId,
          command: `codex thread ${activeThreadId}`,
        });
        await executeTurnWithRetry(
          buildOutputSchemaConversionPrompt({
            schema: outputSchemaForValidation,
            failedOutput: firstSchemaInvalidOutput,
            validationError: firstSchemaValidationError,
          })
        );
        throwIfConnectionExited();

        failedMsg = formatter.getFailedAgentMessage();
        final = failedMsg || formatter.getFinalAgentMessage();
        if (!final) {
          error('Codex returned no final agent message after schema conversion.');
          throw new Error('No final agent message found in Codex output.');
        }
        validation = validateJsonOutputAgainstSchema(final, outputSchemaForValidation);
        if (!validation.valid) {
          throw new Error(
            `Codex returned output that does not match the schema.${validation.error ? ` ${validation.error}` : ''}`
          );
        }
      }
    }

    throwIfConnectionExited();
    return final;
  } catch (err) {
    if (err instanceof SessionEndedError && keepSessionOpen) {
      return formatter.getFinalAgentMessage() || formatter.getFailedAgentMessage() || '';
    }
    throw err;
  } finally {
    clearInactivityTimer();
    clearHeadlessEndSessionHandlers();
    activeInputQueue?.close();
    monitorHandle?.stop();
    logicalExecutorLifecycle?.markExited();

    if (connection) {
      try {
        await closeAppServerConnection();
      } catch (err) {
        debugLog('Error while closing codex app-server connection:', err);
      }
    }

    tunnelServer?.close();
    if (tunnelTempDir) {
      try {
        await fs.rm(tunnelTempDir, { recursive: true, force: true });
      } catch (err) {
        debugLog('Error cleaning up tunnel temp directory:', err);
      }
    }
  }
}

export async function executeCodexStepViaAppServer(
  prompt: string,
  cwd: string,
  timConfig: TimConfig,
  options?: CodexStepOptions
): Promise<string> {
  const agentName = options?.agentEnvironmentIdentity?.name;
  if (agentName === undefined) {
    return await executeCodexStepViaAppServerInternal(prompt, cwd, timConfig, options);
  }
  return await runWithAgentName(agentName, () =>
    executeCodexStepViaAppServerInternal(prompt, cwd, timConfig, options)
  );
}
