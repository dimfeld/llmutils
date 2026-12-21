import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { closeDatabaseForTesting } from '../../db/database.js';
import { writePlanFile, readPlanFile } from '../../plans.js';
import { addArtifactByPlanUuid } from '../../artifacts/service.js';
import { buildReferenceArtifactMessage } from '../../artifacts/reference.js';
import { REFERENCE_ARTIFACTS_DIR } from '../../reference_artifacts.js';

let workingCopyStatusCalls = 0;
let tempDir = '';
let tasksDir = '';
let configPath = '';
let originalEnv: Partial<Record<string, string>> = {};

const { mockLog, mockWarn } = vi.hoisted(() => ({
  mockLog: vi.fn(() => {}),
  mockWarn: vi.fn(() => {}),
}));

// Per-test controlled executor
let executorExecuteImpl: () => Promise<any> = async () => ({ content: 'default output' });

vi.mock('../../../logging.js', () => ({
  log: mockLog,
  warn: mockWarn,
  error: mockLog,
  boldMarkdownHeaders: (s: string) => s,
  openLogFile: vi.fn(() => {}),
  closeLogFile: vi.fn(async () => {}),
  debugLog: vi.fn(() => {}),
  sendStructured: vi.fn(() => {}),
}));

vi.mock('../../../common/git.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../common/git.js')>()),
  getGitRoot: vi.fn(async () => tempDir),
  getCurrentCommitHash: vi.fn(async () => 'baseline-commit'),
  getChangedFilesBetween: vi.fn(async () => ['tasks/123-test-plan.yml', 'src/example.ts']),
  getChangedFilesOnBranch: vi.fn(async () => ['tasks/123-test-plan.yml']),
  // Each call reports a different diff, so an iteration never looks like a fast no-op.
  getWorkingCopyStatus: vi.fn(async () => ({
    hasChanges: true,
    checkFailed: false,
    diffHash: `hash-${++workingCopyStatusCalls}`,
  })),
}));

vi.mock('../../../common/process.js', () => ({
  commitAll: vi.fn(async () => 0),
  logSpawn: vi.fn(() => ({
    exited: Promise.resolve(0),
  })),
  spawnAndLogOutput: vi.fn(async () => ({
    exitCode: 0,
    stdout: '',
    stderr: '',
    signal: null,
    killedByInactivity: false,
  })),
}));

vi.mock('../../workspace/workspace_lock.js', () => {
  class WorkspaceAlreadyLocked extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'WorkspaceAlreadyLocked';
    }
  }
  return {
    WorkspaceAlreadyLocked,
    WorkspaceLock: {
      acquireLock: vi.fn(async () => ({ type: 'pid' })),
      setupCleanupHandlers: vi.fn(() => {}),
      releaseLock: vi.fn(async () => {}),
      getLockInfo: vi.fn(async () => null),
      isLockStale: vi.fn(async () => false),
    },
  };
});

vi.mock('../../executors/index.js', () => ({
  buildExecutorAndLog: vi.fn((_name: string, _opts: any, _config: any) => ({
    filePathPrefix: '@/',
    execute: vi.fn(async (...args: any[]) => executorExecuteImpl()),
    prepareStepOptions: vi.fn(() => ({})),
  })),
  DEFAULT_EXECUTOR: 'codex-cli',
  defaultModelForExecutor: vi.fn(() => 'mock-model'),
}));

vi.mock('../../plan_materialize.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../plan_materialize.js')>();
  return {
    ...actual,
    materializePlan: vi.fn(async (planId: number, repoRoot: string) =>
      actual.materializePlan(planId, repoRoot)
    ),
    syncMaterializedPlan: vi.fn(async () => {}),
    materializeRelatedPlans: vi.fn(async () => []),
    materializeAndPruneRelatedPlans: vi.fn(async () => []),
    withPlanAutoSync: vi.fn(async (_id: any, _root: any, fn: () => any) => fn()),
    resolveProjectContext: vi.fn(async (repoRoot: string) =>
      actual.resolveProjectContext(repoRoot)
    ),
    diffPlanFields: vi.fn(() => ({})),
    mergePlanWithShadow: vi.fn((base: any) => base),
    cleanupMaterializedPlans: vi.fn(async () => {}),
  };
});

describe('tim agent integration (execution summaries)', () => {
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-agent-integration-'));
    tasksDir = path.join(tempDir, 'tasks');
    await fs.mkdir(tasksDir, { recursive: true });
    await Bun.$`git init`.cwd(tempDir).quiet();
    await Bun.$`git remote add origin https://example.com/acme/agent-integration.git`
      .cwd(tempDir)
      .quiet();
    originalEnv = {
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      APPDATA: process.env.APPDATA,
    };
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'config');
    delete process.env.APPDATA;
    closeDatabaseForTesting();

    configPath = path.join(tempDir, '.rmfilter', 'tim.yml');
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(configPath, 'paths:\n  tasks: tasks\n');

    mockLog.mockClear();
    mockWarn.mockClear();

    // Reset per-test implementations
    executorExecuteImpl = async () => ({ content: 'default output' });
  });

  afterEach(async () => {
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
    vi.clearAllMocks();
  });

  async function writePlan(fileName: string, plan: any) {
    const fp = path.join(tasksDir, fileName);
    await writePlanFile(fp, plan, { cwdForIdentity: tempDir });
    return fp;
  }

  test('aggregates iterations and writes a summary', async () => {
    const plan = {
      id: 999,
      title: 'Batch Mode Plan',
      goal: 'Batch mode summary',
      details: 'Capture batch iterations',
      status: 'pending',
      tasks: [],
    };
    const planPath = await writePlan('999-batch-plan.yml', plan);

    // Executor completes the plan after the first call so the iteration loop terminates.
    // Must write to the materialized plan path since batch_mode reads from there.
    executorExecuteImpl = async () => {
      const { writePlanFile } = await import('../../plans.js');
      const materializedPlanPath = path.join(tempDir, '.tim', 'plans', '999.plan.md');
      await writePlanFile(materializedPlanPath, {
        id: 999,
        title: 'Batch Mode Plan',
        goal: 'Batch mode summary',
        details: 'Capture batch iterations',
        status: 'needs_review',
        tasks: [],
        updatedAt: new Date().toISOString(),
      });
      return { content: 'Batch output here' };
    };

    const { timAgent } = await import('./agent.js');
    const summaryFile = path.join(tempDir, 'out', 'batch-summary.txt');

    await timAgent(
      999,
      {
        nonInteractive: true,
        log: false,
        orchestrator: 'claude_code',
        summaryFile,
      },
      { config: configPath }
    );

    const content = await fs.readFile(summaryFile, 'utf8');
    expect(content).toContain('Execution Summary: Batch Mode Plan');
    expect(content).toContain('Iterations');
    expect(content).not.toMatch(/│ Mode /);
    expect(content).toContain('Step Results');
    expect(content).toContain('Iteration 1');
  });

  test('reviewThreadContext is prepended to the executor prompt', async () => {
    const plan = {
      id: 789,
      title: 'Test Plan (Review Thread Context)',
      goal: 'Verify review thread context injection',
      details: 'Context should be prepended',
      status: 'pending',
      tasks: [],
    };
    const planPath = await writePlan('789-test-plan.yml', plan);

    executorExecuteImpl = async () => ({ content: 'done' });

    const { timAgent } = await import('./agent.js');
    const { buildExecutorAndLog } = await import('../../executors/index.js');
    const mockedBuild = vi.mocked(buildExecutorAndLog);
    mockedBuild.mockClear();

    const reviewContext = '## Review Thread Context\nFix the bug in auth.ts:42';

    await timAgent(
      789,
      {
        nonInteractive: true,
        log: false,
        orchestrator: 'claude_code',
        steps: '1',
        reviewThreadContext: reviewContext,
      },
      { config: configPath }
    );

    // buildExecutorAndLog was called, get the executor mock it returned
    expect(mockedBuild).toHaveBeenCalled();
    const executor = mockedBuild.mock.results[0].value;
    const executeMock = vi.mocked(executor.execute);

    // The first argument to execute() should start with the review thread context
    expect(executeMock).toHaveBeenCalled();
    const passedContext = executeMock.mock.calls[0][0];
    expect(passedContext).toContain(reviewContext);
    // The review context should come before the plan's goal in the prompt
    expect(passedContext).toContain('Verify review thread context injection');
    expect(passedContext.indexOf(reviewContext)).toBeLessThan(
      passedContext.indexOf('Verify review thread context injection')
    );
  });

  test('materializes reference artifacts and includes them in the execution prompt', async () => {
    const plan = {
      id: 555,
      title: 'Test Plan (Reference Artifacts)',
      goal: 'Verify reference artifacts are materialized and referenced in the prompt',
      details: 'Execution should reuse the same materializer used at generate time',
      status: 'pending',
      tasks: [],
    };
    const planPath = await writePlan('555-test-plan.yml', plan);
    const writtenPlan = await readPlanFile(planPath);
    if (!writtenPlan.uuid) {
      throw new Error('Test plan was written without a uuid');
    }

    const artifactSourcePath = path.join(tempDir, 'reference-source.md');
    await fs.writeFile(artifactSourcePath, 'reference artifact content');
    await addArtifactByPlanUuid({
      planUuid: writtenPlan.uuid,
      sourcePath: artifactSourcePath,
      originalFilename: 'reference-source.md',
      message: buildReferenceArtifactMessage('spec doc'),
    });

    executorExecuteImpl = async () => ({ content: 'done' });

    const { timAgent } = await import('./agent.js');
    const { buildExecutorAndLog } = await import('../../executors/index.js');
    const mockedBuild = vi.mocked(buildExecutorAndLog);
    mockedBuild.mockClear();

    await timAgent(
      555,
      {
        nonInteractive: true,
        log: false,
        orchestrator: 'claude_code',
        steps: '1',
      },
      { config: configPath }
    );

    expect(mockedBuild).toHaveBeenCalled();
    const executor = mockedBuild.mock.results[0].value;
    const executeMock = vi.mocked(executor.execute);
    expect(executeMock).toHaveBeenCalled();

    const passedPrompt = executeMock.mock.calls[0][0];
    const expectedRelativePath = path.join(REFERENCE_ARTIFACTS_DIR, '555', 'reference-source.md');
    expect(passedPrompt).toContain('## Reference Artifacts');
    expect(passedPrompt).toContain(expectedRelativePath);

    // The file must land at the same deterministic path used by generate-time materialization.
    const materializedContent = await fs.readFile(path.join(tempDir, expectedRelativePath), 'utf8');
    expect(materializedContent).toBe('reference artifact content');
  });
});
