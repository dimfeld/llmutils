import { describe, test, expect, vi, afterEach, beforeEach } from 'vitest';
import type { SpawnAndLogOutputResult } from '../common/process.ts';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';

async function waitFor(condition: () => boolean, timeoutMs: number = 2000): Promise<void> {
  const startedAt = Date.now();
  while (!condition()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

function createStreamingProcessMock(overrides?: {
  pid?: number;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  signal?: NodeJS.Signals | null;
  killedByInactivity?: boolean;
  stdin?: { write: (...args: any[]) => any; end: (...args: any[]) => any };
}) {
  return {
    pid: overrides?.pid ?? 12345,
    stdin:
      overrides?.stdin ??
      ({
        write: vi.fn((_value: string) => {}),
        end: vi.fn(async () => {}),
      } as const),
    result: Promise.resolve({
      exitCode: overrides?.exitCode ?? 0,
      stdout: overrides?.stdout ?? '',
      stderr: overrides?.stderr ?? '',
      signal: overrides?.signal ?? null,
      killedByInactivity: overrides?.killedByInactivity ?? false,
    }),
    kill: vi.fn(() => {}),
  };
}

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.clearAllMocks();
});

function doMockClaudeFormat(factory: () => Record<string, unknown>): void {
  vi.doMock('./claude_code/format.ts', () => {
    const formatModule = factory();
    if (typeof formatModule.createClaudeMessageFormatter === 'function') {
      const module = { ...formatModule };
      delete module.formatLine;
      return module;
    }

    const formatLine = formatModule.formatLine;
    if (typeof formatLine !== 'function') {
      throw new Error('Claude format test mock must provide a formatter line function');
    }

    const module = { ...formatModule };
    delete module.formatLine;
    return {
      ...module,
      createClaudeMessageFormatter: vi.fn(() => ({ formatJsonMessage: formatLine })),
    };
  });
}

describe('ClaudeCodeExecutor - failure detection integration', () => {
  let tempDir = '/tmp/claude-failure-test';

  beforeEach(async () => {
    (await import('node:fs/promises')).mkdir(tempDir, { recursive: true }).catch(() => {});
  });

  test('returns structured failure when assistant emits FAILED (captureOutput: none)', async () => {
    // Mock git root
    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    // Make spawn call succeed and invoke the provided formatter once
    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (_args: string[], opts: any) => {
        if (opts && typeof opts.formatStdout === 'function') {
          // Feed any line; the formatter line function is mocked below
          opts.formatStdout('{}\n');
        }
        return createStreamingProcessMock();
      }),
      createLineSplitter: () => (s: string) => s.split('\n'),
      debug: false,
    }));

    // Mock formatter to produce an assistant message with FAILED
    const failureRaw = `FAILED: Cannot proceed due to conflicting requirements\n\nRequirements:\n- A\nProblems:\n- B\nPossible solutions:\n- C`;
    doMockClaudeFormat(() => ({
      formatLine: vi.fn((_line: string) => ({
        type: 'assistant',
        message: 'Model output...',
        rawMessage: failureRaw,
        failed: true,
        failedSummary: 'Cannot proceed due to conflicting requirements',
      })),
      extractStructuredMessages: vi.fn((_messages: any[]) => []),
    }));

    // Import after mocks
    const { ClaudeCodeExecutor } = await import('./claude_code.js');

    const exec = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false } } as any,
      { baseDir: tempDir },
      {} as any
    );

    const out = (await exec.execute('CTX', {
      planId: 'p1',
      planTitle: 'T',
      planFilePath: `${tempDir}/plan.yml`,
      executionMode: 'normal',
      // captureOutput intentionally omitted to test default/none path
    })) as any;

    expect(out).toBeDefined();
    expect(out.success).toBe(false);
    expect(out.content).toContain('FAILED:');
    expect(out.failureDetails).toBeDefined();
    // Extracted problems should reflect the Problems section
    expect(out.failureDetails.problems).toContain('B');
    // Orchestrator is reported as source in Claude executor
    expect(out.failureDetails.sourceAgent).toBe('orchestrator');
  });

  test('infers sourceAgent from FAILED summary when agent is specified', async () => {
    // Mock git root
    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    // Make spawn call succeed and invoke the provided formatter once
    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (_args: string[], opts: any) => {
        if (opts && typeof opts.formatStdout === 'function') {
          opts.formatStdout('{}\n');
        }
        return createStreamingProcessMock();
      }),
      createLineSplitter: () => (s: string) => s.split('\n'),
      debug: false,
    }));

    // Mock formatter to produce an assistant message with an agent-tagged FAILED summary
    const failureRaw = `FAILED: Reviewer reported a failure — Blocked by policy\n\nRequirements:\n- A\nProblems:\n- B\nPossible solutions:\n- C`;
    doMockClaudeFormat(() => ({
      formatLine: vi.fn((_line: string) => ({
        type: 'assistant',
        message: 'Model output...',
        rawMessage: failureRaw,
        failed: true,
        failedSummary: 'Reviewer reported a failure — Blocked by policy',
      })),
      extractStructuredMessages: vi.fn((_messages: any[]) => []),
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');

    const exec = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false } } as any,
      { baseDir: tempDir },
      {} as any
    );

    const out = (await exec.execute('CTX', {
      planId: 'p1',
      planTitle: 'T',
      planFilePath: `${tempDir}/plan.yml`,
      executionMode: 'normal',
    })) as any;

    expect(out).toBeDefined();
    expect(out.success).toBe(false);
    expect(out.failureDetails?.sourceAgent).toBe('reviewer');
  });

  test('reports reviewer as failure source when simple mode reviewer reports FAILED', async () => {
    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (_args: string[], opts: any) => {
        if (opts && typeof opts.formatStdout === 'function') {
          opts.formatStdout('{}\n');
        }
        return createStreamingProcessMock();
      }),
      createLineSplitter: () => (s: string) => s.split('\n'),
      debug: false,
    }));

    const failureRaw =
      'FAILED: Reviewer detected blocking issues\n\nRequirements:\n- Ensure tests pass\nProblems:\n- bun run test failed\nPossible solutions:\n- Investigate test logs';
    doMockClaudeFormat(() => ({
      formatLine: vi.fn((_line: string) => ({
        type: 'assistant',
        message: 'Model output...',
        rawMessage: failureRaw,
        failed: true,
        failedSummary: 'Reviewer detected blocking issues',
      })),
      extractStructuredMessages: vi.fn((_messages: any[]) => []),
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');

    const executor = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false } } as any,
      { baseDir: tempDir },
      {} as any
    );

    const result = (await executor.execute('CTX', {
      planId: 'simple-failure',
      planTitle: 'Simple Failure',
      planFilePath: `${tempDir}/plan.yml`,
      executionMode: 'simple',
    })) as any;

    expect(result).toBeDefined();
    expect(result.success).toBe(false);
    expect(result.failureDetails?.sourceAgent).toBe('reviewer');
  });

  test('detects FAILED when not first line and returns orchestrator source by default', async () => {
    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (_args: string[], opts: any) => {
        if (opts && typeof opts.formatStdout === 'function') {
          opts.formatStdout('{}\n');
        }
        return createStreamingProcessMock();
      }),
      createLineSplitter: () => (s: string) => s.split('\n'),
      debug: false,
    }));

    const failureRaw = `PREFACE\nSome lines first\n\nFAILED: Could not proceed due to constraints\nProblems:\n- X`;
    doMockClaudeFormat(() => ({
      formatLine: vi.fn((_line: string) => ({
        type: 'assistant',
        message: 'Model output...',
        rawMessage: failureRaw,
        // failed flag missing to force executor to detect using parseFailedReportAnywhere
      })),
      extractStructuredMessages: vi.fn((_messages: any[]) => []),
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');

    const exec = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false } } as any,
      { baseDir: tempDir },
      {} as any
    );

    const out = (await exec.execute('CTX', {
      planId: 'p1',
      planTitle: 'T',
      planFilePath: `${tempDir}/plan.yml`,
      executionMode: 'normal',
    })) as any;

    expect(out).toBeDefined();
    expect(out.success).toBe(false);
    expect(out.failureDetails?.sourceAgent).toBe('orchestrator');
    expect(out.failureDetails?.problems).toContain('X');
  });

  test('strips ANSI escape codes from non-raw messages when captureOutput is all', async () => {
    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (_args: string[], opts: any) => {
        if (opts && typeof opts.formatStdout === 'function') {
          opts.formatStdout('line-1\nline-2\n');
        }
        return createStreamingProcessMock();
      }),
      createLineSplitter: () => (s: string) => s.split('\n').filter(Boolean),
      debug: false,
    }));

    let callIndex = 0;
    doMockClaudeFormat(() => ({
      formatLine: vi.fn((_line: string) => {
        if (callIndex++ === 0) {
          return {
            type: 'assistant',
            message: 'Assistant rendered output',
            rawMessage: 'Assistant plain output',
          };
        }

        return {
          type: 'tool_use',
          message: '\u001b[36mTool Use: Bash ls\u001b[39m',
        };
      }),
      extractStructuredMessages: vi.fn((_messages: any[]) => []),
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');

    const exec = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false } } as any,
      { baseDir: tempDir },
      {} as any
    );

    const out = (await exec.execute('CTX', {
      planId: 'p1',
      planTitle: 'T',
      planFilePath: `${tempDir}/plan.yml`,
      executionMode: 'normal',
      captureOutput: 'all',
    })) as any;

    expect(out).toBeDefined();
    expect(out.content).toContain('Assistant plain output');
    expect(out.content).toContain('Tool Use: Bash ls');
    expect(out.content).not.toContain('\u001b[');
  });

  test('simple mode uses orchestration wrapper for implementer and reviewer flow', async () => {
    const planRoot = await fs.mkdtemp(path.join(tmpdir(), 'claude-simple-mode-'));

    const recordedArgs: string[][] = [];
    const wrapSimple = vi.fn((_content: string) => 'WRAPPED_SIMPLE');

    try {
      vi.doMock('../../common/git.ts', () => ({
        getGitRoot: vi.fn(async () => planRoot),
        getUsingJj: vi.fn(async () => false),
      }));

      vi.doMock('../../common/process.ts', () => ({
        spawnWithStreamingIO: vi.fn(async (args: string[], opts: any) => {
          recordedArgs.push(args);
          if (opts && typeof opts.formatStdout === 'function') {
            opts.formatStdout('{}\n');
          }
          return createStreamingProcessMock();
        }),
        createLineSplitter: vi.fn(() => (input: string) => (input ? input.split('\n') : [])),
        debug: false,
      }));

      vi.doMock('./shared/orchestrator_prompt.ts', () => ({
        wrapWithOrchestration: vi.fn((_content: string) => 'WRAPPED_NORMAL'),
        wrapWithOrchestrationSimple: wrapSimple,
        wrapWithOrchestrationTdd: vi.fn((_content: string) => 'WRAPPED_TDD'),
      }));

      doMockClaudeFormat(() => ({
        formatLine: vi.fn(() => ({
          type: 'assistant',
          message: 'Model output...',
          rawMessage: 'Model output...',
        })),
        extractStructuredMessages: vi.fn((_messages: any[]) => []),
      }));

      vi.doMock('./claude_code/agent_generator.ts', () => ({
        buildAgentsArgument: vi.fn(() => '{}'),
      }));

      const { ClaudeCodeExecutor } = await import('./claude_code.js');

      const executor = new ClaudeCodeExecutor(
        { permissionsMcp: { enabled: false } } as any,
        { baseDir: planRoot },
        { agents: { reviewer: { instructions: 'instructions/reviewer.md' } } } as any
      );

      await executor.execute('context', {
        planId: 'simple-plan',
        planTitle: 'Simple Mode Integration',
        planFilePath: path.join(planRoot, 'plan.md'),
        executionMode: 'simple',
        batchMode: true,
      });

      expect(wrapSimple).toHaveBeenCalledTimes(1);
      expect(wrapSimple).toHaveBeenCalledWith(
        expect.stringContaining('context'),
        'simple-plan',
        expect.objectContaining({
          reviewerInstructionsPath: 'instructions/reviewer.md',
        })
      );
      expect(recordedArgs.length).toBeGreaterThan(0);
      const args = recordedArgs[0];
      expect(args).toContain('--permission-mode');
      const permissionModeIndex = args.indexOf('--permission-mode');
      expect(args[permissionModeIndex + 1]).toBe('auto');
      expect(args).toContain('--input-format');
      const inputFormatIndex = args.indexOf('--input-format');
      expect(args[inputFormatIndex + 1]).toBe('stream-json');
    } finally {
      await fs.rm(planRoot, { recursive: true, force: true });
    }
  });

  test('adds external repository config directory when using external storage', async () => {
    const externalDir = '/tmp/tim/external-config';
    const recordedArgs: string[][] = [];

    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (args: string[], opts: any) => {
        recordedArgs.push(args);
        if (opts && typeof opts.formatStdout === 'function') {
          opts.formatStdout('{}\n');
        }
        return createStreamingProcessMock();
      }),
      createLineSplitter: () => (_s: string) => [],
      debug: false,
    }));

    doMockClaudeFormat(() => ({
      formatLine: vi.fn(() => ({})),
      extractStructuredMessages: vi.fn((_messages: any[]) => []),
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');

    const exec = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false } } as any,
      { baseDir: tempDir },
      {
        issueTracker: 'github',
        isUsingExternalStorage: true,
        externalRepositoryConfigDir: externalDir,
      } as any
    );

    await exec.execute('CTX', {
      planId: 'p1',
      planTitle: 'Plan',
      planFilePath: `${tempDir}/plan.yml`,
      executionMode: 'normal',
    });

    expect(recordedArgs).toHaveLength(1);
    expect(recordedArgs[0]).toContain('--add-dir');
    expect(recordedArgs[0]).toContain(externalDir);
  });

  test('does not add external config directory when not using external storage', async () => {
    const recordedArgs: string[][] = [];

    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (args: string[], opts: any) => {
        recordedArgs.push(args);
        if (opts && typeof opts.formatStdout === 'function') {
          opts.formatStdout('{}\n');
        }
        return createStreamingProcessMock();
      }),
      createLineSplitter: () => (_s: string) => [],
      debug: false,
    }));

    doMockClaudeFormat(() => ({
      formatLine: vi.fn(() => ({})),
      extractStructuredMessages: vi.fn((_messages: any[]) => []),
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');

    const exec = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false } } as any,
      { baseDir: tempDir },
      {
        issueTracker: 'github',
        isUsingExternalStorage: false,
        externalRepositoryConfigDir: '/tmp/tim/external-config',
      } as any
    );

    await exec.execute('CTX', {
      planId: 'p1',
      planTitle: 'Plan',
      planFilePath: `${tempDir}/plan.yml`,
      executionMode: 'normal',
    });

    expect(recordedArgs).toHaveLength(1);
    expect(recordedArgs[0]).not.toContain('--add-dir');
  });
});

describe('ClaudeCodeExecutor subprocess monitor wiring', () => {
  const tempDir = '/tmp/claude-monitor-test';

  afterEach(() => {
    vi.doUnmock('../../common/git.ts');
    vi.doUnmock('../../common/process.ts');
    vi.doUnmock('../../common/subprocess_monitor.js');
    vi.doUnmock('../../logging/tunnel_client.js');
    vi.doUnmock('../../logging/tunnel_server.js');
    vi.doUnmock('../../logging/tunnel_prompt_handler.js');
    vi.doUnmock('../../logging/tunnel_protocol.js');
    vi.doUnmock('./claude_code/permissions_mcp_setup.js');
    vi.doUnmock('./claude_code/terminal_input_lifecycle.ts');
  });

  async function setupHarness(options?: {
    timConfig?: any;
    timEnvironment?: any;
    streaming?: ReturnType<typeof createStreamingProcessMock>;
    normalizeThrows?: Error;
    tunnelActive?: boolean;
    claudeOptions?: Record<string, unknown>;
    sharedOptions?: Record<string, unknown>;
    executionMode?: 'normal' | 'simple' | 'tdd' | 'review' | 'planning' | 'bare';
    setupThrows?: Error;
    cleanupEvents?: string[];
    inputCleanupError?: Error;
    planId?: string;
    planFilePath?: string;
  }) {
    const streaming = options?.streaming ?? createStreamingProcessMock({ pid: 24680 });
    const spawnWithStreamingIOMock = vi.fn(async (_args: string[], spawnOptions: any) => {
      if (options?.cleanupEvents !== undefined) {
        spawnOptions.onSessionProcessReady?.({
          setGracefulEndHandler: vi.fn((handler: (() => void) | undefined) => {
            if (handler === undefined) options.cleanupEvents?.push('process');
          }),
        });
      }
      return streaming;
    });
    const startSubprocessMonitorMock = vi.fn(() => ({
      stop: vi.fn(() => {
        options?.cleanupEvents?.push('monitor');
      }),
    }));
    const normalizeSubprocessMonitorRulesMock = vi.fn(() => []);
    const getGitRootMock = vi.fn(async () => tempDir);
    const createTunnelServerMock = vi.fn(async () => ({
      close: vi.fn(() => {
        options?.cleanupEvents?.push('tunnel');
      }),
    }));
    const setupPermissionsMcpMock = vi.fn(async () => {
      if (options?.setupThrows) throw options.setupThrows;
      return {
        tempDir: `${tempDir}/mcp`,
        mcpConfigFile: `${tempDir}/mcp/config.json`,
        cleanup: vi.fn(async () => {
          options?.cleanupEvents?.push('mcp');
        }),
      };
    });
    const executeWithTerminalInputMock = vi.fn(({ streaming: spawnedStreaming }: any) => {
      let acceptedFinalResult = false;
      const onResultMessage = vi.fn((resultWasSuccessful: boolean) => {
        acceptedFinalResult = resultWasSuccessful;
      });
      return {
        resultPromise: spawnedStreaming.result,
        cleanup: vi.fn(() => {
          options?.cleanupEvents?.push('input');
          if (options?.inputCleanupError !== undefined) throw options.inputCleanupError;
        }),
        sendFollowUpForInterceptedResult: vi.fn(),
        acceptedSuccessfulFinalResult: vi.fn(() => acceptedFinalResult),
        onResultMessage,
        observeFormattedMessage: vi.fn(() => {}),
        requestEndAfterCurrentTurn: vi.fn(() => {}),
      };
    });

    if (options?.normalizeThrows) {
      normalizeSubprocessMonitorRulesMock.mockImplementationOnce(() => {
        throw options.normalizeThrows;
      });
    }

    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: getGitRootMock,
      getUsingJj: vi.fn(async () => false),
      getWorkingCopyStatus: vi.fn(async () => ''),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: spawnWithStreamingIOMock,
      createLineSplitter: () => (s: string) => s.split('\n').filter(Boolean),
      debug: false,
    }));

    vi.doMock('../../common/subprocess_monitor.js', () => ({
      startSubprocessMonitor: startSubprocessMonitorMock,
      normalizeSubprocessMonitorRules: normalizeSubprocessMonitorRulesMock,
    }));

    vi.doMock('../../logging/tunnel_client.js', () => ({
      isTunnelActive: () => options?.tunnelActive ?? true,
      TunnelAdapter: class {},
    }));

    vi.doMock('../../logging/tunnel_server.js', () => ({
      createTunnelServer: createTunnelServerMock,
      createExecutorTunnelServer: createTunnelServerMock,
    }));

    vi.doMock('../../logging/tunnel_prompt_handler.js', () => ({
      createPromptRequestHandler: vi.fn(() => vi.fn()),
    }));

    vi.doMock('../../logging/tunnel_protocol.js', () => ({
      TIM_OUTPUT_SOCKET: 'TIM_OUTPUT_SOCKET',
    }));

    vi.doMock('./claude_code/permissions_mcp_setup.js', () => ({
      setupPermissionsMcp: setupPermissionsMcpMock,
    }));

    vi.doMock('./claude_code/terminal_input_lifecycle.ts', () => ({
      executeWithTerminalInput: executeWithTerminalInputMock,
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');
    const executor = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false }, ...options?.claudeOptions } as any,
      {
        baseDir: tempDir,
        timEnvironment: options?.timEnvironment,
        ...options?.sharedOptions,
      } as any,
      options?.timConfig ?? ({} as any)
    );

    const execute = () =>
      executor.execute('CTX', {
        planId: options?.planId ?? '',
        planTitle: 'T',
        planFilePath: options?.planFilePath ?? '',
        executionMode: options?.executionMode ?? 'normal',
      });

    return {
      execute,
      streaming,
      spawnWithStreamingIOMock,
      startSubprocessMonitorMock,
      normalizeSubprocessMonitorRulesMock,
      getGitRootMock,
      createTunnelServerMock,
      setupPermissionsMcpMock,
      executeWithTerminalInputMock,
    };
  }

  test('validates monitor rules before allocating tunnel or permissions resources', async () => {
    const harness = await setupHarness({
      tunnelActive: false,
      normalizeThrows: new Error('bad regex'),
      timConfig: {
        subprocessMonitor: {
          rules: [{ match: { regex: '(' }, timeoutSeconds: 60 }],
        },
      },
    });

    await expect(harness.execute()).rejects.toThrow(/bad regex/);

    expect(harness.normalizeSubprocessMonitorRulesMock).toHaveBeenCalledOnce();
    expect(harness.getGitRootMock).not.toHaveBeenCalled();
    expect(harness.setupPermissionsMcpMock).not.toHaveBeenCalled();
    expect(harness.createTunnelServerMock).not.toHaveBeenCalled();
    expect(harness.spawnWithStreamingIOMock).not.toHaveBeenCalled();
  });

  test('continues executor cleanup in order when input cleanup fails', async () => {
    const cleanupEvents: string[] = [];
    const inputCleanupError = new Error('input cleanup failed');
    const harness = await setupHarness({
      tunnelActive: false,
      cleanupEvents,
      inputCleanupError,
      claudeOptions: { permissionsMcp: { enabled: true } },
      timConfig: {
        subprocessMonitor: {
          rules: [{ match: { contains: 'child' }, timeoutSeconds: 60 }],
        },
      },
    });

    await expect(harness.execute()).rejects.toBe(inputCleanupError);
    expect(cleanupEvents).toEqual(['input', 'process', 'monitor', 'tunnel', 'mcp']);
  });

  test('installs trusted agent tools in noninteractive mode without approval prompting', async () => {
    const context = {
      caller: { id: 'orchestrator-id', name: 'orchestrator', role: 'orchestrator' },
      allowedTools: new Set([
        'StartTimAgent',
        'ListTimAgents',
        'SendTimAgentMessage',
        'StopTimAgent',
      ]),
      dispatcher: {
        startAgent: vi.fn(),
        listAgents: vi.fn(),
        sendAgentMessage: vi.fn(),
        stopAgent: vi.fn(),
        finishAgent: vi.fn(),
      },
    };
    const harness = await setupHarness({
      sharedOptions: {
        noninteractive: true,
        claudeAgentToolContext: context,
      },
    });

    await harness.execute();

    const args = harness.spawnWithStreamingIOMock.mock.calls[0]?.[0] as string[];
    expect(harness.setupPermissionsMcpMock).toHaveBeenCalledWith(
      expect.objectContaining({
        interactiveApprovalEnabled: false,
        agentToolContext: context,
      })
    );
    expect(args).toContain('--mcp-config');
    expect(args).not.toContain('--permission-prompt-tool');
    const allowedToolsIndex = args.indexOf('--allowedTools');
    expect(allowedToolsIndex).toBeGreaterThan(-1);
    expect(args[allowedToolsIndex + 1]).toContain('mcp__tim__StartTimAgent');
    expect(args[allowedToolsIndex + 1]).toContain('mcp__tim__ListTimAgents');
    expect(args[allowedToolsIndex + 1]).toContain('mcp__tim__SendTimAgentMessage');
    expect(args[allowedToolsIndex + 1]).toContain('mcp__tim__StopTimAgent');
  });

  test('passes the root-owned permission coordinator to the Claude MCP bridge', async () => {
    const coordinator = {
      enqueue: vi.fn(),
      cancelRequester: vi.fn(),
      dispose: vi.fn(),
    };
    const harness = await setupHarness({
      claudeOptions: { permissionsMcp: { enabled: true } },
      sharedOptions: { claudePermissionPromptCoordinator: coordinator },
    });

    await harness.execute();

    expect(harness.setupPermissionsMcpMock).toHaveBeenCalledWith(
      expect.objectContaining({ permissionPromptCoordinator: coordinator })
    );
  });

  test('keeps trusted agent tools in allow-all mode without approval prompting', async () => {
    const context = {
      caller: { id: 'orchestrator-id', name: 'orchestrator', role: 'orchestrator' },
      allowedTools: new Set([
        'StartTimAgent',
        'ListTimAgents',
        'SendTimAgentMessage',
        'StopTimAgent',
      ]),
      dispatcher: {
        startAgent: vi.fn(),
        listAgents: vi.fn(),
        sendAgentMessage: vi.fn(),
        stopAgent: vi.fn(),
        finishAgent: vi.fn(),
      },
    };
    const harness = await setupHarness({
      claudeOptions: {
        allowAllTools: true,
        permissionsMcp: { enabled: true },
      },
      sharedOptions: { claudeAgentToolContext: context },
    });

    await harness.execute();

    const args = harness.spawnWithStreamingIOMock.mock.calls[0]?.[0] as string[];
    expect(harness.setupPermissionsMcpMock).toHaveBeenCalledWith(
      expect.objectContaining({
        interactiveApprovalEnabled: false,
        agentToolContext: context,
      })
    );
    expect(args).toContain('--mcp-config');
    expect(args).not.toContain('--permission-prompt-tool');
    expect(args).toContain('--dangerously-skip-permissions');
  });

  test('fails before spawning Claude when required agent tool setup fails', async () => {
    const context = {
      caller: { id: 'orchestrator-id', name: 'orchestrator', role: 'orchestrator' },
      allowedTools: new Set([
        'StartTimAgent',
        'ListTimAgents',
        'SendTimAgentMessage',
        'StopTimAgent',
      ]),
      dispatcher: {
        startAgent: vi.fn(),
        listAgents: vi.fn(),
        sendAgentMessage: vi.fn(),
        stopAgent: vi.fn(),
        finishAgent: vi.fn(),
      },
    };
    const harness = await setupHarness({
      setupThrows: new Error('bridge setup failed'),
      sharedOptions: { claudeAgentToolContext: context, noninteractive: true },
    });

    await expect(harness.execute()).rejects.toThrow('bridge setup failed');
    expect(harness.spawnWithStreamingIOMock).not.toHaveBeenCalled();
  });

  test.each([
    {
      role: 'orchestrator' as const,
      tools: ['StartTimAgent', 'ListTimAgents', 'SendTimAgentMessage', 'StopTimAgent'],
    },
    {
      role: 'subagent' as const,
      tools: ['ListTimAgents', 'SendTimAgentMessage', 'FinishTimAgent'],
    },
  ])('passes exactly the $role MCP agent tool IDs to Claude', async ({ role, tools }) => {
    const context = {
      caller: { id: `${role}-id`, name: role, role },
      allowedTools: new Set(tools),
      dispatcher: {
        startAgent: vi.fn(),
        listAgents: vi.fn(),
        sendAgentMessage: vi.fn(),
        stopAgent: vi.fn(),
        finishAgent: vi.fn(),
      },
    };
    const harness = await setupHarness({
      sharedOptions: { claudeAgentToolContext: context, noninteractive: true },
    });

    await harness.execute();

    const args = harness.spawnWithStreamingIOMock.mock.calls[0]?.[0] as string[];
    const allowedToolsIndex = args.indexOf('--allowedTools');
    expect(allowedToolsIndex).toBeGreaterThan(-1);
    const mcpToolIds = args[allowedToolsIndex + 1]
      .split(',')
      .filter((toolName) => toolName.startsWith('mcp__tim__'));
    expect(mcpToolIds).toEqual(tools.map((toolName) => `mcp__tim__${toolName}`));
  });

  test.each([
    {
      name: 'not installed',
      claudeOptions: {},
      sharedOptions: { noninteractive: true },
      setupExpected: false,
      approvalExpected: false,
    },
    {
      name: 'permission-only',
      claudeOptions: { permissionsMcp: { enabled: true } },
      sharedOptions: {},
      setupExpected: true,
      approvalExpected: true,
    },
    {
      name: 'requested-approval-noninteractive',
      claudeOptions: { permissionsMcp: { enabled: true } },
      sharedOptions: { noninteractive: true },
      setupExpected: false,
      approvalExpected: false,
    },
    {
      name: 'requested-approval-allow-all',
      claudeOptions: {
        allowAllTools: true,
        permissionsMcp: { enabled: true },
      },
      sharedOptions: {},
      setupExpected: false,
      approvalExpected: false,
    },
    {
      name: 'tools-only',
      claudeOptions: {},
      sharedOptions: {
        noninteractive: true,
        claudeAgentToolContext: {
          caller: { id: 'orchestrator-id', name: 'orchestrator', role: 'orchestrator' },
          allowedTools: new Set([
            'StartTimAgent',
            'ListTimAgents',
            'SendTimAgentMessage',
            'StopTimAgent',
          ]),
          dispatcher: {
            startAgent: vi.fn(),
            listAgents: vi.fn(),
            sendAgentMessage: vi.fn(),
            stopAgent: vi.fn(),
            finishAgent: vi.fn(),
          },
        },
      },
      setupExpected: true,
      approvalExpected: false,
    },
    {
      name: 'combined',
      claudeOptions: { permissionsMcp: { enabled: true } },
      sharedOptions: {
        claudeAgentToolContext: {
          caller: { id: 'orchestrator-id', name: 'orchestrator', role: 'orchestrator' },
          allowedTools: new Set([
            'StartTimAgent',
            'ListTimAgents',
            'SendTimAgentMessage',
            'StopTimAgent',
          ]),
          dispatcher: {
            startAgent: vi.fn(),
            listAgents: vi.fn(),
            sendAgentMessage: vi.fn(),
            stopAgent: vi.fn(),
            finishAgent: vi.fn(),
          },
        },
      },
      setupExpected: true,
      approvalExpected: true,
    },
  ])(
    'installs the $name Claude MCP capability state with independent approval flags',
    async ({ claudeOptions, sharedOptions, setupExpected, approvalExpected }) => {
      const harness = await setupHarness({ claudeOptions, sharedOptions });

      await harness.execute();

      const args = harness.spawnWithStreamingIOMock.mock.calls[0]?.[0] as string[];
      expect(harness.setupPermissionsMcpMock).toHaveBeenCalledTimes(setupExpected ? 1 : 0);
      expect(args.includes('--mcp-config')).toBe(setupExpected);
      const permissionFlagIndex = args.indexOf('--permission-prompt-tool');
      expect(permissionFlagIndex >= 0).toBe(approvalExpected);
      if (approvalExpected) {
        expect(args[permissionFlagIndex + 1]).toBe('mcp__tim__approval_prompt');
      }
      if (setupExpected) {
        expect(harness.setupPermissionsMcpMock).toHaveBeenCalledWith(
          expect.objectContaining({ interactiveApprovalEnabled: approvalExpected })
        );
      }
    }
  );

  test.each([
    { name: 'noninteractive', claudeOptions: {}, sharedOptions: { noninteractive: true } },
    {
      name: 'allow-all',
      claudeOptions: { allowAllTools: true, permissionsMcp: { enabled: true } },
      sharedOptions: {},
    },
    {
      name: 'interactive approval',
      claudeOptions: { permissionsMcp: { enabled: true } },
      sharedOptions: {},
    },
  ])(
    'installs and allows EndTimSession in $name runs when endSessionTool is set',
    async ({ claudeOptions, sharedOptions }) => {
      const harness = await setupHarness({
        claudeOptions,
        sharedOptions: { ...sharedOptions, endSessionTool: true },
        executionMode: 'planning',
      });

      await harness.execute();

      expect(harness.setupPermissionsMcpMock).toHaveBeenCalledTimes(1);
      const setupOptions = (harness.setupPermissionsMcpMock.mock.calls[0] as unknown[])[0] as {
        endSessionHandler?: (args: { reason: string }) => void;
        allowedTools: string[];
      };
      expect(setupOptions.endSessionHandler).toBeTypeOf('function');
      expect(setupOptions.allowedTools).toContain('mcp__tim__EndTimSession');

      const args = harness.spawnWithStreamingIOMock.mock.calls[0]?.[0] as string[];
      expect(args).toContain('--mcp-config');
      const allowedToolsIndex = args.indexOf('--allowedTools');
      expect(allowedToolsIndex).toBeGreaterThan(-1);
      expect(args[allowedToolsIndex + 1]?.split(',')).toContain('mcp__tim__EndTimSession');

      // The handler only marks the execution to end after the current turn.
      const terminalInput = harness.executeWithTerminalInputMock.mock.results[0]?.value as {
        requestEndAfterCurrentTurn: ReturnType<typeof vi.fn>;
        cleanup: ReturnType<typeof vi.fn>;
      };
      const cleanupCallsBefore = terminalInput.cleanup.mock.calls.length;
      setupOptions.endSessionHandler?.({ reason: 'done' });
      expect(terminalInput.requestEndAfterCurrentTurn).toHaveBeenCalledTimes(1);
      expect(terminalInput.cleanup.mock.calls.length).toBe(cleanupCallsBefore);
    }
  );

  test('does not install the bridge or allow EndTimSession without endSessionTool', async () => {
    const harness = await setupHarness({
      sharedOptions: { noninteractive: true },
      executionMode: 'planning',
    });

    await harness.execute();

    expect(harness.setupPermissionsMcpMock).not.toHaveBeenCalled();
    const args = harness.spawnWithStreamingIOMock.mock.calls[0]?.[0] as string[];
    expect(args.join(' ')).not.toContain('mcp__tim__EndTimSession');
  });

  test.each([
    {
      toolSet: 'manager',
      expected: [
        'mcp__tim__ListTimSessionTargets',
        'mcp__tim__StartTimSession',
        'mcp__tim__ListTimSessions',
        'mcp__tim__ReadTimSession',
        'mcp__tim__SendTimSessionMessage',
        'mcp__tim__StopTimSession',
      ],
    },
    { toolSet: 'child', expected: ['mcp__tim__SendTimSessionMessage'] },
    { toolSet: undefined, expected: [] },
  ] as const)(
    'allows exactly the session tools of the tool set: $toolSet',
    async ({ toolSet, expected }) => {
      const harness = await setupHarness({
        sharedOptions: {
          noninteractive: true,
          showImageTool: true,
          sessionManagementTools: toolSet,
        },
        executionMode: 'planning',
      });

      await harness.execute();

      const setupOptions = (harness.setupPermissionsMcpMock.mock.calls[0] as unknown[])[0] as {
        sessionManagementTools?: { toolSet: string };
      };
      expect(setupOptions.sessionManagementTools?.toolSet).toBe(toolSet);
      const args = harness.spawnWithStreamingIOMock.mock.calls[0]?.[0] as string[];
      const allowed = args[args.indexOf('--allowedTools') + 1].split(',');
      expect(allowed.filter((tool) => /TimSession/.test(tool))).toEqual(expected);
    }
  );

  test('passes the original user MCP config directly when no internal bridge is needed', async () => {
    const harness = await setupHarness({
      claudeOptions: { mcpConfigFile: '/path/to/user-mcp-config.json' },
      sharedOptions: { noninteractive: true },
    });

    await harness.execute();

    const args = harness.spawnWithStreamingIOMock.mock.calls[0]?.[0] as string[];
    const mcpConfigIndex = args.indexOf('--mcp-config');
    expect(mcpConfigIndex).toBeGreaterThan(-1);
    expect(args[mcpConfigIndex + 1]).toBe('/path/to/user-mcp-config.json');
    expect(harness.setupPermissionsMcpMock).not.toHaveBeenCalled();
  });

  test('resolves a relative user MCP config against the executor working directory', async () => {
    const harness = await setupHarness({
      claudeOptions: {
        mcpConfigFile: 'config/user-mcp.json',
        permissionsMcp: { enabled: true },
      },
    });

    await harness.execute();

    expect(harness.setupPermissionsMcpMock).toHaveBeenCalledWith(
      expect.objectContaining({ mcpConfigFile: `${tempDir}/config/user-mcp.json` })
    );
  });

  test('rejects disallowed agent tools before the executor allocates the bridge or provider', async () => {
    const context = {
      caller: { id: 'orchestrator-id', name: 'orchestrator', role: 'orchestrator' },
      allowedTools: new Set(['StartTimAgent']),
      dispatcher: {
        startAgent: vi.fn(),
        listAgents: vi.fn(),
        sendAgentMessage: vi.fn(),
        stopAgent: vi.fn(),
        finishAgent: vi.fn(),
      },
    };
    const harness = await setupHarness({
      claudeOptions: { disallowedTools: ['mcp__tim__StartTimAgent'] },
      sharedOptions: { claudeAgentToolContext: context, noninteractive: true },
    });

    await expect(harness.execute()).rejects.toThrow('mcp__tim__StartTimAgent');
    expect(harness.setupPermissionsMcpMock).not.toHaveBeenCalled();
    expect(harness.spawnWithStreamingIOMock).not.toHaveBeenCalled();
  });

  test.each(['review', 'planning', 'bare'] as const)(
    'keeps %s execution without a trusted agent context free of the internal MCP bridge',
    async (executionMode) => {
      const harness = await setupHarness({ executionMode });

      await harness.execute();

      const args = harness.spawnWithStreamingIOMock.mock.calls[0]?.[0] as string[];
      expect(harness.setupPermissionsMcpMock).not.toHaveBeenCalled();
      expect(args).not.toContain('--mcp-config');
      expect(args).not.toContain('--permission-prompt-tool');
    }
  );

  test.each(['review', 'planning', 'bare'] as const)(
    'keeps enabled %s execution free of messaging tools',
    async (executionMode) => {
      const harness = await setupHarness({
        executionMode,
        sharedOptions: { agentMessagingEnabled: true },
      });

      await harness.execute();

      const args = harness.spawnWithStreamingIOMock.mock.calls[0]?.[0] as string[];
      expect(harness.setupPermissionsMcpMock).not.toHaveBeenCalled();
      expect(args).not.toContain('--mcp-config');
      expect(args.join(' ')).not.toContain('StartTimAgent');
      expect(args.join(' ')).not.toContain('ListTimAgents');
      expect(args.join(' ')).not.toContain('SendTimAgentMessage');
      expect(args.join(' ')).not.toContain('StopTimAgent');
      expect(args.join(' ')).not.toContain('FinishTimAgent');
    }
  );

  test.each([
    ['normal', true],
    ['simple', true],
    ['tdd', true],
    ['normal', false],
    ['simple', false],
    ['tdd', false],
    ['normal', undefined],
    ['simple', undefined],
    ['tdd', undefined],
  ] as const)(
    'uses the real %s orchestration prompt for agentMessagingEnabled=%s',
    async (executionMode, agentMessagingEnabled) => {
      vi.doUnmock('./shared/orchestrator_prompt.ts');
      const harness = await setupHarness({
        executionMode,
        planId: '421',
        planFilePath: `${tempDir}/421.plan.md`,
        sharedOptions: { agentMessagingEnabled, subagentExecutor: 'dynamic' },
      });

      await harness.execute();

      const prompt = harness.executeWithTerminalInputMock.mock.calls[0]?.[0]?.prompt as string;
      expect(prompt).toEqual(expect.any(String));
      expect(prompt).toContain('native Claude Code subagent tools');
      expect(prompt).not.toContain('native Codex subagent tools');
      if (agentMessagingEnabled === true) {
        expect(prompt).toContain('StartTimAgent');
        expect(prompt).toContain('ListTimAgents');
        expect(prompt).toContain('SendTimAgentMessage');
        expect(prompt).toContain('StopTimAgent');
        expect(prompt).toContain('FinishTimAgent is self-only');
        expect(prompt).toContain('tim review 421 --print --output-file <output_path>');
        expect(prompt).not.toMatch(/tim subagent (implementer|tester|tdd-tests|reviewer)/);
      } else {
        expect(prompt).toContain('tim subagent');
        expect(prompt).not.toContain('StartTimAgent');
        expect(prompt).not.toContain('ListTimAgents');
        expect(prompt).not.toContain('SendTimAgentMessage');
        expect(prompt).not.toContain('StopTimAgent');
        expect(prompt).not.toContain('FinishTimAgent');
      }
    }
  );

  test('starts and stops monitor with spawned Claude PID when rules are configured', async () => {
    const monitorStop = vi.fn();
    const harness = await setupHarness({
      timConfig: {
        subprocessMonitor: {
          rules: [{ match: 'pnpm test', timeoutSeconds: 60 }],
          pollIntervalSeconds: 7,
        },
      },
    });
    harness.startSubprocessMonitorMock.mockReturnValueOnce({ stop: monitorStop });

    await harness.execute();

    expect(harness.startSubprocessMonitorMock).toHaveBeenCalledOnce();
    const callArg = harness.startSubprocessMonitorMock.mock.calls[0][0];
    expect(callArg.rootPid).toBe(harness.streaming.pid);
    expect(callArg.rules).toEqual([{ match: 'pnpm test', timeoutSeconds: 60 }]);
    expect(callArg.pollIntervalSeconds).toBe(7);
    expect(monitorStop).toHaveBeenCalledOnce();
  });

  test('does not start monitor when subprocessMonitor rules are missing or empty', async () => {
    const missingRulesHarness = await setupHarness({ timConfig: {} });

    await missingRulesHarness.execute();

    expect(missingRulesHarness.startSubprocessMonitorMock).not.toHaveBeenCalled();

    vi.resetModules();

    const emptyRulesHarness = await setupHarness({
      timConfig: { subprocessMonitor: { rules: [] } },
    });

    await emptyRulesHarness.execute();

    expect(emptyRulesHarness.startSubprocessMonitorMock).not.toHaveBeenCalled();
  });

  test('stops monitor in finally when Claude execution fails', async () => {
    const monitorStop = vi.fn();
    const harness = await setupHarness({
      streaming: createStreamingProcessMock({ pid: 13579, exitCode: 1 }),
      timConfig: {
        subprocessMonitor: {
          rules: [{ match: 'pnpm test', timeoutSeconds: 60 }],
        },
      },
    });
    harness.startSubprocessMonitorMock.mockReturnValueOnce({ stop: monitorStop });

    await expect(harness.execute()).rejects.toThrow(/Claude exited with non-zero exit code/);

    expect(harness.startSubprocessMonitorMock).toHaveBeenCalledOnce();
    expect(monitorStop).toHaveBeenCalledOnce();
  });

  test('passes shared tim environment options to the direct Claude subprocess', async () => {
    const timEnvironment = {
      environment: {
        TIM_CLAUDE_MARKER: 'claude_{{planId}}',
      },
      context: {
        planId: '374',
      },
    };
    const harness = await setupHarness({ timEnvironment });

    await harness.execute();

    expect(harness.spawnWithStreamingIOMock).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({
        sessionProcessLabel: 'Claude execution',
        timEnvironment,
        env: expect.objectContaining({
          TIM_EXECUTOR: 'claude',
          TIM_NOTIFY_SUPPRESS: '1',
        }),
      })
    );
  });
});

describe('ClaudeCodeExecutor - review mode execution', () => {
  let tempDir = '/tmp/claude-review-mode-test';

  beforeEach(async () => {
    (await import('node:fs/promises')).mkdir(tempDir, { recursive: true }).catch(() => {});
  });

  test('uses JSON output format and schema when executionMode is review', async () => {
    const recordedArgs: string[][] = [];

    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (args: string[]) => {
        recordedArgs.push(args);
        return createStreamingProcessMock();
      }),
      createLineSplitter: () => (s: string) => s.split('\n'),
      debug: false,
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');

    const exec = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false } } as any,
      { baseDir: tempDir },
      {} as any
    );

    await exec.execute('REVIEW CONTEXT', {
      planId: 'review-plan',
      planTitle: 'Review Plan',
      planFilePath: `${tempDir}/plan.yml`,
      executionMode: 'review',
    });

    expect(recordedArgs).toHaveLength(1);
    const args = recordedArgs[0];
    expect(args).toContain('--permission-mode');
    const permissionModeIndex = args.indexOf('--permission-mode');
    expect(args[permissionModeIndex + 1]).toBe('auto');

    // Check that --output-format stream-json is used
    expect(args).toContain('--output-format');
    const formatIndex = args.indexOf('--output-format');
    expect(args[formatIndex + 1]).toBe('stream-json');

    // Check that --json-schema is passed
    expect(args).toContain('--json-schema');
    const schemaIndex = args.indexOf('--json-schema');
    const schemaArg = args[schemaIndex + 1];
    expect(schemaArg).toBeDefined();

    // Verify the schema argument is valid JSON
    expect(() => JSON.parse(schemaArg)).not.toThrow();
    const schema = JSON.parse(schemaArg);
    expect(schema.type).toBe('object');
    expect(schema.properties).toBeDefined();
    expect(schema.properties.issues).toBeDefined();
  });

  test('returns ExecutorOutput with jsonOutput metadata flag set to true', async () => {
    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    const mockStructuredOutput = {
      issues: [
        {
          severity: 'critical',
          category: 'security',
          content: 'SQL injection vulnerability',
        },
      ],
      recommendations: ['Use parameterized queries'],
      actionItems: ['Fix SQL injection'],
    };

    // Mock the formatter line function to return structured output
    doMockClaudeFormat(() => ({
      formatLine: vi.fn(() => ({
        type: 'assistant',
        message: 'Review completed',
        structuredOutput: mockStructuredOutput,
      })),
      extractStructuredMessages: vi.fn((_messages: any[]) => []),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (_args: string[], opts: any) => {
        // Simulate formatStdout callback processing
        if (opts && typeof opts.formatStdout === 'function') {
          opts.formatStdout('{}');
        }
        return createStreamingProcessMock();
      }),
      createLineSplitter: () => (s: string) => s.split('\n'),
      debug: false,
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');

    const exec = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false } } as any,
      { baseDir: tempDir },
      {} as any
    );

    const result = await exec.execute('REVIEW CONTEXT', {
      planId: 'review-plan',
      planTitle: 'Review Plan',
      planFilePath: `${tempDir}/plan.yml`,
      executionMode: 'review',
    });

    expect(result).toBeDefined();
    expect(result?.metadata?.jsonOutput).toBe(true);
    expect(result?.metadata?.phase).toBe('review');
    expect(result?.content).toBe('');
    expect(result?.structuredOutput).toEqual(mockStructuredOutput);
  });

  test('throws error when Claude exits with non-zero exit code in review mode', async () => {
    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async () => createStreamingProcessMock({ exitCode: 1 })),
      createLineSplitter: () => (s: string) => s.split('\n'),
      debug: false,
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');

    const exec = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false } } as any,
      { baseDir: tempDir },
      {} as any
    );

    await expect(
      exec.execute('REVIEW CONTEXT', {
        planId: 'review-plan',
        planTitle: 'Review Plan',
        planFilePath: `${tempDir}/plan.yml`,
        executionMode: 'review',
      })
    ).rejects.toThrow('Claude review exited with non-zero exit code: 1');
  });

  test('uses specified model in review mode', async () => {
    const recordedArgs: string[][] = [];

    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (args: string[]) => {
        recordedArgs.push(args);
        return createStreamingProcessMock();
      }),
      createLineSplitter: () => (s: string) => s.split('\n'),
      debug: false,
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');

    const exec = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false } } as any,
      { baseDir: tempDir, model: 'sonnet' },
      {} as any
    );

    await exec.execute('REVIEW CONTEXT', {
      planId: 'review-plan',
      planTitle: 'Review Plan',
      planFilePath: `${tempDir}/plan.yml`,
      executionMode: 'review',
    });

    expect(recordedArgs).toHaveLength(1);
    const args = recordedArgs[0];
    expect(args).toContain('--model');
    const modelIndex = args.indexOf('--model');
    expect(args[modelIndex + 1]).toBe('sonnet');
  });

  test('uses specified reasoning effort in review mode', async () => {
    const recordedArgs: string[][] = [];

    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (args: string[]) => {
        recordedArgs.push(args);
        return createStreamingProcessMock();
      }),
      createLineSplitter: () => (s: string) => s.split('\n'),
      debug: false,
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');

    const exec = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false }, reasoningEffort: 'xhigh' } as any,
      { baseDir: tempDir },
      {} as any
    );

    await exec.execute('REVIEW CONTEXT', {
      planId: 'review-plan',
      planTitle: 'Review Plan',
      planFilePath: `${tempDir}/plan.yml`,
      executionMode: 'review',
    });

    expect(recordedArgs).toHaveLength(1);
    const args = recordedArgs[0];
    expect(args).toContain('--effort');
    const effortIndex = args.indexOf('--effort');
    expect(args[effortIndex + 1]).toBe('xhigh');
  });

  test('review mode does not use orchestration wrapper or agents', async () => {
    const recordedArgs: string[][] = [];

    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (args: string[]) => {
        recordedArgs.push(args);
        return createStreamingProcessMock();
      }),
      createLineSplitter: () => (s: string) => s.split('\n'),
      debug: false,
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');

    const exec = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false } } as any,
      { baseDir: tempDir },
      {} as any
    );

    await exec.execute('REVIEW CONTEXT', {
      planId: 'review-plan',
      planTitle: 'Review Plan',
      planFilePath: `${tempDir}/plan.yml`,
      executionMode: 'review',
    });

    expect(recordedArgs).toHaveLength(1);
    const args = recordedArgs[0];
    expect(args).toContain('--permission-mode');
    const permissionModeIndex = args.indexOf('--permission-mode');
    expect(args[permissionModeIndex + 1]).toBe('auto');

    // Review mode should NOT have agents or orchestration-related args when permissions MCP is disabled
    expect(args).not.toContain('--agents');
    expect(args).not.toContain('--permission-prompt-tool');
    expect(args).not.toContain('--mcp-config');

    // Should accept streamed JSON input on stdin
    expect(args).toContain('--input-format');
    const inputFormatIndex = args.indexOf('--input-format');
    expect(args[inputFormatIndex + 1]).toBe('stream-json');
  });

  test.each([
    { executionMode: 'normal' as const, expected: 'false' },
    { executionMode: 'bare' as const, expected: undefined },
  ])('sets the claude.ai connector env for $executionMode mode', async (testCase) => {
    vi.stubEnv('ENABLE_CLAUDEAI_MCP_SERVERS', undefined);
    let capturedEnv: Record<string, string> | undefined;

    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (_args: string[], opts: any) => {
        capturedEnv = opts?.env;
        return createStreamingProcessMock();
      }),
      createLineSplitter: () => (s: string) => s.split('\n'),
      debug: false,
    }));

    doMockClaudeFormat(() => ({
      formatLine: vi.fn(() => ({ type: 'assistant', message: '', rawMessage: '', failed: false })),
      extractStructuredMessages: vi.fn((_messages: any[]) => []),
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');
    const exec = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false } } as any,
      { baseDir: tempDir },
      {} as any
    );

    await exec.execute('CTX', {
      planId: 'p1',
      planTitle: 'Plan',
      planFilePath: `${tempDir}/plan.yml`,
      executionMode: testCase.executionMode,
    });

    expect(capturedEnv?.ENABLE_CLAUDEAI_MCP_SERVERS).toBe(testCase.expected);
    vi.unstubAllEnvs();
  });

  test('sets notification suppression env on Claude subprocess', async () => {
    let capturedEnv: Record<string, string> | undefined;

    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (_args: string[], opts: any) => {
        capturedEnv = opts?.env;
        return createStreamingProcessMock();
      }),
      createLineSplitter: () => (s: string) => s.split('\n'),
      debug: false,
    }));

    doMockClaudeFormat(() => ({
      formatLine: vi.fn(() => ({
        type: 'assistant',
        message: '',
        rawMessage: '',
        failed: false,
      })),
      extractStructuredMessages: vi.fn((_messages: any[]) => []),
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');

    const exec = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false } } as any,
      { baseDir: tempDir },
      {} as any
    );

    await exec.execute('CTX', {
      planId: 'p1',
      planTitle: 'Plan',
      planFilePath: `${tempDir}/plan.yml`,
      executionMode: 'normal',
    });

    expect(capturedEnv?.TIM_NOTIFY_SUPPRESS).toBe('1');
  });

  test('writes normal-mode prompt to stdin as stream-json line and closes stdin', async () => {
    const stdinWrite = vi.fn((_value: string) => {});
    const stdinEnd = vi.fn(async () => {});

    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async () => ({
        ...createStreamingProcessMock(),
        stdin: { write: stdinWrite, end: stdinEnd },
      })),
      createLineSplitter: () => (s: string) => s.split('\n'),
      debug: false,
    }));

    doMockClaudeFormat(() => ({
      formatLine: vi.fn(() => ({
        type: 'assistant',
        message: '',
        rawMessage: '',
        failed: false,
      })),
      extractStructuredMessages: vi.fn(() => []),
    }));

    vi.doMock('./shared/orchestrator_prompt.ts', () => ({
      wrapWithOrchestration: vi.fn((content: string) => content),
      wrapWithOrchestrationSimple: vi.fn((content: string) => content),
      wrapWithOrchestrationTdd: vi.fn((content: string) => content),
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');

    const exec = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false } } as any,
      { baseDir: tempDir },
      {} as any
    );

    await exec.execute('CTX', {
      planId: 'p1',
      planTitle: 'Plan',
      planFilePath: `${tempDir}/plan.yml`,
      executionMode: 'normal',
    });

    expect(stdinWrite).toHaveBeenCalledTimes(1);
    const sentLine = stdinWrite.mock.calls[0]?.[0];
    expect(typeof sentLine).toBe('string');
    expect(sentLine.endsWith('\n')).toBe(true);
    const parsed = JSON.parse(sentLine.trim());
    expect(parsed.type).toBe('user');
    expect(parsed.message?.role).toBe('user');
    expect(parsed.message?.content).toContain('CTX');
    expect(stdinEnd).toHaveBeenCalledTimes(1);
  });

  test('writes review-mode prompt to stdin as stream-json line and closes stdin', async () => {
    const stdinWrite = vi.fn((_value: string) => {});
    const stdinEnd = vi.fn(async () => {});

    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async () => ({
        ...createStreamingProcessMock(),
        stdin: { write: stdinWrite, end: stdinEnd },
      })),
      createLineSplitter: () => (s: string) => s.split('\n'),
      debug: false,
    }));

    doMockClaudeFormat(() => ({
      formatLine: vi.fn(() => ({
        type: 'assistant',
        message: '',
        rawMessage: '',
      })),
      extractStructuredMessages: vi.fn(() => []),
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');

    const exec = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false } } as any,
      { baseDir: tempDir },
      {} as any
    );

    await exec.execute('REVIEW CONTEXT', {
      planId: 'review-plan',
      planTitle: 'Review Plan',
      planFilePath: `${tempDir}/plan.yml`,
      executionMode: 'review',
    });

    expect(stdinWrite).toHaveBeenCalledTimes(1);
    expect(stdinWrite.mock.calls[0]?.[0]).toBe(
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: 'REVIEW CONTEXT\n\nBe sure to provide the structured output with your response',
        },
      }) + '\n'
    );
    expect(stdinEnd).toHaveBeenCalledTimes(1);
  });
});

describe('ClaudeCodeExecutor - subagent command model (useSubagentCommand)', () => {
  let tempDir = '/tmp/claude-subagent-model-test';

  beforeEach(async () => {
    (await import('node:fs/promises')).mkdir(tempDir, { recursive: true }).catch(() => {});
  });

  test('skips --agents flag when subagentExecutor is set', async () => {
    const buildAgentsSpy = vi.fn(() => '{"agents":[]}');
    const recordedArgs: string[][] = [];

    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (args: string[], opts: any) => {
        recordedArgs.push([...args]);
        if (opts && typeof opts.formatStdout === 'function') {
          opts.formatStdout('{}\n');
        }
        return createStreamingProcessMock();
      }),
      createLineSplitter: () => (s: string) => (s ? s.split('\n') : []),
      debug: false,
    }));

    doMockClaudeFormat(() => ({
      formatLine: vi.fn(() => ({
        type: 'assistant',
        message: 'Output',
        rawMessage: 'Output',
      })),
      extractStructuredMessages: vi.fn(() => []),
    }));

    vi.doMock('./shared/orchestrator_prompt.ts', () => ({
      wrapWithOrchestration: vi.fn((_content: string) => 'WRAPPED'),
      wrapWithOrchestrationSimple: vi.fn((_content: string) => 'WRAPPED'),
      wrapWithOrchestrationTdd: vi.fn((_content: string) => 'WRAPPED'),
    }));

    vi.doMock('./claude_code/agent_generator.ts', () => ({
      buildAgentsArgument: buildAgentsSpy,
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');

    const exec = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false } } as any,
      { baseDir: tempDir, subagentExecutor: 'dynamic' },
      {} as any
    );

    await exec.execute('CTX', {
      planId: 'p1',
      planTitle: 'Plan',
      planFilePath: `${tempDir}/plan.yml`,
      executionMode: 'normal',
    });

    expect(recordedArgs).toHaveLength(1);
    // --agents should NOT be in the args when subagentExecutor is set
    expect(recordedArgs[0]).not.toContain('--agents');
    // buildAgentsArgument should NOT have been called
    expect(buildAgentsSpy).not.toHaveBeenCalled();
  });

  test('skips --agents flag in normal mode even when subagentExecutor is not set', async () => {
    const buildAgentsSpy = vi.fn(() => '{"agents":[]}');
    const recordedArgs: string[][] = [];

    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (args: string[], opts: any) => {
        recordedArgs.push([...args]);
        if (opts && typeof opts.formatStdout === 'function') {
          opts.formatStdout('{}\n');
        }
        return createStreamingProcessMock();
      }),
      createLineSplitter: () => (s: string) => (s ? s.split('\n') : []),
      debug: false,
    }));

    doMockClaudeFormat(() => ({
      formatLine: vi.fn(() => ({
        type: 'assistant',
        message: 'Output',
        rawMessage: 'Output',
      })),
      extractStructuredMessages: vi.fn(() => []),
    }));

    vi.doMock('./shared/orchestrator_prompt.ts', () => ({
      wrapWithOrchestration: vi.fn((_content: string) => 'WRAPPED'),
      wrapWithOrchestrationSimple: vi.fn((_content: string) => 'WRAPPED'),
      wrapWithOrchestrationTdd: vi.fn((_content: string) => 'WRAPPED'),
    }));

    vi.doMock('./claude_code/agent_generator.ts', () => ({
      buildAgentsArgument: buildAgentsSpy,
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');

    // No subagentExecutor set - normal mode still uses tim subagent via prompt
    const exec = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false } } as any,
      { baseDir: tempDir },
      {} as any
    );

    await exec.execute('CTX', {
      planId: 'p1',
      planTitle: 'Plan',
      planFilePath: `${tempDir}/plan.yml`,
      executionMode: 'normal',
    });

    expect(recordedArgs).toHaveLength(1);
    // --agents should NOT be in the args in normal mode (orchestrator uses tim subagent)
    expect(recordedArgs[0]).not.toContain('--agents');
    // buildAgentsArgument should NOT have been called
    expect(buildAgentsSpy).not.toHaveBeenCalled();
  });

  test('passes subagentExecutor and dynamicSubagentInstructions to orchestration wrapper in normal mode', async () => {
    const wrapNormalSpy = vi.fn(
      (_content: string, _planId: string, _options: any) => 'WRAPPED_NORMAL'
    );

    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (_args: string[], opts: any) => {
        if (opts && typeof opts.formatStdout === 'function') {
          opts.formatStdout('{}\n');
        }
        return createStreamingProcessMock();
      }),
      createLineSplitter: () => (s: string) => (s ? s.split('\n') : []),
      debug: false,
    }));

    doMockClaudeFormat(() => ({
      formatLine: vi.fn(() => ({
        type: 'assistant',
        message: 'Output',
        rawMessage: 'Output',
      })),
      extractStructuredMessages: vi.fn(() => []),
    }));

    vi.doMock('./shared/orchestrator_prompt.ts', () => ({
      wrapWithOrchestration: wrapNormalSpy,
      wrapWithOrchestrationSimple: vi.fn((_content: string) => 'WRAPPED'),
      wrapWithOrchestrationTdd: vi.fn((_content: string) => 'WRAPPED'),
    }));

    vi.doMock('./claude_code/agent_generator.ts', () => ({
      buildAgentsArgument: vi.fn(() => '{}'),
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');

    const exec = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false } } as any,
      {
        baseDir: tempDir,
        subagentExecutor: 'codex-cli',
        dynamicSubagentInstructions: 'Use codex for Rust.',
        orchestratorInstructionMode: 'delegated',
        agentMessagingEnabled: true,
      },
      {} as any
    );

    await exec.execute('CTX', {
      planId: 'p1',
      planTitle: 'Plan',
      planFilePath: `${tempDir}/plan.yml`,
      executionMode: 'normal',
    });

    expect(wrapNormalSpy).toHaveBeenCalledTimes(1);
    const [, , options] = wrapNormalSpy.mock.calls[0];
    expect(options.subagentExecutor).toBe('codex-cli');
    expect(options.dynamicSubagentInstructions).toBe('Use codex for Rust.');
    expect(options.orchestratorInstructionMode).toBe('delegated');
    expect(options.agentMessagingEnabled).toBe(true);
  });

  test('dormant agentMessagingEnabled does not change Claude prompt input or provider arguments', async () => {
    const recordedArgs: string[][] = [];
    const promptWrites: string[] = [];
    const wrapNormalSpy = vi.fn(
      (_content: string, _planId: string, _options: any) => 'WRAPPED_NORMAL'
    );

    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (args: string[], opts: any) => {
        recordedArgs.push([...args]);
        if (opts && typeof opts.formatStdout === 'function') {
          opts.formatStdout('{}\n');
        }
        return createStreamingProcessMock({
          stdin: {
            write: vi.fn((value: string) => {
              promptWrites.push(value);
            }),
            end: vi.fn(async () => {}),
          },
        });
      }),
      createLineSplitter: () => (s: string) => (s ? s.split('\n') : []),
      debug: false,
    }));

    doMockClaudeFormat(() => ({
      formatLine: vi.fn(() => ({
        type: 'assistant',
        message: 'Output',
        rawMessage: 'Output',
      })),
      extractStructuredMessages: vi.fn(() => []),
    }));

    vi.doMock('./shared/orchestrator_prompt.ts', () => ({
      wrapWithOrchestration: wrapNormalSpy,
      wrapWithOrchestrationSimple: vi.fn((_content: string) => 'WRAPPED'),
      wrapWithOrchestrationTdd: vi.fn((_content: string) => 'WRAPPED'),
    }));

    vi.doMock('./claude_code/agent_generator.ts', () => ({
      buildAgentsArgument: vi.fn(() => '{}'),
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');

    for (const agentMessagingEnabled of [false, true]) {
      const exec = new ClaudeCodeExecutor(
        { permissionsMcp: { enabled: false } } as any,
        {
          baseDir: tempDir,
          agentMessagingEnabled,
        },
        {} as any
      );

      await exec.execute('CTX', {
        planId: 'p1',
        planTitle: 'Plan',
        planFilePath: `${tempDir}/plan.yml`,
        executionMode: 'normal',
      });
    }

    expect(recordedArgs).toHaveLength(2);
    expect(recordedArgs[1]).toEqual(recordedArgs[0]);
    expect(recordedArgs[0]).not.toContain('--agents');
    expect(promptWrites).toHaveLength(2);
    expect(promptWrites[0]).toContain('instructions below to use `tim subagent`');
    expect(promptWrites[1]).toContain('instructions below to use StartTimAgent');

    expect(wrapNormalSpy).toHaveBeenCalledTimes(2);
    const firstOptions = wrapNormalSpy.mock.calls[0]?.[2];
    const secondOptions = wrapNormalSpy.mock.calls[1]?.[2];
    expect(firstOptions).toMatchObject({ agentMessagingEnabled: false });
    expect(secondOptions).toMatchObject({ agentMessagingEnabled: true });
    const { agentMessagingEnabled: _firstEnabled, ...firstWithoutFlag } = firstOptions;
    const { agentMessagingEnabled: _secondEnabled, ...secondWithoutFlag } = secondOptions;
    expect(secondWithoutFlag).toEqual(firstWithoutFlag);
  });

  test('passes subagentExecutor and dynamicSubagentInstructions to orchestration wrapper in simple mode', async () => {
    const wrapSimpleSpy = vi.fn(
      (_content: string, _planId: string, _options: any) => 'WRAPPED_SIMPLE'
    );

    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (_args: string[], opts: any) => {
        if (opts && typeof opts.formatStdout === 'function') {
          opts.formatStdout('{}\n');
        }
        return createStreamingProcessMock();
      }),
      createLineSplitter: () => (s: string) => (s ? s.split('\n') : []),
      debug: false,
    }));

    doMockClaudeFormat(() => ({
      formatLine: vi.fn(() => ({
        type: 'assistant',
        message: 'Output',
        rawMessage: 'Output',
      })),
      extractStructuredMessages: vi.fn(() => []),
    }));

    vi.doMock('./shared/orchestrator_prompt.ts', () => ({
      wrapWithOrchestration: vi.fn((_content: string) => 'WRAPPED'),
      wrapWithOrchestrationSimple: wrapSimpleSpy,
      wrapWithOrchestrationTdd: vi.fn((_content: string) => 'WRAPPED'),
    }));

    vi.doMock('./claude_code/agent_generator.ts', () => ({
      buildAgentsArgument: vi.fn(() => '{}'),
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');

    const exec = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false } } as any,
      {
        baseDir: tempDir,
        subagentExecutor: 'dynamic',
        dynamicSubagentInstructions: 'Prefer claude for UI.',
      },
      {} as any
    );

    await exec.execute('CTX', {
      planId: 'p1',
      planTitle: 'Plan',
      planFilePath: `${tempDir}/plan.yml`,
      executionMode: 'simple',
    });

    expect(wrapSimpleSpy).toHaveBeenCalledTimes(1);
    const [, , options] = wrapSimpleSpy.mock.calls[0];
    expect(options.subagentExecutor).toBe('dynamic');
    expect(options.dynamicSubagentInstructions).toBe('Prefer claude for UI.');
  });

  test('routes tdd execution mode to TDD orchestration wrapper with simpleMode context', async () => {
    const wrapTddSpy = vi.fn((_content: string, _planId: string, _options: any) => 'WRAPPED_TDD');

    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (_args: string[], opts: any) => {
        if (opts && typeof opts.formatStdout === 'function') {
          opts.formatStdout('{}\n');
        }
        return createStreamingProcessMock();
      }),
      createLineSplitter: () => (s: string) => (s ? s.split('\n') : []),
      debug: false,
    }));

    doMockClaudeFormat(() => ({
      formatLine: vi.fn(() => ({
        type: 'assistant',
        message: 'Output',
        rawMessage: 'Output',
      })),
      extractStructuredMessages: vi.fn(() => []),
    }));

    vi.doMock('./shared/orchestrator_prompt.ts', () => ({
      wrapWithOrchestration: vi.fn((_content: string) => 'WRAPPED'),
      wrapWithOrchestrationSimple: vi.fn((_content: string) => 'WRAPPED'),
      wrapWithOrchestrationTdd: wrapTddSpy,
    }));

    vi.doMock('./claude_code/agent_generator.ts', () => ({
      buildAgentsArgument: vi.fn(() => '{}'),
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');

    const exec = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false } } as any,
      {
        baseDir: tempDir,
        simpleMode: true,
        subagentExecutor: 'codex-cli',
        dynamicSubagentInstructions: 'TDD dynamic instructions.',
      },
      {} as any
    );

    await exec.execute('CTX', {
      planId: 'p1',
      planTitle: 'Plan',
      planFilePath: `${tempDir}/plan.yml`,
      executionMode: 'tdd',
    });

    expect(wrapTddSpy).toHaveBeenCalledTimes(1);
    const [, , options] = wrapTddSpy.mock.calls[0];
    expect(options.simpleMode).toBe(true);
    expect(options.subagentExecutor).toBe('codex-cli');
    expect(options.dynamicSubagentInstructions).toBe('TDD dynamic instructions.');
  });

  test('skips --agents flag for each valid subagentExecutor value', async () => {
    for (const executorValue of ['codex-cli', 'claude-code', 'dynamic'] as const) {
      vi.resetModules();

      const recordedArgs: string[][] = [];

      vi.doMock('../../common/git.ts', () => ({
        getGitRoot: vi.fn(async () => tempDir),
        getUsingJj: vi.fn(async () => false),
      }));

      vi.doMock('../../common/process.ts', () => ({
        spawnWithStreamingIO: vi.fn(async (args: string[], opts: any) => {
          recordedArgs.push([...args]);
          if (opts && typeof opts.formatStdout === 'function') {
            opts.formatStdout('{}\n');
          }
          return createStreamingProcessMock();
        }),
        createLineSplitter: () => (s: string) => (s ? s.split('\n') : []),
        debug: false,
      }));

      doMockClaudeFormat(() => ({
        formatLine: vi.fn(() => ({
          type: 'assistant',
          message: 'Output',
          rawMessage: 'Output',
        })),
        extractStructuredMessages: vi.fn(() => []),
      }));

      vi.doMock('./shared/orchestrator_prompt.ts', () => ({
        wrapWithOrchestration: vi.fn((_content: string) => 'WRAPPED'),
        wrapWithOrchestrationSimple: vi.fn((_content: string) => 'WRAPPED'),
        wrapWithOrchestrationTdd: vi.fn((_content: string) => 'WRAPPED'),
      }));

      vi.doMock('./claude_code/agent_generator.ts', () => ({
        buildAgentsArgument: vi.fn(() => '{}'),
      }));

      const { ClaudeCodeExecutor } = await import('./claude_code.js');

      const exec = new ClaudeCodeExecutor(
        { permissionsMcp: { enabled: false } } as any,
        { baseDir: tempDir, subagentExecutor: executorValue },
        {} as any
      );

      await exec.execute('CTX', {
        planId: `p-${executorValue}`,
        planTitle: 'Plan',
        planFilePath: `${tempDir}/plan.yml`,
        executionMode: 'normal',
      });

      expect(recordedArgs).toHaveLength(1);
      expect(recordedArgs[0]).not.toContain('--agents');
    }
  });
});

describe('ClaudeCodeExecutor - tunnel prompt handler wiring', () => {
  let tempDir = '/tmp/claude-tunnel-wiring-test';

  let capturedTunnelServerOptions: any[] = [];

  beforeEach(async () => {
    capturedTunnelServerOptions = [];
    (await import('node:fs/promises')).mkdir(tempDir, { recursive: true }).catch(() => {});
  });

  test('passes onPromptRequest handler to createTunnelServer in normal mode', async () => {
    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (_args: string[], opts: any) => {
        if (opts && typeof opts.formatStdout === 'function') {
          opts.formatStdout('{}\n');
        }
        return createStreamingProcessMock();
      }),
      createLineSplitter: () => (s: string) => (s ? s.split('\n') : []),
      debug: false,
    }));

    doMockClaudeFormat(() => ({
      formatLine: vi.fn(() => ({
        type: 'assistant',
        message: 'Output',
        rawMessage: 'Output',
      })),
      extractStructuredMessages: vi.fn((_messages: any[]) => []),
    }));

    vi.doMock('../../logging/tunnel_server.ts', () => ({
      createTunnelServer: vi.fn(async (_socketPath: string, options?: any) => {
        capturedTunnelServerOptions.push(options);
        return { close: vi.fn(() => {}) };
      }),
      createExecutorTunnelServer: vi.fn(async (_socketPath: string, options?: any) => {
        capturedTunnelServerOptions.push(options);
        return { close: vi.fn(() => {}) };
      }),
    }));

    // Ensure isTunnelActive returns false so the tunnel server gets created
    vi.doMock('../../logging/tunnel_client.ts', () => ({
      isTunnelActive: vi.fn(() => false),
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');

    const exec = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false } } as any,
      { baseDir: tempDir },
      {} as any
    );

    await exec.execute('CTX', {
      planId: 'p1',
      planTitle: 'Plan',
      planFilePath: `${tempDir}/plan.yml`,
      executionMode: 'normal',
    });

    expect(capturedTunnelServerOptions).toHaveLength(1);
    expect(capturedTunnelServerOptions[0]).toBeDefined();
    expect(typeof capturedTunnelServerOptions[0].onPromptRequest).toBe('function');
  });

  test('passes onPromptRequest handler to createTunnelServer in review mode', async () => {
    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async () => createStreamingProcessMock()),
      createLineSplitter: () => (s: string) => s.split('\n'),
      debug: false,
    }));

    vi.doMock('../../logging/tunnel_server.ts', () => ({
      createTunnelServer: vi.fn(async (_socketPath: string, options?: any) => {
        capturedTunnelServerOptions.push(options);
        return { close: vi.fn(() => {}) };
      }),
      createExecutorTunnelServer: vi.fn(async (_socketPath: string, options?: any) => {
        capturedTunnelServerOptions.push(options);
        return { close: vi.fn(() => {}) };
      }),
    }));

    vi.doMock('../../logging/tunnel_client.ts', () => ({
      isTunnelActive: vi.fn(() => false),
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');

    const exec = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false } } as any,
      { baseDir: tempDir },
      {} as any
    );

    await exec.execute('REVIEW CTX', {
      planId: 'review1',
      planTitle: 'Review Plan',
      planFilePath: `${tempDir}/plan.yml`,
      executionMode: 'review',
    });

    expect(capturedTunnelServerOptions).toHaveLength(1);
    expect(capturedTunnelServerOptions[0]).toBeDefined();
    expect(typeof capturedTunnelServerOptions[0].onPromptRequest).toBe('function');
  });
});

describe('ClaudeCodeExecutor - terminal input integration', () => {
  let tempDir = '/tmp/claude-terminal-input-test';

  beforeEach(async () => {
    await (await import('node:fs/promises')).mkdir(tempDir, { recursive: true }).catch(() => {});
  });

  test('uses multi-message streaming path when terminal input is enabled', async () => {
    const hasActiveCollaborativeSubagents = vi.fn(() => true);
    const executeWithTerminalInputSpy = vi.fn(() => ({
      resultPromise: Promise.resolve({
        exitCode: 0,
        stdout: '',
        stderr: '',
        signal: null,
        killedByInactivity: false,
      }),
      onResultMessage: vi.fn(() => {}),
      observeFormattedMessage: vi.fn(() => {}),
      sendFollowUpForInterceptedResult: vi.fn(() => {}),
      acceptedSuccessfulFinalResult: vi.fn(() => true),
      cleanup: vi.fn(() => {}),
    }));
    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async () => createStreamingProcessMock()),
      createLineSplitter: () => (s: string) => s.split('\n'),
      debug: false,
    }));

    vi.doMock('./claude_code/streaming_input.ts', () => ({}));

    vi.doMock('./claude_code/terminal_input_lifecycle.ts', () => ({
      executeWithTerminalInput: executeWithTerminalInputSpy,
    }));

    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });

    try {
      const { ClaudeCodeExecutor } = await import('./claude_code.js');
      const exec = new ClaudeCodeExecutor(
        { permissionsMcp: { enabled: false } } as any,
        { baseDir: tempDir, terminalInput: true, hasActiveCollaborativeSubagents } as any,
        {} as any
      );

      await exec.execute('CTX', {
        planId: 'p1',
        planTitle: 'T',
        planFilePath: `${tempDir}/plan.yml`,
        executionMode: 'normal',
      });
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: originalIsTTY, configurable: true });
    }

    expect(executeWithTerminalInputSpy).toHaveBeenCalledTimes(1);
    expect(executeWithTerminalInputSpy).toHaveBeenCalledWith(
      expect.objectContaining({ hasExternalActivity: hasActiveCollaborativeSubagents })
    );
  });

  test('queues root messages after result-close and drains them on the next execute turn', async () => {
    vi.doUnmock('./claude_code/terminal_input_lifecycle.ts');
    vi.doUnmock('./claude_code/format.ts');
    vi.doUnmock('./claude_code/output_stream_formatter.ts');
    vi.doUnmock('./claude_code/streaming_input.ts');
    const { createAgentManager } = await import('../agent_messaging/agent_manager.js');
    const { DeferredAgentInputAdapter } = await import('../agent_messaging/agent_input_adapter.js');

    let formatStdout: ((output: string) => unknown) | undefined;
    let resolveStreamingResult: ((value: SpawnAndLogOutputResult) => void) | undefined;
    const stdinWrites: string[][] = [];
    const resultLine =
      '{"type":"result","subtype":"success","total_cost_usd":0,"duration_ms":1,"duration_api_ms":1,"is_error":false,"num_turns":1,"result":"done","session_id":"session"}';

    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
      getWorkingCopyStatus: vi.fn(async () => ''),
    }));
    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (_args: string[], options: any) => {
        formatStdout = options.formatStdout;
        const write = vi.fn((value: string) => {
          stdinWrites.push([value]);
        });
        const end = vi.fn(async () => {});
        return {
          pid: 12345,
          stdin: { write, end },
          result: new Promise<SpawnAndLogOutputResult>((resolve) => {
            resolveStreamingResult = resolve;
          }),
          kill: vi.fn(() => {}),
        };
      }),
      createLineSplitter: () => (value: string) => value.split('\n').filter(Boolean),
      debug: false,
    }));
    vi.doMock('../../logging/tunnel_client.js', () => ({
      isTunnelActive: vi.fn(() => true),
      TunnelAdapter: class {},
    }));

    const rootInput = new DeferredAgentInputAdapter();
    const manager = await createAgentManager({
      orchestratorExecutor: 'claude-code',
      orchestratorInputAdapter: rootInput,
    });
    const execute = async (): Promise<void> => {
      const { ClaudeCodeExecutor } = await import('./claude_code.js');
      const executor = new ClaudeCodeExecutor(
        { permissionsMcp: { enabled: false } } as any,
        {
          baseDir: tempDir,
          noninteractive: true,
          orchestratorInputAdapter: rootInput,
        } as any,
        {} as any
      );
      await executor.execute('CTX', {
        planId: 'root-adapter',
        planTitle: 'Root adapter',
        planFilePath: `${tempDir}/plan.yml`,
        executionMode: 'bare',
      });
    };

    try {
      const firstExecution = execute();
      let firstExecutionError: unknown;
      void firstExecution.catch((error: unknown) => {
        firstExecutionError = error;
      });
      await waitFor(() => rootInput.activity === 'active' || firstExecutionError !== undefined);
      if (firstExecutionError !== undefined) throw firstExecutionError;
      expect(formatStdout).toBeDefined();

      formatStdout?.(`${resultLine}\n`);
      await waitFor(() => rootInput.activity === 'temporarily-unavailable');
      expect(
        rootInput.deliver({
          messageId: 'direct-late-message',
          source: manager.orchestratorIdentity,
          content: 'directly unavailable after result close',
        })
      ).toBe('temporarily-unavailable');

      const queuedAcknowledgement = await manager.sessionRuntime.sendMessage(
        { id: manager.orchestratorIdentity.id, name: manager.orchestratorIdentity.name },
        { id: manager.orchestratorIdentity.id, name: manager.orchestratorIdentity.name },
        { requestId: 'queued-root-message', content: 'deliver on next turn' }
      );
      if (!queuedAcknowledgement.success) {
        throw new Error(JSON.stringify(queuedAcknowledgement));
      }
      expect(queuedAcknowledgement).toMatchObject({
        success: true,
        delivery: 'queued',
      });
      resolveStreamingResult?.({
        exitCode: 0,
        stdout: '',
        stderr: '',
        signal: null,
        killedByInactivity: false,
      });
      await firstExecution;

      stdinWrites.length = 0;
      formatStdout = undefined;
      resolveStreamingResult = undefined;
      const secondExecution = execute();
      await waitFor(() => rootInput.activity === 'active');
      await waitFor(() => stdinWrites.some(([value]) => value.includes('deliver on next turn')));
      expect(
        stdinWrites.some(([value]) =>
          value.includes('Agent message from orchestrator:\\ndeliver on next turn')
        )
      ).toBe(true);

      formatStdout?.(`${resultLine}\n`);
      resolveStreamingResult?.({
        exitCode: 0,
        stdout: '',
        stderr: '',
        signal: null,
        killedByInactivity: false,
      });
      await secondExecution;
    } finally {
      await manager.close();
    }
  });

  test('logs terminal input hint when lifecycle controller reports started', async () => {
    const executeWithTerminalInputSpy = vi.fn(() => ({
      resultPromise: Promise.resolve({
        exitCode: 0,
        stdout: '',
        stderr: '',
        signal: null,
        killedByInactivity: false,
      }),
      onResultMessage: vi.fn(() => {}),
      observeFormattedMessage: vi.fn(() => {}),
      sendFollowUpForInterceptedResult: vi.fn(() => {}),
      acceptedSuccessfulFinalResult: vi.fn(() => true),
      cleanup: vi.fn(() => {}),
    }));
    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async () => createStreamingProcessMock()),
      createLineSplitter: () => (s: string) => s.split('\n'),
      debug: false,
    }));

    vi.doMock('./claude_code/streaming_input.ts', () => ({}));

    vi.doMock('./claude_code/terminal_input_lifecycle.ts', () => ({
      executeWithTerminalInput: executeWithTerminalInputSpy,
    }));

    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });

    try {
      const { ClaudeCodeExecutor } = await import('./claude_code.js');
      const exec = new ClaudeCodeExecutor(
        { permissionsMcp: { enabled: false } } as any,
        { baseDir: tempDir, terminalInput: true } as any,
        {} as any
      );

      await exec.execute('CTX', {
        planId: 'p1',
        planTitle: 'T',
        planFilePath: `${tempDir}/plan.yml`,
        executionMode: 'normal',
      });
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: originalIsTTY, configurable: true });
    }

    // The terminal input hint logging is handled inside executeWithTerminalInput
    expect(executeWithTerminalInputSpy).toHaveBeenCalledTimes(1);
  });

  test('emits user_terminal_input structured message even when follow-up send throws', async () => {
    const sendStructuredSpy = vi.fn(() => {});
    const sendFollowUpMessageSpy = vi.fn(() => {
      throw new Error('write failed');
    });
    const debugLogSpy = vi.fn(() => {});

    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async () => createStreamingProcessMock()),
      createLineSplitter: () => (s: string) => s.split('\n'),
      debug: false,
    }));

    vi.doMock('../../logging.ts', () => ({
      debugLog: debugLogSpy,
      log: vi.fn(() => {}),
      sendStructured: sendStructuredSpy,
      error: vi.fn(() => {}),
    }));

    vi.doMock('./claude_code/streaming_input.ts', () => ({
      sendInitialPrompt: vi.fn(() => {}),
      sendFollowUpMessage: sendFollowUpMessageSpy,
      safeEndStdin: vi.fn(async () => {}),
    }));

    vi.doMock('./claude_code/terminal_input.ts', () => ({
      TerminalInputReader: class {
        private readonly onLine: (line: string) => void;

        constructor(options: { onLine: (line: string) => void }) {
          this.onLine = options.onLine;
        }

        start() {
          this.onLine('follow-up');
          return true;
        }

        stop() {}
      },
    }));

    // Use real executeWithTerminalInput so the internal behavior (sendFollowUpMessage,
    // sendStructured for user_terminal_input, etc.) is actually exercised.
    vi.doMock('./claude_code/terminal_input_lifecycle.ts', async (importOriginal) =>
      importOriginal<typeof import('./claude_code/terminal_input_lifecycle.js')>()
    );

    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });

    try {
      const { ClaudeCodeExecutor } = await import('./claude_code.js');
      const exec = new ClaudeCodeExecutor(
        { permissionsMcp: { enabled: false } } as any,
        { baseDir: tempDir, terminalInput: true } as any,
        {} as any
      );

      await exec.execute('CTX', {
        planId: 'p1',
        planTitle: 'T',
        planFilePath: `${tempDir}/plan.yml`,
        executionMode: 'normal',
      });
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: originalIsTTY, configurable: true });
    }

    expect(sendFollowUpMessageSpy).toHaveBeenCalledTimes(1);
    expect(
      sendStructuredSpy.mock.calls.some(
        (call) => call[0] && typeof call[0] === 'object' && call[0].type === 'user_terminal_input'
      )
    ).toBe(true);
    expect(debugLogSpy).toHaveBeenCalled();
  });

  test('closes stdin on result message so streaming result can resolve in terminal input mode', async () => {
    const onResultMessageSpy = vi.fn(() => {});
    const resultLine =
      '{"type":"result","subtype":"success","total_cost_usd":0,"duration_ms":1,"duration_api_ms":1,"is_error":false,"num_turns":1,"result":"done","session_id":"session"}';
    let formatStdout: ((output: string) => unknown) | undefined;

    let resolveStreamingResult:
      | ((value: {
          exitCode: number;
          stdout: string;
          stderr: string;
          signal: NodeJS.Signals | null;
          killedByInactivity: boolean;
        }) => void)
      | undefined;
    let executeWithTerminalInputCalled: (() => void) | undefined;
    const executeWithTerminalInputCalledPromise = new Promise<void>((resolve) => {
      executeWithTerminalInputCalled = resolve;
    });

    const executeWithTerminalInputSpy = vi.fn(() => {
      executeWithTerminalInputCalled?.();
      return {
        resultPromise: new Promise<{
          exitCode: number;
          stdout: string;
          stderr: string;
          signal: NodeJS.Signals | null;
          killedByInactivity: boolean;
        }>((resolve) => {
          resolveStreamingResult = resolve;
        }),
        onResultMessage: onResultMessageSpy,
        observeFormattedMessage: vi.fn(() => {}),
        sendFollowUpForInterceptedResult: vi.fn(() => {}),
        acceptedSuccessfulFinalResult: vi.fn(() => true),
        cleanup: vi.fn(() => {}),
      };
    });

    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (_args: string[], opts: any) => {
        formatStdout = opts.formatStdout;
        return {
          ...createStreamingProcessMock(),
          kill: vi.fn(() => {}),
        };
      }),
      createLineSplitter: () => (s: string) => s.split('\n').filter(Boolean),
      debug: false,
    }));

    vi.doMock('./claude_code/streaming_input.ts', () => ({}));

    const formatJsonMessage = vi.fn((line: string) => {
      try {
        const parsed = JSON.parse(line);
        if (parsed.type === 'result') {
          return { type: 'result', message: parsed.result ?? '', resultInfo: parsed };
        }
      } catch {}
      return { type: 'assistant', message: line, rawMessage: line };
    });
    const createClaudeMessageFormatter = vi.fn(() => ({ formatJsonMessage }));

    doMockClaudeFormat(() => ({
      createClaudeMessageFormatter,
      extractStructuredMessages: vi.fn(() => []),
    }));

    vi.doMock('./claude_code/terminal_input_lifecycle.ts', () => ({
      executeWithTerminalInput: executeWithTerminalInputSpy,
    }));

    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });

    try {
      const { ClaudeCodeExecutor } = await import('./claude_code.js');
      const exec = new ClaudeCodeExecutor(
        { permissionsMcp: { enabled: false } } as any,
        { baseDir: tempDir, terminalInput: true } as any,
        {} as any
      );

      const executePromise = exec.execute('CTX', {
        planId: 'p1',
        planTitle: 'T',
        planFilePath: `${tempDir}/plan.yml`,
        executionMode: 'normal',
      });

      // Wait for executeWithTerminalInput to be called so terminalInputResult is set
      await executeWithTerminalInputCalledPromise;

      // Send separate output chunks to verify that one formatter serves the whole execution.
      formatStdout?.('{"type":"assistant"}\n');
      formatStdout?.(`${resultLine}\n`);
      // A follow-up provider turn must use the same formatter instance.
      formatStdout?.('{"type":"assistant","message":"continuation"}\n');

      // Now resolve the resultPromise so the executor can finish
      resolveStreamingResult?.({
        exitCode: 0,
        stdout: '',
        stderr: '',
        signal: null,
        killedByInactivity: false,
      });

      const timeoutPromise = new Promise((_, reject) => {
        setTimeout(() => reject(new Error('executor did not resolve')), 500);
      });
      await Promise.race([executePromise, timeoutPromise]);
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: originalIsTTY, configurable: true });
    }

    // onResultMessage should be called from the formatStdout callback when result line is processed
    expect(onResultMessageSpy).toHaveBeenCalledTimes(1);
    expect(createClaudeMessageFormatter).toHaveBeenCalledTimes(1);
    expect(formatJsonMessage).toHaveBeenCalledTimes(3);
  });

  test('does not force-close stdin when closeTerminalInputOnResult is false', async () => {
    const onResultMessageSpy = vi.fn(() => {});
    const cleanupSpy = vi.fn(() => {});
    let resolveStreamingResult:
      | ((value: {
          exitCode: number;
          stdout: string;
          stderr: string;
          signal: NodeJS.Signals | null;
          killedByInactivity: boolean;
        }) => void)
      | undefined;
    const executeWithTerminalInputSpy = vi.fn(() => ({
      resultPromise: new Promise((resolve) => {
        resolveStreamingResult = resolve;
      }),
      onResultMessage: onResultMessageSpy,
      observeFormattedMessage: vi.fn(() => {}),
      sendFollowUpForInterceptedResult: vi.fn(() => {}),
      acceptedSuccessfulFinalResult: vi.fn(() => true),
      cleanup: cleanupSpy,
    }));
    const resultLine =
      '{"type":"result","subtype":"success","total_cost_usd":0,"duration_ms":1,"duration_api_ms":1,"is_error":false,"num_turns":1,"result":"done","session_id":"session"}';
    let formatStdout: ((output: string) => unknown) | undefined;

    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (_args: string[], opts: any) => {
        formatStdout = opts.formatStdout;
        setTimeout(() => {
          formatStdout?.(`${resultLine}\n`);
          resolveStreamingResult?.({
            exitCode: 1,
            stdout: '',
            stderr: '',
            signal: null,
            killedByInactivity: false,
          });
        }, 0);
        return {
          ...createStreamingProcessMock(),
          kill: vi.fn(() => {}),
        };
      }),
      createLineSplitter: () => (s: string) => s.split('\n').filter(Boolean),
      debug: false,
    }));

    doMockClaudeFormat(() => ({
      formatLine: vi.fn((_line: string) => ({
        type: 'result',
        message: 'done',
        resultInfo: {
          success: true,
          turns: 2,
          durationMs: 1,
        },
      })),
      extractStructuredMessages: vi.fn(() => []),
    }));

    vi.doMock('./claude_code/terminal_input_lifecycle.ts', () => ({
      executeWithTerminalInput: executeWithTerminalInputSpy,
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');
    const exec = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false } } as any,
      { baseDir: tempDir, terminalInput: true, closeTerminalInputOnResult: false } as any,
      {} as any
    );

    const executionPromise = exec.execute('CTX', {
      planId: 'p1',
      planTitle: 'T',
      planFilePath: `${tempDir}/plan.yml`,
      executionMode: 'planning',
    });
    await expect(executionPromise).resolves.toBeUndefined();

    expect(executeWithTerminalInputSpy).toHaveBeenCalledTimes(1);
    expect(formatStdout).toBeDefined();
    expect(onResultMessageSpy).toHaveBeenCalledTimes(1);
    expect(cleanupSpy).toHaveBeenCalledTimes(1);
  });

  test('does not suppress nonzero exit after a failed result message', async () => {
    let acceptedFinalResult = false;
    const onResultMessageSpy = vi.fn((resultWasSuccessful: boolean) => {
      acceptedFinalResult = resultWasSuccessful;
    });
    let resolveStreamingResult:
      | ((value: {
          exitCode: number;
          stdout: string;
          stderr: string;
          signal: NodeJS.Signals | null;
          killedByInactivity: boolean;
        }) => void)
      | undefined;
    const executeWithTerminalInputSpy = vi.fn(() => ({
      resultPromise: new Promise((resolve) => {
        resolveStreamingResult = resolve;
      }),
      onResultMessage: onResultMessageSpy,
      observeFormattedMessage: vi.fn(() => {}),
      sendFollowUpForInterceptedResult: vi.fn(() => {}),
      acceptedSuccessfulFinalResult: vi.fn(() => acceptedFinalResult),
      cleanup: vi.fn(() => {}),
    }));
    let formatStdout: ((output: string) => unknown) | undefined;

    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (_args: string[], opts: any) => {
        formatStdout = opts.formatStdout;
        setTimeout(() => {
          formatStdout?.('{"type":"result"}\n');
          resolveStreamingResult?.({
            exitCode: 1,
            stdout: '',
            stderr: '',
            signal: null,
            killedByInactivity: false,
          });
        }, 0);
        return {
          ...createStreamingProcessMock(),
          kill: vi.fn(() => {}),
        };
      }),
      createLineSplitter: () => (s: string) => s.split('\n').filter(Boolean),
      debug: false,
    }));

    doMockClaudeFormat(() => ({
      formatLine: vi.fn((_line: string) => ({
        type: 'result',
        message: 'maximum turns reached',
        resultInfo: {
          success: false,
          turns: 1,
          durationMs: 1,
        },
      })),
      extractStructuredMessages: vi.fn(() => []),
    }));

    vi.doMock('./claude_code/terminal_input_lifecycle.ts', () => ({
      executeWithTerminalInput: executeWithTerminalInputSpy,
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');
    const exec = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false } } as any,
      { baseDir: tempDir } as any,
      {} as any
    );

    await expect(
      exec.execute('CTX', {
        planId: 'p1',
        planTitle: 'T',
        planFilePath: `${tempDir}/plan.yml`,
        executionMode: 'planning',
      })
    ).rejects.toThrow('Claude exited with non-zero exit code: 1');
  });

  test('sends follow-up prompts in the same Claude session before closing stdin', async () => {
    const onResultMessageSpy = vi.fn(() => {});
    const sendFollowUpForInterceptedResultSpy = vi.fn(() => {});
    const cleanupSpy = vi.fn(() => {});
    let resolveStreamingResult:
      | ((value: {
          exitCode: number;
          stdout: string;
          stderr: string;
          signal: NodeJS.Signals | null;
          killedByInactivity: boolean;
        }) => void)
      | undefined;
    const executeWithTerminalInputSpy = vi.fn(() => ({
      resultPromise: new Promise((resolve) => {
        resolveStreamingResult = resolve;
      }),
      onResultMessage: onResultMessageSpy,
      observeFormattedMessage: vi.fn(() => {}),
      sendFollowUpForInterceptedResult: sendFollowUpForInterceptedResultSpy,
      acceptedSuccessfulFinalResult: vi.fn(() => true),
      cleanup: cleanupSpy,
    }));
    let formatStdout: ((output: string) => unknown) | undefined;

    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (_args: string[], opts: any) => {
        formatStdout = opts.formatStdout;
        setTimeout(() => {
          formatStdout?.('{"type":"result"}\n');
          formatStdout?.('{"type":"result"}\n');
          resolveStreamingResult?.({
            exitCode: 0,
            stdout: '',
            stderr: '',
            signal: null,
            killedByInactivity: false,
          });
        }, 0);
        return {
          ...createStreamingProcessMock(),
          kill: vi.fn(() => {}),
        };
      }),
      createLineSplitter: () => (s: string) => s.split('\n').filter(Boolean),
      debug: false,
    }));

    doMockClaudeFormat(() => ({
      formatLine: vi.fn((_line: string) => ({
        type: 'result',
        message: 'done',
        resultInfo: {
          success: true,
          turns: 2,
          durationMs: 1,
        },
      })),
      extractStructuredMessages: vi.fn(() => []),
    }));

    vi.doMock('./claude_code/terminal_input_lifecycle.ts', () => ({
      executeWithTerminalInput: executeWithTerminalInputSpy,
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');
    const exec = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false } } as any,
      { baseDir: tempDir, terminalInput: true } as any,
      {} as any
    );

    await exec.execute('CTX', {
      planId: 'p1',
      planTitle: 'T',
      planFilePath: `${tempDir}/plan.yml`,
      executionMode: 'bare',
      followUpPrompts: ['follow up prompt'],
    });

    expect(executeWithTerminalInputSpy).toHaveBeenCalledTimes(1);
    expect(executeWithTerminalInputSpy.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        keepInteractiveInputOpenOnResult: false,
      })
    );
    expect(sendFollowUpForInterceptedResultSpy).toHaveBeenCalledTimes(1);
    expect(sendFollowUpForInterceptedResultSpy).toHaveBeenCalledWith('follow up prompt');
    expect(onResultMessageSpy).toHaveBeenCalledTimes(1);
    expect(cleanupSpy).toHaveBeenCalledTimes(1);
  });

  test('fast no-op retry flow closes stdin when it decides not to continue', async () => {
    const onResultMessageSpy = vi.fn(() => {});
    const sendFollowUpMessageSpy = vi.fn(() => {});
    const cleanupSpy = vi.fn(() => {});
    let resolveStreamingResult:
      | ((value: {
          exitCode: number;
          stdout: string;
          stderr: string;
          signal: NodeJS.Signals | null;
          killedByInactivity: boolean;
        }) => void)
      | undefined;
    let workingCopyStatusCallCount = 0;
    const executeWithTerminalInputSpy = vi.fn(() => ({
      resultPromise: new Promise((resolve) => {
        resolveStreamingResult = resolve;
      }),
      onResultMessage: onResultMessageSpy,
      observeFormattedMessage: vi.fn(() => {}),
      sendFollowUpForInterceptedResult: vi.fn(() => {}),
      acceptedSuccessfulFinalResult: vi.fn(() => true),
      cleanup: cleanupSpy,
    }));
    let formatStdout: ((output: string) => unknown) | undefined;

    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
      getWorkingCopyStatus: vi.fn(async () => {
        workingCopyStatusCallCount += 1;
        return workingCopyStatusCallCount === 1
          ? { hasChanges: false, checkFailed: false }
          : { hasChanges: true, checkFailed: false, output: 'changed' };
      }),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (_args: string[], opts: any) => {
        formatStdout = opts.formatStdout;
        setTimeout(() => {
          formatStdout?.('{"type":"result"}\n');
          resolveStreamingResult?.({
            exitCode: 0,
            stdout: '',
            stderr: '',
            signal: null,
            killedByInactivity: false,
          });
        }, 0);
        return {
          ...createStreamingProcessMock(),
          kill: vi.fn(() => {}),
        };
      }),
      createLineSplitter: () => (s: string) => s.split('\n').filter(Boolean),
      debug: false,
    }));

    doMockClaudeFormat(() => ({
      formatLine: vi.fn((_line: string) => ({
        type: 'result',
        message: 'done',
        resultInfo: {
          success: true,
          turns: 1,
          durationMs: 1,
        },
      })),
      extractStructuredMessages: vi.fn(() => []),
    }));

    vi.doMock('./claude_code/terminal_input_lifecycle.ts', () => ({
      executeWithTerminalInput: executeWithTerminalInputSpy,
    }));

    const { ClaudeCodeExecutor } = await import('./claude_code.js');
    const exec = new ClaudeCodeExecutor(
      { permissionsMcp: { enabled: false } } as any,
      { baseDir: tempDir, terminalInput: false } as any,
      {} as any
    );

    await exec.execute('CTX', {
      planId: 'p1',
      planTitle: 'T',
      planFilePath: `${tempDir}/plan.yml`,
      executionMode: 'normal',
      retryFastNoopOrchestratorTurn: true,
    });

    expect(executeWithTerminalInputSpy).toHaveBeenCalledTimes(1);
    expect(formatStdout).toBeDefined();
    expect(onResultMessageSpy).toHaveBeenCalledTimes(1);
    expect(sendFollowUpMessageSpy).toHaveBeenCalledTimes(0);
    expect(cleanupSpy).toHaveBeenCalledTimes(1);
  });

  test('uses multi-message path for tunnel-forwarded input when terminal input is disabled', async () => {
    const sendInitialPromptSpy = vi.fn(() => {});
    const sendFollowUpMessageSpy = vi.fn(() => {});
    const resultLine =
      '{"type":"result","subtype":"success","total_cost_usd":0,"duration_ms":1,"duration_api_ms":1,"is_error":false,"num_turns":1,"result":"done","session_id":"session"}';
    let formatStdout: ((output: string) => unknown) | undefined;
    let resolveResult:
      | ((value: {
          exitCode: number;
          stdout: string;
          stderr: string;
          signal: null;
          killedByInactivity: boolean;
        }) => void)
      | undefined;

    class TestTunnelAdapter {
      private callback: ((content: string) => void) | undefined;

      log(): void {}
      error(): void {}
      warn(): void {}
      debug(): void {}
      debugLog(): void {}
      sendStructured(): void {}
      writeStdout(): void {}
      writeStderr(): void {}
      flush?(): void {}
      destroySync?(): void {}
      destroy?(): Promise<void> {
        return Promise.resolve();
      }

      setUserInputHandler(callback: ((content: string) => void) | undefined): void {
        this.callback = callback;
      }

      emitUserInput(content: string): void {
        this.callback?.(content);
      }
    }

    const adapter = new TestTunnelAdapter();
    const stdin = {
      write: vi.fn(() => {}),
      end: vi.fn(async () => {}),
    };

    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (_args: string[], opts: any) => {
        formatStdout = opts.formatStdout;
        return {
          stdin,
          result: new Promise((resolve) => {
            resolveResult = resolve;
          }),
          kill: vi.fn(() => {}),
        };
      }),
      createLineSplitter: () => (s: string) => s.split('\n').filter(Boolean),
      debug: false,
    }));

    vi.doMock('../../logging/adapter.js', () => ({
      getLoggerAdapter: () => adapter,
    }));

    vi.doMock('../../logging/tunnel_client.js', () => ({
      isTunnelActive: () => true,
      TunnelAdapter: TestTunnelAdapter,
    }));

    vi.doMock('./claude_code/streaming_input.ts', () => ({
      sendInitialPrompt: sendInitialPromptSpy,
      sendFollowUpMessage: sendFollowUpMessageSpy,
      safeEndStdin: vi.fn(async () => {}),
    }));

    // Use real executeWithTerminalInput so tunnel forwarding path is exercised
    vi.doMock('./claude_code/terminal_input_lifecycle.ts', async (importOriginal) =>
      importOriginal<typeof import('./claude_code/terminal_input_lifecycle.js')>()
    );

    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });

    try {
      const { ClaudeCodeExecutor } = await import('./claude_code.js');
      const exec = new ClaudeCodeExecutor(
        { permissionsMcp: { enabled: false } } as any,
        { baseDir: tempDir, terminalInput: false } as any,
        {} as any
      );

      const executePromise = exec.execute('CTX', {
        planId: 'p1',
        planTitle: 'T',
        planFilePath: `${tempDir}/plan.yml`,
        executionMode: 'normal',
      });

      const setupStart = Date.now();
      while (!resolveResult && Date.now() - setupStart < 1000) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      adapter.emitUserInput('forward this');
      formatStdout?.(`${resultLine}\n`);
      adapter.emitUserInput('ignored after result');
      resolveResult?.({
        exitCode: 0,
        stdout: '',
        stderr: '',
        signal: null,
        killedByInactivity: false,
      });
      await executePromise;
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: originalIsTTY, configurable: true });
    }

    expect(sendInitialPromptSpy).toHaveBeenCalledTimes(1);
    expect(sendFollowUpMessageSpy).toHaveBeenCalledTimes(1);
    expect(sendFollowUpMessageSpy).toHaveBeenCalledWith(stdin, 'forward this');

    adapter.emitUserInput('ignored after cleanup');
    expect(sendFollowUpMessageSpy).toHaveBeenCalledTimes(1);
  });

  test('uses result-gated non-interactive path when terminal input option is disabled', async () => {
    const stdinEndSpy = vi.fn(async () => {});
    let resolveStreamingResult:
      | ((value: {
          exitCode: number;
          stdout: string;
          stderr: string;
          signal: NodeJS.Signals | null;
          killedByInactivity: boolean;
        }) => void)
      | undefined;
    let formatStdout: ((output: string) => unknown) | undefined;
    const streamingProcess = {
      pid: 123,
      stdin: {
        write: vi.fn((_value: string) => {}),
        end: stdinEndSpy,
      },
      result: new Promise<{
        exitCode: number;
        stdout: string;
        stderr: string;
        signal: NodeJS.Signals | null;
        killedByInactivity: boolean;
      }>((resolve) => {
        resolveStreamingResult = resolve;
      }),
      kill: vi.fn(() => {}),
    };

    vi.doMock('../../common/git.ts', () => ({
      getGitRoot: vi.fn(async () => tempDir),
      getUsingJj: vi.fn(async () => false),
    }));

    vi.doMock('../../common/process.ts', () => ({
      spawnWithStreamingIO: vi.fn(async (_args: string[], opts: any) => {
        formatStdout = opts.formatStdout;
        return streamingProcess;
      }),
      createLineSplitter: () => (s: string) => s.split('\n'),
      debug: false,
    }));

    vi.doMock('./claude_code/streaming_input.ts', async (importOriginal) =>
      importOriginal<typeof import('./claude_code/streaming_input.js')>()
    );

    vi.doMock('../../logging/tunnel_client.js', () => ({
      isTunnelActive: () => false,
      TunnelAdapter: class {},
    }));

    // Use real executeWithTerminalInput so single-prompt fallback path is exercised
    vi.doMock('./claude_code/terminal_input_lifecycle.ts', async (importOriginal) =>
      importOriginal<typeof import('./claude_code/terminal_input_lifecycle.js')>()
    );

    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });

    try {
      const { ClaudeCodeExecutor } = await import('./claude_code.js');
      const exec = new ClaudeCodeExecutor(
        { permissionsMcp: { enabled: false } } as any,
        {
          baseDir: tempDir,
          terminalInput: false,
          closeTerminalInputOnResult: false,
        } as any,
        {} as any
      );

      const executePromise = exec.execute('CTX', {
        planId: 'p1',
        planTitle: 'T',
        planFilePath: `${tempDir}/plan.yml`,
        executionMode: 'normal',
      });

      const setupStart = Date.now();
      while (
        (!formatStdout || streamingProcess.stdin.write.mock.calls.length === 0) &&
        Date.now() - setupStart < 1000
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      expect(formatStdout).toBeDefined();
      expect(streamingProcess.stdin.write).toHaveBeenCalledTimes(1);
      expect(stdinEndSpy).toHaveBeenCalledTimes(0);

      formatStdout?.(
        `${JSON.stringify({
          type: 'result',
          subtype: 'success',
          duration_ms: 1,
          duration_api_ms: 1,
          is_error: false,
          num_turns: 1,
          result: '',
          session_id: 'session-1',
          total_cost_usd: 0,
        })}\n`
      );

      expect(stdinEndSpy).toHaveBeenCalledTimes(1);

      resolveStreamingResult?.({
        exitCode: 0,
        stdout: '',
        stderr: '',
        signal: null,
        killedByInactivity: false,
      });
      await executePromise;
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: originalIsTTY, configurable: true });
    }

    expect(streamingProcess.stdin.write).toHaveBeenCalledTimes(1);
    expect(stdinEndSpy).toHaveBeenCalledTimes(1);
  });
});

describe('ClaudeCodeExecutor - background activity integration (real formatter + real executeWithTerminalInput)', () => {
  const tempDir = '/tmp/claude-bg-integration-test';

  beforeEach(async () => {
    vi.resetModules();
    vi.doUnmock('./claude_code/format.ts');
    vi.doUnmock('./claude_code/terminal_input_lifecycle.ts');
    vi.doUnmock('./claude_code/streaming_input.ts');
    await (await import('node:fs/promises')).mkdir(tempDir, { recursive: true }).catch(() => {});
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  test('background_tasks_changed keeps stdin open until the tasks array is empty', async () => {
    vi.useFakeTimers();
    try {
      const stdinEndSpy = vi.fn(async () => {});
      let formatStdout: ((output: string) => unknown) | undefined;
      let resolveStreamingResult: ((value: SpawnAndLogOutputResult) => void) | undefined;

      const streamingProcess = {
        pid: 123,
        stdin: {
          write: vi.fn((_value: string) => {}),
          end: stdinEndSpy,
        },
        result: new Promise<SpawnAndLogOutputResult>((resolve) => {
          resolveStreamingResult = resolve;
        }),
        kill: vi.fn(() => {}),
      };

      let terminalInputReadyResolve: (() => void) | undefined;
      const terminalInputReadyPromise = new Promise<void>((resolve) => {
        terminalInputReadyResolve = resolve;
      });

      vi.doMock('../../common/git.ts', () => ({
        getGitRoot: vi.fn(async () => tempDir),
        getUsingJj: vi.fn(async () => false),
      }));

      vi.doMock('../../common/process.ts', () => ({
        spawnWithStreamingIO: vi.fn(async (_args: string[], opts: any) => {
          formatStdout = opts.formatStdout;
          return streamingProcess;
        }),
        createLineSplitter: () => (s: string) => s.split('\n').filter(Boolean),
        debug: false,
      }));

      vi.doMock('./claude_code/streaming_input.ts', async (importOriginal) =>
        importOriginal<typeof import('./claude_code/streaming_input.js')>()
      );

      vi.doMock('./claude_code/terminal_input_lifecycle.ts', async (importOriginal) => {
        const actual =
          await importOriginal<typeof import('./claude_code/terminal_input_lifecycle.js')>();
        return {
          ...actual,
          executeWithTerminalInput: (
            ...args: Parameters<typeof actual.executeWithTerminalInput>
          ) => {
            const result = actual.executeWithTerminalInput(...args);
            terminalInputReadyResolve?.();
            return result;
          },
        };
      });

      // Keep this path tunnel-active so the integration test exercises the same
      // tunnel-aware terminal-input behavior as a live executor run.
      const isTunnelActiveMock = vi.fn(() => true);
      vi.doMock('../../logging/tunnel_client.js', () => ({
        isTunnelActive: isTunnelActiveMock,
        TunnelAdapter: class {},
      }));

      const { ClaudeCodeExecutor } = await import('./claude_code.js');
      const exec = new ClaudeCodeExecutor(
        { permissionsMcp: { enabled: false } } as any,
        { baseDir: tempDir } as any,
        {} as any
      );

      const executePromise = exec.execute('CTX', {
        planId: 'p1',
        planTitle: 'T',
        planFilePath: `${tempDir}/plan.yml`,
        executionMode: 'normal',
      });

      // Wait for executeWithTerminalInput to be called
      await vi.runAllTimersAsync();
      await terminalInputReadyPromise;

      formatStdout?.(
        `{"type":"system","subtype":"background_tasks_changed","tasks":[{"id":"bg-task-1"}],"uuid":"u1","session_id":"s1"}\n`
      );
      expect(stdinEndSpy).toHaveBeenCalledTimes(0);

      // Feed result — task still active, so stdin stays open
      formatStdout?.(
        `{"type":"result","subtype":"success","total_cost_usd":0,"duration_ms":100,"duration_api_ms":90,"is_error":false,"num_turns":1,"result":"done","session_id":"s1"}\n`
      );
      expect(stdinEndSpy).toHaveBeenCalledTimes(0);

      formatStdout?.(
        `{"type":"system","subtype":"background_tasks_changed","tasks":[],"uuid":"u2","session_id":"s1"}\n`
      );
      expect(stdinEndSpy).toHaveBeenCalledTimes(0);

      // Just before grace period expires
      vi.advanceTimersByTime(9_999);
      expect(stdinEndSpy).toHaveBeenCalledTimes(0);

      // Grace period expires
      vi.advanceTimersByTime(1);
      expect(stdinEndSpy).toHaveBeenCalledTimes(1);

      resolveStreamingResult?.({
        exitCode: 0,
        stdout: '',
        stderr: '',
        signal: null,
        killedByInactivity: false,
      });
      await vi.runAllTimersAsync();
      await executePromise;
      expect(isTunnelActiveMock).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
