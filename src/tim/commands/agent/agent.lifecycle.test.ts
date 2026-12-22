import { afterEach, beforeEach, describe, expect, vi, test } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { CleanupRegistry } from '../../../common/cleanup_registry.js';
import { closeDatabaseForTesting, getDatabase } from '../../db/database.js';
import { attachStoppedPlanServer } from '../../../lib/test-utils/plan_copy.js';
import { readPlanFile, writePlanFile } from '../../plans.js';
import { resetShutdownState, setShuttingDown } from '../../shutdown_state.js';

let tempDir = '';
let planFile = '';
let effectiveConfig: Record<string, unknown> = {};

// Per-test control vars
let executeBatchModeImpl: () => Promise<any> = async () => undefined;

// summaryOrder is not used in vi.mock factories but is used in spy implementations below
const summaryOrder: string[] = [];

// Declare with vi.hoisted so they're available inside vi.mock() factory functions
const {
  buildExecutorAndLogSpy,
  logSpy,
  getWorkspaceInfoByPathSpy,
  touchWorkspaceInfoSpy,
  sendNotificationSpy,
  closeLogFileSpy,
  openLogFileSpy,
  loadEffectiveConfigSpy,
  runUpdateDocsSpy,
  runUpdateLessonsSpy,
  executePostApplyCommandSpy,
  trackFileChangesSpy,
  writeOrDisplaySummarySpy,
  purgeArtifactsSpy,
  createClaudePermissionPromptCoordinatorSpy,
  claudePermissionCoordinatorDisposeSpy,
} = vi.hoisted(() => {
  const claudePermissionCoordinatorDisposeSpy = vi.fn(async () => {});
  return {
    buildExecutorAndLogSpy: vi.fn(() => ({
      execute: vi.fn(async () => ({ success: true })),
      filePathPrefix: '',
    })),
    logSpy: vi.fn(() => {}),
    getWorkspaceInfoByPathSpy: vi.fn(() => ({
      workspaceType: 'auto' as const,
    })),
    touchWorkspaceInfoSpy: vi.fn(() => {}),
    sendNotificationSpy: vi.fn(async () => {}),
    closeLogFileSpy: vi.fn(async () => {}),
    openLogFileSpy: vi.fn(() => {}),
    loadEffectiveConfigSpy: vi.fn(async () => ({}) as Record<string, unknown>),
    runUpdateDocsSpy: vi.fn(async () => {}),
    runUpdateLessonsSpy: vi.fn(async () => true),
    executePostApplyCommandSpy: vi.fn(async () => true),
    trackFileChangesSpy: vi.fn(async () => {}),
    writeOrDisplaySummarySpy: vi.fn(async () => {}),
    purgeArtifactsSpy: vi.fn(async () => ({})),
    createClaudePermissionPromptCoordinatorSpy: vi.fn(() => ({
      dispose: claudePermissionCoordinatorDisposeSpy,
    })),
    claudePermissionCoordinatorDisposeSpy,
  };
});

vi.mock('../../../logging.js', () => ({
  boldMarkdownHeaders: (text: string) => text,
  closeLogFile: vi.fn(async () => {
    summaryOrder.push('close-log');
    await closeLogFileSpy();
  }),
  error: vi.fn(() => {}),
  log: logSpy,
  openLogFile: openLogFileSpy,
  sendStructured: vi.fn(() => {}),
  warn: vi.fn(() => {}),
  debugLog: vi.fn(() => {}),
  writeStdout: vi.fn(() => {}),
  writeStderr: vi.fn(() => {}),
  runWithLogger: vi.fn(async (_adapter: any, fn: () => any) => fn()),
}));

vi.mock('../../../common/git.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../common/git.js')>()),
  getGitRoot: vi.fn(async () => tempDir),
}));

vi.mock('../../configLoader.js', () => ({
  loadEffectiveConfig: loadEffectiveConfigSpy,
  loadGlobalConfigForNotifications: vi.fn(async () => ({})),
}));

vi.mock('../../configSchema.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../configSchema.js')>()),
  getDefaultConfig: vi.fn(() => ({})),
}));

vi.mock('../../executors/claude_code/claude_permission_prompt_coordinator.js', () => ({
  createClaudePermissionPromptCoordinator: createClaudePermissionPromptCoordinatorSpy,
}));

vi.mock('../../executors/index.js', () => ({
  buildExecutorAndLog: buildExecutorAndLogSpy,
  DEFAULT_EXECUTOR: 'copy-only',
  defaultModelForExecutor: vi.fn(() => undefined),
}));

vi.mock('../../workspace/workspace_setup.js', () => ({
  setupWorkspace: vi.fn(async () => ({
    baseDir: tempDir,
    planFile,
  })),
}));

vi.mock('../../workspace/workspace_info.js', () => ({
  getWorkspaceInfoByPath: getWorkspaceInfoByPathSpy,
  patchWorkspaceInfo: vi.fn(() => {}),
  touchWorkspaceInfo: touchWorkspaceInfoSpy,
}));

vi.mock('../../workspace/workspace_roundtrip.js', () => ({
  prepareWorkspaceRoundTrip: vi.fn(async () => null),
  runPostExecutionWorkspaceSync: vi.fn(async () => {}),
  runPreExecutionWorkspaceSync: vi.fn(async () => {}),
  materializePlansForExecution: vi.fn(async () => undefined),
}));

vi.mock('../../summary/collector.js', () => {
  class SummaryCollector {
    constructor(_opts: any) {}
    recordExecutionStart() {}
    recordExecutionEnd() {
      summaryOrder.push('record-end');
    }
    addStepResult() {}
    addError() {}
    async trackFileChanges() {
      summaryOrder.push('track-files');
      await trackFileChangesSpy();
    }
    getExecutionSummary() {
      return {};
    }
    setBatchIterations() {}
  }
  return { SummaryCollector };
});

vi.mock('../../summary/display.js', () => ({
  writeOrDisplaySummary: vi.fn(async () => {
    summaryOrder.push('write-summary');
    await writeOrDisplaySummarySpy();
  }),
  formatExecutionSummaryToLines: vi.fn(() => []),
  displayExecutionSummary: vi.fn(() => {}),
}));

vi.mock('../../notifications.js', () => ({
  sendNotification: sendNotificationSpy,
}));

vi.mock('../update-docs.js', () => ({
  runUpdateDocs: runUpdateDocsSpy,
}));

vi.mock('../update-lessons.js', () => ({
  runUpdateLessons: runUpdateLessonsSpy,
}));

vi.mock('../../actions.js', () => ({
  executePostApplyCommand: executePostApplyCommandSpy,
}));

vi.mock('../../artifacts/service.js', () => ({
  purgeArtifacts: purgeArtifactsSpy,
}));

vi.mock('./batch_mode.js', () => ({
  executeBatchMode: vi.fn(async (...args: any[]) => executeBatchModeImpl()),
}));

vi.mock('../../plans.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../plans.js')>();
  return {
    ...actual,
    resolvePlanByNumericId: vi.fn(async (planId: number, repoRoot: string) => {
      const plan = await actual.readPlanFile(planFile);
      return { plan, planPath: planFile };
    }),
  };
});

vi.mock('../../../logging/tunnel_client.js', () => ({
  isTunnelActive: vi.fn(() => false),
}));

vi.mock('../../prompt_builder.js', () => ({
  buildExecutionPromptWithoutSteps: vi.fn(async () => 'test prompt'),
}));

vi.mock('../../plan_materialize.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../plan_materialize.js')>();
  return {
    ...actual,
    materializePlan: vi.fn(async () => {}),
    syncMaterializedPlan: vi.fn(async () => {}),
    getMaterializedPlanPath: vi.fn(() => '/tmp/plan.md'),
    getShadowPlanPath: vi.fn(() => '/tmp/.plan.md.shadow'),
    materializeRelatedPlans: vi.fn(async () => {}),
    materializeAndPruneRelatedPlans: vi.fn(async () => {}),
    withPlanAutoSync: vi.fn(async (_id: any, _root: any, fn: () => any) => fn()),
    resolveProjectContext: vi.fn(async () => ({
      projectId: 1,
      planRowsByPlanId: new Map(),
      planRowsByUuid: new Map(),
      maxNumericId: 0,
    })),
    ensureMaterializeDir: vi.fn(async () => '/tmp'),
    parsePlanId: vi.fn((id: string) => parseInt(id)),
    diffPlanFields: vi.fn(() => ({})),
    mergePlanWithShadow: vi.fn((base: any) => base),
    cleanupMaterializedPlans: vi.fn(async () => {}),
    MATERIALIZED_DIR: '.tim/plans',
  };
});

vi.mock('../review.js', () => ({
  handleReviewCommand: vi.fn(async () => {}),
}));

vi.mock('../plan_discovery.js', () => ({
  findNextPlanFromDb: vi.fn(async () => null),
  findLatestPlanFromDb: vi.fn(async () => null),
  findNextReadyDependencyFromDb: vi.fn(async () => ({ plan: null, message: '' })),
  toHeadlessPlanSummary: vi.fn((plan: any) => plan),
}));

vi.mock('../../headless.js', () => ({
  runWithHeadlessAdapterIfEnabled: vi.fn(async (options: any) => options.callback()),
  isTunnelActive: vi.fn(() => false),
  toHeadlessPlanSummary: vi.fn((plan: any) => plan),
  createHeadlessAdapterForCommand: vi.fn(async () => null),
  updateHeadlessSessionInfo: vi.fn(() => {}),
  buildHeadlessSessionInfo: vi.fn(async () => null),
  resetHeadlessWarningStateForTests: vi.fn(() => {}),
  resolveHeadlessUrl: vi.fn(() => 'ws://localhost:8123/tim-agent'),
  DEFAULT_HEADLESS_URL: 'ws://localhost:8123/tim-agent',
}));

vi.mock('chalk', () => ({
  default: {
    green: (text: string) => text,
    yellow: (text: string) => text,
    gray: (text: string) => text,
    bold: (text: string) => text,
    red: (text: string) => text,
    cyan: (text: string) => text,
  },
}));

describe('timAgent lifecycle integration', () => {
  let originalEnv: Partial<Record<string, string>>;

  beforeEach(async () => {
    CleanupRegistry['instance'] = undefined;
    resetShutdownState();

    buildExecutorAndLogSpy.mockClear();
    getWorkspaceInfoByPathSpy.mockClear();
    touchWorkspaceInfoSpy.mockClear();
    sendNotificationSpy.mockClear();
    closeLogFileSpy.mockClear();
    openLogFileSpy.mockClear();
    loadEffectiveConfigSpy.mockClear();
    loadEffectiveConfigSpy.mockImplementation(async () => effectiveConfig);
    runUpdateDocsSpy.mockClear();
    runUpdateLessonsSpy.mockClear();
    executePostApplyCommandSpy.mockClear();
    summaryOrder.length = 0;
    trackFileChangesSpy.mockClear();
    writeOrDisplaySummarySpy.mockClear();
    purgeArtifactsSpy.mockClear();
    createClaudePermissionPromptCoordinatorSpy.mockClear();
    claudePermissionCoordinatorDisposeSpy.mockClear();

    // Reset per-test behavior
    executeBatchModeImpl = async () => undefined;

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-agent-lifecycle-'));
    const tasksDir = path.join(tempDir, 'tasks');
    await fs.mkdir(tasksDir, { recursive: true });
    await Bun.$`git init`.cwd(tempDir).quiet();
    await Bun.$`git remote add origin https://example.com/acme/agent-lifecycle.git`
      .cwd(tempDir)
      .quiet();
    originalEnv = {
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      APPDATA: process.env.APPDATA,
    };
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'config');
    delete process.env.APPDATA;
    closeDatabaseForTesting();
    planFile = path.join(tasksDir, '1-plan.yml');

    effectiveConfig = {
      models: {},
      postApplyCommands: [],
      lifecycle: {
        commands: [
          {
            title: 'Lifecycle setup',
            command: `printf started > ${JSON.stringify(path.join(tempDir, 'lifecycle-startup.txt'))}`,
            shutdown: `printf stopped > ${JSON.stringify(path.join(tempDir, 'lifecycle-shutdown.txt'))}`,
          },
        ],
      },
    };

    await writePlanFile(
      planFile,
      {
        id: 1,
        title: 'Lifecycle Plan',
        goal: 'Test lifecycle integration',
        details: 'Exercise shutdown-aware cleanup',
        status: 'pending',
        tasks: [],
        updatedAt: new Date().toISOString(),
      },
      { cwdForIdentity: tempDir }
    );

    // workspace_setup mock uses module-level tempDir/planFile refs
  });

  afterEach(async () => {
    vi.clearAllMocks();
    resetShutdownState();
    CleanupRegistry['instance'] = undefined;
    closeDatabaseForTesting();
    if (originalEnv.XDG_CONFIG_HOME === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalEnv.XDG_CONFIG_HOME;
    }
    if (originalEnv.APPDATA === undefined) {
      delete process.env.APPDATA;
    } else {
      process.env.APPDATA = originalEnv.APPDATA;
    }
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('runs lifecycle startup and shutdown and exits with the captured signal code', async () => {
    // Simulate signal arriving DURING the execution loop (after startup)
    executeBatchModeImpl = async () => {
      setShuttingDown(130);
      return undefined;
    };

    const originalExit = process.exit;
    process.exit = ((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as typeof process.exit;

    try {
      const { timAgent } = await import('./agent.js');

      await expect(timAgent(1, { log: false, summary: false }, {})).rejects.toThrow(
        'process.exit(130)'
      );
    } finally {
      process.exit = originalExit;
    }

    expect(touchWorkspaceInfoSpy).toHaveBeenCalledWith(tempDir);
    expect(sendNotificationSpy).toHaveBeenCalledTimes(1);
    expect(sendNotificationSpy.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ status: 'interrupted' })
    );
    // Lifecycle startup should have run (signal arrives after startup)
    expect(await fs.readFile(path.join(tempDir, 'lifecycle-startup.txt'), 'utf-8')).toBe('started');
    // Lifecycle shutdown should have run in the finally block
    expect(await fs.readFile(path.join(tempDir, 'lifecycle-shutdown.txt'), 'utf-8')).toBe(
      'stopped'
    );
    expect(summaryOrder).toEqual(['close-log']);
    expect(CleanupRegistry.getInstance().size).toBe(0);
  });

  test('owns one Claude permission coordinator for the enabled root session and disposes it at teardown', async () => {
    effectiveConfig = {
      ...effectiveConfig,
      defaultOrchestrator: 'claude-code',
      experimental: { agentMessaging: true },
    };

    const { timAgent } = await import('./agent.js');
    await timAgent(1, { log: false, summary: false }, {});

    expect(createClaudePermissionPromptCoordinatorSpy).toHaveBeenCalledTimes(1);
    expect(claudePermissionCoordinatorDisposeSpy).toHaveBeenCalledTimes(1);
    const coordinator = createClaudePermissionPromptCoordinatorSpy.mock.results[0]?.value;
    expect(buildExecutorAndLogSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        agentMessagingEnabled: true,
        claudePermissionPromptCoordinator: coordinator,
        claudeAgentToolContext: expect.objectContaining({
          caller: expect.objectContaining({ name: 'orchestrator', role: 'orchestrator' }),
          allowedTools: new Set([
            'StartTimAgent',
            'ListTimAgents',
            'SendTimAgentMessage',
            'StopTimAgent',
          ]),
        }),
        codexDynamicToolProvider: expect.objectContaining({
          definitions: expect.arrayContaining([
            expect.objectContaining({ name: 'StartTimAgent' }),
            expect.objectContaining({ name: 'ListTimAgents' }),
            expect.objectContaining({ name: 'SendTimAgentMessage' }),
            expect.objectContaining({ name: 'StopTimAgent' }),
          ]),
        }),
        hasActiveCollaborativeSubagents: expect.any(Function),
      }),
      expect.anything()
    );
    expect(logSpy).toHaveBeenCalledWith('Experimental agent messaging is enabled');
  });

  test('does not create a Claude permission coordinator for a disabled root session', async () => {
    const { timAgent } = await import('./agent.js');
    await timAgent(1, { log: false, summary: false }, {});

    expect(createClaudePermissionPromptCoordinatorSpy).not.toHaveBeenCalled();
    expect(claudePermissionCoordinatorDisposeSpy).not.toHaveBeenCalled();
    expect(buildExecutorAndLogSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        agentMessagingEnabled: false,
        claudePermissionPromptCoordinator: undefined,
      }),
      expect.anything()
    );
  });

  test('disposes the enabled coordinator when executor construction fails', async () => {
    effectiveConfig = {
      ...effectiveConfig,
      defaultOrchestrator: 'claude-code',
      experimental: { agentMessaging: true },
    };
    const startupError = new Error('executor construction failed');
    buildExecutorAndLogSpy.mockImplementationOnce(() => {
      throw startupError;
    });

    const { timAgent } = await import('./agent.js');

    await expect(timAgent(1, { log: false, summary: false }, {})).rejects.toBe(startupError);
    expect(createClaudePermissionPromptCoordinatorSpy).toHaveBeenCalledTimes(1);
    expect(claudePermissionCoordinatorDisposeSpy).toHaveBeenCalledTimes(1);
  });

  test('preserves an execution failure when coordinator disposal also fails', async () => {
    effectiveConfig = {
      ...effectiveConfig,
      defaultOrchestrator: 'claude-code',
      experimental: { agentMessaging: true },
    };
    const executionError = new Error('executor execution failed');
    const disposalError = new Error('coordinator disposal failed');
    const executionEvents: string[] = [];
    executeBatchModeImpl = async () => {
      executionEvents.push('executor-started');
      throw executionError;
    };
    claudePermissionCoordinatorDisposeSpy.mockRejectedValueOnce(disposalError);

    const { timAgent } = await import('./agent.js');

    await expect(timAgent(1, { log: false, summary: false }, {})).rejects.toBe(executionError);
    expect(executionEvents).toEqual(['executor-started']);
    expect(claudePermissionCoordinatorDisposeSpy).toHaveBeenCalledTimes(1);
    expect(sendNotificationSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ errorMessage: executionError.message })
    );
  });

  test('reports a coordinator cleanup failure after successful execution', async () => {
    effectiveConfig = {
      ...effectiveConfig,
      defaultOrchestrator: 'claude-code',
      experimental: { agentMessaging: true },
    };
    const disposalError = new Error('coordinator disposal failed');
    const executionEvents: string[] = [];
    executeBatchModeImpl = async () => {
      executionEvents.push('executor-complete');
      return undefined;
    };
    claudePermissionCoordinatorDisposeSpy.mockImplementationOnce(async () => {
      executionEvents.push('coordinator-dispose');
      throw disposalError;
    });

    const { timAgent } = await import('./agent.js');

    await expect(timAgent(1, { log: false, summary: false, finalReview: false }, {})).rejects.toBe(
      disposalError
    );
    expect(executionEvents).toEqual(['executor-complete', 'coordinator-dispose']);
    expect(claudePermissionCoordinatorDisposeSpy).toHaveBeenCalledTimes(1);
  });

  test('passes selected workspace and plan environment context to lifecycle commands', async () => {
    const markerFile = path.join(tempDir, 'lifecycle-env-marker.txt');
    getWorkspaceInfoByPathSpy.mockReturnValue({
      taskId: 'workspace-374',
      name: 'Workspace 374',
      workspacePath: tempDir,
      workspaceType: 'auto',
    });
    effectiveConfig = {
      ...effectiveConfig,
      environment: {
        TIM_AGENT_LIFECYCLE_MARKER: '{{workspaceId}}|{{workspacePath}}|{{planId}}|{{planFilePath}}',
      },
      lifecycle: {
        commands: [
          {
            title: 'Capture lifecycle env',
            command: `printf '%s' "$TIM_AGENT_LIFECYCLE_MARKER" > ${JSON.stringify(markerFile)}`,
          },
        ],
      },
    };
    const { timAgent } = await import('./agent.js');
    await timAgent(1, { log: false, summary: false }, {});

    expect(await fs.readFile(markerFile, 'utf-8')).toBe(`workspace-374|${tempDir}|1|${planFile}`);
  });

  test('runs lifecycle shutdown before summary tracking and log closure', async () => {
    const shutdownFile = path.join(tempDir, 'lifecycle-shutdown.txt');
    trackFileChangesSpy.mockImplementation(async () => {
      expect(await fs.readFile(shutdownFile, 'utf-8')).toBe('stopped');
    });

    const { timAgent } = await import('./agent.js');
    await timAgent(1, { log: true, summary: true }, {});

    expect(await fs.readFile(shutdownFile, 'utf-8')).toBe('stopped');
    expect(summaryOrder).toEqual(['record-end', 'track-files', 'write-summary', 'close-log']);
  });

  test('schedules no artifact purge on a remote host', async () => {
    attachStoppedPlanServer(getDatabase());
    const { scheduleOpportunisticArtifactPurge } = await import('./agent.js');

    scheduleOpportunisticArtifactPurge({});

    expect(purgeArtifactsSpy).not.toHaveBeenCalled();
  });

  test('schedules artifact purge during shutdown without blocking summary cleanup', async () => {
    let releasePurge: (() => void) | undefined;
    purgeArtifactsSpy.mockImplementation(
      () =>
        new Promise((resolve) => {
          releasePurge = () => resolve({});
        })
    );
    trackFileChangesSpy.mockImplementation(async () => {
      expect(purgeArtifactsSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          config: effectiveConfig,
          olderThanDays: effectiveConfig.artifactRetentionDays,
        })
      );
      summaryOrder.push('purge-was-nonblocking');
    });
    effectiveConfig = {
      ...effectiveConfig,
      artifactRetentionDays: 12,
    };

    const { timAgent } = await import('./agent.js');
    await timAgent(1, { log: true, summary: true }, {});

    expect(summaryOrder).toContain('purge-was-nonblocking');
    releasePurge?.();
  });

  test('runs lifecycle shutdown for the batch mode execution path', async () => {
    executeBatchModeImpl = async () => undefined;

    const { timAgent } = await import('./agent.js');
    await timAgent(1, { log: false, summary: false }, {});

    expect(await fs.readFile(path.join(tempDir, 'lifecycle-startup.txt'), 'utf-8')).toBe('started');
    expect(await fs.readFile(path.join(tempDir, 'lifecycle-shutdown.txt'), 'utf-8')).toBe(
      'stopped'
    );
    expect(summaryOrder).toEqual(['close-log']);
  });

  test('runs lifecycle shutdown before summary tracking and log closure in batch mode', async () => {
    const shutdownFile = path.join(tempDir, 'lifecycle-shutdown.txt');
    trackFileChangesSpy.mockImplementation(async () => {
      expect(await fs.readFile(shutdownFile, 'utf-8')).toBe('stopped');
    });

    executeBatchModeImpl = async () => undefined;

    const { timAgent } = await import('./agent.js');
    await timAgent(1, { log: true, summary: true }, {});

    expect(await fs.readFile(shutdownFile, 'utf-8')).toBe('stopped');
    expect(summaryOrder).toEqual(['record-end', 'track-files', 'write-summary', 'close-log']);
  });

  test('skips lifecycle startup when shutdown is already requested', async () => {
    // Set shutdown flag BEFORE timAgent starts
    setShuttingDown(130);

    const originalExit = process.exit;
    process.exit = ((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as typeof process.exit;

    try {
      const { timAgent } = await import('./agent.js');

      await expect(timAgent(1, { log: false, summary: false }, {})).rejects.toThrow(
        'process.exit(130)'
      );
    } finally {
      process.exit = originalExit;
    }

    // Lifecycle startup should NOT have run
    const startupFileExists = await fs
      .stat(path.join(tempDir, 'lifecycle-startup.txt'))
      .then(() => true)
      .catch(() => false);
    expect(startupFileExists).toBe(false);
  });
});
