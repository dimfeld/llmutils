import { describe, test, expect, vi, afterEach, beforeEach } from 'vitest';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';

let tempDir: string;
let currentTestPlanFile = '';

vi.mock('../../configLoader.js', () => ({
  loadEffectiveConfig: vi.fn(async () => ({ models: {}, postApplyCommands: [] })),
  loadGlobalConfigForNotifications: vi.fn(async () => ({})),
}));

vi.mock('../../summary/collector.js', () => ({
  SummaryCollector: class {
    recordExecutionStart = vi.fn(() => {});
    recordExecutionEnd = vi.fn(() => {});
    addStepResult = vi.fn(() => {});
    addError = vi.fn(() => {});
    trackFileChanges = vi.fn(async () => {});
    getExecutionSummary = vi.fn(() => ({ steps: [], changedFiles: [], errors: [] }));
    setBatchIterations = vi.fn(() => {});
  },
}));

vi.mock('../../summary/display.js', () => ({
  writeOrDisplaySummary: vi.fn(async () => {}),
  formatExecutionSummaryToLines: vi.fn(() => []),
  displayExecutionSummary: vi.fn(() => {}),
}));

vi.mock('../../../common/git.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../common/git.js')>()),
  getGitRoot: vi.fn(async () => tempDir),
  getWorkingCopyStatus: vi.fn(async () => ({ hasChanges: false, checkFailed: false, output: '' })),
}));

vi.mock('../../plan_materialize.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../plan_materialize.js')>()),
  syncMaterializedPlan: vi.fn(async () => {}),
  materializePlan: vi.fn(async () => currentTestPlanFile),
  withPlanAutoSync: vi.fn(async (_id: unknown, _root: unknown, fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../../reference_artifacts.js', () => ({
  tryMaterializeReferenceArtifactPathsForExecution: vi.fn(async () => []),
}));

vi.mock('../../prompt_builder.js', () => ({
  buildExecutionPromptWithoutSteps: vi.fn(async () => 'PROMPT'),
}));

vi.mock('../../executors/index.js', () => ({
  buildExecutorAndLog: vi.fn(() => ({
    filePathPrefix: '',
    prepareStepOptions: () => ({}),
    execute: async () => ({
      content: 'FAILED: Something is impossible\nProblems:\n- details',
      success: false,
      failureDetails: {
        requirements: '',
        problems: 'details',
        sourceAgent: 'implementer',
      },
    }),
  })),
  DEFAULT_EXECUTOR: 'codex_cli',
  defaultModelForExecutor: vi.fn(() => undefined),
}));

vi.mock('../../../logging.js', () => ({
  boldMarkdownHeaders: (s: string) => s,
  openLogFile: vi.fn(() => {}),
  closeLogFile: vi.fn(() => {}),
  log: vi.fn(() => {}),
  error: vi.fn(() => {}),
  warn: vi.fn(() => {}),
  debugLog: vi.fn(() => {}),
  sendStructured: vi.fn(() => {}),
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
    resolvePlanFile: vi.fn(async (p: string) => p),
    readPlanFile: vi.fn(async (filePath: string) => {
      const { readFile } = await import('node:fs/promises');
      const content = await readFile(filePath, 'utf-8');
      const yaml = await import('yaml');
      const stripped = content.replace(/^---\n/, '').replace(/\n---\n[\s\S]*$/, '');
      return yaml.default.parse(stripped);
    }),
    writePlanFile: vi.fn(async () => {}),
    generatePlanFileContent: vi.fn(() => ''),
    resolvePlanByNumericId: vi.fn(async () => ({
      plan: { id: 1, title: 'P', status: 'pending', tasks: [] },
      planPath: '',
    })),
    writePlanToDb: vi.fn(async () => {}),
    setPlanStatus: vi.fn(async () => {}),
    setPlanStatusById: vi.fn(async () => {}),
    isTaskDone: vi.fn(() => false),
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

vi.mock('../../workspace/workspace_roundtrip.js', () => ({
  prepareWorkspaceRoundTrip: vi.fn(async () => null),
  runPostExecutionWorkspaceSync: vi.fn(async () => {}),
  runPreExecutionWorkspaceSync: vi.fn(async () => {}),
  materializePlansForExecution: vi.fn(async () => undefined),
}));

vi.mock('../../workspace/workspace_setup.js', () => ({
  setupWorkspace: vi.fn(async (_opts: any, baseDir: string) => ({
    baseDir,
    planFile: currentTestPlanFile,
    branchCreatedDuringSetup: false,
  })),
}));

describe('timAgent - failure handling', () => {
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-failure-'));
    await fs.mkdir(path.join(tempDir, 'tasks'), { recursive: true });
  });

  afterEach(async () => {
    vi.clearAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('executor failure stops the loop and marks the plan needs_attention', async () => {
    const planFile = path.join(tempDir, 'tasks', 'p.yml');
    currentTestPlanFile = planFile;
    const content = `---\nid: 1\ntitle: P\ngoal: G\ndetails: D\nstatus: in_progress\ntasks: []\n---\n`;
    await fs.writeFile(planFile, content);

    const { timAgent } = await import('./agent.js');
    await expect(timAgent(1, { summary: true, log: false }, {})).rejects.toThrow(
      'Agent stopped due to error.'
    );

    const { writePlanToDb } = await import('../../plans.js');
    expect(writePlanToDb).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'needs_attention' }),
      expect.anything()
    );
  });
});
