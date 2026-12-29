import { afterEach, beforeEach, describe, expect, vi, test } from 'vitest';

import type {
  AgentIdentity,
  AgentInputMessage,
} from '../../agent_messaging/agent_manager_types.js';
import type { CodexDynamicToolProvider } from './app_server_dynamic_tools.js';

type NotificationHandler = (method: string, params: unknown) => void;
type ServerRequestHandler = (method: string, id: number, params: unknown) => Promise<unknown>;

type TestAdapter = {
  readonly activity: string;
  deliver(message: AgentInputMessage): string | Promise<string>;
};

function rootInputMessage(messageId: string, content: string): AgentInputMessage {
  return {
    messageId,
    content,
    source: {
      id: 'root-test-id' as AgentIdentity['id'],
      name: 'orchestrator' as AgentIdentity['name'],
      role: 'orchestrator',
      executor: 'codex-cli',
    },
  };
}

async function waitFor(condition: () => boolean, timeoutMs: number = 2000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function createDynamicToolProvider(
  handler: ReturnType<typeof vi.fn> = vi.fn(async () => ({
    contentItems: [{ type: 'inputText' as const, text: 'ok' }],
    success: true,
  }))
): CodexDynamicToolProvider {
  return {
    context: { trusted: true },
    definitions: [
      {
        type: 'function',
        name: 'ListTimAgents',
        description: 'List agents.',
        inputSchema: { type: 'object', additionalProperties: false },
      },
    ],
    handler,
  };
}

interface Harness {
  executeCodexStepViaAppServer: (
    prompt: string,
    cwd: string,
    timConfig: Record<string, unknown>,
    options?: Record<string, unknown>
  ) => Promise<string>;
  connectionCreateMock: ReturnType<typeof vi.fn>;
  connection: {
    isAlive: boolean;
    pid?: number;
    setGracefulEndHandler: ReturnType<typeof vi.fn>;
    updateMetadata: ReturnType<typeof vi.fn>;
    threadStart: ReturnType<typeof vi.fn>;
    threadResume: ReturnType<typeof vi.fn>;
    turnStart: ReturnType<typeof vi.fn>;
    turnSteer: ReturnType<typeof vi.fn>;
    turnInterrupt: ReturnType<typeof vi.fn>;
    readRateLimits: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  };
  startSubprocessMonitorMock: ReturnType<typeof vi.fn>;
  normalizeSubprocessMonitorRulesMock: ReturnType<typeof vi.fn>;
  formatter: {
    handleNotification: ReturnType<typeof vi.fn>;
    getThreadId: ReturnType<typeof vi.fn>;
    getFinalAgentMessage: ReturnType<typeof vi.fn>;
    getFailedAgentMessage: ReturnType<typeof vi.fn>;
  };
  createApprovalHandlerMock: ReturnType<typeof vi.fn>;
  approvalHandler: ReturnType<typeof vi.fn>;
  isTunnelActiveMock: ReturnType<typeof vi.fn>;
  createTunnelServerMock: ReturnType<typeof vi.fn>;
  tunnelCloseMock: ReturnType<typeof vi.fn>;
  createPromptRequestHandlerMock: ReturnType<typeof vi.fn>;
  sendStructuredMock: ReturnType<typeof vi.fn>;
  warnMock: ReturnType<typeof vi.fn>;
  loggerAdapter:
    | {
        hasSessionEndRequest?: boolean;
        setUserInputHandler: ReturnType<typeof vi.fn>;
        setEndSessionHandler?: ReturnType<typeof vi.fn>;
        setForceEndSessionHandler?: ReturnType<typeof vi.fn>;
      }
    | undefined;
  connectionCreateOptions: { current?: any };
  connectionHandlers: {
    onNotification?: NotificationHandler;
    onServerRequest?: ServerRequestHandler;
  };
}

async function createHarness(options?: {
  tunnelActive?: boolean;
  sharedAppServer?: boolean;
  finalMessage?: string;
  failedMessage?: string | undefined;
  terminalInputLines?: string[];
  loggerAdapterKind?: 'headless' | 'tunnel';
  connectionCreateError?: Error;
}): Promise<Harness> {
  vi.resetModules();

  const connectionCreateOptions: { current?: any } = {};
  const connectionHandlers: {
    onNotification?: NotificationHandler;
    onServerRequest?: ServerRequestHandler;
  } = {};

  const tunnelCloseMock = vi.fn();
  const createTunnelServerMock = vi.fn(async () => ({
    close: tunnelCloseMock,
  }));
  const createPromptRequestHandlerMock = vi.fn(() => vi.fn(async () => ({ action: 'cancel' })));
  const isTunnelActiveMock = vi.fn(() => options?.tunnelActive ?? true);

  const sendStructuredMock = vi.fn();
  const warnMock = vi.fn();
  let loggerAdapter:
    | {
        hasSessionEndRequest?: boolean;
        setUserInputHandler: ReturnType<typeof vi.fn>;
      }
    | undefined;

  const formatter = {
    handleNotification: vi.fn(() => ({})),
    getThreadId: vi.fn(() => 'thread-from-formatter'),
    getFinalAgentMessage: vi.fn(() => options?.finalMessage ?? 'final agent message'),
    getFailedAgentMessage: vi.fn(() => options?.failedMessage),
  };

  const approvalHandler = vi.fn(async () => ({ decision: 'accept' as const }));
  const createApprovalHandlerMock = vi.fn(() => approvalHandler);

  const connection = {
    isAlive: true,
    pid: options?.sharedAppServer ? undefined : 4242,
    setGracefulEndHandler: vi.fn(),
    updateMetadata: vi.fn(),
    threadStart: vi.fn(async () => ({ threadId: 'thread-1' })),
    threadResume: vi.fn(async (params: { threadId: string }) => ({ threadId: params.threadId })),
    turnStart: vi.fn(async () => ({ turnId: 'turn-1' })),
    turnSteer: vi.fn(async () => ({ turnId: 'turn-1' })),
    turnInterrupt: vi.fn(async () => {}),
    readRateLimits: vi.fn(async () => ({})),
    close: vi.fn(async () => {}),
  };

  const startSubprocessMonitorMock = vi.fn(() => ({ stop: vi.fn() }));
  const normalizeSubprocessMonitorRulesMock = vi.fn(() => []);

  const connectionCreateMock = vi.fn(async (createOptions: any) => {
    connectionCreateOptions.current = createOptions;
    connectionHandlers.onNotification = createOptions.onNotification;
    connectionHandlers.onServerRequest = createOptions.onServerRequest;
    if (options?.connectionCreateError) {
      throw options.connectionCreateError;
    }
    return connection;
  });

  vi.doMock('../../../logging.ts', () => ({
    debugLog: vi.fn(),
    error: vi.fn(),
    log: vi.fn(),
    sendStructured: sendStructuredMock,
    warn: warnMock,
  }));

  class MockHeadlessAdapter {
    setUserInputHandler = vi.fn();
    setEndSessionHandler = vi.fn();
    setForceEndSessionHandler = vi.fn();
  }

  class MockTunnelAdapter {
    setUserInputHandler = vi.fn();
  }

  if (options?.loggerAdapterKind === 'headless') {
    loggerAdapter = new MockHeadlessAdapter();
  } else if (options?.loggerAdapterKind === 'tunnel') {
    loggerAdapter = new MockTunnelAdapter();
  }

  vi.doMock('../../../logging/adapter.js', () => ({
    getLoggerAdapter: vi.fn(() => loggerAdapter),
  }));

  vi.doMock('../../../logging/headless_adapter.js', () => ({
    HeadlessAdapter: MockHeadlessAdapter,
  }));

  vi.doMock('../../../logging/tunnel_client.js', () => ({
    isTunnelActive: isTunnelActiveMock,
    TunnelAdapter: MockTunnelAdapter,
  }));

  vi.doMock('../../../logging/tunnel_server.js', () => ({
    createTunnelServer: createTunnelServerMock,
    createExecutorTunnelServer: createTunnelServerMock,
  }));

  vi.doMock('../../../logging/tunnel_prompt_handler.js', () => ({
    createPromptRequestHandler: createPromptRequestHandlerMock,
  }));

  vi.doMock('../../../logging/tunnel_protocol.js', () => ({
    TIM_OUTPUT_SOCKET: 'TIM_OUTPUT_SOCKET',
  }));

  vi.doMock('./app_server_connection.ts', () => ({
    AppServerRequestError: class extends Error {
      readonly code: number;

      constructor(message: string, code: number) {
        super(message);
        this.code = code;
      }
    },
    CodexAppServerConnection: {
      create: connectionCreateMock,
    },
  }));

  vi.doMock('../../../common/subprocess_monitor.ts', () => ({
    startSubprocessMonitor: startSubprocessMonitorMock,
    normalizeSubprocessMonitorRules: normalizeSubprocessMonitorRulesMock,
  }));

  vi.doMock('./app_server_approval.ts', () => ({
    createApprovalHandler: createApprovalHandlerMock,
  }));

  vi.doMock('./app_server_format.ts', () => ({
    createAppServerFormatter: vi.fn(() => formatter),
  }));

  const terminalInputLines = options?.terminalInputLines ?? [];
  vi.doMock('../claude_code/terminal_input.ts', () => ({
    TerminalInputReader: class {
      private readonly onLine: (line: string) => void;
      private readonly onCloseWhileActive: () => void;
      constructor(readerOptions: {
        onLine: (line: string) => void;
        onCloseWhileActive?: () => void;
      }) {
        this.onLine = readerOptions.onLine;
        this.onCloseWhileActive = readerOptions.onCloseWhileActive ?? (() => {});
      }

      start() {
        for (const line of terminalInputLines) {
          this.onLine(line);
        }
        this.onCloseWhileActive();
        return true;
      }

      stop() {}
    },
  }));

  const mod = await import('./app_server_runner.js');

  const harness: Harness = {
    executeCodexStepViaAppServer: mod.executeCodexStepViaAppServer,
    connectionCreateMock,
    connection,
    formatter,
    createApprovalHandlerMock,
    approvalHandler,
    isTunnelActiveMock,
    createTunnelServerMock,
    tunnelCloseMock,
    createPromptRequestHandlerMock,
    sendStructuredMock,
    warnMock,
    loggerAdapter,
    connectionCreateOptions,
    connectionHandlers,
    startSubprocessMonitorMock,
    normalizeSubprocessMonitorRulesMock,
  };

  return harness;
}

describe('executeCodexStepViaAppServer', () => {
  const originalAllowAllTools = process.env.ALLOW_ALL_TOOLS;
  const originalOutputTimeout = process.env.CODEX_OUTPUT_TIMEOUT_MS;

  beforeEach(() => {
    delete process.env.ALLOW_ALL_TOOLS;
    delete process.env.CODEX_OUTPUT_TIMEOUT_MS;
  });

  afterEach(() => {
    if (originalAllowAllTools === undefined) {
      delete process.env.ALLOW_ALL_TOOLS;
    } else {
      process.env.ALLOW_ALL_TOOLS = originalAllowAllTools;
    }
    if (originalOutputTimeout === undefined) {
      delete process.env.CODEX_OUTPUT_TIMEOUT_MS;
    } else {
      process.env.CODEX_OUTPUT_TIMEOUT_MS = originalOutputTimeout;
    }
    vi.resetModules();
  });

  test('returns final agent message on successful turn completion', async () => {
    const harness = await createHarness();

    harness.connection.turnStart.mockImplementationOnce(async () => {
      harness.connectionHandlers.onNotification?.('item/completed', {
        item: { type: 'agentMessage', text: 'task complete' },
      });
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: {
          status: 'completed',
          usage: { inputTokens: 10, outputTokens: 5 },
        },
      });
      return { turnId: 'turn-1' };
    });

    const output = await harness.executeCodexStepViaAppServer('do work', '/repo', {});

    expect(output).toBe('final agent message');
    expect(harness.connectionCreateMock).toHaveBeenCalledTimes(1);
    expect(harness.connection.threadStart).toHaveBeenCalledTimes(1);
    expect(harness.connection.turnStart).toHaveBeenCalledTimes(1);
    expect(harness.connection.close).toHaveBeenCalledTimes(1);
  });

  test('passes the astra persistent effort to the app server turn', async () => {
    const harness = await createHarness();
    harness.connection.turnStart.mockImplementationOnce(async () => {
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { status: 'completed' },
      });
      return { turnId: 'turn-1' };
    });
    await harness.executeCodexStepViaAppServer(
      'do work',
      '/repo',
      {},
      {
        model: 'gpt-6.3-astra',
        reasoningLevel: 'persistent',
      }
    );
    expect(harness.connection.turnStart).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'gpt-6.3-astra', effort: 'persistent' })
    );
  });

  test('treats thread idle status as fallback turn completion in chat sessions', async () => {
    const harness = await createHarness();

    harness.connection.turnStart.mockImplementationOnce(async () => {
      harness.connectionHandlers.onNotification?.('thread/status/changed', {
        status: { type: 'running' },
      });
      harness.connectionHandlers.onNotification?.('item/completed', {
        item: { type: 'agentMessage', text: 'task complete' },
      });
      harness.connectionHandlers.onNotification?.('thread/status/changed', {
        status: { type: 'idle' },
      });
      return { turnId: 'turn-1' };
    });

    const output = await harness.executeCodexStepViaAppServer(
      'do work',
      '/repo',
      {},
      {
        appServerMode: 'chat-session',
        terminalInput: true,
      }
    );

    expect(output).toBe('final agent message');
    expect(harness.connection.turnStart).toHaveBeenCalledTimes(1);
    expect(harness.sendStructuredMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'agent_session_end',
        success: true,
        threadId: 'thread-1',
        turns: 1,
        summary: 'Codex turn completed',
      })
    );
    expect(harness.connection.close).toHaveBeenCalledTimes(1);
  });

  describe('the end of each chat turn', () => {
    type Harness = Awaited<ReturnType<typeof createHarness>>;

    const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

    async function startChat(harness: Harness): Promise<{
      result: Promise<string>;
      input: (text: string) => Promise<void>;
      completed: (turnId: string, status?: string) => void;
      status: (type: string) => void;
      ends: () => Array<Record<string, unknown>>;
    }> {
      let turns = 0;
      harness.connection.turnStart.mockImplementation(async () => ({ turnId: `turn-${++turns}` }));
      const result = harness.executeCodexStepViaAppServer(
        'do work',
        '/repo',
        {},
        { appServerMode: 'chat-session', terminalInput: false }
      );
      const notify = (method: string, params: unknown): void =>
        harness.connectionHandlers.onNotification?.(method, params);
      const waitForTurn = async (count: number): Promise<void> => {
        while (harness.connection.turnStart.mock.calls.length < count) await tick();
        await tick();
        notify('turn/started', { turn: { id: `turn-${count}` } });
      };
      await waitForTurn(1);
      const handler = harness.loggerAdapter!.setUserInputHandler.mock.calls[0][0] as (
        text: string
      ) => void;
      return {
        result,
        input: async (text) => {
          handler(text);
          await waitForTurn(harness.connection.turnStart.mock.calls.length + 1);
        },
        completed: (id, status = 'completed') => notify('turn/completed', { turn: { id, status } }),
        status: (type) => notify('thread/status/changed', { status: { type } }),
        ends: () =>
          harness.sendStructuredMock.mock.calls
            .map(([message]) => message as Record<string, unknown>)
            .filter((message) => message.type === 'agent_session_end'),
      };
    }

    async function endChat(harness: Harness, result: Promise<string>): Promise<void> {
      const end = harness.loggerAdapter!.setEndSessionHandler.mock.calls[0][0] as () => void;
      end();
      await result;
    }

    test.each(['turn/completed first', 'idle first'])('one message with %s', async (order) => {
      const harness = await createHarness({ loggerAdapterKind: 'headless' });
      const chat = await startChat(harness);
      const steps = [() => chat.completed('turn-1'), () => chat.status('idle')];
      for (const step of order === 'idle first' ? steps.toReversed() : steps) step();
      expect(chat.ends()).toEqual([
        expect.objectContaining({ success: true, summary: 'Codex turn completed' }),
      ]);
      await endChat(harness, chat.result);
      expect(chat.ends()).toHaveLength(1);
    });

    test.each(['turn/completed first', 'idle first'])(
      'the second report of a turn does not end the next turn, with %s',
      async (order) => {
        const harness = await createHarness({ loggerAdapterKind: 'headless' });
        const chat = await startChat(harness);
        const reports = [() => chat.completed('turn-1'), () => chat.status('idle')];
        const [first, second] = order === 'idle first' ? reports.toReversed() : reports;
        first();
        await chat.input('next');
        second();
        expect(chat.ends()).toHaveLength(1);

        chat.status('active');
        chat.status('idle');
        chat.completed('turn-2');
        expect(chat.ends()).toHaveLength(2);
        await endChat(harness, chat.result);
      }
    );

    test.each(['failed', 'interrupted'])('one message for a turn that is %s', async (status) => {
      const harness = await createHarness({ loggerAdapterKind: 'headless' });
      const chat = await startChat(harness);
      chat.completed('turn-1', status);
      chat.status('idle');
      expect(chat.ends()).toEqual([
        expect.objectContaining({ success: false, summary: `Codex turn ${status}` }),
      ]);
      await endChat(harness, chat.result);
    });

    test('the interrupt at the end of the session does not report a turn', async () => {
      const harness = await createHarness({ loggerAdapterKind: 'headless' });
      const chat = await startChat(harness);
      await endChat(harness, chat.result);
      chat.completed('turn-1', 'interrupted');
      expect(chat.ends()).toEqual([]);
    });
  });

  test('does not treat thread idle status as single-turn completion', async () => {
    const harness = await createHarness();

    harness.connection.turnStart.mockImplementationOnce(async () => {
      harness.connectionHandlers.onNotification?.('thread/status/changed', {
        status: { type: 'idle' },
      });
      return { turnId: 'turn-1' };
    });

    await expect(
      harness.executeCodexStepViaAppServer('do work', '/repo', {}, { inactivityTimeoutMs: 10 })
    ).rejects.toThrow(/failed after 3 attempts/i);

    expect(harness.connection.turnStart).toHaveBeenCalledTimes(3);
    expect(harness.connection.turnInterrupt).toHaveBeenCalledTimes(3);
    expect(harness.connection.close).toHaveBeenCalledTimes(1);
  });

  test('interrupts on inactivity and retries with continue prompt', async () => {
    const harness = await createHarness();

    harness.connection.turnInterrupt.mockImplementationOnce(async () => {
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { status: 'interrupted' },
      });
    });

    harness.connection.turnStart.mockImplementationOnce(async () => {
      harness.connectionHandlers.onNotification?.('item/started', {
        item: { type: 'reasoning' },
      });
      return { turnId: 'turn-timeout' };
    });

    harness.connection.turnStart.mockImplementationOnce(async () => {
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { status: 'completed' },
      });
      return { turnId: 'turn-2' };
    });

    const output = await harness.executeCodexStepViaAppServer(
      'initial prompt',
      '/repo',
      {},
      {
        inactivityTimeoutMs: 10,
      }
    );

    expect(output).toBe('final agent message');
    expect(harness.connection.turnInterrupt).toHaveBeenCalledTimes(1);
    expect(harness.connection.turnStart).toHaveBeenCalledTimes(2);
    expect(harness.connection.turnStart.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        input: [{ type: 'text', text: 'continue' }],
      })
    );
  });

  test('retries when turnStart hangs without yielding a turn id', async () => {
    const harness = await createHarness();

    harness.connection.turnStart.mockImplementationOnce(async () => {
      harness.connectionHandlers.onNotification?.('item/started', {
        item: { type: 'reasoning' },
      });
      return await new Promise<never>(() => {});
    });

    harness.connection.turnStart.mockImplementationOnce(async () => {
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { status: 'completed' },
      });
      return { turnId: 'turn-2' };
    });

    const output = await harness.executeCodexStepViaAppServer(
      'prompt',
      '/repo',
      {},
      {
        inactivityTimeoutMs: 10,
      }
    );

    expect(output).toBe('final agent message');
    expect(harness.connection.turnStart).toHaveBeenCalledTimes(2);
    expect(harness.connection.turnStart.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        input: [{ type: 'text', text: 'continue' }],
      })
    );
  });

  test('retries when turn status is failed', async () => {
    const harness = await createHarness();

    harness.connection.turnStart.mockImplementationOnce(async () => {
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { status: 'failed' },
      });
      return { turnId: 'turn-failed' };
    });

    harness.connection.turnStart.mockImplementationOnce(async () => {
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { status: 'completed' },
      });
      return { turnId: 'turn-ok' };
    });

    const output = await harness.executeCodexStepViaAppServer('prompt', '/repo', {});

    expect(output).toBe('final agent message');
    expect(harness.connection.turnStart).toHaveBeenCalledTimes(2);
    expect(harness.connection.turnStart.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        input: [{ type: 'text', text: 'continue' }],
      })
    );
  });

  test('throws after max retries are exhausted', async () => {
    const harness = await createHarness();

    harness.connection.turnStart.mockImplementation(async () => {
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { status: 'failed' },
      });
      return { turnId: 'turn-failed' };
    });

    await expect(harness.executeCodexStepViaAppServer('prompt', '/repo', {})).rejects.toThrow(
      /failed after 3 attempts/i
    );

    expect(harness.connection.turnStart).toHaveBeenCalledTimes(3);
    expect(harness.connection.close).toHaveBeenCalledTimes(1);
  });

  test('rejects when the app-server exits unexpectedly during an active turn', async () => {
    const harness = await createHarness();
    let resolveTurnStart: (() => void) | undefined;

    harness.connection.turnStart.mockImplementationOnce(
      async () =>
        await new Promise<{ turnId: string }>((resolve) => {
          resolveTurnStart = () => resolve({ turnId: 'turn-1' });
        })
    );

    const result = harness.executeCodexStepViaAppServer(
      'prompt',
      '/repo',
      {},
      { inactivityTimeoutMs: 10 }
    );

    await waitFor(() => Boolean(harness.connectionCreateOptions.current?.onExit));
    harness.connectionCreateOptions.current.onExit({ exitCode: 1 });
    resolveTurnStart?.();

    await expect(result).rejects.toThrow(/exited unexpectedly/i);
    expect(harness.connection.close).toHaveBeenCalledTimes(1);
  });

  test('passes output schema through to turnStart', async () => {
    const harness = await createHarness({ finalMessage: '{"status":"ok"}' });
    const outputSchema = {
      type: 'object',
      properties: {
        status: { type: 'string' },
      },
    };

    harness.connection.turnStart.mockImplementationOnce(async () => {
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { status: 'completed' },
      });
      return { turnId: 'turn-1' };
    });

    await harness.executeCodexStepViaAppServer('prompt', '/repo', {}, { outputSchema });

    expect(harness.connection.turnStart.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ outputSchema })
    );
  });

  test('starts a correction turn when schema-backed output is not JSON', async () => {
    const harness = await createHarness();
    const outputSchema = {
      type: 'object',
      properties: {
        status: { type: 'string' },
      },
    };

    harness.formatter.getFinalAgentMessage
      .mockReturnValueOnce('not json')
      .mockReturnValueOnce('{"status":"ok"}');

    harness.connection.turnStart.mockImplementation(async () => {
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { status: 'completed' },
      });
      return { turnId: 'turn-1' };
    });

    const output = await harness.executeCodexStepViaAppServer(
      'prompt',
      '/repo',
      {},
      { outputSchema }
    );

    expect(output).toBe('{"status":"ok"}');
    expect(harness.connection.turnStart).toHaveBeenCalledTimes(2);
    expect(harness.connection.turnStart.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        outputSchema,
        input: [{ type: 'text', text: 'prompt' }],
      })
    );
    expect(harness.connection.turnStart.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        outputSchema,
        input: [
          {
            type: 'text',
            text: expect.stringContaining('The final output is not valid JSON'),
          },
        ],
      })
    );
    const correctionInput = harness.connection.turnStart.mock.calls[1]?.[0]?.input?.[0]?.text;
    expect(correctionInput).toContain('"status"');
    expect(correctionInput).not.toContain('Previous invalid final output');
    expect(correctionInput).not.toContain('\nnot json');
  });

  test('keeps the connection open for schema correction after an unanswered root steer', async () => {
    const harness = await createHarness();
    const outputSchema = {
      type: 'object',
      properties: {
        status: { type: 'string' },
      },
    };
    let boundAdapter: TestAdapter | undefined;
    const rootInput = {
      bind: (adapter: TestAdapter): void => {
        boundAdapter = adapter;
      },
      unbind: (adapter: TestAdapter): void => {
        if (boundAdapter === adapter) boundAdapter = undefined;
      },
    };

    harness.formatter.getFinalAgentMessage
      .mockReturnValueOnce('not json')
      .mockReturnValueOnce('{"status":"ok"}');
    harness.connection.turnSteer.mockImplementationOnce(() => new Promise(() => {}));

    const execution = harness.executeCodexStepViaAppServer(
      'prompt',
      '/repo',
      {},
      {
        appServerMode: 'single-turn-with-steering',
        orchestratorInputAdapter: rootInput,
        outputSchema,
      }
    );

    await waitFor(() => boundAdapter?.activity === 'active');
    void boundAdapter?.deliver(rootInputMessage('unanswered', 'steer before completion'));
    await waitFor(() => harness.connection.turnSteer.mock.calls.length === 1);
    harness.connectionHandlers.onNotification?.('turn/completed', {
      turn: { id: 'turn-1', status: 'completed' },
    });

    await waitFor(() => harness.connection.turnStart.mock.calls.length === 2);
    expect(harness.connection.close).not.toHaveBeenCalled();
    harness.connectionHandlers.onNotification?.('turn/completed', {
      turn: { id: 'turn-1', status: 'completed' },
    });

    await expect(execution).resolves.toBe('{"status":"ok"}');
    expect(harness.connection.close).toHaveBeenCalledTimes(1);
  });

  test('starts a correction turn when schema-backed JSON fails schema validation', async () => {
    const harness = await createHarness();
    const outputSchema = {
      type: 'object',
      required: ['status'],
      properties: {
        status: { type: 'string' },
      },
      additionalProperties: false,
    };

    harness.formatter.getFinalAgentMessage
      .mockReturnValueOnce('{"status":404}')
      .mockReturnValueOnce('{"status":"ok"}');

    harness.connection.turnStart.mockImplementation(async () => {
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { status: 'completed' },
      });
      return { turnId: 'turn-1' };
    });

    const output = await harness.executeCodexStepViaAppServer(
      'prompt',
      '/repo',
      {},
      { outputSchema }
    );

    expect(output).toBe('{"status":"ok"}');
    expect(harness.connection.turnStart).toHaveBeenCalledTimes(2);
    const correctionInput = harness.connection.turnStart.mock.calls[1]?.[0]?.input?.[0]?.text;
    expect(correctionInput).toContain('Validation failure:');
    expect(correctionInput).toContain('must be string');
    expect(correctionInput).toContain('"status"');
    expect(correctionInput).not.toContain('{"status":404}');
  });

  test('starts a fresh conversion thread when schema correction is still invalid', async () => {
    const harness = await createHarness();
    const outputSchema = {
      type: 'object',
      required: ['status'],
      properties: {
        status: { type: 'string' },
      },
      additionalProperties: false,
    };

    harness.formatter.getFinalAgentMessage
      .mockReturnValueOnce('Status: ok')
      .mockReturnValueOnce('Still not JSON')
      .mockReturnValueOnce('{"status":"ok"}');

    harness.connection.threadStart
      .mockResolvedValueOnce({ threadId: 'thread-1' })
      .mockResolvedValueOnce({ threadId: 'thread-2' });
    harness.connection.turnStart.mockImplementation(async () => {
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { status: 'completed' },
      });
      return { turnId: 'turn-1' };
    });

    const output = await harness.executeCodexStepViaAppServer(
      'prompt',
      '/repo',
      {},
      { outputSchema }
    );

    expect(output).toBe('{"status":"ok"}');
    expect(harness.connection.threadStart).toHaveBeenCalledTimes(2);
    expect(harness.connection.turnStart).toHaveBeenCalledTimes(3);
    expect(harness.connection.turnStart.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ threadId: 'thread-1' })
    );
    expect(harness.connection.turnStart.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({ threadId: 'thread-1' })
    );
    expect(harness.connection.turnStart.mock.calls[2]?.[0]).toEqual(
      expect.objectContaining({ threadId: 'thread-2' })
    );
    const conversionInput = harness.connection.turnStart.mock.calls[2]?.[0]?.input?.[0]?.text;
    expect(conversionInput).toContain('Status: ok');
    expect(conversionInput).not.toContain('Still not JSON');
    expect(conversionInput).toContain('"status"');
    expect(conversionInput).toContain('Do not perform the original task again');
  });

  test.each([false, true])(
    'passes model and sandbox settings with allowAllTools=%s',
    async (allowAllTools: boolean) => {
      const harness = await createHarness();

      harness.connection.turnStart.mockImplementationOnce(async () => {
        harness.connectionHandlers.onNotification?.('turn/completed', {
          turn: { status: 'completed' },
        });
        return { turnId: 'turn-1' };
      });

      const previousAllowAllTools = process.env.ALLOW_ALL_TOOLS;
      process.env.ALLOW_ALL_TOOLS = String(allowAllTools);
      try {
        await harness.executeCodexStepViaAppServer('prompt', '/repo', {}, { model: 'gpt-5' });
      } finally {
        if (previousAllowAllTools === undefined) {
          delete process.env.ALLOW_ALL_TOOLS;
        } else {
          process.env.ALLOW_ALL_TOOLS = previousAllowAllTools;
        }
      }

      const threadParams = harness.connection.threadStart.mock.calls[0]?.[0];
      if (allowAllTools) {
        expect(threadParams).toEqual(
          expect.objectContaining({ sandbox: 'danger-full-access', approvalPolicy: 'never' })
        );
      } else {
        expect(threadParams).not.toHaveProperty('sandbox');
      }

      expect(harness.connection.threadStart.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({ model: 'gpt-5' })
      );
      expect(harness.connection.turnStart.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({ model: 'gpt-5' })
      );
    }
  );

  test.each([false, true])(
    'uses the read-only sandbox for each thread with allowAllTools=%s',
    async (allowAllTools: boolean) => {
      const harness = await createHarness();
      // The invalid output starts a second thread for the schema conversion.
      harness.formatter.getFinalAgentMessage
        .mockReturnValueOnce('not JSON')
        .mockReturnValueOnce('not JSON')
        .mockReturnValueOnce('{}');
      harness.connection.turnStart.mockImplementation(async () => {
        harness.connectionHandlers.onNotification?.('turn/completed', {
          turn: { status: 'completed' },
        });
        return { turnId: 'turn-1' };
      });

      vi.stubEnv('ALLOW_ALL_TOOLS', String(allowAllTools));
      try {
        await harness.executeCodexStepViaAppServer(
          'prompt',
          '/repo',
          {},
          { readOnly: true, outputSchema: { type: 'object' } }
        );
      } finally {
        vi.unstubAllEnvs();
      }

      expect(harness.connection.threadStart).toHaveBeenCalledTimes(2);
      for (const [params] of harness.connection.threadStart.mock.calls) {
        expect(params).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'never' });
      }
      expect(harness.createApprovalHandlerMock).toHaveBeenCalledWith({
        sandboxAllowsFileWrites: false,
        writableRoots: [],
        declineAll: true,
      });
    }
  );

  test('creates and cleans up tunnel server when tunnel is not active', async () => {
    const harness = await createHarness({ tunnelActive: false });

    harness.connection.turnStart.mockImplementationOnce(async () => {
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { status: 'completed' },
      });
      return { turnId: 'turn-1' };
    });

    await harness.executeCodexStepViaAppServer('prompt', '/repo', {});

    expect(harness.isTunnelActiveMock).toHaveBeenCalledTimes(1);
    expect(harness.createPromptRequestHandlerMock).toHaveBeenCalledTimes(1);
    expect(harness.createTunnelServerMock).toHaveBeenCalledTimes(1);
    expect(harness.tunnelCloseMock).toHaveBeenCalledTimes(1);

    const createOptions = harness.connectionCreateOptions.current;
    expect(createOptions?.env?.TIM_OUTPUT_SOCKET).toEqual(expect.any(String));
  });

  test('passes project environment options and Codex app-server env overrides to connection', async () => {
    const harness = await createHarness();
    const timEnvironment = {
      environment: {
        TIM_DATABASE_NAME: 'db_{{planId}}',
      },
      context: {
        planId: '374',
      },
    };

    harness.connection.turnStart.mockImplementationOnce(async () => {
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { status: 'completed' },
      });
      return { turnId: 'turn-1' };
    });

    await harness.executeCodexStepViaAppServer('prompt', '/repo', {}, { timEnvironment });

    expect(harness.connectionCreateOptions.current).toMatchObject({
      cwd: '/repo',
      sessionProcessLabel: 'Codex app-server',
      timEnvironment,
      env: {
        TIM_EXECUTOR: 'codex',
        TIM_NOTIFY_SUPPRESS: '1',
      },
    });
  });

  test('wires approval handler into app-server connection', async () => {
    const harness = await createHarness();

    harness.connection.turnStart.mockImplementationOnce(async () => {
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { status: 'completed' },
      });
      return { turnId: 'turn-1' };
    });

    await harness.executeCodexStepViaAppServer('prompt', '/repo', {});

    expect(harness.createApprovalHandlerMock).toHaveBeenCalledTimes(1);
    expect(harness.createApprovalHandlerMock.mock.calls[0]?.[0]).toEqual({
      sandboxAllowsFileWrites: true,
      writableRoots: ['/repo'],
    });

    expect(harness.connectionCreateOptions.current?.onServerRequest).not.toBe(
      harness.approvalHandler
    );
    await harness.connectionHandlers.onServerRequest?.('item/commandExecution/requestApproval', 1, {
      command: 'git status',
    });
    expect(harness.approvalHandler).toHaveBeenCalledWith(
      'item/commandExecution/requestApproval',
      1,
      { command: 'git status' }
    );
  });

  test('routes dynamic tool calls before approvals, including permissive approvals', async () => {
    process.env.ALLOW_ALL_TOOLS = '1';
    const dynamicHandler = vi.fn(async () => ({
      contentItems: [{ type: 'inputText' as const, text: 'dynamic result' }],
      success: true,
    }));
    const harness = await createHarness();
    const provider = createDynamicToolProvider(dynamicHandler);

    harness.connection.turnStart.mockImplementationOnce(async () => {
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { status: 'completed' },
      });
      return { turnId: 'turn-1' };
    });

    await harness.executeCodexStepViaAppServer(
      'prompt',
      '/repo',
      {},
      {
        dynamicToolProvider: provider,
      }
    );

    const result = await harness.connectionHandlers.onServerRequest?.('item/tool/call', 42, {
      threadId: 'thread-1',
      turnId: 'turn-1',
      callId: 'call-1',
      tool: 'ListTimAgents',
      arguments: {},
    });
    expect(result).toEqual({
      contentItems: [{ type: 'inputText', text: 'dynamic result' }],
      success: true,
    });
    expect(dynamicHandler).toHaveBeenCalledTimes(1);
    expect(harness.approvalHandler).not.toHaveBeenCalledWith(
      'item/tool/call',
      42,
      expect.anything()
    );

    await harness.connectionHandlers.onServerRequest?.(
      'item/commandExecution/requestApproval',
      43,
      { command: 'git status' }
    );
    expect(harness.approvalHandler).toHaveBeenCalledWith(
      'item/commandExecution/requestApproval',
      43,
      { command: 'git status' }
    );
  });

  test('routes dynamic tool calls before normal approval handling', async () => {
    const dynamicHandler = vi.fn(async () => ({
      contentItems: [{ type: 'inputText' as const, text: 'validation failed' }],
      success: false,
    }));
    const harness = await createHarness();
    const provider = createDynamicToolProvider(dynamicHandler);

    harness.connection.turnStart.mockImplementationOnce(async () => {
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { status: 'completed' },
      });
      return { turnId: 'turn-1' };
    });

    await harness.executeCodexStepViaAppServer(
      'prompt',
      '/repo',
      {},
      { dynamicToolProvider: provider }
    );

    await expect(
      harness.connectionHandlers.onServerRequest?.('item/tool/call', 44, {
        threadId: 'thread-1',
        turnId: 'turn-1',
        callId: 'call-1',
        tool: 'ListTimAgents',
        arguments: {},
      })
    ).resolves.toEqual({
      contentItems: [{ type: 'inputText', text: 'validation failed' }],
      success: false,
    });
    expect(dynamicHandler).toHaveBeenCalledTimes(1);
    expect(harness.approvalHandler).not.toHaveBeenCalledWith(
      'item/tool/call',
      44,
      expect.anything()
    );
  });

  test('rejects dynamic calls as unsupported when no provider is installed', async () => {
    const harness = await createHarness();

    harness.connection.turnStart.mockImplementationOnce(async () => {
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { status: 'completed' },
      });
      return { turnId: 'turn-1' };
    });

    await harness.executeCodexStepViaAppServer('prompt', '/repo', {});

    await expect(
      harness.connectionHandlers.onServerRequest?.('item/tool/call', 42, {
        threadId: 'thread-1',
        turnId: 'turn-1',
        callId: 'call-1',
        tool: 'ListTimAgents',
        arguments: {},
      })
    ).rejects.toMatchObject({ code: -32601 });
    expect(harness.approvalHandler).not.toHaveBeenCalledWith(
      'item/tool/call',
      42,
      expect.anything()
    );
  });

  test('installs dynamic definitions and preserves them on schema conversion threads', async () => {
    const harness = await createHarness();
    const provider = createDynamicToolProvider();
    const outputSchema = {
      type: 'object',
      required: ['status'],
      properties: { status: { type: 'string' } },
      additionalProperties: false,
    };
    harness.formatter.getFinalAgentMessage
      .mockReturnValueOnce('{"status":404}')
      .mockReturnValueOnce('{"status":404}')
      .mockReturnValueOnce('{"status":"ok"}');
    harness.connection.threadStart
      .mockResolvedValueOnce({ threadId: 'thread-1' })
      .mockResolvedValueOnce({ threadId: 'thread-2' });
    harness.connection.turnStart.mockImplementation(async () => {
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { status: 'completed' },
      });
      return { turnId: 'turn-1' };
    });

    const output = await harness.executeCodexStepViaAppServer(
      'prompt',
      '/repo',
      {},
      {
        outputSchema,
        dynamicToolProvider: provider,
      }
    );

    expect(output).toBe('{"status":"ok"}');
    expect(harness.connection.threadStart).toHaveBeenCalledTimes(2);
    expect(harness.connectionCreateOptions.current).toEqual(
      expect.objectContaining({ experimentalApi: true })
    );
    expect(harness.connection.threadStart.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ dynamicTools: provider.definitions })
    );
    expect(harness.connection.threadStart.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({ dynamicTools: provider.definitions })
    );
  });

  test('wraps dynamic thread-start rejection without starting a turn', async () => {
    const harness = await createHarness();
    const provider = createDynamicToolProvider();
    harness.connection.threadStart.mockRejectedValueOnce(new Error('dynamicTools rejected'));

    const compatibilityError = await harness
      .executeCodexStepViaAppServer(
        'prompt',
        '/repo',
        {},
        {
          dynamicToolProvider: provider,
        }
      )
      .catch((error: unknown) => error);

    expect(compatibilityError).toMatchObject({
      name: 'CodexDynamicToolsCompatibilityError',
      message: expect.stringContaining('does not support experimental dynamic tools'),
      cause: expect.objectContaining({ message: 'dynamicTools rejected' }),
    });
    expect(harness.connection.turnStart).not.toHaveBeenCalled();
    expect(harness.connection.close).toHaveBeenCalledTimes(1);
  });

  test('preserves connection-create failures with a dynamic provider', async () => {
    const initializationError = new Error('experimentalApi rejected');
    const harness = await createHarness({
      connectionCreateError: initializationError,
    });
    const provider = createDynamicToolProvider();

    const connectionError = await harness
      .executeCodexStepViaAppServer(
        'prompt',
        '/repo',
        {},
        {
          dynamicToolProvider: provider,
        }
      )
      .catch((error: unknown) => error);

    expect(connectionError).toBe(initializationError);
    expect(harness.connection.turnStart).not.toHaveBeenCalled();
  });

  test('preserves conversion-thread failures after dynamic negotiation succeeds', async () => {
    const harness = await createHarness();
    const provider = createDynamicToolProvider();
    const conversionError = new Error('conversion thread transport failed');
    const outputSchema = {
      type: 'object',
      required: ['status'],
      properties: { status: { type: 'string' } },
      additionalProperties: false,
    };

    harness.formatter.getFinalAgentMessage
      .mockReturnValueOnce('Status: ok')
      .mockReturnValueOnce('Still not JSON');
    harness.connection.threadStart
      .mockResolvedValueOnce({ threadId: 'thread-1' })
      .mockRejectedValueOnce(conversionError);
    harness.connection.turnStart.mockImplementation(async () => {
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { status: 'completed' },
      });
      return { turnId: 'turn-1' };
    });

    await expect(
      harness.executeCodexStepViaAppServer(
        'prompt',
        '/repo',
        {},
        { outputSchema, dynamicToolProvider: provider }
      )
    ).rejects.toBe(conversionError);
    expect(harness.connection.threadStart).toHaveBeenCalledTimes(2);
    expect(harness.connection.close).toHaveBeenCalledTimes(1);
  });

  test('passes dynamic definitions only when a provider is installed', async () => {
    const harness = await createHarness();

    harness.connection.turnStart.mockImplementationOnce(async () => {
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { status: 'completed' },
      });
      return { turnId: 'turn-1' };
    });

    await harness.executeCodexStepViaAppServer('prompt', '/repo', {});

    expect(harness.connectionCreateOptions.current).not.toHaveProperty('experimentalApi');
    expect(harness.connection.threadStart).toHaveBeenCalledWith(
      expect.not.objectContaining({ dynamicTools: expect.anything() })
    );
  });

  test('does not retry after a dynamic thread-start compatibility failure', async () => {
    const harness = await createHarness();
    const provider = createDynamicToolProvider();
    harness.connection.threadStart.mockRejectedValue(new Error('dynamicTools rejected'));

    await expect(
      harness.executeCodexStepViaAppServer(
        'prompt',
        '/repo',
        {},
        {
          dynamicToolProvider: provider,
        }
      )
    ).rejects.toThrow(/does not support experimental dynamic tools/i);
    expect(harness.connection.turnStart).not.toHaveBeenCalled();
    expect(harness.connection.close).toHaveBeenCalledTimes(1);
  });

  test('preserves initialization errors when no dynamic provider is installed', async () => {
    const error = new Error('ordinary app-server initialization failure');
    const harness = await createHarness({ connectionCreateError: error });

    await expect(harness.executeCodexStepViaAppServer('prompt', '/repo', {})).rejects.toBe(error);
  });

  test('includes external config directory in writable roots passed to approval handler', async () => {
    const harness = await createHarness();

    harness.connection.turnStart.mockImplementationOnce(async () => {
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { status: 'completed' },
      });
      return { turnId: 'turn-1' };
    });

    await harness.executeCodexStepViaAppServer('prompt', '/repo', {
      isUsingExternalStorage: true,
      externalRepositoryConfigDir: '/shared-config',
    });

    expect(harness.createApprovalHandlerMock.mock.calls[0]?.[0]).toEqual({
      sandboxAllowsFileWrites: true,
      writableRoots: ['/repo', '/shared-config'],
    });
  });

  test('uses turn/steer while a chat turn is active', async () => {
    const harness = await createHarness({
      terminalInputLines: ['first message', 'second message'],
    });

    harness.connection.turnStart.mockImplementationOnce(async (params: any) => {
      harness.connectionHandlers.onNotification?.('item/completed', {
        item: {
          type: 'agentMessage',
          text: `reply for ${params.input[0].text}`,
        },
      });
      harness.connectionHandlers.onNotification?.('turn/started', {
        turn: { id: 'turn-1' },
      });
      return { turnId: 'turn-1' };
    });

    harness.connection.turnSteer.mockImplementationOnce(async (params: any) => {
      harness.connectionHandlers.onNotification?.('item/completed', {
        item: {
          type: 'agentMessage',
          text: `reply for ${params.input[0].text}`,
        },
      });
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { id: 'turn-1', status: 'completed' },
      });
      return { turnId: 'turn-1' };
    });

    const output = await harness.executeCodexStepViaAppServer(
      '',
      '/repo',
      {},
      {
        appServerMode: 'chat-session',
        terminalInput: true,
      }
    );

    expect(output).toBe('final agent message');
    expect(harness.connection.turnStart).toHaveBeenCalledTimes(1);
    expect(harness.connection.turnSteer).toHaveBeenCalledTimes(1);
    expect(harness.connection.turnStart.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        input: [{ type: 'text', text: 'first message' }],
      })
    );
    expect(harness.connection.turnSteer.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        input: [{ type: 'text', text: 'second message' }],
        expectedTurnId: 'turn-1',
      })
    );
  });

  test('supports single-turn steering mode and exits after completion', async () => {
    const harness = await createHarness({
      terminalInputLines: ['steer message'],
    });

    harness.connection.turnStart.mockImplementationOnce(async () => {
      harness.connectionHandlers.onNotification?.('turn/started', {
        turn: { id: 'turn-subagent' },
      });
      return { turnId: 'turn-subagent' };
    });

    harness.connection.turnSteer.mockImplementationOnce(async () => {
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { id: 'turn-subagent', status: 'completed' },
      });
      return { turnId: 'turn-subagent' };
    });

    const output = await harness.executeCodexStepViaAppServer(
      'initial prompt',
      '/repo',
      {},
      {
        appServerMode: 'single-turn-with-steering',
        terminalInput: true,
      }
    );

    expect(output).toBe('final agent message');
    expect(harness.connection.turnStart).toHaveBeenCalledTimes(1);
    expect(harness.connection.turnSteer).toHaveBeenCalledTimes(1);
    expect(harness.connection.turnStart.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        input: [{ type: 'text', text: 'initial prompt' }],
      })
    );
    expect(harness.connection.turnSteer.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        input: [{ type: 'text', text: 'steer message' }],
        expectedTurnId: 'turn-subagent',
      })
    );
  });

  test('does not start Codex after an earlier session stop request', async (): Promise<void> => {
    const harness = await createHarness({ loggerAdapterKind: 'headless' });
    harness.loggerAdapter!.hasSessionEndRequest = true;

    await expect(
      harness.executeCodexStepViaAppServer(
        'run the plan',
        '/repo',
        {},
        {
          appServerMode: 'single-turn-with-steering',
        }
      )
    ).rejects.toThrow('Session ended');
    expect(harness.connectionCreateMock).not.toHaveBeenCalled();
    expect(harness.connection.turnStart).not.toHaveBeenCalled();
  });

  test('stops during app-server startup before starting a thread', async (): Promise<void> => {
    const harness = await createHarness({ loggerAdapterKind: 'headless' });
    harness.connectionCreateMock.mockImplementationOnce(
      async (): Promise<Harness['connection']> => {
        const handler = harness.loggerAdapter?.setEndSessionHandler?.mock
          .calls[0]?.[0] as () => void;
        handler();
        return harness.connection;
      }
    );

    await expect(
      harness.executeCodexStepViaAppServer(
        'run the plan',
        '/repo',
        {},
        {
          appServerMode: 'single-turn-with-steering',
        }
      )
    ).rejects.toThrow('Session ended');
    expect(harness.connection.threadStart).not.toHaveBeenCalled();
    expect(harness.connection.close).toHaveBeenCalledTimes(1);
  });

  test.each(['single-turn', 'single-turn-with-steering'] as const)(
    'headless end session stops %s without returning success or retrying',
    async (appServerMode: 'single-turn' | 'single-turn-with-steering'): Promise<void> => {
      const harness = await createHarness({ loggerAdapterKind: 'headless' });

      harness.connection.turnStart.mockImplementationOnce(async () => ({
        turnId: 'turn-single',
      }));

      const result = harness.executeCodexStepViaAppServer(
        'generate the plan',
        '/repo',
        {},
        { appServerMode }
      );

      await waitFor(
        () => (harness.loggerAdapter?.setEndSessionHandler?.mock.calls.length ?? 0) === 1
      );
      await waitFor(() => harness.connection.turnStart.mock.calls.length === 1);

      const handler = harness.loggerAdapter?.setEndSessionHandler?.mock.calls[0]?.[0] as
        | (() => void)
        | undefined;
      expect(handler).toBeDefined();
      handler?.();

      await expect(result).rejects.toThrow('Session ended');
      expect(harness.connection.turnStart).toHaveBeenCalledTimes(1);
      expect(harness.connection.close).toHaveBeenCalledTimes(1);
      expect(harness.connection.turnInterrupt).toHaveBeenCalledWith({
        threadId: 'thread-1',
        turnId: 'turn-single',
      });
      expect(harness.loggerAdapter?.setForceEndSessionHandler?.mock.calls[0]?.[0]).toEqual(
        expect.any(Function)
      );
      expect(harness.loggerAdapter?.setForceEndSessionHandler).toHaveBeenLastCalledWith(undefined);
    }
  );

  test('acknowledges root steering only while the provider accepts the turn', async () => {
    const harness = await createHarness();
    let boundAdapter: TestAdapter | undefined;
    const rootInput = {
      bind: (adapter: TestAdapter): void => {
        boundAdapter = adapter;
      },
      unbind: (adapter: TestAdapter): void => {
        if (boundAdapter === adapter) boundAdapter = undefined;
      },
    };

    const execution = harness.executeCodexStepViaAppServer(
      'initial prompt',
      '/repo',
      {},
      {
        appServerMode: 'single-turn-with-steering',
        orchestratorInputAdapter: rootInput,
      }
    );

    await waitFor(() => boundAdapter?.activity === 'active');
    const activeAdapter = boundAdapter;
    expect(activeAdapter).toBeDefined();
    await expect(
      activeAdapter!.deliver(rootInputMessage('accepted', 'accepted while active'))
    ).resolves.toBe('steered');
    expect(harness.connection.turnSteer).toHaveBeenCalledWith(
      expect.objectContaining({
        input: [{ type: 'text', text: 'Agent message from orchestrator:\naccepted while active' }],
        expectedTurnId: 'turn-1',
      })
    );

    harness.connectionHandlers.onNotification?.('turn/completed', {
      turn: { id: 'turn-1', status: 'completed' },
    });
    await waitFor(() => activeAdapter!.activity === 'temporarily-unavailable');
    expect(activeAdapter!.deliver(rootInputMessage('late', 'queue after result close'))).toBe(
      'temporarily-unavailable'
    );

    await expect(execution).resolves.toBe('final agent message');

    const nextHarness = await createHarness();
    const nextExecution = nextHarness.executeCodexStepViaAppServer(
      'next orchestrator turn',
      '/repo',
      {},
      {
        appServerMode: 'single-turn-with-steering',
        orchestratorInputAdapter: rootInput,
      }
    );
    await waitFor(() => boundAdapter?.activity === 'active');
    await expect(
      boundAdapter!.deliver(rootInputMessage('late', 'queue after result close'))
    ).resolves.toBe('steered');
    expect(nextHarness.connection.turnSteer).toHaveBeenCalledWith(
      expect.objectContaining({
        input: [
          { type: 'text', text: 'Agent message from orchestrator:\nqueue after result close' },
        ],
      })
    );
    nextHarness.connectionHandlers.onNotification?.('turn/completed', {
      turn: { id: 'turn-1', status: 'completed' },
    });
    await expect(nextExecution).resolves.toBe('final agent message');
  });

  test('keeps the connection open for a continue retry after an unanswered root steer', async () => {
    const harness = await createHarness();
    let boundAdapter: TestAdapter | undefined;
    const rootInput = {
      bind: (adapter: TestAdapter): void => {
        boundAdapter = adapter;
      },
      unbind: (adapter: TestAdapter): void => {
        if (boundAdapter === adapter) boundAdapter = undefined;
      },
    };
    harness.connection.turnSteer.mockImplementationOnce(() => new Promise(() => {}));
    const execution = harness.executeCodexStepViaAppServer(
      'initial prompt',
      '/repo',
      {},
      {
        appServerMode: 'single-turn-with-steering',
        orchestratorInputAdapter: rootInput,
      }
    );

    await waitFor(() => boundAdapter?.activity === 'active');
    void boundAdapter?.deliver(rootInputMessage('unanswered', 'steer before retry'));
    await waitFor(() => harness.connection.turnSteer.mock.calls.length === 1);
    harness.connectionHandlers.onNotification?.('turn/completed', {
      turn: { id: 'turn-1', status: 'failed' },
    });

    await waitFor(() => harness.connection.turnStart.mock.calls.length === 2);
    expect(harness.connection.close).not.toHaveBeenCalled();
    harness.connectionHandlers.onNotification?.('turn/completed', {
      turn: { id: 'turn-2', status: 'completed' },
    });

    await expect(execution).resolves.toBe('final agent message');
    expect(harness.connection.turnStart).toHaveBeenCalledTimes(2);
    expect(harness.connection.turnStart.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({ input: [{ type: 'text', text: 'continue' }] })
    );
    expect(harness.connection.close).toHaveBeenCalledTimes(1);
  });

  test('does not hang teardown when a root turn/steer request never answers', async () => {
    const harness = await createHarness();
    harness.connection.turnSteer.mockImplementationOnce(() => new Promise(() => {}));
    let boundAdapter: TestAdapter | undefined;
    const rootInput = {
      bind: (adapter: TestAdapter): void => {
        boundAdapter = adapter;
      },
      unbind: (adapter: TestAdapter): void => {
        if (boundAdapter === adapter) boundAdapter = undefined;
      },
    };

    const execution = harness.executeCodexStepViaAppServer(
      'initial prompt',
      '/repo',
      {},
      {
        appServerMode: 'single-turn-with-steering',
        orchestratorInputAdapter: rootInput,
      }
    );

    await waitFor(() => boundAdapter?.activity === 'active');
    void boundAdapter?.deliver(rootInputMessage('unanswered', 'race the teardown'));
    await waitFor(() => harness.connection.turnSteer.mock.calls.length === 1);
    harness.connectionHandlers.onNotification?.('turn/completed', {
      turn: { id: 'turn-1', status: 'completed' },
    });

    await expect(execution).resolves.toBe('final agent message');
    expect(harness.connection.close).toHaveBeenCalledTimes(1);
  });

  test('does not emit duplicate structured gui input messages in headless chat sessions', async () => {
    const harness = await createHarness({ loggerAdapterKind: 'headless' });

    harness.connection.turnStart.mockImplementationOnce(async () => {
      throw new Error('stop after gui input');
    });

    const result = harness.executeCodexStepViaAppServer(
      '',
      '/repo',
      {},
      { appServerMode: 'chat-session' }
    );

    await waitFor(() => (harness.loggerAdapter?.setUserInputHandler.mock.calls.length ?? 0) === 1);

    const handler = harness.loggerAdapter?.setUserInputHandler.mock.calls[0]?.[0] as
      | ((content: string) => void)
      | undefined;
    expect(handler).toBeDefined();
    handler?.('gui input');

    await expect(result).rejects.toThrow('stop after gui input');
    expect(
      harness.sendStructuredMock.mock.calls.some(
        (call) =>
          call[0] &&
          typeof call[0] === 'object' &&
          call[0].type === 'user_terminal_input' &&
          call[0].source === 'gui' &&
          call[0].content === 'gui input'
      )
    ).toBe(false);
  });

  test('registers a logical executor node for a shared app-server connection', async () => {
    const harness = await createHarness({ sharedAppServer: true });
    harness.connection.turnStart.mockImplementationOnce(async () => ({
      turnId: 'turn-1',
    }));
    harness.connection.turnInterrupt.mockImplementationOnce(async () => {
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { status: 'interrupted' },
      });
    });

    const { runWithSessionProcessOwner, SessionProcessOwner } =
      await import('../../../common/session_process_control.js');
    const { SessionProcessRegistry, SessionProcessRegistryLifecycleSink, toProcessId } =
      await import('../../../common/session_process.js');
    const registry = new SessionProcessRegistry({
      sessionId: 'shared-session',
    });
    const ownerProcessId = toProcessId('shared-owner');
    if (!ownerProcessId) {
      throw new Error('Invalid test owner process ID');
    }
    registry.register({
      processId: ownerProcessId,
      kind: 'tim',
      label: 'shared owner',
      state: 'running',
    });
    const owner = new SessionProcessOwner({
      sessionId: 'shared-session',
      ownerProcessId,
      lifecycleSink: new SessionProcessRegistryLifecycleSink(registry),
    });

    try {
      const result = runWithSessionProcessOwner(owner, () =>
        harness.executeCodexStepViaAppServer('do work', '/repo', {})
      );

      await waitFor(() =>
        registry
          .getSnapshot()
          .some((node) => node.label === 'Codex thread' && node.state === 'running')
      );
      const liveLogicalNode = registry
        .getSnapshot()
        .find((node) => node.label === 'Codex thread' && node.state === 'running');
      expect(liveLogicalNode).toBeDefined();
      expect(owner.endExecutor(liveLogicalNode!.processId)).toBe('ended');
      await expect(result).rejects.toThrow('Session ended');

      const logicalNode = registry.getSnapshot().find((node) => node.label === 'Codex thread');
      expect(logicalNode).toMatchObject({
        kind: 'executor',
        control: 'end',
        threadId: 'thread-1',
        command: 'codex thread thread-1',
        state: 'exited',
      });
      expect(logicalNode?.pid).toBeUndefined();
      expect(harness.connection.setGracefulEndHandler).toHaveBeenCalledTimes(1);
      expect(harness.connection.updateMetadata).toHaveBeenCalledWith({
        threadId: 'thread-1',
      });
    } finally {
      owner.dispose();
    }
  });

  test('headless end session interrupts an active chat turn', async () => {
    const harness = await createHarness({ loggerAdapterKind: 'headless' });

    harness.connection.turnStart.mockImplementationOnce(async () => ({
      turnId: 'turn-1',
    }));

    const result = harness.executeCodexStepViaAppServer(
      'generate the plan',
      '/repo',
      {},
      { appServerMode: 'chat-session' }
    );

    await waitFor(
      () => (harness.loggerAdapter?.setEndSessionHandler?.mock.calls.length ?? 0) === 1
    );
    await waitFor(() => harness.connection.turnStart.mock.calls.length === 1);

    const handler = harness.loggerAdapter?.setEndSessionHandler?.mock.calls[0]?.[0] as
      | (() => void)
      | undefined;
    expect(handler).toBeDefined();
    handler?.();

    await expect(result).resolves.toBe('final agent message');
    expect(harness.connection.turnInterrupt).toHaveBeenCalledWith({
      threadId: 'thread-1',
      turnId: 'turn-1',
    });
    expect(harness.connection.close).toHaveBeenCalledTimes(1);
    expect(harness.loggerAdapter?.setEndSessionHandler).toHaveBeenLastCalledWith(undefined);
    expect(harness.loggerAdapter?.setForceEndSessionHandler).toHaveBeenLastCalledWith(undefined);
  });

  test('headless end session interrupts once turnStart later returns a turn id', async () => {
    const harness = await createHarness({ loggerAdapterKind: 'headless' });
    let resolveTurnStart: ((value: { turnId: string }) => void) | undefined;

    harness.connection.turnStart.mockImplementationOnce(
      async () =>
        await new Promise<{ turnId: string }>((resolve) => {
          resolveTurnStart = resolve;
        })
    );

    const result = harness.executeCodexStepViaAppServer(
      'generate the plan',
      '/repo',
      {},
      { appServerMode: 'chat-session' }
    );

    await waitFor(
      () => (harness.loggerAdapter?.setEndSessionHandler?.mock.calls.length ?? 0) === 1
    );
    await waitFor(() => harness.connection.turnStart.mock.calls.length === 1);

    const handler = harness.loggerAdapter?.setEndSessionHandler?.mock.calls[0]?.[0] as
      | (() => void)
      | undefined;
    handler?.();
    expect(harness.connection.turnInterrupt).not.toHaveBeenCalled();

    resolveTurnStart?.({ turnId: 'turn-late' });

    await expect(result).resolves.toBe('final agent message');
    expect(harness.connection.turnInterrupt).toHaveBeenCalledWith({
      threadId: 'thread-1',
      turnId: 'turn-late',
    });
    expect(harness.connection.close).toHaveBeenCalledTimes(1);
  });

  test('headless force end session also interrupts an active app-server turn', async () => {
    const harness = await createHarness({ loggerAdapterKind: 'headless' });

    harness.connection.turnStart.mockImplementationOnce(async () => ({
      turnId: 'turn-force',
    }));

    const result = harness.executeCodexStepViaAppServer(
      'generate the plan',
      '/repo',
      {},
      { appServerMode: 'chat-session' }
    );

    await waitFor(
      () => (harness.loggerAdapter?.setForceEndSessionHandler?.mock.calls.length ?? 0) === 1
    );
    await waitFor(() => harness.connection.turnStart.mock.calls.length === 1);

    const handler = harness.loggerAdapter?.setForceEndSessionHandler?.mock.calls[0]?.[0] as
      | (() => void)
      | undefined;
    expect(handler).toBeDefined();
    handler?.();

    await expect(result).resolves.toBe('final agent message');
    expect(harness.connection.turnInterrupt).toHaveBeenCalledWith({
      threadId: 'thread-1',
      turnId: 'turn-force',
    });
    expect(harness.connection.close).toHaveBeenCalledTimes(1);
  });

  describe('subprocess monitor wiring', () => {
    test('starts monitor with connection.pid when subprocessMonitor.rules is non-empty', async () => {
      const harness = await createHarness();

      harness.connection.turnStart.mockImplementationOnce(async () => {
        harness.connectionHandlers.onNotification?.('item/completed', {
          item: { type: 'agentMessage', text: 'ok' },
        });
        harness.connectionHandlers.onNotification?.('turn/completed', {
          turn: { status: 'completed' },
        });
        return { turnId: 'turn-1' };
      });

      const monitorStop = vi.fn();
      harness.startSubprocessMonitorMock.mockReturnValueOnce({
        stop: monitorStop,
      });

      await harness.executeCodexStepViaAppServer('do work', '/repo', {
        subprocessMonitor: {
          rules: [{ match: 'pnpm test', timeoutSeconds: 60 }],
          pollIntervalSeconds: 7,
        },
      });

      expect(harness.startSubprocessMonitorMock).toHaveBeenCalledOnce();
      const callArg = harness.startSubprocessMonitorMock.mock.calls[0][0];
      expect(callArg.rootPid).toBe(harness.connection.pid);
      expect(callArg.rules).toEqual([{ match: 'pnpm test', timeoutSeconds: 60 }]);
      expect(callArg.pollIntervalSeconds).toBe(7);
      expect(monitorStop).toHaveBeenCalledOnce();
    });

    test('does not start monitor when subprocessMonitor.rules is empty or missing', async () => {
      const harness = await createHarness();

      harness.connection.turnStart.mockImplementationOnce(async () => {
        harness.connectionHandlers.onNotification?.('item/completed', {
          item: { type: 'agentMessage', text: 'ok' },
        });
        harness.connectionHandlers.onNotification?.('turn/completed', {
          turn: { status: 'completed' },
        });
        return { turnId: 'turn-1' };
      });

      await harness.executeCodexStepViaAppServer('do work', '/repo', {});

      expect(harness.startSubprocessMonitorMock).not.toHaveBeenCalled();

      harness.connection.turnStart.mockImplementationOnce(async () => {
        harness.connectionHandlers.onNotification?.('item/completed', {
          item: { type: 'agentMessage', text: 'ok' },
        });
        harness.connectionHandlers.onNotification?.('turn/completed', {
          turn: { status: 'completed' },
        });
        return { turnId: 'turn-2' };
      });

      await harness.executeCodexStepViaAppServer('do work', '/repo', {
        subprocessMonitor: { rules: [] },
      });

      expect(harness.startSubprocessMonitorMock).not.toHaveBeenCalled();
    });

    test('validates monitor rules before allocating tunnel resources', async () => {
      const harness = await createHarness({ tunnelActive: false });

      harness.normalizeSubprocessMonitorRulesMock.mockImplementationOnce(() => {
        throw new Error('bad regex');
      });

      await expect(
        harness.executeCodexStepViaAppServer('do work', '/repo', {
          subprocessMonitor: {
            rules: [{ match: { regex: '(' }, timeoutSeconds: 60 }],
          },
        })
      ).rejects.toThrow(/bad regex/);

      expect(harness.connectionCreateMock).not.toHaveBeenCalled();
      expect(harness.createTunnelServerMock).not.toHaveBeenCalled();
    });
  });
  describe('persistent thread', () => {
    function completeTurns(harness: Harness): void {
      harness.connection.turnStart.mockImplementation(async () => {
        harness.connectionHandlers.onNotification?.('turn/completed', {
          turn: { status: 'completed' },
        });
        return { turnId: 'turn-1' };
      });
    }

    function sessionStarts(harness: Harness): unknown[] {
      return harness.sendStructuredMock.mock.calls
        .map(([message]) => message)
        .filter((message) => message.type === 'agent_session_start');
    }

    test.each([undefined, 'saved-thread'])(
      'uses the explicit sandbox with ALLOW_ALL_TOOLS (resume: %s)',
      async (resumeThreadId) => {
        process.env.ALLOW_ALL_TOOLS = 'true';
        const harness = await createHarness();
        completeTurns(harness);
        // The formatter reports a start only for `thread/started`, which a resume does not send.
        harness.formatter.handleNotification.mockImplementation(((method: string) =>
          method === 'thread/started'
            ? { structured: { type: 'agent_session_start', executor: 'codex' } }
            : {}) as never);

        await harness.executeCodexStepViaAppServer(
          'prompt',
          '/agents/overseer',
          {},
          { persistentThread: { resumeThreadId, developerInstructions: 'instructions' } }
        );
        harness.connectionHandlers.onNotification?.('thread/started', {});

        const open = resumeThreadId
          ? harness.connection.threadResume
          : harness.connection.threadStart;
        const unused = resumeThreadId
          ? harness.connection.threadStart
          : harness.connection.threadResume;
        expect(unused).not.toHaveBeenCalled();
        expect(open).toHaveBeenCalledTimes(1);
        expect(open.mock.calls[0]?.[0]).toMatchObject({
          cwd: '/agents/overseer',
          sandbox: 'workspace-write',
          approvalPolicy: 'on-request',
          developerInstructions: 'instructions',
          ...(resumeThreadId ? { threadId: resumeThreadId, excludeTurns: true } : {}),
        });
        expect(harness.createApprovalHandlerMock.mock.calls[0]?.[0]).toMatchObject({
          ignoreAllowAllTools: true,
        });
        expect(sessionStarts(harness)).toEqual([
          expect.objectContaining({ threadId: resumeThreadId ?? 'thread-1' }),
        ]);
      }
    );

    test.each([
      [undefined, '/agents/overseer/memory', false],
      ['saved-thread', '/agents/overseer/memory', false],
      [undefined, '/custom/memory', true],
      ['saved-thread', '/custom/memory', true],
    ])(
      'lets the sandbox write the memory (resume: %s, directory: %s)',
      async (resumeThreadId, memoryDirectory, outside) => {
        const harness = await createHarness();
        completeTurns(harness);

        await harness.executeCodexStepViaAppServer(
          'prompt',
          '/agents/overseer',
          {},
          // The sandbox reads these already, so they add no writable root.
          {
            persistentThread: {
              resumeThreadId,
              memoryDirectory,
              readOnlyDirectories: ['/agents/projects'],
            },
          }
        );

        const open = resumeThreadId
          ? harness.connection.threadResume
          : harness.connection.threadStart;
        expect(open.mock.calls[0]?.[0]).toMatchObject({
          sandbox: 'workspace-write',
          approvalPolicy: 'on-request',
        });
        expect(open.mock.calls[0]?.[0]).toHaveProperty('config', {
          'memories.use_memories': false,
          'memories.generate_memories': false,
          ...(outside ? { 'sandbox_workspace_write.writable_roots': [memoryDirectory] } : {}),
        });
        expect(harness.createApprovalHandlerMock.mock.calls[0]?.[0]).toMatchObject({
          writableRoots: ['/agents/overseer', memoryDirectory],
        });
      }
    );

    test('sends no config for a thread that is not persistent', async () => {
      const harness = await createHarness();
      completeTurns(harness);

      await harness.executeCodexStepViaAppServer('prompt', '/repo', {});

      expect(harness.connection.threadStart.mock.calls[0]?.[0]).not.toHaveProperty('config');
    });

    test('answers tool calls after a resume, which sends no tool definitions', async () => {
      const harness = await createHarness();
      completeTurns(harness);
      const provider = createDynamicToolProvider();

      await harness.executeCodexStepViaAppServer(
        'prompt',
        '/dir',
        {},
        { dynamicToolProvider: provider, persistentThread: { resumeThreadId: 'saved-thread' } }
      );

      expect(harness.connectionCreateOptions.current?.experimentalApi).toBe(true);
      expect(harness.connection.threadResume.mock.calls[0]?.[0]).not.toHaveProperty('dynamicTools');
      await expect(
        harness.connectionHandlers.onServerRequest?.('item/tool/call', 1, {})
      ).resolves.toMatchObject({ success: true });
    });

    test.each([
      [undefined, 'threadStart', 'Could not start a Codex thread: no rollout found'],
      [
        'saved-thread',
        'threadResume',
        'Could not resume Codex thread saved-thread: no rollout found',
      ],
    ] as const)(
      'fails without a fallback when the thread cannot open (%s)',
      async (resumeThreadId, method, message) => {
        const harness = await createHarness({ loggerAdapterKind: 'headless' });
        harness.connection[method].mockRejectedValue(new Error('no rollout found'));

        await expect(
          harness.executeCodexStepViaAppServer(
            'prompt',
            '/dir',
            {},
            {
              appServerMode: 'chat-session',
              endSessionTool: true,
              persistentThread: { resumeThreadId },
            }
          )
        ).rejects.toThrow(message);

        expect(harness.connection[method]).toHaveBeenCalledTimes(1);
        expect(
          harness.connection.threadStart.mock.calls.length +
            harness.connection.threadResume.mock.calls.length
        ).toBe(1);
        expect(harness.connection.turnStart).not.toHaveBeenCalled();
        expect(harness.connection.close).toHaveBeenCalledTimes(1);
        expect(sessionStarts(harness)).toEqual([]);
      }
    );

    test('fails when the app-server exits during a turn of a resumed thread', async () => {
      const harness = await createHarness();
      harness.connection.turnStart.mockImplementation(async () => {
        harness.connectionCreateOptions.current.onExit({ exitCode: 9 });
        return { turnId: 'turn-1' };
      });

      await expect(
        harness.executeCodexStepViaAppServer(
          'prompt',
          '/dir',
          {},
          { persistentThread: { resumeThreadId: 'saved-thread' } }
        )
      ).rejects.toThrow('exited unexpectedly with code 9');
      expect(harness.connection.threadStart).not.toHaveBeenCalled();
    });

    test('continues the turn after a compaction', async () => {
      const harness = await createHarness();
      harness.connection.turnStart.mockImplementation(async () => {
        harness.connectionHandlers.onNotification?.('item/completed', {
          item: { type: 'contextCompaction', id: 'compaction-1' },
        });
        harness.connectionHandlers.onNotification?.('turn/completed', {
          turn: { status: 'completed' },
        });
        return { turnId: 'turn-1' };
      });

      await expect(
        harness.executeCodexStepViaAppServer(
          'prompt',
          '/dir',
          {},
          { persistentThread: { resumeThreadId: 'saved-thread' } }
        )
      ).resolves.toBe('final agent message');
      expect(harness.connection.turnStart).toHaveBeenCalledTimes(1);
    });
  });

  describe('EndTimSession dynamic tool', () => {
    type UserInputHandler = (content: string) => void;

    function endSessionCall(args: unknown, callId: string = 'call-end'): Record<string, unknown> {
      return {
        threadId: 'thread-1',
        turnId: 'turn-1',
        callId,
        tool: 'EndTimSession',
        arguments: args,
      };
    }

    function trackSettled(promise: Promise<string>): { settled: boolean } {
      const state = { settled: false };
      promise.then(
        () => {
          state.settled = true;
        },
        () => {
          state.settled = true;
        }
      );
      return state;
    }

    async function flush(): Promise<void> {
      for (let index = 0; index < 5; index += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }

    async function startHeadlessChat(
      harness: Harness,
      extraOptions: Record<string, unknown> = {}
    ): Promise<{ result: Promise<string> }> {
      harness.connection.turnStart.mockImplementation(async () => ({ turnId: 'turn-1' }));
      const result = harness.executeCodexStepViaAppServer(
        'fix the PR',
        '/repo',
        {},
        { appServerMode: 'chat-session', endSessionTool: true, ...extraOptions }
      );
      await waitFor(() => harness.connection.turnStart.mock.calls.length === 1);
      // Wrap the promise: an async function would otherwise wait for the session to end.
      return { result };
    }

    function endSessionDefinitionNames(harness: Harness): string[] {
      const params = harness.connection.threadStart.mock.calls[0]?.[0] as
        | { dynamicTools?: Array<{ name: string }> }
        | undefined;
      return params?.dynamicTools?.map((definition) => definition.name) ?? [];
    }

    test('gives a chat session the agent tools and the messages of subagents', async () => {
      const harness = await createHarness({ loggerAdapterKind: 'headless' });
      const { DeferredAgentInputAdapter } =
        await import('../../agent_messaging/agent_input_adapter.js');
      const rootInput = new DeferredAgentInputAdapter();
      const handler = vi.fn(async () => ({
        contentItems: [{ type: 'inputText' as const, text: 'started' }],
        success: true,
      }));
      const { result } = await startHeadlessChat(harness, {
        endSessionTool: false,
        dynamicToolProvider: createDynamicToolProvider(handler),
        orchestratorInputAdapter: rootInput,
      });
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { id: 'turn-1', status: 'completed' },
      });

      expect(endSessionDefinitionNames(harness)).toEqual(['ListTimAgents']);
      await harness.connectionHandlers.onServerRequest?.('item/tool/call', 1, { tool: 'x' });
      expect(handler).toHaveBeenCalledTimes(1);

      await rootInput.ready;
      // The root is idle, so the message starts a turn.
      await rootInput.deliver(rootInputMessage('message-1', 'The result'));
      await waitFor(() => harness.connection.turnStart.mock.calls.length === 2);
      expect(harness.connection.turnStart.mock.calls[1]).toEqual([
        expect.objectContaining({
          input: [{ type: 'text', text: expect.stringContaining('The result') }],
        }),
      ]);

      const end = harness.loggerAdapter!.setEndSessionHandler.mock.calls[0]![0] as () => void;
      end();
      await result;
      expect(await rootInput.deliver(rootInputMessage('message-2', 'late'))).toBe(
        'temporarily-unavailable'
      );
    });

    test('installs the tool and ends the session after turn/completed without an interrupt', async () => {
      const harness = await createHarness({ loggerAdapterKind: 'headless' });
      const { END_SESSION_TOOL_RESULT_TEXT } = await import('../shared/end_session_tool.js');
      const { result } = await startHeadlessChat(harness);
      const state = trackSettled(result);

      expect(harness.connectionCreateOptions.current?.experimentalApi).toBe(true);
      const threadParams = harness.connection.threadStart.mock.calls[0]?.[0] as {
        dynamicTools: Array<{ name: string; inputSchema: Record<string, unknown> }>;
      };
      expect(threadParams.dynamicTools).toHaveLength(1);
      expect(threadParams.dynamicTools[0]).toMatchObject({
        type: 'function',
        name: 'EndTimSession',
        inputSchema: expect.objectContaining({ type: 'object' }),
      });

      const toolResult = await harness.connectionHandlers.onServerRequest?.(
        'item/tool/call',
        7,
        endSessionCall({ reason: 'PR fixes are pushed' })
      );
      expect(toolResult).toEqual({
        contentItems: [{ type: 'inputText', text: END_SESSION_TOOL_RESULT_TEXT }],
        success: true,
      });

      // The turn is still running, so the session must stay open and must not be interrupted.
      await flush();
      expect(state.settled).toBe(false);
      expect(harness.connection.turnInterrupt).not.toHaveBeenCalled();

      harness.connectionHandlers.onNotification?.('item/completed', {
        item: { type: 'agentMessage', text: 'All done.' },
      });
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { id: 'turn-1', status: 'completed' },
      });

      await expect(result).resolves.toBe('final agent message');
      expect(harness.connection.turnInterrupt).not.toHaveBeenCalled();
      expect(harness.connection.turnStart).toHaveBeenCalledTimes(1);
      expect(harness.connection.close).toHaveBeenCalledTimes(1);
    });

    test('ends the session on the idle-status fallback for turn completion', async () => {
      const harness = await createHarness({ loggerAdapterKind: 'headless' });
      const { result } = await startHeadlessChat(harness);
      const state = trackSettled(result);

      await harness.connectionHandlers.onServerRequest?.(
        'item/tool/call',
        7,
        endSessionCall({ reason: 'done' })
      );
      await flush();
      expect(state.settled).toBe(false);

      harness.connectionHandlers.onNotification?.('thread/status/changed', {
        status: { type: 'idle' },
      });

      await expect(result).resolves.toBe('final agent message');
      expect(harness.connection.turnInterrupt).not.toHaveBeenCalled();
      expect(harness.connection.turnStart).toHaveBeenCalledTimes(1);
    });

    test('steers user input sent during the turn, then still ends after the turn', async () => {
      const harness = await createHarness({ loggerAdapterKind: 'headless' });
      const { result } = await startHeadlessChat(harness);

      await harness.connectionHandlers.onServerRequest?.(
        'item/tool/call',
        7,
        endSessionCall({ reason: 'done' })
      );

      const userInputHandler = harness.loggerAdapter?.setUserInputHandler.mock.calls[0]?.[0] as
        | UserInputHandler
        | undefined;
      expect(userInputHandler).toBeDefined();
      userInputHandler?.('one more thing');
      await waitFor(() => harness.connection.turnSteer.mock.calls.length === 1);

      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { id: 'turn-1', status: 'completed' },
      });
      // Input that arrives after the turn completed must not start a new turn.
      userInputHandler?.('too late');

      await expect(result).resolves.toBe('final agent message');
      expect(harness.connection.turnStart).toHaveBeenCalledTimes(1);
      expect(harness.connection.turnInterrupt).not.toHaveBeenCalled();
    });

    test('rejects invalid arguments and keeps the session open', async () => {
      const harness = await createHarness({ loggerAdapterKind: 'headless' });
      const { result } = await startHeadlessChat(harness);
      const state = trackSettled(result);

      const invalidResults = await Promise.all([
        harness.connectionHandlers.onServerRequest?.('item/tool/call', 7, endSessionCall({})),
        harness.connectionHandlers.onServerRequest?.(
          'item/tool/call',
          8,
          endSessionCall({ reason: '   ' }, 'call-2')
        ),
        harness.connectionHandlers.onServerRequest?.(
          'item/tool/call',
          9,
          endSessionCall({ reason: 'ok', extra: true }, 'call-3')
        ),
      ]);
      for (const invalid of invalidResults) {
        expect(invalid).toMatchObject({ success: false });
      }

      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { id: 'turn-1', status: 'completed' },
      });
      await flush();
      expect(state.settled).toBe(false);

      const endHandler = harness.loggerAdapter?.setEndSessionHandler?.mock.calls[0]?.[0] as
        | (() => void)
        | undefined;
      endHandler?.();
      await expect(result).resolves.toBe('final agent message');
    });

    test('does not install the tool when the flag is not set', async () => {
      const harness = await createHarness({ loggerAdapterKind: 'headless' });
      const { result } = await startHeadlessChat(harness, { endSessionTool: undefined });

      expect(endSessionDefinitionNames(harness)).toEqual([]);
      expect(harness.connection.threadStart.mock.calls[0]?.[0]).not.toHaveProperty('dynamicTools');
      expect(harness.connectionCreateOptions.current?.experimentalApi).toBeUndefined();
      await expect(
        harness.connectionHandlers.onServerRequest?.(
          'item/tool/call',
          7,
          endSessionCall({ reason: 'x' })
        )
      ).rejects.toMatchObject({ code: -32601 });

      const endHandler = harness.loggerAdapter?.setEndSessionHandler?.mock.calls[0]?.[0] as
        | (() => void)
        | undefined;
      endHandler?.();
      await result;
    });

    test('does not install the tool when the session does not stay open', async () => {
      const harness = await createHarness();
      harness.connection.turnStart.mockImplementationOnce(async () => {
        harness.connectionHandlers.onNotification?.('turn/completed', {
          turn: { status: 'completed' },
        });
        return { turnId: 'turn-1' };
      });

      await harness.executeCodexStepViaAppServer(
        'prompt',
        '/repo',
        {},
        { appServerMode: 'chat-session', endSessionTool: true }
      );
      expect(harness.connection.threadStart.mock.calls[0]?.[0]).not.toHaveProperty('dynamicTools');

      const singleTurn = await createHarness({ loggerAdapterKind: 'headless' });
      singleTurn.connection.turnStart.mockImplementationOnce(async () => {
        singleTurn.connectionHandlers.onNotification?.('turn/completed', {
          turn: { status: 'completed' },
        });
        return { turnId: 'turn-1' };
      });
      await singleTurn.executeCodexStepViaAppServer(
        'prompt',
        '/repo',
        {},
        { appServerMode: 'single-turn', endSessionTool: true }
      );
      expect(singleTurn.connection.threadStart.mock.calls[0]?.[0]).not.toHaveProperty(
        'dynamicTools'
      );
    });

    test('merges with a caller provider and routes each tool to its own handler', async () => {
      const callerHandler = vi.fn(async () => ({
        contentItems: [{ type: 'inputText' as const, text: 'agents' }],
        success: true,
      }));
      const harness = await createHarness({ loggerAdapterKind: 'headless' });
      const { result } = await startHeadlessChat(harness, {
        dynamicToolProvider: createDynamicToolProvider(callerHandler),
      });
      const state = trackSettled(result);

      expect(endSessionDefinitionNames(harness)).toEqual(['ListTimAgents', 'EndTimSession']);

      await expect(
        harness.connectionHandlers.onServerRequest?.('item/tool/call', 7, {
          threadId: 'thread-1',
          turnId: 'turn-1',
          callId: 'call-1',
          tool: 'ListTimAgents',
          arguments: {},
        })
      ).resolves.toEqual({
        contentItems: [{ type: 'inputText', text: 'agents' }],
        success: true,
      });
      expect(callerHandler).toHaveBeenCalledTimes(1);

      await expect(
        harness.connectionHandlers.onServerRequest?.(
          'item/tool/call',
          8,
          endSessionCall({ reason: 'done' })
        )
      ).resolves.toMatchObject({ success: true });
      expect(callerHandler).toHaveBeenCalledTimes(1);

      await flush();
      expect(state.settled).toBe(false);
      harness.connectionHandlers.onNotification?.('turn/completed', {
        turn: { id: 'turn-1', status: 'completed' },
      });
      await expect(result).resolves.toBe('final agent message');
    });

    test('installs ShowImage in a single-turn run without EndTimSession', async () => {
      const harness = await createHarness({ loggerAdapterKind: 'headless' });
      harness.connection.turnStart.mockImplementationOnce(async () => {
        harness.connectionHandlers.onNotification?.('turn/completed', {
          turn: { status: 'completed' },
        });
        return { turnId: 'turn-1' };
      });

      await harness.executeCodexStepViaAppServer(
        'prompt',
        '/repo',
        {},
        { appServerMode: 'single-turn', endSessionTool: true, showImageTool: true }
      );
      expect(endSessionDefinitionNames(harness)).toEqual(['ShowImage']);
    });

    test('installs EndTimSession and ShowImage together and drops both on compatibility errors', async () => {
      const harness = await createHarness({ loggerAdapterKind: 'headless' });
      harness.connection.threadStart
        .mockRejectedValueOnce(new Error('unknown field dynamicTools'))
        .mockResolvedValueOnce({ threadId: 'thread-1' });

      const { result } = await startHeadlessChat(harness, { showImageTool: true });

      expect(endSessionDefinitionNames(harness)).toEqual(['EndTimSession', 'ShowImage']);
      expect(harness.connection.threadStart.mock.calls[1]?.[0]).not.toHaveProperty('dynamicTools');
      expect(harness.warnMock).toHaveBeenCalledWith(
        expect.stringContaining('EndTimSession and ShowImage tools')
      );

      const endHandler = harness.loggerAdapter?.setEndSessionHandler?.mock.calls[0]?.[0] as
        | (() => void)
        | undefined;
      endHandler?.();
      await expect(result).resolves.toBe('final agent message');
    });

    test('installs the session tools of the tool set and sends calls to the tim server', async () => {
      const harness = await createHarness({ loggerAdapterKind: 'headless' });
      const requestSessionTool = vi.fn(async (_tool: string, input: { sessionId: string }) => {
        if (input.sessionId === 'other') throw new Error('Not a child session.');
        return 'Stopped.';
      });
      Object.assign(harness.loggerAdapter!, { requestSessionTool });
      const { result } = await startHeadlessChat(harness, { sessionManagementTools: 'manager' });
      expect(endSessionDefinitionNames(harness)).toEqual([
        'EndTimSession',
        'ListTimSessionTargets',
        'StartTimSession',
        'ListTimSessions',
        'ReadTimSession',
        'SendTimSessionMessage',
        'StopTimSession',
      ]);

      const callTool = (args: Record<string, unknown>) =>
        harness.connectionHandlers.onServerRequest?.('item/tool/call', 7, {
          threadId: 'thread-1',
          turnId: 'turn-1',
          callId: 'call-1',
          tool: 'StopTimSession',
          arguments: args,
        });
      await expect(callTool({ sessionId: 'mine' })).resolves.toEqual({
        contentItems: [{ type: 'inputText', text: 'Stopped.' }],
        success: true,
      });
      await expect(callTool({ sessionId: 'other' })).resolves.toEqual({
        contentItems: [{ type: 'inputText', text: 'Not a child session.' }],
        success: false,
      });
      await expect(callTool({})).resolves.toMatchObject({ success: false });
      expect(requestSessionTool.mock.calls).toEqual([
        ['StopTimSession', { sessionId: 'mine' }],
        ['StopTimSession', { sessionId: 'other' }],
      ]);

      const endHandler = harness.loggerAdapter?.setEndSessionHandler?.mock.calls[0]?.[0] as
        | (() => void)
        | undefined;
      endHandler?.();
      await expect(result).resolves.toBe('final agent message');
    });

    test('a child session gets only the message tool', async () => {
      const harness = await createHarness({ loggerAdapterKind: 'headless' });
      const { result } = await startHeadlessChat(harness, {
        endSessionTool: undefined,
        sessionManagementTools: 'child',
      });
      expect(endSessionDefinitionNames(harness)).toEqual(['SendTimSessionMessage']);

      const endHandler = harness.loggerAdapter?.setEndSessionHandler?.mock.calls[0]?.[0] as
        | (() => void)
        | undefined;
      endHandler?.();
      await expect(result).resolves.toBe('final agent message');
    });

    test('falls back to no dynamic tools when thread/start rejects only the session tool', async () => {
      const harness = await createHarness({ loggerAdapterKind: 'headless' });
      harness.connection.threadStart
        .mockRejectedValueOnce(new Error('unknown field dynamicTools'))
        .mockResolvedValueOnce({ threadId: 'thread-1' });

      const { result } = await startHeadlessChat(harness);

      expect(harness.connection.threadStart).toHaveBeenCalledTimes(2);
      expect(harness.connection.threadStart.mock.calls[0]?.[0]).toHaveProperty('dynamicTools');
      expect(harness.connection.threadStart.mock.calls[1]?.[0]).not.toHaveProperty('dynamicTools');
      expect(harness.warnMock).toHaveBeenCalledWith(expect.stringContaining('EndTimSession'));
      await expect(
        harness.connectionHandlers.onServerRequest?.(
          'item/tool/call',
          7,
          endSessionCall({ reason: 'x' })
        )
      ).rejects.toMatchObject({ code: -32601 });

      const endHandler = harness.loggerAdapter?.setEndSessionHandler?.mock.calls[0]?.[0] as
        | (() => void)
        | undefined;
      endHandler?.();
      await expect(result).resolves.toBe('final agent message');
    });

    test('falls back to a connection without experimental API when initialize rejects it', async () => {
      const harness = await createHarness({ loggerAdapterKind: 'headless' });
      const { CodexDynamicToolsCompatibilityError } = await import('./app_server_dynamic_tools.js');
      const defaultImplementation = harness.connectionCreateMock.getMockImplementation();
      harness.connectionCreateMock.mockImplementationOnce(async () => {
        throw new CodexDynamicToolsCompatibilityError(new Error('unknown capability'));
      });

      const { result } = await startHeadlessChat(harness);

      expect(defaultImplementation).toBeDefined();
      expect(harness.connectionCreateMock).toHaveBeenCalledTimes(2);
      expect(harness.connectionCreateMock.mock.calls[0]?.[0]).toMatchObject({
        experimentalApi: true,
      });
      expect(harness.connectionCreateMock.mock.calls[1]?.[0]).not.toHaveProperty('experimentalApi');
      expect(harness.connection.threadStart.mock.calls[0]?.[0]).not.toHaveProperty('dynamicTools');
      expect(harness.warnMock).toHaveBeenCalledWith(expect.stringContaining('EndTimSession'));

      const endHandler = harness.loggerAdapter?.setEndSessionHandler?.mock.calls[0]?.[0] as
        | (() => void)
        | undefined;
      endHandler?.();
      await expect(result).resolves.toBe('final agent message');
    });

    test('keeps the compatibility error when a caller provider is installed', async () => {
      const harness = await createHarness({ loggerAdapterKind: 'headless' });
      const { CodexDynamicToolsCompatibilityError } = await import('./app_server_dynamic_tools.js');
      harness.connection.threadStart.mockRejectedValueOnce(new Error('unknown field'));

      await expect(
        harness.executeCodexStepViaAppServer(
          'fix the PR',
          '/repo',
          {},
          {
            appServerMode: 'chat-session',
            endSessionTool: true,
            dynamicToolProvider: createDynamicToolProvider(),
          }
        )
      ).rejects.toBeInstanceOf(CodexDynamicToolsCompatibilityError);
      expect(harness.connection.threadStart).toHaveBeenCalledTimes(1);
      expect(harness.connection.close).toHaveBeenCalledTimes(1);
    });
  });
});
