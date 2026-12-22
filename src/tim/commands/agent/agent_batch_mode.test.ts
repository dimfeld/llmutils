import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import yaml from 'yaml';
import { timAgent } from './agent.js';
import { runWithLogger } from '../../../logging/adapter.js';
import { createRecordingAdapter } from '../../../logging/test_helpers.js';
import type { StructuredMessage } from '../../../logging/structured_messages.js';
import type { TimConfig } from '../../configSchema.js';
import type { PlanSchema, PlanSchemaInput } from '../../planSchema.js';
import type { ProofWithFixesResult, RunProofWithFixesOptions } from '../../proof/fix_loop.js';
import { resetShutdownState, setShuttingDown } from '../../shutdown_state.js';
import { checkAndMarkParentDone } from './parent_plans.js';
import { commitAll } from '../../../common/process.js';
import { getCompletionStatus } from '../../plans/plan_state_utils.js';

// Mock functions — declared with vi.hoisted() so they are available inside vi.mock() factories
const {
  logSpy,
  errorSpy,
  warnSpy,
  sendStructuredSpy,
  openLogFileSpy,
  closeLogFileSpy,
  executorExecuteSpy,
  buildExecutorAndLogSpy,
  resolvePlanFileSpy,
  loadEffectiveConfigSpy,
  getGitRootSpy,
  getWorkingCopyStatusSpy,
  buildExecutionPromptWithoutStepsSpy,
  executePostApplyCommandSpy,
  runSimplifySpy,
  runUpdateDocsSpy,
  runUpdateLessonsSpy,
  handleReviewCommandSpy,
  decideAutomaticProofSpy,
  runProofWithFixesSpy,
  promptConfirmSpy,
  autoCreatePrForPlanSpy,
  detectExistingPrUrlSpy,
  autoUploadArtifactsToPrSpy,
  runPrStackingSpy,
  requestDraftPreparationSpy,
  updateProofResultInPrSpy,
} = vi.hoisted(() => {
  const executorExecuteSpy = vi.fn(async () => {});
  return {
    logSpy: vi.fn(() => {}),
    errorSpy: vi.fn(() => {}),
    warnSpy: vi.fn(() => {}),
    sendStructuredSpy: vi.fn(() => {}),
    openLogFileSpy: vi.fn(() => {}),
    closeLogFileSpy: vi.fn(async () => {}),
    executorExecuteSpy,
    buildExecutorAndLogSpy: vi.fn(() => ({
      execute: executorExecuteSpy,
      filePathPrefix: '',
    })),
    resolvePlanFileSpy: vi.fn(),
    loadEffectiveConfigSpy: vi.fn(async () => ({
      models: { execution: 'test-model' },
      postApplyCommands: [],
    })),
    getGitRootSpy: vi.fn(async () => '/test/project'),
    getWorkingCopyStatusSpy: vi.fn(async () => ({
      hasChanges: false,
      checkFailed: false,
    })),
    buildExecutionPromptWithoutStepsSpy: vi.fn(async () => 'Test batch prompt'),
    executePostApplyCommandSpy: vi.fn(async () => true),
    runSimplifySpy: vi.fn(async () => {}),
    runUpdateDocsSpy: vi.fn(async () => {}),
    runUpdateLessonsSpy: vi.fn(async () => true),
    handleReviewCommandSpy: vi.fn(async () => ({ tasksAppended: 0 })),
    decideAutomaticProofSpy: vi.fn(
      async (_options: { planUuid: string; gitRoot: string }) =>
        ({ skip: false, reason: 'the plan has no proof result' }) as {
          skip: boolean;
          reason: string;
        }
    ),
    runProofWithFixesSpy:
      vi.fn<(options: RunProofWithFixesOptions) => Promise<ProofWithFixesResult>>(),
    promptConfirmSpy: vi.fn(async () => false),
    autoCreatePrForPlanSpy: vi.fn(async () => null),
    detectExistingPrUrlSpy: vi.fn(async () => null),
    autoUploadArtifactsToPrSpy: vi.fn(async () => null),
    runPrStackingSpy: vi.fn(async () => ({
      ran: true,
      changedLines: 500,
      prUrls: ['https://github.com/acme/repo/pull/20'],
    })),
    requestDraftPreparationSpy: vi.fn(async () => {}),
    updateProofResultInPrSpy: vi.fn(async () => {}),
  };
});

// setPlanStatusSpy needs fs and yaml, so it can't be in vi.hoisted() — but it's only used
// inside the plans.js mock factory which can capture it via a non-hoisted reference.
// Since vi.mock() factories are called lazily (when the module is first imported), the
// factory closure over setPlanStatusSpy will capture it after it's assigned.
const setPlanStatusSpy = vi.fn(async (filePath: string, status: string) => {
  const content = await fs.readFile(filePath, 'utf-8');
  const planData = yaml.parse(content.replace(/^#.*\n/, ''));
  planData.status = status;
  planData.updatedAt = new Date().toISOString();
  const schemaComment =
    '# yaml-language-server: $schema=https://raw.githubusercontent.com/dimfeld/llmutils/main/schema/tim-plan-schema.json\n';
  await fs.writeFile(filePath, schemaComment + yaml.stringify(planData));
});

let tempDir = '';
let planFile = '';

vi.mock('@inquirer/prompts', () => ({
  select: vi.fn(async () => 'generate'),
}));

vi.mock('../../../common/input.js', () => ({
  promptConfirm: promptConfirmSpy,
}));

vi.mock('../../../logging.js', () => ({
  log: logSpy,
  error: errorSpy,
  warn: warnSpy,
  sendStructured: sendStructuredSpy,
  openLogFile: openLogFileSpy,
  closeLogFile: closeLogFileSpy,
  boldMarkdownHeaders: vi.fn((text: string) => text),
  debugLog: vi.fn(() => {}),
}));

vi.mock('../../../common/git.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../common/git.js')>()),
  getGitRoot: getGitRootSpy,
  getWorkingCopyStatus: getWorkingCopyStatusSpy,
}));

vi.mock('../../../common/process.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../common/process.js')>()),
  commitAll: vi.fn(async () => 0),
}));

vi.mock('../../configLoader.js', () => ({
  loadEffectiveConfig: loadEffectiveConfigSpy,
  loadGlobalConfigForNotifications: vi.fn(async () => ({})),
}));

vi.mock('../../executors/index.js', () => ({
  buildExecutorAndLog: buildExecutorAndLogSpy,
  DEFAULT_EXECUTOR: 'copy-only',
  defaultModelForExecutor: vi.fn(() => 'test-model'),
}));

vi.mock('../../prompt_builder.js', () => ({
  buildExecutionPromptWithoutSteps: buildExecutionPromptWithoutStepsSpy,
}));

vi.mock('../../actions.js', () => ({
  executePostApplyCommand: executePostApplyCommandSpy,
}));

vi.mock('../simplify.js', () => ({
  runSimplify: runSimplifySpy,
}));

vi.mock('../update-docs.js', () => ({
  runUpdateDocs: runUpdateDocsSpy,
}));

vi.mock('../update-lessons.js', () => ({
  runUpdateLessons: runUpdateLessonsSpy,
}));

vi.mock('../review.js', () => ({
  handleReviewCommand: handleReviewCommandSpy,
}));

vi.mock('./parent_plans.js', () => ({
  checkAndMarkParentDone: vi.fn(async () => {}),
  markParentInProgress: vi.fn(async () => {}),
}));

vi.mock('../../proof/runner.js', () => ({
  decideAutomaticProof: decideAutomaticProofSpy,
  isProofConfigured: (config: TimConfig): boolean => Boolean(config.proofGeneration?.instructions),
}));

vi.mock('../../proof/fix_loop.js', () => ({
  runProofWithFixes: runProofWithFixesSpy,
}));

vi.mock('../create_pr.js', () => ({
  autoCreatePrForPlan: autoCreatePrForPlanSpy,
  detectExistingPrUrl: detectExistingPrUrlSpy,
}));

vi.mock('../upload_artifacts.js', () => ({
  autoUploadArtifactsToPr: autoUploadArtifactsToPrSpy,
}));

vi.mock('../../pr_stacking/runner.js', () => ({
  runPrStacking: runPrStackingSpy,
}));

vi.mock('../../proof/pr_body_update.js', () => ({
  updateProofResultInPr: updateProofResultInPrSpy,
}));

vi.mock('../../draft_preparation/request.js', () => ({
  requestDraftPreparation: requestDraftPreparationSpy,
}));

vi.mock('../../plans.js', () => {
  class PlanNotFoundError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'PlanNotFoundError';
    }
  }
  class NoFrontmatterError extends Error {
    constructor(filePath: string) {
      super(`File lacks frontmatter: ${filePath}`);
      this.name = 'NoFrontmatterError';
    }
  }
  return {
    PlanNotFoundError,
    NoFrontmatterError,
    resolvePlanFile: resolvePlanFileSpy,
    readPlanFile: vi.fn(async (filePath: string) => {
      const { readFile } = await import('node:fs/promises');
      const content = await readFile(filePath, 'utf-8');
      const yaml = await import('yaml');
      return yaml.default.parse(content.replace(/^#.*\n/, ''));
    }),
    writePlanFile: vi.fn(async (filePath: string, planData: any) => {
      const { writeFile } = await import('node:fs/promises');
      const yaml = await import('yaml');
      const schemaComment =
        '# yaml-language-server: $schema=https://raw.githubusercontent.com/dimfeld/llmutils/main/schema/tim-plan-schema.json\n';
      await writeFile(filePath, schemaComment + yaml.default.stringify(planData));
    }),
    setPlanStatus: vi.fn(async (filePath: string, status: string) => {
      await setPlanStatusSpy(filePath, status);
    }),
    setPlanStatusById: vi.fn(async (_planId: number, status: string) => {
      await setPlanStatusSpy(planFile, status);
    }),
    generatePlanFileContent: vi.fn(() => ''),
    resolvePlanByNumericId: vi.fn(async () => {
      const { readFile } = await import('node:fs/promises');
      const yaml = await import('yaml');
      const content = await readFile(planFile, 'utf-8');
      return {
        plan: {
          uuid: 'b4e6a1a8-6f0c-4c1e-9d52-0b6f6f3c7a10',
          ...yaml.default.parse(content.replace(/^#.*\n/, '')),
        },
        planPath: planFile,
      };
    }),
    parsePlanIdFromCliArg: vi.fn((arg: string) => {
      const n = Number(arg.trim());
      if (!Number.isInteger(n) || n <= 0) {
        throw new Error(`Expected a numeric plan ID, got: "${arg}"`);
      }
      return n;
    }),
    writePlanToDb: vi.fn(async () => {}),
    isTaskDone: vi.fn((task: any) => !!task.done),
    getBlockedPlans: vi.fn(() => []),
    getChildPlans: vi.fn(() => []),
    getDiscoveredPlans: vi.fn(() => []),
    getMaxNumericPlanId: vi.fn(async () => 0),
    parsePlanIdentifier: vi.fn(() => ({})),
    isPlanReady: vi.fn(() => true),
    collectDependenciesInOrder: vi.fn(async () => []),
    generateSuggestedFilename: vi.fn(async () => 'plan.yml'),
  };
});

// The database write of one field, applied to the plan file that these tests read.
vi.mock('../../plan_run_save.js', () => {
  const readPlan = async (): Promise<any> =>
    yaml.parse((await fs.readFile(planFile, 'utf-8')).replace(/^#.*\n/, ''));
  return {
    savePlanFileAfterRun: vi.fn(readPlan),
    setPlanFieldAfterRun: vi.fn(async (_uuid: string, field: string, value: unknown) => {
      const plan = await readPlan();
      plan[field === 'docs_updated_at' ? 'docsUpdatedAt' : field] = value;
      await fs.writeFile(planFile, yaml.stringify(plan));
    }),
  };
});

vi.mock('../../plan_materialize.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../plan_materialize.js')>()),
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
}));

function makeProofWithFixesResult(
  state: 'pass' | 'fail' | 'not_verified' = 'pass',
  overrides: Partial<ProofWithFixesResult> = {}
): ProofWithFixesResult {
  return {
    run: {
      id: 1,
      runId: 'proof-run',
      planUuid: 'proof-plan',
      projectId: 1,
      overall: state === 'pass' ? 'passed' : state === 'fail' ? 'failed' : 'not_verified',
      result: {
        scenarios: [
          { id: 'AS-1', source: 'acceptance', title: 'First', checks: [{ title: 'One', state }] },
        ],
      },
      runError: null,
      checkedCommit: null,
      baseCommit: null,
      patchFiles: null,
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    fixSessions: 0,
    codeChanged: false,
    stopReason: state === 'fail' ? 'limit' : 'passed_or_gaps',
    ...overrides,
  };
}

describe('timAgent - Batch Mode Execution Loop', () => {
  beforeEach(async () => {
    // Clear all mocks
    logSpy.mockClear();
    errorSpy.mockClear();
    warnSpy.mockClear();
    sendStructuredSpy.mockClear();
    openLogFileSpy.mockClear();
    closeLogFileSpy.mockClear();
    executorExecuteSpy.mockClear();
    buildExecutorAndLogSpy.mockClear();
    resolvePlanFileSpy.mockClear();
    loadEffectiveConfigSpy.mockClear();
    getGitRootSpy.mockClear();
    getWorkingCopyStatusSpy.mockClear();
    buildExecutionPromptWithoutStepsSpy.mockClear();
    setPlanStatusSpy.mockClear();
    executePostApplyCommandSpy.mockClear();
    executePostApplyCommandSpy.mockResolvedValue(true);
    runSimplifySpy.mockClear();
    runSimplifySpy.mockResolvedValue(undefined);
    runUpdateDocsSpy.mockClear();
    runUpdateLessonsSpy.mockClear();
    handleReviewCommandSpy.mockClear();
    decideAutomaticProofSpy.mockReset();
    decideAutomaticProofSpy.mockResolvedValue({
      skip: false,
      reason: 'the plan has no proof result',
    });
    runProofWithFixesSpy.mockReset();
    runProofWithFixesSpy.mockResolvedValue(makeProofWithFixesResult());
    promptConfirmSpy.mockClear();
    promptConfirmSpy.mockResolvedValue(false);
    autoCreatePrForPlanSpy.mockClear();
    autoCreatePrForPlanSpy.mockResolvedValue(null);
    detectExistingPrUrlSpy.mockClear();
    detectExistingPrUrlSpy.mockResolvedValue(null);
    autoUploadArtifactsToPrSpy.mockClear();
    autoUploadArtifactsToPrSpy.mockResolvedValue(null);
    runPrStackingSpy.mockClear();
    runPrStackingSpy.mockResolvedValue({
      ran: true,
      changedLines: 500,
      prUrls: ['https://github.com/acme/repo/pull/20'],
    });
    requestDraftPreparationSpy.mockClear();
    updateProofResultInPrSpy.mockClear();
    resetShutdownState();

    // Create temporary directory and plan file
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-batch-mode-test-'));
    planFile = path.join(tempDir, 'test-plan.yml');

    getGitRootSpy.mockImplementation(async () => tempDir);
    getWorkingCopyStatusSpy.mockImplementation(async () => {
      const content = await fs.readFile(planFile, 'utf-8');
      return {
        hasChanges: true,
        checkFailed: false,
        diffHash: createHash('sha256').update(content).digest('hex'),
      };
    });

    // Set up default mock behaviors
    resolvePlanFileSpy.mockResolvedValue(planFile);

    loadEffectiveConfigSpy.mockResolvedValue({
      models: { execution: 'test-model' },
      postApplyCommands: [],
    });
  });

  afterEach(async () => {
    vi.clearAllMocks();
    resetShutdownState();
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  async function createPlanFile(planData: Partial<PlanSchemaInput>) {
    const defaultPlan: PlanSchemaInput = {
      id: 1,
      title: 'Test Plan',
      goal: 'Test goal',
      details: 'Test details',
      status: 'pending',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: [],
      ...planData,
    };

    const schemaComment =
      '# yaml-language-server: $schema=https://raw.githubusercontent.com/dimfeld/llmutils/main/schema/tim-plan-schema.json\n';
    await fs.writeFile(planFile, schemaComment + yaml.stringify(defaultPlan));
  }

  /**
   * Simulates the orchestrator writing the plan. When no open follow-up item remains, the
   * orchestrator completed the plan (`tim mark-complete`, or `tim follow-up done` on the last open
   * item), so the plan gets the configured completion status.
   */
  async function writePlanAsOrchestrator(planData: Partial<PlanSchemaInput>): Promise<void> {
    const tasks = planData.tasks ?? [];
    const complete = tasks.every((task) => task.done);
    if (!complete) {
      await createPlanFile(planData);
      return;
    }
    const config = (await loadEffectiveConfigSpy.mock.results.at(-1)?.value) as
      | { planAutocompleteStatus?: 'done' | 'needs_review' }
      | undefined;
    await createPlanFile({ ...planData, status: getCompletionStatus(config ?? {}) });
  }

  describe('batch mode activation and loop behavior', () => {
    test('a taskless plan gets whole-plan instructions and no task is written', async () => {
      await createPlanFile({ tasks: [] });

      await timAgent(1, { log: false, dryRun: true, nonInteractive: true } as any, {});

      expect(buildExecutionPromptWithoutStepsSpy).toHaveBeenCalledTimes(1);
      const callArgs = buildExecutionPromptWithoutStepsSpy.mock.calls[0][0];
      expect(callArgs.task.title).toBe('Plan Execution');
      expect(callArgs.task.description).toContain('Implement the whole plan');
      expect(callArgs.task.description).toContain('`tim mark-complete 1`');
      expect(callArgs.task.description).not.toContain('logical subset');
      expect(callArgs.task.description).not.toContain('Open follow-up items');
      expect(callArgs.task.description).not.toMatch(/Task \d+:/);

      const plan = yaml.parse(await fs.readFile(planFile, 'utf-8'));
      expect(plan.tasks).toEqual([]);
    });

    test('a taskless plan completed by the orchestrator ends the loop after one iteration', async () => {
      await createPlanFile({ tasks: [] });
      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({ status: 'in_progress', tasks: [] });
      });

      await timAgent(1, { log: false, nonInteractive: true } as any, {});

      expect(executorExecuteSpy).toHaveBeenCalledTimes(1);
      const plan = yaml.parse(await fs.readFile(planFile, 'utf-8'));
      expect(plan.status).toBe('needs_review');
      expect(plan.tasks).toEqual([]);
    });

    test('an iteration that does not complete the plan starts a continuation iteration up to the step limit', async () => {
      await createPlanFile({ tasks: [] });
      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        updateDocs: { mode: 'after-completion' },
      });
      // The orchestrator works but never runs `tim mark-complete`.
      executorExecuteSpy.mockImplementation(async () => {
        await createPlanFile({
          status: 'in_progress',
          details: `Progress ${executorExecuteSpy.mock.calls.length}`,
          tasks: [],
        });
      });

      await timAgent(1, { log: false, nonInteractive: true, steps: '2' } as any, {});

      expect(executorExecuteSpy).toHaveBeenCalledTimes(2);
      const [first, second] = buildExecutionPromptWithoutStepsSpy.mock.calls.map(
        (call) => call[0].task.description as string
      );
      expect(first).toContain('Implement the whole plan');
      expect(first).not.toContain('A previous iteration did not finish');
      expect(second).toContain('A previous iteration did not finish');
      expect(second).toContain('`tim mark-complete 1`');

      const plan = yaml.parse(await fs.readFile(planFile, 'utf-8'));
      expect(plan.status).toBe('in_progress');
      expect(runUpdateDocsSpy).not.toHaveBeenCalled();
      expect(runSimplifySpy).not.toHaveBeenCalled();
      expect(runProofWithFixesSpy).not.toHaveBeenCalled();
      expect(handleReviewCommandSpy).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith('Step limit of 2 reached; the plan is not complete.');
    });

    test('batch mode continues until no incomplete tasks remain', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
          {
            title: 'Task 2',
            description: 'Second task',
            steps: [{ prompt: 'Do task 2', done: false }],
          },
        ],
      });

      let batchCallCount = 0;
      executorExecuteSpy.mockImplementation(async () => {
        batchCallCount++;
        // Simulate completing tasks by modifying the file
        if (batchCallCount === 1) {
          // First call: complete Task 1
          await writePlanAsOrchestrator({
            tasks: [
              {
                title: 'Task 1',
                description: 'First task',
                steps: [{ prompt: 'Do task 1', done: true }],
                done: true,
              },
              {
                title: 'Task 2',
                description: 'Second task',
                steps: [{ prompt: 'Do task 2', done: false }],
              },
            ],
          });
        } else if (batchCallCount === 2) {
          // Second call: complete Task 2
          await writePlanAsOrchestrator({
            tasks: [
              {
                title: 'Task 1',
                description: 'First task',
                steps: [{ prompt: 'Do task 1', done: true }],
                done: true,
              },
              {
                title: 'Task 2',
                description: 'Second task',
                steps: [{ prompt: 'Do task 2', done: true }],
                done: true,
              },
            ],
          });
        }
      });

      const options = { log: false, nonInteractive: true } as any;
      const globalCliOptions = {};

      await timAgent(1, options, globalCliOptions);

      // Should have executed twice (once for each batch iteration)
      expect(executorExecuteSpy).toHaveBeenCalledTimes(2);
    });

    test('batch mode does not restart an executor after a session stop error', async (): Promise<void> => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });
      executorExecuteSpy.mockRejectedValueOnce(new Error('Session ended'));

      await expect(timAgent(1, { log: false, nonInteractive: true } as any, {})).rejects.toThrow(
        'Agent stopped due to error.'
      );

      expect(executorExecuteSpy).toHaveBeenCalledTimes(1);
      expect(sendStructuredSpy).not.toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'workflow_progress',
          phase: 'batch',
          message: expect.stringContaining('retrying'),
        })
      );
    });

    test('batch mode immediately retries when a run makes no changes and finishes quickly', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      let batchCallCount = 0;
      executorExecuteSpy.mockImplementation(async () => {
        batchCallCount++;
        if (batchCallCount === 2) {
          await writePlanAsOrchestrator({
            tasks: [
              {
                title: 'Task 1',
                description: 'First task',
                steps: [{ prompt: 'Do task 1', done: true }],
                done: true,
              },
            ],
          });
        }
      });

      const options = { log: false, nonInteractive: true, steps: '2' } as any;
      const globalCliOptions = {};

      await timAgent(1, options, globalCliOptions);

      expect(executorExecuteSpy).toHaveBeenCalledTimes(2);
      expect(sendStructuredSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'workflow_progress',
          phase: 'batch',
          message: expect.stringContaining('retrying'),
        })
      );
    });

    test('batch mode stops with an error after three consecutive fast no-op iterations', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      executorExecuteSpy.mockResolvedValue(undefined);

      const options = { log: false, nonInteractive: true, steps: '10' } as any;
      const globalCliOptions = {};

      await expect(timAgent(1, options, globalCliOptions)).rejects.toThrow(
        'Agent stopped due to error.'
      );

      expect(executorExecuteSpy).toHaveBeenCalledTimes(3);
      expect(sendStructuredSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'failure_report',
          sourceAgent: 'orchestrator',
          problems: expect.stringContaining('three consecutive plan iterations'),
        })
      );
      const retryMessages = sendStructuredSpy.mock.calls.filter(
        ([message]) =>
          message.type === 'workflow_progress' &&
          message.phase === 'batch' &&
          message.message.includes('retrying')
      );
      expect(retryMessages).toHaveLength(2);
    });

    test('batch mode stops with an error instead of retrying after session limit output', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      executorExecuteSpy.mockResolvedValue({
        content: "You've hit your session limit. Please try again later.",
        metadata: { phase: 'orchestrator' },
      });

      const options = { log: false, nonInteractive: true, steps: '2' } as any;
      const globalCliOptions = {};

      await expect(timAgent(1, options, globalCliOptions)).rejects.toThrow(
        'Agent stopped due to error.'
      );

      expect(executorExecuteSpy).toHaveBeenCalledTimes(1);
      expect(executorExecuteSpy.mock.calls[0][1]).toMatchObject({
        captureOutput: 'result',
      });
      expect(sendStructuredSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'agent_step_end',
          phase: 'execution',
          success: false,
          summary: 'Plan iteration failed.',
        })
      );
      expect(sendStructuredSpy).not.toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'workflow_progress',
          phase: 'batch',
          message: expect.stringContaining('retrying'),
        })
      );
    });

    test('batch mode terminates when the plan is already work-complete', async () => {
      await createPlanFile({
        status: 'needs_review',
        tasks: [
          { title: 'Task 1', description: 'First task', done: true },
          { title: 'Task 2', description: 'Second task', done: true },
        ],
      });

      const options = { log: false, nonInteractive: true } as any;
      const globalCliOptions = {};
      const { adapter } = createRecordingAdapter();

      await runWithLogger(adapter, () => timAgent(1, options, globalCliOptions));

      // Should not execute anything since the plan is already complete
      expect(executorExecuteSpy).not.toHaveBeenCalled();

      expect(sendStructuredSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'task_completion',
          planComplete: true,
        })
      );
    });
  });

  describe('follow-up items and plan status at the start', () => {
    test('open follow-up items are listed by title with the follow-up done instruction', async () => {
      await createPlanFile({
        tasks: [
          { title: 'Fix the parser', description: 'Handle empty input' },
          { title: 'Already handled', description: 'Done earlier', done: true },
          { title: 'Add a test', description: 'Cover the error path' },
        ],
      });

      await timAgent(1, { log: false, dryRun: true, nonInteractive: true } as any, {});

      const description = buildExecutionPromptWithoutStepsSpy.mock.calls[0][0].task
        .description as string;
      expect(description).toContain('Open follow-up items in this plan:');
      expect(description).toContain('- Fix the parser\n  Handle empty input');
      expect(description).toContain('- Add a test\n  Cover the error path');
      expect(description).not.toContain('Already handled');
      expect(description).toContain('`tim follow-up done 1 --title "<title>"`');
      expect(description).not.toMatch(/Task \d+:/);
      expect(description).not.toContain('logical subset');
    });

    test('a needs_review plan with an open follow-up item is set to in_progress before the iteration', async () => {
      await createPlanFile({
        status: 'needs_review',
        tasks: [{ title: 'User follow-up', description: 'Added by hand' }],
      });

      let statusDuringIteration: string | undefined;
      executorExecuteSpy.mockImplementation(async () => {
        statusDuringIteration = yaml.parse(await fs.readFile(planFile, 'utf-8')).status;
      });

      await timAgent(1, { log: false, nonInteractive: true, steps: '1' } as any, {});

      expect(executorExecuteSpy).toHaveBeenCalledTimes(1);
      expect(statusDuringIteration).toBe('in_progress');
      const plan = yaml.parse(await fs.readFile(planFile, 'utf-8'));
      expect(plan.status).toBe('in_progress');
    });

    test('a work-complete plan with no open follow-up items runs no iteration', async () => {
      await createPlanFile({ status: 'needs_review', tasks: [] });

      await timAgent(1, { log: false, nonInteractive: true } as any, {});

      expect(executorExecuteSpy).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith('Plan 1 is already complete.');
      const plan = yaml.parse(await fs.readFile(planFile, 'utf-8'));
      expect(plan.status).toBe('needs_review');
    });
  });

  describe('plan status management', () => {
    test('plan status changes from pending to in_progress', async () => {
      await createPlanFile({
        status: 'pending',
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          status: 'in_progress',
          tasks: [
            {
              title: 'Task 1',
              description: 'First task',
              steps: [{ prompt: 'Do task 1', done: true }],
              done: true,
            },
          ],
        });
      });

      const options = { log: false, nonInteractive: true } as any;
      const globalCliOptions = {};

      await timAgent(1, options, globalCliOptions);

      // Read the file to check status was updated
      const content = await fs.readFile(planFile, 'utf-8');
      const planData = yaml.parse(content.replace(/^#.*\n/, ''));
      expect(planData.status).toBe('needs_review');
    });

    test('plan status changes to needs_review when all tasks complete', async () => {
      await createPlanFile({
        status: 'in_progress',
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
          { title: 'Task 2', description: 'Second task', done: true },
        ],
      });

      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          status: 'in_progress',
          tasks: [
            {
              title: 'Task 1',
              description: 'First task',
              steps: [{ prompt: 'Do task 1', done: true }],
              done: true,
            },
            { title: 'Task 2', description: 'Second task', done: true },
          ],
        });
      });

      const options = { log: false, nonInteractive: true } as any;
      const globalCliOptions = {};

      await timAgent(1, options, globalCliOptions);

      // Read the final file content to verify status was updated to needs_review
      const finalContent = await fs.readFile(planFile, 'utf-8');
      const finalPlan = yaml.parse(finalContent.replace(/^#.*\n/, ''));
      expect(finalPlan.status).toBe('needs_review');
    });

    test('planAutocompleteStatus=done marks the plan done when batch mode completes', async () => {
      await createPlanFile({
        status: 'in_progress',
        uuid: 'plan-uuid-1',
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        planAutocompleteStatus: 'done',
      });

      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          status: 'in_progress',
          uuid: 'plan-uuid-1',
          tasks: [
            {
              title: 'Task 1',
              description: 'First task',
              steps: [{ prompt: 'Do task 1', done: true }],
              done: true,
            },
          ],
        });
      });

      const options = { log: false, nonInteractive: true } as any;
      const globalCliOptions = {};

      await timAgent(1, options, globalCliOptions);

      const finalContent = await fs.readFile(planFile, 'utf-8');
      const finalPlan = yaml.parse(finalContent.replace(/^#.*\n/, ''));
      expect(finalPlan.status).toBe('done');
    });

    test('planAutocompleteStatus=done keeps the plan in progress when final review reopens it', async () => {
      await createPlanFile({
        status: 'in_progress',
        uuid: 'plan-uuid-1',
        tasks: [
          {
            title: 'Already Complete',
            description: 'Keeps final review enabled',
            done: true,
            steps: [{ prompt: 'done', done: true }],
          },
          {
            title: 'Task 2',
            description: 'Second task',
            steps: [{ prompt: 'Do task 2', done: false }],
          },
        ],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        planAutocompleteStatus: 'done',
      });
      handleReviewCommandSpy.mockResolvedValueOnce({ tasksAppended: 2 });
      promptConfirmSpy.mockResolvedValueOnce(false);

      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          status: 'in_progress',
          uuid: 'plan-uuid-1',
          tasks: [
            {
              title: 'Already Complete',
              description: 'Keeps final review enabled',
              done: true,
              steps: [{ prompt: 'done', done: true }],
            },
            {
              title: 'Task 2',
              description: 'Second task',
              steps: [{ prompt: 'Do task 2', done: true }],
              done: true,
            },
          ],
        });
      });

      const options = { log: false, nonInteractive: true } as any;
      const globalCliOptions = {};

      await timAgent(1, options, globalCliOptions);

      const finalContent = await fs.readFile(planFile, 'utf-8');
      const finalPlan = yaml.parse(finalContent.replace(/^#.*\n/, ''));
      expect(finalPlan.status).toBe('in_progress');
      expect(handleReviewCommandSpy).toHaveBeenCalledTimes(1);
      expect(promptConfirmSpy).toHaveBeenCalledTimes(1);
      expect(promptConfirmSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('2 new follow-up item(s) added from review to plan 1.'),
        })
      );
      expect(executorExecuteSpy).toHaveBeenCalledTimes(1);
    });

    test('parent plan status is updated when child completes', async () => {
      await createPlanFile({
        status: 'pending',
        parent: 42,
        tasks: [
          {
            title: 'Task 1',
            description: 'Child task',
            steps: [{ prompt: 'Do child task', done: false }],
          },
        ],
      });

      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          status: 'in_progress',
          parent: 42,
          tasks: [
            {
              title: 'Task 1',
              description: 'Child task',
              steps: [{ prompt: 'Do child task', done: true }],
              done: true,
            },
          ],
        });
      });

      const options = { log: false, nonInteractive: true } as any;
      const globalCliOptions = {};

      await timAgent(1, options, globalCliOptions);

      // Parent checking happens through the setPlanStatus function in our mocks
      // Verify the plan was marked as needs_review (which would trigger parent updates)
      const finalContent = await fs.readFile(planFile, 'utf-8');
      const finalPlan = yaml.parse(finalContent.replace(/^#.*\n/, ''));
      expect(finalPlan.status).toBe('needs_review');
    });
  });

  describe('executor integration', () => {
    test('executor receives plan file path for editing', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          tasks: [
            {
              title: 'Task 1',
              description: 'First task',
              steps: [{ prompt: 'Do task 1', done: true }],
              done: true,
            },
          ],
        });
      });

      const options = { log: false, nonInteractive: true } as any;
      const globalCliOptions = {};

      await timAgent(1, options, globalCliOptions);

      // Verify executor was called with correct metadata including plan file path
      expect(executorExecuteSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          planFilePath: planFile,
          planId: '1',
          planTitle: 'Test Plan',
        })
      );
    });

    test('batch prompt is built with correct parameters', async () => {
      await createPlanFile({
        id: 123,
        title: 'Custom Plan Title',
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      const options = { log: false, dryRun: true, nonInteractive: true } as any;
      const globalCliOptions = {};

      await timAgent(1, options, globalCliOptions);

      // Verify buildExecutionPromptWithoutSteps was called with correct params
      expect(buildExecutionPromptWithoutStepsSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          planFilePath: planFile,
          includeCurrentPlanContext: true,
          task: expect.objectContaining({
            title: 'Plan Execution',
            description: expect.stringContaining('`tim mark-complete 123`'),
          }),
        })
      );
    });
  });

  describe('post-apply commands', () => {
    test('post-apply commands are executed after batch completion', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [
          { title: 'Test Command', command: 'echo test' },
          { title: 'Another Command', command: 'echo test2' },
        ],
      });

      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          tasks: [
            {
              title: 'Task 1',
              description: 'First task',
              steps: [{ prompt: 'Do task 1', done: true }],
              done: true,
            },
          ],
        });
      });

      const options = { log: false, nonInteractive: true } as any;
      const globalCliOptions = {};

      await timAgent(1, options, globalCliOptions);

      // Verify post-apply commands were executed
      expect(executePostApplyCommandSpy).toHaveBeenCalledTimes(2);
    });

    test('batch mode stops when required post-apply command fails', async () => {
      await createPlanFile({
        tasks: [
          { title: 'Task 1', description: 'First task' },
          { title: 'Task 2', description: 'Second task' },
        ],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [{ title: 'Failing Command', command: 'exit 1' }],
      });

      executePostApplyCommandSpy.mockResolvedValue(false); // Command fails

      const options = { log: false, nonInteractive: true } as any;
      const globalCliOptions = {};

      await expect(timAgent(1, options, globalCliOptions)).rejects.toThrow(
        'Agent stopped due to error.'
      );
    });

    test('post-apply commands run again after after-completion docs update', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [{ title: 'Test Command', command: 'echo test' }],
        updateDocs: { mode: 'after-completion' },
      });

      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          tasks: [
            {
              title: 'Task 1',
              description: 'First task',
              steps: [{ prompt: 'Do task 1', done: true }],
              done: true,
            },
          ],
        });
      });

      const options = { log: false, nonInteractive: true, finalReview: false } as any;
      const globalCliOptions = {};

      await timAgent(1, options, globalCliOptions);

      expect(runUpdateDocsSpy).toHaveBeenCalledTimes(1);
      expect(executePostApplyCommandSpy).toHaveBeenCalledTimes(2);
    });

    test('batch mode skips after-iteration docs when shutdown is requested after execution', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        updateDocs: { mode: 'after-iteration' },
      });

      executorExecuteSpy.mockImplementationOnce(async () => {
        await writePlanAsOrchestrator({
          tasks: [
            {
              title: 'Task 1',
              description: 'First task',
              steps: [{ prompt: 'Do task 1', done: true }],
              done: true,
            },
          ],
        });
        setShuttingDown(130);
      });

      const originalExit = process.exit;
      process.exit = ((code?: number) => {
        throw new Error(`process.exit(${code})`);
      }) as typeof process.exit;

      try {
        await expect(timAgent(1, { log: false, nonInteractive: true }, {})).rejects.toThrow(
          'process.exit(130)'
        );
      } finally {
        process.exit = originalExit;
      }

      expect(runUpdateDocsSpy).not.toHaveBeenCalled();
      expect(executePostApplyCommandSpy).not.toHaveBeenCalled();
    });

    test('batch mode skips after-completion docs when shutdown is requested during the completing iteration', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        updateDocs: { mode: 'after-completion' },
      });

      executorExecuteSpy.mockImplementationOnce(async () => {
        await writePlanAsOrchestrator({
          tasks: [
            {
              title: 'Task 1',
              description: 'First task',
              steps: [{ prompt: 'Do task 1', done: true }],
              done: true,
            },
          ],
        });
        setShuttingDown(130);
      });

      const originalExit = process.exit;
      process.exit = ((code?: number) => {
        throw new Error(`process.exit(${code})`);
      }) as typeof process.exit;

      try {
        await expect(
          timAgent(1, { log: false, nonInteractive: true, finalReview: false }, {})
        ).rejects.toThrow('process.exit(130)');
      } finally {
        process.exit = originalExit;
      }

      expect(runUpdateDocsSpy).not.toHaveBeenCalled();
    });
  });

  describe('dry run mode', () => {
    test('dry run prints batch prompt without executing', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      const options = { log: false, dryRun: true, nonInteractive: true } as any;
      const globalCliOptions = {};

      await timAgent(1, options, globalCliOptions);

      // Should have built the prompt but not executed it
      expect(buildExecutionPromptWithoutStepsSpy).toHaveBeenCalled();
      expect(executorExecuteSpy).not.toHaveBeenCalled();

      // Should have logged dry run information
      const logCalls = logSpy.mock.calls.map((call) => call[0]);
      expect(
        logCalls.some((call) => typeof call === 'string' && call.includes('--dry-run mode'))
      ).toBe(true);
    });
  });

  describe('error handling', () => {
    // TODO: Fix mock interaction issues in this test
    test.skip('batch mode handles executor errors gracefully', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      // Clear previous mock and set up rejection
      executorExecuteSpy.mockClear();
      executorExecuteSpy.mockRejectedValue(new Error('Executor failed'));

      const options = { log: false, nonInteractive: true } as any;
      const globalCliOptions = {};

      await expect(timAgent(1, options, globalCliOptions)).rejects.toThrow(
        'Agent stopped due to error.'
      );

      expect(errorSpy).toHaveBeenCalledWith('Batch execution failed:', expect.any(Error));
    });

    test('batch mode handles plan load errors', async () => {
      const plansModule = await import('../../plans.js');
      vi.mocked(plansModule.resolvePlanByNumericId).mockRejectedValueOnce(
        new Error('Failed to load plan from database')
      );

      const options = { log: false } as any;
      const globalCliOptions = {};

      // Should throw error when plan cannot be loaded
      await expect(timAgent(1, options, globalCliOptions)).rejects.toThrow();
    });
  });

  describe('logging and progress tracking', () => {
    // TODO: Fix test interdependency issues
    test.skip('batch mode logs iteration progress', async () => {
      await createPlanFile({
        tasks: [
          { title: 'Task 1', description: 'First task' },
          { title: 'Task 2', description: 'Second task' },
        ],
      });

      let callCount = 0;
      executorExecuteSpy.mockImplementation(async () => {
        callCount++;
        if (callCount === 1) {
          await writePlanAsOrchestrator({
            tasks: [
              {
                title: 'Task 1',
                description: 'First task',
                steps: [{ prompt: 'Do task 1', done: true }],
                done: true,
              },
              {
                title: 'Task 2',
                description: 'Second task',
                steps: [{ prompt: 'Do task 2', done: false }],
              },
            ],
          });
        } else {
          await writePlanAsOrchestrator({
            tasks: [
              {
                title: 'Task 1',
                description: 'First task',
                steps: [{ prompt: 'Do task 1', done: true }],
                done: true,
              },
              {
                title: 'Task 2',
                description: 'Second task',
                steps: [{ prompt: 'Do task 2', done: true }],
                done: true,
              },
            ],
          });
        }
      });

      const options = { log: false, nonInteractive: true } as any;
      const globalCliOptions = {};

      await timAgent(1, options, globalCliOptions);

      const logCalls = logSpy.mock.calls.map((call) => call[0]);
      expect(
        logCalls.some(
          (call) => typeof call === 'string' && call.includes('Starting batch mode execution')
        )
      ).toBe(true);
      expect(
        logCalls.some(
          (call) => typeof call === 'string' && call.includes('Processing 2 incomplete task(s)')
        )
      ).toBe(true);
      expect(
        logCalls.some(
          (call) => typeof call === 'string' && call.includes('Processing 1 incomplete task(s)')
        )
      ).toBe(true);
      expect(
        logCalls.some(
          (call) => typeof call === 'string' && call.includes('Batch iteration complete')
        )
      ).toBe(true);
    });

    // TODO: Fix test interdependency issues
    test.skip('batch mode logs plan completion', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          tasks: [
            {
              title: 'Task 1',
              description: 'First task',
              steps: [{ prompt: 'Do task 1', done: true }],
              done: true,
            },
          ],
        });
      });

      const options = { log: false, nonInteractive: true } as any;
      const globalCliOptions = {};

      await timAgent(1, options, globalCliOptions);

      const logCalls = logSpy.mock.calls.map((call) => call[0]);
      expect(
        logCalls.some(
          (call) =>
            typeof call === 'string' && call.includes('All tasks completed, marking plan as done')
        )
      ).toBe(true);
    });
  });

  describe('simplify pass', () => {
    test('simplify runs when mode=after-completion and tasks were completed before this run', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 0',
            description: 'Already done',
            done: true,
          },
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        simplify: { mode: 'after-completion' },
      });

      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          tasks: [
            {
              title: 'Task 0',
              description: 'Already done',
              done: true,
            },
            {
              title: 'Task 1',
              description: 'First task',
              steps: [{ prompt: 'Do task 1', done: true }],
              done: true,
            },
          ],
        });
      });

      const options = { log: false, nonInteractive: true } as any;
      await timAgent(1, options, {});

      expect(runSimplifySpy).toHaveBeenCalledTimes(1);
      expect(handleReviewCommandSpy).toHaveBeenCalledTimes(1);
      expect(runSimplifySpy.mock.invocationCallOrder[0]).toBeLessThan(
        handleReviewCommandSpy.mock.invocationCallOrder[0]
      );
    });

    test('simplify is skipped when no follow-up item was done at the start and the plan finished in one iteration', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        simplify: { mode: 'after-completion' },
      });

      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          tasks: [
            {
              title: 'Task 1',
              description: 'First task',
              steps: [{ prompt: 'Do task 1', done: true }],
              done: true,
            },
          ],
        });
      });

      const options = { log: false, nonInteractive: true } as any;
      await timAgent(1, options, {});

      expect(runSimplifySpy).not.toHaveBeenCalled();
      expect(handleReviewCommandSpy).not.toHaveBeenCalled();
    });

    test('simplify is skipped when config.simplify.mode === "never"', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 0',
            description: 'Already done',
            done: true,
          },
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        simplify: { mode: 'never' },
      });

      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          tasks: [
            {
              title: 'Task 0',
              description: 'Already done',
              done: true,
            },
            {
              title: 'Task 1',
              description: 'First task',
              steps: [{ prompt: 'Do task 1', done: true }],
              done: true,
            },
          ],
        });
      });

      const options = { log: false, nonInteractive: true } as any;
      await timAgent(1, options, {});

      expect(runSimplifySpy).not.toHaveBeenCalled();
      expect(handleReviewCommandSpy).toHaveBeenCalledTimes(1);
    });

    test('simplify failure does not abort plan or block final review', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 0',
            description: 'Already done',
            done: true,
          },
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        simplify: { mode: 'after-completion' },
      });
      runSimplifySpy.mockRejectedValueOnce(new Error('boom'));

      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          tasks: [
            {
              title: 'Task 0',
              description: 'Already done',
              done: true,
            },
            {
              title: 'Task 1',
              description: 'First task',
              steps: [{ prompt: 'Do task 1', done: true }],
              done: true,
            },
          ],
        });
      });

      const options = { log: false, nonInteractive: true } as any;
      await expect(timAgent(1, options, {})).resolves.toBeUndefined();

      expect(runSimplifySpy).toHaveBeenCalledTimes(1);
      expect(handleReviewCommandSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Simplify pass failed'));
    });

    test('simplify runs post-apply commands after success and aborts on post-apply failure', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 0',
            description: 'Already done',
            done: true,
          },
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [{ title: 'Failing Command', command: 'exit 1' }],
        simplify: { mode: 'after-completion' },
      });
      executePostApplyCommandSpy.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          tasks: [
            {
              title: 'Task 0',
              description: 'Already done',
              done: true,
            },
            {
              title: 'Task 1',
              description: 'First task',
              steps: [{ prompt: 'Do task 1', done: true }],
              done: true,
            },
          ],
        });
      });

      const options = { log: false, nonInteractive: true } as any;
      await expect(timAgent(1, options, {})).rejects.toThrow('Agent stopped due to error.');

      expect(runSimplifySpy).toHaveBeenCalledTimes(1);
      expect(executePostApplyCommandSpy).toHaveBeenCalledTimes(2);
      expect(handleReviewCommandSpy).not.toHaveBeenCalled();
    });

    test('simplify failure skips simplify post-apply and still runs final review', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 0',
            description: 'Already done',
            done: true,
          },
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [{ title: 'Would Fail', command: 'exit 1' }],
        simplify: { mode: 'after-completion' },
      });
      runSimplifySpy.mockRejectedValueOnce(new Error('boom'));
      executePostApplyCommandSpy.mockResolvedValue(true);

      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          tasks: [
            {
              title: 'Task 0',
              description: 'Already done',
              done: true,
            },
            {
              title: 'Task 1',
              description: 'First task',
              steps: [{ prompt: 'Do task 1', done: true }],
              done: true,
            },
          ],
        });
      });

      const options = { log: false, nonInteractive: true } as any;
      await expect(timAgent(1, options, {})).resolves.toBeUndefined();

      expect(runSimplifySpy).toHaveBeenCalledTimes(1);
      // Post-apply must run once for the iteration's normal flow, but NOT a second time
      // for the failed simplify pass.
      expect(executePostApplyCommandSpy).toHaveBeenCalledTimes(1);
      expect(handleReviewCommandSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('structuralReviewAt marker gating', () => {
    // Scope note: this file mocks `handleReviewCommand` wholesale (see the
    // `../review.js` mock above), so nothing here exercises the real severity
    // partitioning that decides which findings are blocking. That gate is
    // covered against the real implementation in
    // `src/tim/commands/review.test.ts` (describe('blockingIssuesOnlyAppendTasks
    // (interactive append action)')), which drives `handleReviewCommand` end to
    // end with a stubbed review executor and asserts on the real appended
    // tasks / saved `reviewIssues`.
    //
    // The tests below instead verify `batch_mode.ts`'s own control flow: how it
    // reacts to a given `handleReviewCommand` *result* (skip the simplify pass,
    // continue vs. stop the loop, set `needs_review`). They deliberately stub
    // `handleReviewCommand`'s return value rather than any severity, and their
    // names/comments call that out so a reader does not mistake them for gate
    // coverage.
    test('structuralReviewCompleted is threaded to the executor and skips the simplify pass when structuralReviewAt is set', async () => {
      await createPlanFile({
        structuralReviewAt: new Date().toISOString(),
        tasks: [
          {
            title: 'Task 0',
            description: 'Already done',
            done: true,
          },
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        simplify: { mode: 'after-completion' },
      });

      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          structuralReviewAt: new Date().toISOString(),
          tasks: [
            {
              title: 'Task 0',
              description: 'Already done',
              done: true,
            },
            {
              title: 'Task 1',
              description: 'First task',
              steps: [{ prompt: 'Do task 1', done: true }],
              done: true,
            },
          ],
        });
      });

      const options = { log: false, nonInteractive: true } as any;
      await timAgent(1, options, {});

      expect(executorExecuteSpy).toHaveBeenCalledTimes(1);
      expect(executorExecuteSpy.mock.calls[0][1]).toMatchObject({
        structuralReviewCompleted: true,
      });
      expect(runSimplifySpy).not.toHaveBeenCalled();
      expect(handleReviewCommandSpy).toHaveBeenCalledTimes(1);
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'Skipping simplify pass because the structural review has already run for this plan.'
        )
      );
    });

    test('structuralReviewCompleted is false and the simplify pass runs when structuralReviewAt is unset', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 0',
            description: 'Already done',
            done: true,
          },
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        simplify: { mode: 'after-completion' },
      });

      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          tasks: [
            {
              title: 'Task 0',
              description: 'Already done',
              done: true,
            },
            {
              title: 'Task 1',
              description: 'First task',
              steps: [{ prompt: 'Do task 1', done: true }],
              done: true,
            },
          ],
        });
      });

      const options = { log: false, nonInteractive: true } as any;
      await timAgent(1, options, {});

      expect(executorExecuteSpy).toHaveBeenCalledTimes(1);
      expect(executorExecuteSpy.mock.calls[0][1]).toMatchObject({
        structuralReviewCompleted: false,
      });
      expect(runSimplifySpy).toHaveBeenCalledTimes(1);
      expect(handleReviewCommandSpy).toHaveBeenCalledTimes(1);
    });

    test('simplify pass is skipped for the initial-completion case even when structuralReviewAt is set, without the marker-attribution log', async () => {
      await createPlanFile({
        structuralReviewAt: new Date().toISOString(),
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        simplify: { mode: 'after-completion' },
      });

      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          structuralReviewAt: new Date().toISOString(),
          tasks: [
            {
              title: 'Task 1',
              description: 'First task',
              steps: [{ prompt: 'Do task 1', done: true }],
              done: true,
            },
          ],
        });
      });

      const options = { log: false, nonInteractive: true } as any;
      await timAgent(1, options, {});

      expect(executorExecuteSpy).toHaveBeenCalledTimes(1);
      expect(executorExecuteSpy.mock.calls[0][1]).toMatchObject({
        structuralReviewCompleted: true,
      });
      expect(runSimplifySpy).not.toHaveBeenCalled();
      expect(logSpy).not.toHaveBeenCalledWith(
        expect.stringContaining(
          'Skipping simplify pass because the structural review has already run for this plan.'
        )
      );
    });

    test('batch loop does not continue when the completion review result reports zero appended tasks (e.g. only non-blocking findings)', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 0',
            description: 'Already done',
            done: true,
          },
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        planAutocompleteStatus: 'done',
      });
      // Stubbed result: represents what a completion review with only
      // non-blocking (minor/info) findings would return. The real severity
      // partitioning that produces this shape is exercised in review.test.ts,
      // not here — `issuesSaved` is not read on this interactive (isTTY) code
      // path (batch_mode.ts only consults it when isNonInteractiveReview is
      // true), so this test proves only that `tasksAppended: 0` stops the loop.
      handleReviewCommandSpy.mockResolvedValueOnce({ tasksAppended: 0, issuesSaved: 2 });

      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          tasks: [
            {
              title: 'Task 0',
              description: 'Already done',
              done: true,
            },
            {
              title: 'Task 1',
              description: 'First task',
              steps: [{ prompt: 'Do task 1', done: true }],
              done: true,
            },
          ],
        });
      });

      const originalIsTTY = process.stdin.isTTY;
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });

      try {
        const options = { log: false } as any;
        await timAgent(1, options, {});
      } finally {
        Object.defineProperty(process.stdin, 'isTTY', {
          value: originalIsTTY,
          configurable: true,
        });
      }

      // No tasks were appended, so the interactive "continue running?" confirm never fires
      // and the batch loop does not re-enter — it runs exactly one iteration.
      expect(promptConfirmSpy).not.toHaveBeenCalled();
      expect(executorExecuteSpy).toHaveBeenCalledTimes(1);
      expect(handleReviewCommandSpy).toHaveBeenCalledTimes(1);

      const finalContent = await fs.readFile(planFile, 'utf-8');
      const finalPlan = yaml.parse(finalContent.replace(/^#.*\n/, ''));
      expect(finalPlan.status).toBe('done');
    });

    test('batch loop continues via interactive confirm when the completion review result reports an appended task (e.g. a blocking finding)', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 0',
            description: 'Already done',
            done: true,
          },
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        planAutocompleteStatus: 'done',
      });
      handleReviewCommandSpy
        .mockImplementationOnce(async () => {
          // handleReviewCommand is stubbed here, so this hand-writes the plan
          // mutation that the real review issue append disposition would perform for a
          // blocking finding (review.test.ts covers the real severity gate that
          // decides which findings reach that append path). This test's own
          // subject is batch_mode.ts: does an appended-task result trigger the
          // interactive confirm and continue the loop. Appending reopens the plan.
          await createPlanFile({
            status: 'in_progress',
            tasks: [
              {
                title: 'Task 0',
                description: 'Already done',
                done: true,
              },
              {
                title: 'Task 1',
                description: 'First task',
                steps: [{ prompt: 'Do task 1', done: true }],
                done: true,
              },
              {
                title: 'Address Review Feedback: fix the blocking finding',
                description: 'Follow-up from review',
                steps: [{ prompt: 'Fix it', done: false }],
              },
            ],
          });
          return { tasksAppended: 1, issuesSaved: 0 };
        })
        .mockResolvedValueOnce({ tasksAppended: 0, issuesSaved: 0 });
      promptConfirmSpy.mockResolvedValueOnce(true);

      let executeCallCount = 0;
      executorExecuteSpy.mockImplementation(async () => {
        executeCallCount += 1;
        if (executeCallCount === 1) {
          await writePlanAsOrchestrator({
            tasks: [
              {
                title: 'Task 0',
                description: 'Already done',
                done: true,
              },
              {
                title: 'Task 1',
                description: 'First task',
                steps: [{ prompt: 'Do task 1', done: true }],
                done: true,
              },
            ],
          });
        } else {
          await writePlanAsOrchestrator({
            tasks: [
              {
                title: 'Task 0',
                description: 'Already done',
                done: true,
              },
              {
                title: 'Task 1',
                description: 'First task',
                steps: [{ prompt: 'Do task 1', done: true }],
                done: true,
              },
              {
                title: 'Address Review Feedback: fix the blocking finding',
                description: 'Follow-up from review',
                steps: [{ prompt: 'Fix it', done: true }],
                done: true,
              },
            ],
          });
        }
      });

      const originalIsTTY = process.stdin.isTTY;
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });

      try {
        const options = { log: false } as any;
        await timAgent(1, options, {});
      } finally {
        Object.defineProperty(process.stdin, 'isTTY', {
          value: originalIsTTY,
          configurable: true,
        });
      }

      expect(promptConfirmSpy).toHaveBeenCalledTimes(1);
      expect(promptConfirmSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          message:
            '1 new follow-up item(s) added from review to plan 1. You can edit the plan first if needed. Continue running?',
        })
      );
      expect(executorExecuteSpy).toHaveBeenCalledTimes(2);
      expect(handleReviewCommandSpy).toHaveBeenCalledTimes(2);
      const secondDescription = buildExecutionPromptWithoutStepsSpy.mock.calls[1][0].task
        .description as string;
      expect(secondDescription).toContain('A previous iteration did not finish');
      expect(secondDescription).toContain(
        '- Address Review Feedback: fix the blocking finding\n  Follow-up from review'
      );
      expect(secondDescription).not.toContain('- Task 1');

      const finalContent = await fs.readFile(planFile, 'utf-8');
      const finalPlan = yaml.parse(finalContent.replace(/^#.*\n/, ''));
      expect(finalPlan.status).toBe('done');
    });

    test('non-interactive completion path saves issues and runs configured PR and proof operations', async () => {
      await createPlanFile({
        uuid: 'review-proof-plan',
        tasks: [
          {
            title: 'Task 0',
            description: 'Already done',
            done: true,
          },
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        planAutocompleteStatus: 'done',
        prCreation: { autoCreatePr: 'done' },
        proofGeneration: {
          mode: 'after-completion',
          instructions: 'Capture proof artifacts.',
        },
      });
      // Stubbed result standing in for a completion review that saved issues
      // (the real severity partitioning is covered in review.test.ts). What
      // this test actually verifies is batch_mode.ts's own behavior: it
      // passes `blockingIssuesOnlyAppendTasks: true` through to
      // handleReviewCommand, and on the non-interactive path a saved-issues
      // count > 0 sets the plan to `needs_review` without looping.
      handleReviewCommandSpy.mockResolvedValueOnce({ tasksAppended: 0, issuesSaved: 1 });

      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          uuid: 'review-proof-plan',
          tasks: [
            {
              title: 'Task 0',
              description: 'Already done',
              done: true,
            },
            {
              title: 'Task 1',
              description: 'First task',
              steps: [{ prompt: 'Do task 1', done: true }],
              done: true,
            },
          ],
        });
      });

      const options = { log: false, nonInteractive: true } as any;
      await timAgent(1, options, {});

      expect(promptConfirmSpy).not.toHaveBeenCalled();
      expect(executorExecuteSpy).toHaveBeenCalledTimes(1);
      expect(handleReviewCommandSpy).toHaveBeenCalledWith(
        1,
        expect.objectContaining({
          saveIssues: true,
          noAutofix: true,
          blockingIssuesOnlyAppendTasks: true,
        }),
        expect.anything()
      );

      const finalContent = await fs.readFile(planFile, 'utf-8');
      const finalPlan = yaml.parse(finalContent.replace(/^#.*\n/, ''));
      expect(finalPlan.status).toBe('needs_review');
      expect(runProofWithFixesSpy).toHaveBeenCalledTimes(1);
      expect(autoCreatePrForPlanSpy).toHaveBeenCalledTimes(1);
      expect(autoUploadArtifactsToPrSpy).toHaveBeenCalledTimes(1);
    });

    test('non-interactive completion path runs proof generation when review only has rejected issues', async () => {
      await createPlanFile({
        uuid: 'rejected-proof-plan',
        reviewIssues: [
          {
            severity: 'major',
            category: 'bug',
            content: 'An intentionally rejected finding.',
            rejected: true,
            rejectedReason: 'Required behavior.',
            rejectedAt: '2026-08-03T12:00:00.000Z',
          },
        ],
        tasks: [
          {
            title: 'Task 0',
            description: 'Already done',
            done: true,
          },
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        planAutocompleteStatus: 'done',
        proofGeneration: {
          mode: 'after-completion',
          instructions: 'Capture proof artifacts.',
        },
      });
      // Rejected findings are retained as a rejection ledger but are not counted as
      // saved open issues by the review command.
      handleReviewCommandSpy.mockResolvedValueOnce({ tasksAppended: 0, issuesSaved: 0 });

      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          uuid: 'rejected-proof-plan',
          reviewIssues: [
            {
              severity: 'major',
              category: 'bug',
              content: 'An intentionally rejected finding.',
              rejected: true,
              rejectedReason: 'Required behavior.',
              rejectedAt: '2026-08-03T12:00:00.000Z',
            },
          ],
          tasks: [
            {
              title: 'Task 0',
              description: 'Already done',
              done: true,
            },
            {
              title: 'Task 1',
              description: 'First task',
              steps: [{ prompt: 'Do task 1', done: true }],
              done: true,
            },
          ],
        });
      });

      await timAgent(1, { log: false, nonInteractive: true } as any, {});

      expect(runProofWithFixesSpy).toHaveBeenCalledTimes(1);
      expect(logSpy).not.toHaveBeenCalledWith(
        expect.stringContaining('Skipping proof generation: final review saved')
      );
    });
  });

  describe('proof phase', () => {
    const doneTask = { title: 'Task 0', description: 'Done before', done: true };

    /** The plan has one task that the executor completes. */
    async function usePlan(options: {
      config?: Record<string, unknown>;
      earlierTasks?: boolean;
      plan?: Partial<PlanSchemaInput>;
    }): Promise<void> {
      const earlier = options.earlierTasks ? [doneTask] : [];
      const plan = { uuid: 'proof-plan', branch: 'feature/proof', ...options.plan };
      await createPlanFile({
        ...plan,
        tasks: [...earlier, { title: 'Task 1', description: 'First task', done: false }],
      });
      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        planAutocompleteStatus: 'done',
        proofGeneration: { mode: 'after-completion', instructions: 'Run it.' },
        ...options.config,
      } as never);
      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          ...plan,
          status: 'in_progress',
          tasks: [...earlier, { title: 'Task 1', description: 'First task', done: true }],
        });
      });
    }

    async function readStatus(): Promise<string> {
      return yaml.parse(await fs.readFile(planFile, 'utf-8')).status;
    }

    async function runAgent(options: Record<string, unknown> = {}): Promise<void> {
      await timAgent(1, { log: false, nonInteractive: true, ...options } as any, {});
    }

    test('runs between simplify and the final review, and the documentation is last', async () => {
      await usePlan({ earlierTasks: true, config: { updateDocs: { mode: 'after-review' } } });
      await runAgent();

      const order = [
        runSimplifySpy,
        runProofWithFixesSpy,
        handleReviewCommandSpy,
        runUpdateDocsSpy,
      ].map((spy) => {
        expect(spy).toHaveBeenCalledTimes(1);
        return spy.mock.invocationCallOrder[0];
      });
      expect(order).toEqual(order.toSorted((a, b) => a! - b!));
      expect(runProofWithFixesSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          planUuid: 'proof-plan',
          gitRoot: tempDir,
          workspacePath: tempDir,
          terminalInput: false,
          fix: expect.objectContaining({ isShuttingDown: expect.any(Function) }),
        })
      );
      expect(await readStatus()).toBe('done');
    });

    test('a single-iteration run has no final review when no fix session changed the code', async () => {
      await usePlan({});
      runProofWithFixesSpy.mockResolvedValue(makeProofWithFixesResult('not_verified'));
      await runAgent();
      expect(runProofWithFixesSpy).toHaveBeenCalledTimes(1);
      expect(handleReviewCommandSpy).not.toHaveBeenCalled();
      expect(await readStatus()).toBe('done');
    });

    test('a single-iteration run has a final review after a proof fix', async () => {
      await usePlan({});
      runProofWithFixesSpy.mockResolvedValue(
        makeProofWithFixesResult('pass', { fixSessions: 1, codeChanged: true })
      );
      await runAgent();
      expect(handleReviewCommandSpy).toHaveBeenCalledTimes(1);
      expect(await readStatus()).toBe('done');
    });

    test('--no-final-review also applies after a proof fix', async () => {
      await usePlan({});
      runProofWithFixesSpy.mockResolvedValue(
        makeProofWithFixesResult('pass', { fixSessions: 1, codeChanged: true })
      );
      await runAgent({ finalReview: false });
      expect(handleReviewCommandSpy).not.toHaveBeenCalled();
    });

    test('remaining failures set needs_review, and the PR work continues', async () => {
      await usePlan({
        earlierTasks: true,
        config: {
          prCreation: { autoCreatePr: 'done' },
          prStacking: { autoStack: true, minChangedLines: 400 },
        },
      });
      autoCreatePrForPlanSpy.mockResolvedValue('https://github.com/acme/repo/pull/20' as never);
      runProofWithFixesSpy.mockResolvedValue(
        makeProofWithFixesResult('fail', { fixSessions: 2, codeChanged: true })
      );
      // The review is clean.
      await runAgent();

      expect(handleReviewCommandSpy).toHaveBeenCalledTimes(1);
      expect(await readStatus()).toBe('needs_review');
      expect(autoCreatePrForPlanSpy).toHaveBeenCalledTimes(1);
      expect(autoUploadArtifactsToPrSpy).toHaveBeenCalledTimes(1);
      expect(runPrStackingSpy).toHaveBeenCalledTimes(1);
      expect(requestDraftPreparationSpy).toHaveBeenCalledTimes(1);

      // The PR body gets the result after the PR exists, and again after the split.
      const [firstUpdate, secondUpdate] = updateProofResultInPrSpy.mock.invocationCallOrder;
      const [creation] = autoCreatePrForPlanSpy.mock.invocationCallOrder;
      const [split] = runPrStackingSpy.mock.invocationCallOrder;
      expect(updateProofResultInPrSpy).toHaveBeenCalledTimes(2);
      expect([creation, firstUpdate, split, secondUpdate]).toEqual(
        [creation, firstUpdate, split, secondUpdate].toSorted((a, b) => a! - b!)
      );
    });

    test.each(['pass', 'fail'] as const)(
      'completes the parent only without a remaining failure: %s',
      async (state) => {
        await usePlan({ plan: { parent: 7 } });
        runProofWithFixesSpy.mockResolvedValue(makeProofWithFixesResult(state));
        vi.mocked(checkAndMarkParentDone).mockClear();
        await runAgent();
        expect(checkAndMarkParentDone).toHaveBeenCalledTimes(state === 'pass' ? 1 : 0);
      }
    );

    test('the status stays needs_review, and no PR is made, when the review adds tasks and the user stops', async () => {
      await usePlan({
        earlierTasks: true,
        config: {
          prCreation: { autoCreatePr: 'always' },
          prStacking: { autoStack: true, minChangedLines: 400 },
        },
      });
      detectExistingPrUrlSpy.mockResolvedValue(null as never);
      runProofWithFixesSpy.mockResolvedValue(makeProofWithFixesResult('fail'));
      handleReviewCommandSpy.mockResolvedValueOnce({ tasksAppended: 1 });
      promptConfirmSpy.mockResolvedValue(false);

      const originalIsTTY = process.stdin.isTTY;
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
      try {
        await runAgent({ nonInteractive: false });
      } finally {
        Object.defineProperty(process.stdin, 'isTTY', {
          value: originalIsTTY,
          configurable: true,
        });
      }
      expect(promptConfirmSpy).toHaveBeenCalledTimes(1);
      expect(await readStatus()).toBe('needs_review');
      expect(autoCreatePrForPlanSpy).not.toHaveBeenCalled();
      expect(runPrStackingSpy).not.toHaveBeenCalled();
      expect(requestDraftPreparationSpy).not.toHaveBeenCalled();
    });

    test('a run error still stores a result, so the upload runs', async () => {
      await usePlan({});
      runProofWithFixesSpy.mockResolvedValue(
        makeProofWithFixesResult('not_verified', {
          stopReason: 'proof_error',
          error: new Error('executor exploded'),
        })
      );
      await runAgent();
      expect(warnSpy).toHaveBeenCalledWith('Proof generation failed: executor exploded');
      expect(autoUploadArtifactsToPrSpy).toHaveBeenCalledTimes(1);
      expect(await readStatus()).toBe('done');
    });

    test('a proof run without a stored result does not stop the agent', async () => {
      await usePlan({});
      runProofWithFixesSpy.mockRejectedValue(new Error('no database'));
      await runAgent();
      expect(autoUploadArtifactsToPrSpy).not.toHaveBeenCalled();
      expect(await readStatus()).toBe('done');
    });

    test('a post-apply failure after a fix stops the batch with an error', async () => {
      await usePlan({ config: { prCreation: { autoCreatePr: 'always' } } });
      runProofWithFixesSpy.mockResolvedValue(
        makeProofWithFixesResult('fail', {
          fixSessions: 1,
          codeChanged: true,
          stopReason: 'post_apply_failed',
          failedPostApplyCommand: 'Type check',
        })
      );
      await expect(runAgent()).rejects.toThrow('Agent stopped due to error.');
      expect(errorSpy).toHaveBeenCalledWith(
        'Agent stopping because required command "Type check" failed.'
      );
      expect(handleReviewCommandSpy).not.toHaveBeenCalled();
      expect(autoCreatePrForPlanSpy).not.toHaveBeenCalled();
      expect(await readStatus()).toBe('needs_review');
    });

    test('skips proof when the result is current and not Failed', async () => {
      await usePlan({});
      decideAutomaticProofSpy.mockResolvedValue({
        skip: true,
        reason: 'the result is current and not Failed',
      });
      await runAgent();
      expect(decideAutomaticProofSpy).toHaveBeenCalledWith(
        expect.objectContaining({ planUuid: 'proof-plan', gitRoot: tempDir })
      );
      // The decision compares with the committed code.
      const commitOrder = vi.mocked(commitAll).mock.invocationCallOrder;
      expect(Math.min(...commitOrder)).toBeLessThan(
        decideAutomaticProofSpy.mock.invocationCallOrder[0]!
      );
      expect(logSpy).toHaveBeenCalledWith(
        'Skipping proof generation: the result is current and not Failed.'
      );
      expect(runProofWithFixesSpy).not.toHaveBeenCalled();
      expect(autoUploadArtifactsToPrSpy).not.toHaveBeenCalled();
    });

    test('runs proof and logs the reason when the result is stale', async () => {
      await usePlan({});
      decideAutomaticProofSpy.mockResolvedValue({
        skip: false,
        reason: 'the result is stale: src/a.ts',
      });
      await runAgent();
      expect(logSpy).toHaveBeenCalledWith(
        'Running proof generation: the result is stale: src/a.ts.'
      );
      expect(runProofWithFixesSpy).toHaveBeenCalledTimes(1);
    });

    test.each([
      undefined,
      { mode: 'never', instructions: 'Run it.' },
      { mode: 'after-completion' },
    ])('does not run proof with the config %j', async (proofGeneration) => {
      await usePlan({ config: { proofGeneration } });
      await runAgent();
      expect(runProofWithFixesSpy).not.toHaveBeenCalled();
      expect(handleReviewCommandSpy).not.toHaveBeenCalled();
      expect(await readStatus()).toBe('done');
    });
  });

  describe('finalization timestamps and manual mode', () => {
    test('after-review mode runs docs when final review is clean', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 0',
            description: 'Already done',
            done: true,
          },
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        updateDocs: { mode: 'after-review' },
      });

      handleReviewCommandSpy.mockResolvedValue({ tasksAppended: 0, issuesSaved: 0 });

      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          tasks: [
            {
              title: 'Task 0',
              description: 'Already done',
              done: true,
            },
            {
              title: 'Task 1',
              description: 'First task',
              steps: [{ prompt: 'Do task 1', done: true }],
              done: true,
            },
          ],
        });
      });

      const options = { log: false, nonInteractive: true } as any;
      await timAgent(1, options, {});

      expect(runUpdateDocsSpy).toHaveBeenCalledTimes(1);
      expect(runUpdateLessonsSpy).not.toHaveBeenCalled();

      const finalContent = await fs.readFile(planFile, 'utf-8');
      const finalPlan = yaml.parse(finalContent.replace(/^#.*\n/, ''));
      expect(finalPlan.docsUpdatedAt).toBeDefined();
      expect(finalPlan.lessonsAppliedAt).toBeUndefined();
    });

    test('after-review mode runs docs when final review is skipped', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        updateDocs: { mode: 'after-review' },
      });

      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          tasks: [
            {
              title: 'Task 1',
              description: 'First task',
              steps: [{ prompt: 'Do task 1', done: true }],
              done: true,
            },
          ],
        });
      });

      const options = { log: false, nonInteractive: true } as any;
      await timAgent(1, options, {});

      expect(handleReviewCommandSpy).not.toHaveBeenCalled();
      expect(runUpdateDocsSpy).toHaveBeenCalledTimes(1);
      expect(runUpdateLessonsSpy).not.toHaveBeenCalled();

      const finalContent = await fs.readFile(planFile, 'utf-8');
      const finalPlan = yaml.parse(finalContent.replace(/^#.*\n/, ''));
      expect(finalPlan.docsUpdatedAt).toBeDefined();
      expect(finalPlan.lessonsAppliedAt).toBeUndefined();
    });

    test('after-review mode runs docs when final review saves issues', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 0',
            description: 'Already done',
            done: true,
          },
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        updateDocs: { mode: 'after-review' },
      });

      handleReviewCommandSpy.mockResolvedValue({ tasksAppended: 0, issuesSaved: 2 });

      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          tasks: [
            {
              title: 'Task 0',
              description: 'Already done',
              done: true,
            },
            {
              title: 'Task 1',
              description: 'First task',
              steps: [{ prompt: 'Do task 1', done: true }],
              done: true,
            },
          ],
        });
      });

      const options = { log: false, nonInteractive: true } as any;
      await timAgent(1, options, {});

      expect(runUpdateDocsSpy).toHaveBeenCalledTimes(1);
      expect(runUpdateLessonsSpy).not.toHaveBeenCalled();

      const finalContent = await fs.readFile(planFile, 'utf-8');
      const finalPlan = yaml.parse(finalContent.replace(/^#.*\n/, ''));
      expect(finalPlan.status).toBe('needs_review');
      expect(finalPlan.docsUpdatedAt).toBeDefined();
      expect(finalPlan.lessonsAppliedAt).toBeUndefined();
    });

    test('docsUpdatedAt is set after successful runUpdateDocs in after-completion mode', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        updateDocs: { mode: 'after-completion' },
      });

      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          tasks: [
            {
              title: 'Task 1',
              description: 'First task',
              steps: [{ prompt: 'Do task 1', done: true }],
              done: true,
            },
          ],
        });
      });

      const options = { log: false, nonInteractive: true, finalReview: false } as any;
      const globalCliOptions = {};

      await timAgent(1, options, globalCliOptions);

      expect(runUpdateDocsSpy).toHaveBeenCalledTimes(1);

      const finalContent = await fs.readFile(planFile, 'utf-8');
      const finalPlan = yaml.parse(finalContent.replace(/^#.*\n/, ''));
      expect(finalPlan.docsUpdatedAt).toBeDefined();
      expect(new Date(finalPlan.docsUpdatedAt).toISOString()).toBe(finalPlan.docsUpdatedAt);
    });

    test('docsUpdatedAt is set after successful runUpdateDocs in after-iteration mode', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
          {
            title: 'Task 2',
            description: 'Second task',
            steps: [{ prompt: 'Do task 2', done: false }],
          },
        ],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        updateDocs: { mode: 'after-iteration' },
      });

      let callCount = 0;
      executorExecuteSpy.mockImplementation(async () => {
        callCount++;
        if (callCount === 1) {
          await writePlanAsOrchestrator({
            tasks: [
              {
                title: 'Task 1',
                description: 'First task',
                steps: [{ prompt: 'Do task 1', done: true }],
                done: true,
              },
              {
                title: 'Task 2',
                description: 'Second task',
                steps: [{ prompt: 'Do task 2', done: false }],
              },
            ],
          });
        } else {
          await writePlanAsOrchestrator({
            tasks: [
              {
                title: 'Task 1',
                description: 'First task',
                steps: [{ prompt: 'Do task 1', done: true }],
                done: true,
              },
              {
                title: 'Task 2',
                description: 'Second task',
                steps: [{ prompt: 'Do task 2', done: true }],
                done: true,
              },
            ],
          });
        }
      });

      const options = { log: false, nonInteractive: true, finalReview: false } as any;
      const globalCliOptions = {};

      await timAgent(1, options, globalCliOptions);

      expect(runUpdateDocsSpy).toHaveBeenCalled();

      const finalContent = await fs.readFile(planFile, 'utf-8');
      const finalPlan = yaml.parse(finalContent.replace(/^#.*\n/, ''));
      expect(finalPlan.docsUpdatedAt).toBeDefined();
      expect(new Date(finalPlan.docsUpdatedAt).toISOString()).toBe(finalPlan.docsUpdatedAt);
    });

    test('batch mode does not automatically apply lessons after completion', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        updateDocs: { mode: 'after-completion' },
      });

      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          tasks: [
            {
              title: 'Task 1',
              description: 'First task',
              steps: [{ prompt: 'Do task 1', done: true }],
              done: true,
            },
          ],
        });
      });

      const options = { log: false, nonInteractive: true, finalReview: false } as any;
      const globalCliOptions = {};

      await timAgent(1, options, globalCliOptions);

      expect(runUpdateDocsSpy).toHaveBeenCalledTimes(1);
      expect(runUpdateLessonsSpy).not.toHaveBeenCalled();

      const finalContent = await fs.readFile(planFile, 'utf-8');
      const finalPlan = yaml.parse(finalContent.replace(/^#.*\n/, ''));
      expect(finalPlan.lessonsAppliedAt).toBeUndefined();
    });

    test('manual mode skips docs', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: false }],
          },
        ],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        updateDocs: { mode: 'manual' },
      });

      executorExecuteSpy.mockImplementation(async () => {
        await writePlanAsOrchestrator({
          tasks: [
            {
              title: 'Task 1',
              description: 'First task',
              steps: [{ prompt: 'Do task 1', done: true }],
              done: true,
            },
          ],
        });
      });

      const options = { log: false, nonInteractive: true, finalReview: false } as any;
      const globalCliOptions = {};

      await timAgent(1, options, globalCliOptions);

      expect(runUpdateDocsSpy).not.toHaveBeenCalled();
      expect(runUpdateLessonsSpy).not.toHaveBeenCalled();

      const finalContent = await fs.readFile(planFile, 'utf-8');
      const finalPlan = yaml.parse(finalContent.replace(/^#.*\n/, ''));
      expect(finalPlan.docsUpdatedAt).toBeUndefined();
      expect(finalPlan.lessonsAppliedAt).toBeUndefined();
    });
  });

  describe('integration with existing agent functionality', () => {
    test('batch mode respects no-log option', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: true }],
            done: true,
          },
        ],
      });

      const options = { log: false, nonInteractive: true } as any;
      const globalCliOptions = {};

      await timAgent(1, options, globalCliOptions);

      // Should not have opened log file
      expect(openLogFileSpy).not.toHaveBeenCalled();
    });

    test('batch mode opens and closes log file when logging enabled', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: true }],
            done: true,
          },
        ],
      });

      const options = {};
      const globalCliOptions = {};

      await timAgent(1, options, globalCliOptions);

      // Should have opened and closed log file
      expect(openLogFileSpy).toHaveBeenCalled();
      expect(closeLogFileSpy).toHaveBeenCalled();
    });

    test('batch mode uses correct executor from options', async () => {
      await createPlanFile({
        status: 'needs_review',
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: true }],
            done: true,
          },
        ],
      });

      const customExecutor = { execute: vi.fn(), filePathPrefix: '/custom/' };
      buildExecutorAndLogSpy.mockReturnValueOnce(customExecutor);

      const options = { orchestrator: 'custom-executor', log: false } as any;
      const globalCliOptions = {};

      await timAgent(1, options, globalCliOptions);

      // Should have built executor with the custom orchestrator name
      expect(buildExecutorAndLogSpy).toHaveBeenCalledWith(
        'custom-executor',
        expect.any(Object),
        expect.any(Object)
      );
    });

    test('batch mode uses correct model from options', async () => {
      await createPlanFile({
        tasks: [
          {
            title: 'Task 1',
            description: 'First task',
            steps: [{ prompt: 'Do task 1', done: true }],
            done: true,
          },
        ],
      });

      const options = { model: 'custom-model', log: false } as any;
      const globalCliOptions = {};

      await timAgent(1, options, globalCliOptions);

      // Should have passed custom model to executor options
      expect(buildExecutorAndLogSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          model: 'custom-model',
        }),
        expect.any(Object)
      );
    });
  });

  describe('auto-create PR hook in agent completion', () => {
    // Helper to create a plan that starts in_progress with a pending task. The executor mock
    // completes the task, which triggers batch mode to transition the plan to the completion status.
    // This mirrors a real agent run where the plan starts in_progress and transitions to done/needs_review.
    const pendingTask = {
      title: 'Task 1',
      description: 'A pending task',
      steps: [{ prompt: 'Do the task', done: false }],
    };

    const completedTask = {
      title: 'Task 1',
      description: 'A pending task',
      steps: [{ prompt: 'Do the task', done: true }],
      done: true,
    };

    // Executor mock that marks all tasks done so batch mode transitions the plan to completion status
    function mockExecutorCompletingTasks(branch: string) {
      executorExecuteSpy.mockImplementationOnce(async () => {
        await writePlanAsOrchestrator({
          status: 'in_progress',
          branch,
          tasks: [completedTask],
        });
      });
    }

    // Keep a pre-done task for negative/skip tests that just verify the hook is NOT called.
    // These tests don't need realistic transitions since they only verify skipping behavior.
    const donePlanTask = {
      title: 'Task 1',
      description: 'Already done task',
      done: true,
    };

    test('calls autoCreatePrForPlan after plan transitions from in_progress to done via executor', async () => {
      await createPlanFile({
        status: 'in_progress',
        branch: 'feature/my-branch',
        tasks: [pendingTask],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        planAutocompleteStatus: 'done',
        prCreation: { autoCreatePr: 'done' },
      });

      mockExecutorCompletingTasks('feature/my-branch');

      const options = { log: false, nonInteractive: true, finalReview: false } as any;
      await timAgent(1, options, {});

      expect(autoCreatePrForPlanSpy).toHaveBeenCalledTimes(1);
      expect(autoCreatePrForPlanSpy).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'done', branch: 'feature/my-branch' }),
        planFile,
        expect.objectContaining({ terminalInput: false })
      );
    });

    test('runs PR stacking after proof upload when the threshold is configured', async () => {
      await createPlanFile({
        uuid: 'stack-plan',
        status: 'in_progress',
        branch: 'feature/my-branch',
        tasks: [pendingTask],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        planAutocompleteStatus: 'done',
        prCreation: { autoCreatePr: 'done' },
        proofGeneration: {
          mode: 'after-completion',
          instructions: 'Capture proof artifacts.',
        },
        prStacking: { autoStack: true, minChangedLines: 400 },
      });
      autoCreatePrForPlanSpy.mockResolvedValue('https://github.com/acme/repo/pull/20');
      executorExecuteSpy.mockImplementationOnce(async () => {
        await writePlanAsOrchestrator({
          uuid: 'stack-plan',
          status: 'in_progress',
          branch: 'feature/my-branch',
          tasks: [completedTask],
        });
      });

      await timAgent(1, { log: false, nonInteractive: true, finalReview: false } as any, {});

      expect(autoUploadArtifactsToPrSpy).toHaveBeenCalledTimes(1);
      expect(runPrStackingSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          mainPrUrl: 'https://github.com/acme/repo/pull/20',
          plan: expect.objectContaining({ branch: 'feature/my-branch' }),
          terminalInput: false,
        })
      );
      expect(autoUploadArtifactsToPrSpy.mock.invocationCallOrder[0]).toBeLessThan(
        runPrStackingSpy.mock.invocationCallOrder[0]!
      );
    });

    test('does not inspect or stack a PR when minChangedLines is absent', async () => {
      await createPlanFile({
        status: 'in_progress',
        branch: 'feature/my-branch',
        tasks: [pendingTask],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        planAutocompleteStatus: 'done',
        prCreation: { autoCreatePr: 'done' },
        prStacking: { autoStack: true, executor: 'codex-cli' },
      });
      autoCreatePrForPlanSpy.mockResolvedValue('https://github.com/acme/repo/pull/20');
      mockExecutorCompletingTasks('feature/my-branch');

      await timAgent(1, { log: false, nonInteractive: true, finalReview: false } as any, {});

      expect(detectExistingPrUrlSpy).not.toHaveBeenCalled();
      expect(runPrStackingSpy).not.toHaveBeenCalled();
    });

    test.each([undefined, false])(
      'does not inspect or stack a PR when autoStack is %s',
      async (autoStack: boolean | undefined): Promise<void> => {
        await createPlanFile({
          status: 'needs_review',
          branch: 'feature/my-branch',
          tasks: [donePlanTask],
        });
        loadEffectiveConfigSpy.mockResolvedValue({
          models: { execution: 'test-model' },
          postApplyCommands: [],
          prStacking: { autoStack, minChangedLines: 400 },
        });
        await timAgent(1, { log: false, nonInteractive: true, finalReview: false } as any, {});
        expect(detectExistingPrUrlSpy).not.toHaveBeenCalled();
        expect(runPrStackingSpy).not.toHaveBeenCalled();
      }
    );

    test('detects an existing main PR before stacking when auto-create is disabled', async () => {
      await createPlanFile({
        status: 'needs_review',
        branch: 'feature/my-branch',
        tasks: [donePlanTask],
      });
      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        prStacking: { autoStack: true, minChangedLines: 400 },
      });
      detectExistingPrUrlSpy.mockResolvedValue('https://github.com/acme/repo/pull/20');

      await timAgent(1, { log: false, nonInteractive: true, finalReview: false } as any, {});

      expect(detectExistingPrUrlSpy).toHaveBeenCalledWith('feature/my-branch', tempDir);
      expect(runPrStackingSpy).toHaveBeenCalledTimes(1);
    });

    describe('draft preparation request', () => {
      const MAIN_PR = 'https://github.com/acme/repo/pull/20';
      const LOWER_PR = 'https://github.com/acme/repo/pull/21';

      async function runFinishedPlan(config: Record<string, unknown>): Promise<void> {
        await createPlanFile({
          status: 'needs_review',
          branch: 'feature/my-branch',
          tasks: [donePlanTask],
        });
        loadEffectiveConfigSpy.mockResolvedValue({
          models: { execution: 'test-model' },
          postApplyCommands: [],
          ...config,
        });
        await timAgent(1, { log: false, nonInteractive: true, finalReview: false } as any, {});
      }

      function expectRequest(prUrls: string[] | null): void {
        expect(requestDraftPreparationSpy).toHaveBeenCalledTimes(1);
        expect(requestDraftPreparationSpy).toHaveBeenCalledWith({
          plan: expect.objectContaining({ status: 'needs_review', branch: 'feature/my-branch' }),
          prUrls,
          baseDir: tempDir,
        });
      }

      test('has all PRs of the split, after the split', async () => {
        detectExistingPrUrlSpy.mockResolvedValue(MAIN_PR);
        runPrStackingSpy.mockResolvedValue({
          ran: true,
          changedLines: 500,
          prUrls: [MAIN_PR, LOWER_PR],
        });
        await runFinishedPlan({ prStacking: { autoStack: true, minChangedLines: 400 } });

        expectRequest([MAIN_PR, LOWER_PR]);
        expect(runPrStackingSpy.mock.invocationCallOrder[0]).toBeLessThan(
          requestDraftPreparationSpy.mock.invocationCallOrder[0]!
        );
      });

      test('has only the original PR when the split fails', async () => {
        detectExistingPrUrlSpy.mockResolvedValue(MAIN_PR);
        runPrStackingSpy.mockRejectedValueOnce(new Error('force push failed'));
        await runFinishedPlan({ prStacking: { autoStack: true, minChangedLines: 400 } });
        expectRequest([MAIN_PR]);
      });

      test('has no PR when the run did not find one', async () => {
        await runFinishedPlan({});
        expectRequest(null);
      });

      test('is not made in the squash-rebase workflow', async () => {
        // The test executor does not finalize the branch, so the squash-rebase step reports
        // its failure to the caller.
        await expect(runFinishedPlan({ developmentWorkflow: 'squash-rebase' })).rejects.toThrow(
          'Plan branch finalization failed.'
        );
        expect(requestDraftPreparationSpy).not.toHaveBeenCalled();
      });
    });

    test('treats PR stacking failure as non-fatal', async () => {
      await createPlanFile({
        status: 'needs_review',
        branch: 'feature/my-branch',
        tasks: [donePlanTask],
      });
      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        prStacking: { autoStack: true, minChangedLines: 400 },
      });
      detectExistingPrUrlSpy.mockResolvedValue('https://github.com/acme/repo/pull/20');
      runPrStackingSpy.mockRejectedValueOnce(new Error('force push failed'));

      await expect(
        timAgent(1, { log: false, nonInteractive: true, finalReview: false } as any, {})
      ).resolves.toBeUndefined();

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Failed to split pull request into a stack')
      );
    });

    test('calls autoCreatePrForPlan when config is always and plan transitions to needs_review', async () => {
      await createPlanFile({
        status: 'in_progress',
        branch: 'feature/my-branch',
        tasks: [pendingTask],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        // planAutocompleteStatus defaults to 'needs_review'
        prCreation: { autoCreatePr: 'always' },
      });

      mockExecutorCompletingTasks('feature/my-branch');

      const options = { log: false, nonInteractive: true, finalReview: false } as any;
      await timAgent(1, options, {});

      expect(autoCreatePrForPlanSpy).toHaveBeenCalledTimes(1);
      expect(autoCreatePrForPlanSpy).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'needs_review', branch: 'feature/my-branch' }),
        planFile,
        expect.objectContaining({ terminalInput: false })
      );
    });

    test('calls autoCreatePrForPlan when config is needs_review and plan transitions to needs_review', async () => {
      await createPlanFile({
        status: 'in_progress',
        branch: 'feature/my-branch',
        tasks: [pendingTask],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        // planAutocompleteStatus defaults to 'needs_review'
        prCreation: { autoCreatePr: 'needs_review' },
      });

      mockExecutorCompletingTasks('feature/my-branch');

      const options = { log: false, nonInteractive: true, finalReview: false } as any;
      await timAgent(1, options, {});

      expect(autoCreatePrForPlanSpy).toHaveBeenCalledTimes(1);
    });

    test('does NOT call autoCreatePrForPlan when config is never (default)', async () => {
      await createPlanFile({
        status: 'needs_review',
        branch: 'feature/my-branch',
        tasks: [donePlanTask],
      });

      // Default config — no prCreation.autoCreatePr
      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
      });

      const options = { log: false, nonInteractive: true, finalReview: false } as any;
      await timAgent(1, options, {});

      expect(autoCreatePrForPlanSpy).not.toHaveBeenCalled();
    });

    test('does NOT call autoCreatePrForPlan when config is done but plan status is needs_review', async () => {
      await createPlanFile({
        status: 'needs_review',
        branch: 'feature/my-branch',
        tasks: [donePlanTask],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        prCreation: { autoCreatePr: 'done' },
      });

      const options = { log: false, nonInteractive: true, finalReview: false } as any;
      await timAgent(1, options, {});

      expect(autoCreatePrForPlanSpy).not.toHaveBeenCalled();
    });

    test('does NOT call autoCreatePrForPlan when config is needs_review but plan status is done', async () => {
      await createPlanFile({
        status: 'done',
        branch: 'feature/my-branch',
        tasks: [donePlanTask],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        prCreation: { autoCreatePr: 'needs_review' },
      });

      const options = { log: false, nonInteractive: true, finalReview: false } as any;
      await timAgent(1, options, {});

      expect(autoCreatePrForPlanSpy).not.toHaveBeenCalled();
    });

    test('auto-create failure is non-fatal — agent completes and warn is called', async () => {
      await createPlanFile({
        status: 'in_progress',
        branch: 'feature/my-branch',
        tasks: [pendingTask],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        // planAutocompleteStatus defaults to 'needs_review', always matches it
        prCreation: { autoCreatePr: 'always' },
      });

      mockExecutorCompletingTasks('feature/my-branch');
      autoCreatePrForPlanSpy.mockRejectedValueOnce(new Error('gh: command not found'));

      const options = { log: false, nonInteractive: true, finalReview: false } as any;

      // Should not throw — failure is non-fatal
      await timAgent(1, options, {});

      expect(autoCreatePrForPlanSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to auto-create PR'));
    });

    test('does NOT call autoCreatePrForPlan when isShuttingDown is true during execution', async () => {
      await createPlanFile({
        status: 'in_progress',
        branch: 'feature/my-branch',
        tasks: [pendingTask],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        prCreation: { autoCreatePr: 'always' },
      });

      // Executor triggers shutdown instead of completing tasks
      executorExecuteSpy.mockImplementationOnce(async () => {
        setShuttingDown(130);
      });

      const originalExit = process.exit;
      process.exit = ((code?: number) => {
        throw new Error(`process.exit(${code})`);
      }) as typeof process.exit;

      try {
        await expect(
          timAgent(1, { log: false, nonInteractive: true, finalReview: false } as any, {})
        ).rejects.toThrow('process.exit(130)');
      } finally {
        process.exit = originalExit;
      }

      expect(autoCreatePrForPlanSpy).not.toHaveBeenCalled();
    });

    test('does NOT call autoCreatePrForPlan when executor threw an error', async () => {
      await createPlanFile({
        status: 'in_progress',
        branch: 'feature/my-branch',
        tasks: [pendingTask],
      });

      loadEffectiveConfigSpy.mockResolvedValue({
        models: { execution: 'test-model' },
        postApplyCommands: [],
        prCreation: { autoCreatePr: 'always' },
      });

      // Executor throws an error — executionError is set, auto-create is skipped
      executorExecuteSpy.mockRejectedValueOnce(new Error('Executor crashed'));

      const options = { log: false, nonInteractive: true, finalReview: false } as any;
      await expect(timAgent(1, options, {})).rejects.toThrow();

      expect(autoCreatePrForPlanSpy).not.toHaveBeenCalled();
    });
  });
});
