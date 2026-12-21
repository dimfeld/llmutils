import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import yaml from 'yaml';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { nonSyncedUpsertPlan } from '../db/plan.js';
import { getOrCreateProject } from '../db/project.js';
import { recordWorkspace } from '../db/workspace.js';
import { acquireWorkspaceLock } from '../db/workspace_lock.js';

// Mock logging functions
vi.mock('../../logging.js', () => ({
  log: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
}));

// Mock chalk to avoid ANSI codes in tests
vi.mock('chalk', () => {
  const chalkMock = (str: string) => str;
  return {
    default: {
      green: chalkMock,
      yellow: chalkMock,
      red: chalkMock,
      redBright: chalkMock,
      gray: chalkMock,
      bold: chalkMock,
      dim: chalkMock,
      cyan: chalkMock,
      white: chalkMock,
      magenta: chalkMock,
      blue: chalkMock,
      rgb: () => chalkMock,
      strikethrough: {
        gray: chalkMock,
      },
    },
  };
});

vi.mock('table', () => ({
  table: vi.fn((data: any[]) => {
    return data.map((row: any[]) => row.join('\t')).join('\n');
  }),
}));

// Mock config loader
vi.mock('../configLoader.js', () => ({
  loadEffectiveConfig: vi.fn(),
}));

// Mock git helpers
vi.mock('../../common/git.js', () => ({
  getGitRoot: vi.fn(),
}));

vi.mock('../assignments/workspace_identifier.ts', () => ({
  getRepositoryIdentity: vi.fn(),
}));

import { handleReadyCommand } from './ready.js';
import type { PlanSchema } from '../planSchema.js';
import { log as mockLogFn, error as mockErrorFn, warn as mockWarnFn } from '../../logging.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { getGitRoot } from '../../common/git.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';

const mockLog = vi.mocked(mockLogFn);
const mockError = vi.mocked(mockErrorFn);
const mockWarn = vi.mocked(mockWarnFn);
const mockTable = vi.mocked((await import('table')).table);

describe('handleReadyCommand', () => {
  let tempDir: string;
  let tasksDir: string;
  let repoDir: string;
  let configDir: string;
  let repositoryId: string;
  let originalEnv: Partial<Record<string, string>>;
  let currentConfigPath: string | undefined;

  beforeEach(async () => {
    // Clear mocks
    vi.clearAllMocks();

    // Clear plan cache

    // Create temporary directory
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-ready-test-'));
    repoDir = path.join(tempDir, 'repo');
    tasksDir = path.join(repoDir, 'tasks');
    configDir = path.join(tempDir, 'config');
    await fs.mkdir(tasksDir, { recursive: true });
    await fs.mkdir(configDir, { recursive: true });
    originalEnv = {
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      APPDATA: process.env.APPDATA,
    };
    process.env.XDG_CONFIG_HOME = configDir;
    delete process.env.APPDATA;
    closeDatabaseForTesting();
    repositoryId = 'ready-tests';
    currentConfigPath = undefined;

    vi.mocked(loadEffectiveConfig).mockResolvedValue({
      paths: {
        tasks: tasksDir,
      },
    } as any);
    vi.mocked(getGitRoot).mockResolvedValue(repoDir);
    vi.mocked(getRepositoryIdentity).mockResolvedValue({
      repositoryId,
      remoteUrl: 'https://example.com/repo.git',
      gitRoot: repoDir,
    });
  });

  afterEach(async () => {
    closeDatabaseForTesting();
    vi.clearAllMocks();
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
    // Clean up filesystem
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  // Helper function to create command object
  function createCommand() {
    return {
      parent: {
        opts: () => ({ config: currentConfigPath }),
      },
    };
  }

  // Helper function to create a plan
  async function createPlan(plan: PlanSchema, options?: { syncDb?: boolean }) {
    const filename = path.join(tasksDir, `${plan.id}-test.yml`);
    await fs.writeFile(filename, `---\n${yaml.stringify(plan)}---\n`);
    if (options?.syncDb !== false) {
      upsertDbPlan({
        ...plan,
        uuid: plan.uuid ?? `plan-${plan.id}`,
      });
    }
  }

  function upsertDbPlan(plan: PlanSchema) {
    if (typeof plan.id !== 'number' || !plan.uuid) {
      throw new Error('DB test plans must include numeric id and uuid');
    }

    const db = getDatabase();
    const project = getOrCreateProject(db, repositoryId, {
      origin: 'created',
      remoteUrl: 'https://example.com/repo.git',
      lastGitRoot: repoDir,
    });

    nonSyncedUpsertPlan(db, project.id, {
      uuid: plan.uuid,
      planId: plan.id,
      title: plan.title ?? null,
      goal: plan.goal ?? null,
      details: plan.details ?? null,
      sourceCreatedAt: plan.createdAt ?? null,
      sourceUpdatedAt: plan.updatedAt ?? null,
      status: plan.status,
      priority: plan.priority ?? null,
      branch: plan.branch ?? null,
      simple: typeof plan.simple === 'boolean' ? plan.simple : null,
      planGeneratedAt: plan.planGeneratedAt,
      tdd: typeof plan.tdd === 'boolean' ? plan.tdd : null,
      discoveredFrom: plan.discoveredFrom ?? null,
      issue: plan.issue ?? null,
      pullRequest: plan.pullRequest ?? null,
      assignedTo: plan.assignedTo ?? null,
      baseBranch: plan.baseBranch ?? null,
      parentUuid:
        typeof plan.parent === 'number'
          ? `plan-${plan.parent}`
          : plan.references?.[`${plan.parent}`],
      epic: plan.epic === true,
      filename: `${plan.id}-test.yml`,
      tasks: plan.tasks ?? [],
      dependencyUuids: (plan.dependencies ?? []).map((dependencyId) => `plan-${dependencyId}`),
      tags: plan.tags ?? [],
    });
  }

  /** Records a workspace whose plan_id names the plan, optionally with a lock. */
  function recordPlanWorkspace(
    planId: number,
    workspacePath: string,
    lock?: 'persistent' | 'stale-pid'
  ): void {
    const db = getDatabase();
    const project = getOrCreateProject(db, repositoryId, {
      origin: 'created',
      remoteUrl: 'https://example.com/repo.git',
    });
    const workspace = recordWorkspace(db, {
      projectId: project.id,
      workspacePath,
      taskId: `task-${workspacePath}`,
      planId: String(planId),
    });
    if (lock === 'persistent') {
      acquireWorkspaceLock(db, workspace.id, {
        lockType: 'persistent',
        hostname: 'test-host',
        command: 'tim agent',
      });
    } else if (lock === 'stale-pid') {
      // A PID that is not alive makes the lock stale.
      acquireWorkspaceLock(db, workspace.id, {
        lockType: 'pid',
        pid: 999_999_999,
        hostname: 'test-host',
        command: 'tim agent',
      });
    }
  }

  async function runReady(options: any, command: any) {
    await handleReadyCommand(options, command);
  }

  // Test 1: Shows all ready pending plans
  test('shows all ready pending plans', async () => {
    // Create 2 pending plans with tasks and no dependencies
    await createPlan({
      id: 1,
      goal: 'First pending plan',
      status: 'pending',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    await createPlan({
      id: 2,
      goal: 'Second pending plan',
      status: 'pending',
      priority: 'high',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    const options = {};
    const command = createCommand();

    await runReady(options, command);

    // Verify both plans appear in output
    const logCalls = mockLog.mock.calls.map((call) => call[0]);
    const logOutput = logCalls.join('\n');

    expect(logOutput).toContain('Ready Plans (2)');
    expect(logOutput).toContain('[1]');
    expect(logOutput).toContain('First pending plan');
    expect(logOutput).toContain('[2]');
    expect(logOutput).toContain('Second pending plan');
  });

  test('planned filter includes timestamped taskless plans and legacy plans with tasks', async () => {
    await createPlan({
      id: 10,
      title: 'Planned without tasks',
      status: 'pending',
      tasks: [],
      planGeneratedAt: '2026-01-01T00:00:00.000Z',
    });
    await createPlan({
      id: 11,
      title: 'Legacy planned plan',
      status: 'pending',
      tasks: [{ title: 'Legacy task', description: '', done: false }],
    });
    await createPlan({ id: 12, title: 'Stub', status: 'pending', tasks: [] });

    await runReady({ planned: true }, createCommand());
    const plannedOutput = mockLog.mock.calls.map((call) => call[0]).join('\n');
    expect(plannedOutput).toContain('Planned without tasks');
    expect(plannedOutput).toContain('Planned: yes');
    expect(plannedOutput).toContain('Legacy planned plan');
    expect(plannedOutput).not.toContain('Stub');

    vi.clearAllMocks();
    await runReady({ hasTasks: true }, createCommand());
    const aliasOutput = mockLog.mock.calls.map((call) => call[0]).join('\n');
    expect(aliasOutput).toContain('Planned without tasks');
    expect(aliasOutput).toContain('Legacy planned plan');
    expect(aliasOutput).not.toContain('Stub');
  });

  test('ready JSON reports planned and needsGenerate from the planned state', async () => {
    await createPlan({
      id: 13,
      title: 'Planned without tasks',
      status: 'pending',
      tasks: [],
      planGeneratedAt: '2026-01-01T00:00:00.000Z',
    });
    await createPlan({ id: 14, title: 'Stub', status: 'pending', tasks: [] });

    await runReady({ format: 'json' }, createCommand());

    const result = JSON.parse(String(mockLog.mock.calls[0]?.[0]));
    expect(result.plans).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 13, planned: true, needsGenerate: false }),
        expect.objectContaining({ id: 14, planned: false, needsGenerate: true }),
      ])
    );
  });

  // Test 2: Shows all ready in_progress plans
  test('shows all ready in_progress plans', async () => {
    await createPlan({
      id: 1,
      goal: 'In progress plan',
      status: 'in_progress',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    const options = {};
    const command = createCommand();

    await runReady(options, command);

    const logCalls = mockLog.mock.calls.map((call) => call[0]);
    const logOutput = logCalls.join('\n');

    expect(logOutput).toContain('Ready Plans (1)');
    expect(logOutput).toContain('[1]');
    expect(logOutput).toContain('In progress plan');
    expect(logOutput).toContain('Status: in_progress');
  });

  // Test 3: Excludes in_progress with --pending-only flag
  test('excludes in_progress with --pending-only flag', async () => {
    await createPlan({
      id: 1,
      goal: 'Pending plan',
      status: 'pending',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    await createPlan({
      id: 2,
      goal: 'In progress plan',
      status: 'in_progress',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    const options = { pendingOnly: true };
    const command = createCommand();

    await runReady(options, command);

    const logCalls = mockLog.mock.calls.map((call) => call[0]);
    const logOutput = logCalls.join('\n');

    expect(logOutput).toContain('Ready Plans (1)');
    expect(logOutput).toContain('[1]');
    expect(logOutput).toContain('Pending plan');
    expect(logOutput).not.toContain('In progress plan');
  });

  // Test 4: Shows empty when no plans are ready
  test('shows empty message when no plans are ready', async () => {
    // Create only done/cancelled plans
    await createPlan({
      id: 1,
      goal: 'Done plan',
      status: 'done',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: true }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    await createPlan({
      id: 2,
      goal: 'Cancelled plan',
      status: 'cancelled',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    const options = {};
    const command = createCommand();

    await runReady(options, command);

    expect(mockLog).toHaveBeenCalledWith('No plans are currently ready to execute.');
  });

  // Test 5: Filters by priority correctly
  test('filters by priority correctly', async () => {
    await createPlan({
      id: 1,
      goal: 'High priority plan',
      status: 'pending',
      priority: 'high',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    await createPlan({
      id: 2,
      goal: 'Low priority plan',
      status: 'pending',
      priority: 'low',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    await createPlan({
      id: 3,
      goal: 'Medium priority plan',
      status: 'pending',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    const options = { priority: 'high' };
    const command = createCommand();

    await runReady(options, command);

    const logCalls = mockLog.mock.calls.map((call) => call[0]);
    const logOutput = logCalls.join('\n');

    expect(logOutput).toContain('Ready Plans (1)');
    expect(logOutput).toContain('High priority plan');
    expect(logOutput).not.toContain('Low priority plan');
    expect(logOutput).not.toContain('Medium priority plan');
  });

  // Test 6: Sorts by priority correctly
  test('sorts by priority correctly (descending by default: urgent to low)', async () => {
    await createPlan({
      id: 1,
      goal: 'Low priority plan',
      status: 'pending',
      priority: 'low',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    await createPlan({
      id: 2,
      goal: 'Urgent priority plan',
      status: 'pending',
      priority: 'urgent',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    await createPlan({
      id: 3,
      goal: 'High priority plan',
      status: 'pending',
      priority: 'high',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    await createPlan({
      id: 4,
      goal: 'Medium priority plan',
      status: 'pending',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    const options = {};
    const command = createCommand();

    await runReady(options, command);

    const logCalls = mockLog.mock.calls.map((call) => call[0]);
    const logOutput = logCalls.join('\n');

    // Find the order of plan IDs in output
    const urgentIndex = logOutput.indexOf('[2]');
    const highIndex = logOutput.indexOf('[3]');
    const mediumIndex = logOutput.indexOf('[4]');
    const lowIndex = logOutput.indexOf('[1]');

    // Verify order: urgent, high, medium, low (descending order)
    expect(urgentIndex).toBeLessThan(highIndex);
    expect(highIndex).toBeLessThan(mediumIndex);
    expect(mediumIndex).toBeLessThan(lowIndex);
  });

  // Test 7: Sorts by alternative fields (id, title, created)
  test('sorts by id when --sort id is specified', async () => {
    await createPlan({
      id: 3,
      goal: 'Plan 3',
      status: 'pending',
      priority: 'high',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    await createPlan({
      id: 1,
      goal: 'Plan 1',
      status: 'pending',
      priority: 'low',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    await createPlan({
      id: 2,
      goal: 'Plan 2',
      status: 'pending',
      priority: 'urgent',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    const options = { sort: 'id' };
    const command = createCommand();

    await runReady(options, command);

    const logCalls = mockLog.mock.calls.map((call) => call[0]);
    const logOutput = logCalls.join('\n');

    const plan1Index = logOutput.indexOf('[1]');
    const plan2Index = logOutput.indexOf('[2]');
    const plan3Index = logOutput.indexOf('[3]');

    expect(plan1Index).toBeLessThan(plan2Index);
    expect(plan2Index).toBeLessThan(plan3Index);
  });

  test('sorts by title when --sort title is specified', async () => {
    await createPlan({
      id: 1,
      goal: 'Zebra plan',
      status: 'pending',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    await createPlan({
      id: 2,
      goal: 'Apple plan',
      status: 'pending',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    await createPlan({
      id: 3,
      goal: 'Mango plan',
      status: 'pending',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    const options = { sort: 'title' };
    const command = createCommand();

    await runReady(options, command);

    const logCalls = mockLog.mock.calls.map((call) => call[0]);
    const logOutput = logCalls.join('\n');

    const appleIndex = logOutput.indexOf('Apple plan');
    const mangoIndex = logOutput.indexOf('Mango plan');
    const zebraIndex = logOutput.indexOf('Zebra plan');

    expect(appleIndex).toBeLessThan(mangoIndex);
    expect(mangoIndex).toBeLessThan(zebraIndex);
  });

  // Test 8: Reverse flag works
  test('reverse flag inverts sort order', async () => {
    await createPlan({
      id: 1,
      goal: 'Plan 1',
      status: 'pending',
      priority: 'high',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    await createPlan({
      id: 2,
      goal: 'Plan 2',
      status: 'pending',
      priority: 'low',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    const options = { sort: 'priority', reverse: true };
    const command = createCommand();

    await runReady(options, command);

    const logCalls = mockLog.mock.calls.map((call) => call[0]);
    const logOutput = logCalls.join('\n');

    const plan1Index = logOutput.indexOf('[1]'); // high priority
    const plan2Index = logOutput.indexOf('[2]'); // low priority

    // With reverse on priority sort, low should come before high (ascending)
    expect(plan2Index).toBeLessThan(plan1Index);
  });

  // Test 9: Includes plans without tasks (stub plans awaiting task generation)
  test('includes plans without tasks (stub plans ready for task generation)', async () => {
    await createPlan({
      id: 1,
      goal: 'Plan with tasks',
      status: 'pending',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    await createPlan({
      id: 2,
      goal: 'Stub plan without tasks',
      status: 'pending',
      priority: 'medium',
      tasks: [],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    const options = {};
    const command = createCommand();

    await runReady(options, command);

    const logCalls = mockLog.mock.calls.map((call) => call[0]);
    const logOutput = logCalls.join('\n');

    // Unlike findNextReadyDependency, the ready command includes taskless plans
    // because they are ready to have tasks generated via `tim generate`
    expect(logOutput).toContain('Ready Plans (2)');
    expect(logOutput).toContain('Plan with tasks');
    expect(logOutput).toContain('Stub plan without tasks');
  });

  // Test 10: Excludes plans with incomplete dependencies
  test('excludes plans with incomplete dependencies', async () => {
    // Create plan A (pending)
    await createPlan({
      id: 1,
      goal: 'Plan A',
      status: 'pending',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    // Create plan B (depends on A, which is not done)
    await createPlan({
      id: 2,
      goal: 'Plan B',
      status: 'pending',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [1],
      createdAt: new Date().toISOString(),
    });

    const options = {};
    const command = createCommand();

    await runReady(options, command);

    const logCalls = mockLog.mock.calls.map((call) => call[0]);
    const logOutput = logCalls.join('\n');

    expect(logOutput).toContain('Ready Plans (1)');
    expect(logOutput).toContain('Plan A');
    expect(logOutput).not.toContain('Plan B');
  });

  // Test 11: Shows plans with all dependencies done
  test('shows plans with all dependencies done', async () => {
    // Create plan A (done)
    await createPlan({
      id: 1,
      goal: 'Plan A',
      status: 'done',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: true }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    // Create plan B (done)
    await createPlan({
      id: 2,
      goal: 'Plan B',
      status: 'done',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: true }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    // Create plan C (depends on A and B, both done)
    await createPlan({
      id: 3,
      goal: 'Plan C',
      status: 'pending',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [1, 2],
      createdAt: new Date().toISOString(),
    });

    const options = {};
    const command = createCommand();

    await runReady(options, command);

    const logCalls = mockLog.mock.calls.map((call) => call[0]);
    const logOutput = logCalls.join('\n');

    expect(logOutput).toContain('Ready Plans (1)');
    expect(logOutput).toContain('[3]');
    expect(logOutput).toContain('Plan C');
    expect(logOutput).toContain('All dependencies done');
    expect(logOutput).toContain('1 (done)');
    expect(logOutput).toContain('2 (done)');
  });

  // Test 12: Table format works
  test('table format displays correctly', async () => {
    await createPlan({
      id: 1,
      goal: 'Test plan',
      status: 'pending',
      priority: 'high',
      tasks: [
        { title: 'Task 1', description: 'Do task', done: false },
        { title: 'Task 2', description: 'Do task', done: true },
      ],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    const options = { format: 'table' };
    const command = createCommand();

    await runReady(options, command);

    expect(mockTable).toHaveBeenCalled();
    const tableData = mockTable.mock.calls[0][0];

    // Check that table was called with array data
    expect(Array.isArray(tableData)).toBe(true);
    expect(tableData.length).toBeGreaterThan(0);

    // Check header row
    const headerRow = tableData[0];
    expect(headerRow).toBeDefined();
    expect(headerRow).toContain('ID');
    expect(headerRow).toContain('Title');
    expect(headerRow).toContain('Active In');

    // Check data row exists
    expect(tableData[1]).toBeDefined();
    const dataRow = tableData[1];
    expect(dataRow[0]).toBe(1); // ID is passed as number to chalk
    expect(dataRow[1]).toBe('Test plan');
    expect(dataRow[4]).toBe('-'); // no tags
    expect(dataRow[5]).toBe('1/2'); // 1 done out of 2 tasks
    expect(dataRow[6]).toBe('-');
  });

  // Test 13: JSON format works
  test('json format outputs valid JSON structure', async () => {
    await createPlan({
      id: 1,
      goal: 'Test plan',
      title: 'Test Plan Title',
      status: 'pending',
      priority: 'high',
      tasks: [
        { title: 'Task 1', description: 'Do task', done: false },
        { title: 'Task 2', description: 'Do task', done: true },
      ],
      dependencies: [],
      assignedTo: 'alice',
      createdAt: '2025-01-15T10:30:00Z',
      updatedAt: '2025-01-20T14:22:00Z',
    });

    const options = { format: 'json' };
    const command = createCommand();

    await runReady(options, command);

    // Get the logged output
    const logCalls = mockLog.mock.calls;
    const jsonOutput = logCalls[0][0];

    // Parse the JSON
    const result = JSON.parse(jsonOutput);

    expect(result.count).toBe(1);
    expect(result.plans).toHaveLength(1);

    const plan = result.plans[0];
    expect(plan.id).toBe(1);
    expect(plan.title).toBe('Test Plan Title');
    expect(plan.goal).toBe('Test plan');
    expect(plan.priority).toBe('high');
    expect(plan.status).toBe('pending');
    expect(plan.taskCount).toBe(2);
    expect(plan.completedTasks).toBe(1);
    expect(plan.dependencies).toEqual([]);
    expect(plan.assignedTo).toBe('alice');
    expect(plan.createdAt).toBe('2025-01-15T10:30:00Z');
    expect(plan.updatedAt).toBe('2025-01-20T14:22:00Z');
    expect(plan.filename).toBeDefined();
    expect(plan.activeWorkspaces).toEqual([]);
    expect(plan.isActive).toBe(false);
  });

  // Test 14: Verbose mode still renders ready plans without filename output
  test('verbose mode renders ready plans without filename output', async () => {
    await createPlan({
      id: 1,
      goal: 'Test plan',
      status: 'pending',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    const options = { verbose: true };
    const command = createCommand();

    await runReady(options, command);

    const logCalls = mockLog.mock.calls.map((call) => call[0]);
    const logOutput = logCalls.join('\n');

    expect(logOutput).toContain('[1] Test plan');
    expect(logOutput).not.toContain('File:');
  });

  // Test 15: Handles edge cases
  test('handles plans with no priority (defaults to 0 for sorting, comes last)', async () => {
    await createPlan({
      id: 1,
      goal: 'Plan without priority',
      status: 'pending',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    await createPlan({
      id: 2,
      goal: 'Plan with high priority',
      status: 'pending',
      priority: 'high',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    const options = {};
    const command = createCommand();

    await runReady(options, command);

    const logCalls = mockLog.mock.calls.map((call) => call[0]);
    const logOutput = logCalls.join('\n');

    // High priority (value 4) should come before no priority (value 0) in descending order
    const noPriorityIndex = logOutput.indexOf('[1]');
    const highIndex = logOutput.indexOf('[2]');

    expect(highIndex).toBeLessThan(noPriorityIndex);
  });

  test('handles plans with maybe priority', async () => {
    await createPlan({
      id: 1,
      goal: 'Maybe priority plan',
      status: 'pending',
      priority: 'maybe',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    const options = {};
    const command = createCommand();

    await runReady(options, command);

    const logCalls = mockLog.mock.calls.map((call) => call[0]);
    const logOutput = logCalls.join('\n');

    expect(logOutput).toContain('Ready Plans (1)');
    expect(logOutput).toContain('Maybe priority plan');
    expect(logOutput).toContain('Priority: maybe');
  });

  test('treats unresolved DB dependency ids as absent dependencies', async () => {
    await createPlan({
      id: 1,
      goal: 'Plan with missing dependency',
      status: 'pending',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [999], // Non-existent plan
      createdAt: new Date().toISOString(),
    });

    const options = {};
    const command = createCommand();

    await runReady(options, command);

    const logCalls = mockLog.mock.calls.map((call) => call[0]);
    const logOutput = logCalls.join('\n');

    // DB loading drops dependency UUIDs that do not resolve to a plan id.
    expect(logOutput).toContain('Plan with missing dependency');
  });

  test('handles circular dependencies without crashing', async () => {
    // Create plans with circular dependencies
    await createPlan({
      id: 1,
      goal: 'Plan A',
      status: 'pending',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [2],
      createdAt: new Date().toISOString(),
    });

    await createPlan({
      id: 2,
      goal: 'Plan B',
      status: 'pending',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [1],
      createdAt: new Date().toISOString(),
    });

    const options = {};
    const command = createCommand();

    // Should not crash
    await runReady(options, command);

    const logCalls = mockLog.mock.calls.map((call) => call[0]);
    const logOutput = logCalls.join('\n');

    // Neither plan should be shown as ready
    expect(logOutput).toContain('No plans are currently ready to execute');
  });

  test('handles numeric dependency IDs', async () => {
    // Create a done plan
    await createPlan({
      id: 1,
      goal: 'Done plan',
      status: 'done',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: true }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    // Create a plan with a numeric dependency ID
    await createPlan({
      id: 2,
      goal: 'Plan with numeric dependency',
      status: 'pending',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [1],
      createdAt: new Date().toISOString(),
    });

    const options = {};
    const command = createCommand();

    await runReady(options, command);

    const logCalls = mockLog.mock.calls.map((call) => call[0]);
    const logOutput = logCalls.join('\n');

    // Plan should be shown as ready because dependency 1 is done
    expect(logOutput).toContain('Ready Plans (1)');
    expect(logOutput).toContain('Plan with numeric dependency');
  });

  test('shows a ready plan that was used before in another, unlocked workspace', async () => {
    const now = new Date().toISOString();
    const otherWorkspace = path.join(tempDir, 'other-workspace');

    await createPlan({
      id: 1,
      title: 'Previously Used Plan',
      status: 'in_progress',
      tasks: [{ title: 'Task', description: 'Do work', done: false }],
      dependencies: [],
      createdAt: now,
    });
    recordPlanWorkspace(1, otherWorkspace);

    await runReady({ format: 'json' }, createCommand());

    const result = JSON.parse(mockLog.mock.calls[0][0]);
    expect(result.count).toBe(1);
    expect(result.plans[0].title).toBe('Previously Used Plan');
    expect(result.plans[0].activeWorkspaces).toEqual([]);
    expect(result.plans[0].isActive).toBe(false);
  });

  test('marks a plan that is active in a locked workspace', async () => {
    const now = new Date().toISOString();
    const otherWorkspace = path.join(tempDir, 'other-workspace');

    await createPlan({
      id: 1,
      title: 'Active Plan',
      status: 'in_progress',
      tasks: [{ title: 'Task', description: 'Do work', done: false }],
      dependencies: [],
      createdAt: now,
    });
    await createPlan({
      id: 2,
      title: 'Idle Plan',
      status: 'pending',
      tasks: [{ title: 'Task', description: 'Do work', done: false }],
      dependencies: [],
      createdAt: now,
    });
    recordPlanWorkspace(1, otherWorkspace, 'persistent');

    await runReady({ format: 'json' }, createCommand());

    const result = JSON.parse(mockLog.mock.calls[0][0]);
    expect(result.count).toBe(2);
    const activePlan = result.plans.find((plan: any) => plan.id === 1);
    const idlePlan = result.plans.find((plan: any) => plan.id === 2);
    expect(activePlan.activeWorkspaces).toEqual([otherWorkspace]);
    expect(activePlan.isActive).toBe(true);
    expect(idlePlan.activeWorkspaces).toEqual([]);

    mockLog.mockClear();
    await runReady({}, createCommand());
    const logOutput = mockLog.mock.calls.map((call) => call[0]).join('\n');
    expect(logOutput).toContain('Active in:');
    expect(logOutput).toContain('Idle Plan');
  });

  test('does not mark a plan as active when the workspace lock is stale', async () => {
    const now = new Date().toISOString();

    await createPlan({
      id: 1,
      title: 'Stale Lock Plan',
      status: 'in_progress',
      tasks: [{ title: 'Task', description: 'Do work', done: false }],
      dependencies: [],
      createdAt: now,
    });
    recordPlanWorkspace(1, path.join(tempDir, 'other-workspace'), 'stale-pid');

    await runReady({ format: 'json' }, createCommand());

    const result = JSON.parse(mockLog.mock.calls[0][0]);
    expect(result.count).toBe(1);
    expect(result.plans[0].activeWorkspaces).toEqual([]);
    expect(result.plans[0].isActive).toBe(false);
  });

  test('--user filters by plan assignedTo', async () => {
    const now = new Date().toISOString();

    await createPlan({
      id: 1,
      title: 'Alice Plan',
      status: 'pending',
      tasks: [{ title: 'Task', description: 'Do work', done: false }],
      dependencies: [],
      assignedTo: 'alice',
      createdAt: now,
    });

    await createPlan({
      id: 2,
      title: 'Bob Plan',
      status: 'pending',
      tasks: [{ title: 'Task', description: 'Do work', done: false }],
      dependencies: [],
      assignedTo: 'bob',
      createdAt: now,
    });
    // A workspace that was last used for Bob's plan does not change the user filter.
    recordPlanWorkspace(2, repoDir, 'persistent');

    await runReady({ user: 'alice' }, createCommand());

    const logOutput = mockLog.mock.calls.map((call) => call[0]).join('\n');

    expect(logOutput).toContain('Alice Plan');
    expect(logOutput).not.toContain('Bob Plan');
  });

  test('--user uses SQLite assignedTo values by default when DB state differs from local files', async () => {
    const now = new Date().toISOString();

    await createPlan(
      {
        id: 60,
        uuid: 'plan-60',
        title: 'Local Bob Plan',
        status: 'pending',
        tasks: [{ title: 'Task', description: 'Do work', done: false }],
        dependencies: [],
        assignedTo: 'bob',
        createdAt: now,
      },
      { syncDb: false }
    );

    upsertDbPlan({
      id: 60,
      uuid: 'plan-60',
      title: 'DB Alice Plan',
      status: 'pending',
      tasks: [{ title: 'Task', description: 'Do work', done: false }],
      dependencies: [],
      assignedTo: 'alice',
      createdAt: now,
      updatedAt: now,
    });

    await runReady({ user: 'alice' }, createCommand());

    const logOutput = mockLog.mock.calls.map((call) => call[0]).join('\n');

    expect(logOutput).toContain('DB Alice Plan');
    expect(logOutput).not.toContain('Local Bob Plan');
  });

  test('--user matches assignedTo case-insensitively', async () => {
    const now = new Date().toISOString();

    await createPlan({
      id: 1,
      title: 'Case Alice Plan',
      status: 'pending',
      tasks: [{ title: 'Task', description: 'Do work', done: false }],
      dependencies: [],
      assignedTo: 'alice',
      createdAt: now,
    });

    await createPlan({
      id: 2,
      title: 'Case Bob Plan',
      status: 'pending',
      tasks: [{ title: 'Task', description: 'Do work', done: false }],
      dependencies: [],
      assignedTo: 'bob',
      createdAt: now,
    });

    await runReady({ user: 'ALICE' }, createCommand());

    const logOutput = mockLog.mock.calls.map((call) => call[0]).join('\n');

    expect(logOutput).toContain('Case Alice Plan');
    expect(logOutput).not.toContain('Case Bob Plan');
  });

  test('filters ready plans by tag', async () => {
    await createPlan({
      id: 10,
      goal: 'Frontend Ready',
      status: 'pending',
      tags: ['frontend'],
      tasks: [],
      dependencies: [],
    });
    await createPlan({
      id: 11,
      goal: 'Backend Ready',
      status: 'pending',
      tags: ['backend'],
      tasks: [],
      dependencies: [],
    });

    mockLog.mockClear();
    await runReady({ tag: ['frontend'] }, createCommand());

    const output = mockLog.mock.calls.map((call) => call[0]).join('\n');
    expect(output).toContain('Frontend Ready');
    expect(output).not.toContain('Backend Ready');
  });

  test('filters ready plans by multiple tags using OR logic', async () => {
    await createPlan({
      id: 12,
      goal: 'Frontend Ready',
      status: 'pending',
      tags: ['frontend'],
      tasks: [],
      dependencies: [],
    });
    await createPlan({
      id: 13,
      goal: 'Backend Ready',
      status: 'pending',
      tags: ['backend'],
      tasks: [],
      dependencies: [],
    });
    await createPlan({
      id: 14,
      goal: 'Infra Ready',
      status: 'pending',
      tags: ['infra'],
      tasks: [],
      dependencies: [],
    });

    mockLog.mockClear();
    await runReady({ tag: ['backend', 'frontend'] }, createCommand());

    const output = mockLog.mock.calls.map((call) => call[0]).join('\n');
    expect(output).toContain('Frontend Ready');
    expect(output).toContain('Backend Ready');
    expect(output).not.toContain('Infra Ready');
  });

  test('matches tag filters case-insensitively and excludes untagged plans', async () => {
    await createPlan({
      id: 15,
      goal: 'Design Review',
      status: 'pending',
      tags: ['Design'],
      tasks: [],
      dependencies: [],
    });
    await createPlan({
      id: 16,
      goal: 'Untagged Plan',
      status: 'pending',
      tasks: [],
      dependencies: [],
    });

    mockLog.mockClear();
    await runReady({ tag: ['design'] }, createCommand());

    const output = mockLog.mock.calls.map((call) => call[0]).join('\n');
    expect(output).toContain('Design Review');
    expect(output).not.toContain('Untagged Plan');
  });

  test('filters ready plans by epic id', async () => {
    await createPlan({
      id: 20,
      goal: 'Epic Plan',
      status: 'pending',
      epic: true,
      tasks: [],
      dependencies: [],
    });
    await createPlan({
      id: 21,
      goal: 'Child Plan',
      status: 'pending',
      parent: 20,
      tasks: [],
      dependencies: [],
    });
    await createPlan({
      id: 22,
      goal: 'Grandchild Plan',
      status: 'pending',
      parent: 21,
      tasks: [],
      dependencies: [],
    });
    await createPlan({
      id: 23,
      goal: 'Unrelated Plan',
      status: 'pending',
      tasks: [],
      dependencies: [],
    });

    mockLog.mockClear();
    await runReady({ epic: 20 }, createCommand());

    const output = mockLog.mock.calls.map((call) => call[0]).join('\n');
    expect(output).toContain('Epic Plan');
    expect(output).toContain('Child Plan');
    expect(output).toContain('Grandchild Plan');
    expect(output).not.toContain('Unrelated Plan');
  });

  test('uses SQLite plans by default when DB state differs from local files', async () => {
    await createPlan(
      {
        id: 30,
        uuid: 'plan-30',
        goal: 'DB Ready Plan',
        status: 'pending',
        tasks: [],
        dependencies: [],
      },
      { syncDb: false }
    );

    upsertDbPlan({
      id: 30,
      uuid: 'plan-30',
      goal: 'DB Ready Plan',
      status: 'pending',
      tasks: [],
      dependencies: [],
    });

    await createPlan(
      {
        id: 30,
        uuid: 'plan-30',
        goal: 'Local Not Ready Plan',
        status: 'done',
        tasks: [],
        dependencies: [],
      },
      { syncDb: false }
    );

    mockLog.mockClear();
    await runReady({}, createCommand());

    const output = mockLog.mock.calls.map((call) => call[0]).join('\n');
    expect(output).toContain('DB Ready Plan');
    expect(output).not.toContain('Local Not Ready Plan');
  });

  test('uses DB plans even when unsynced local files differ', async () => {
    await createPlan(
      {
        id: 31,
        uuid: 'plan-31',
        goal: 'DB Ready Plan',
        status: 'pending',
        tasks: [],
        dependencies: [],
      },
      { syncDb: false }
    );

    upsertDbPlan({
      id: 31,
      uuid: 'plan-31',
      goal: 'DB Ready Plan',
      status: 'pending',
      tasks: [],
      dependencies: [],
    });

    await createPlan(
      {
        id: 31,
        uuid: 'plan-31',
        goal: 'Local Not Ready Plan',
        status: 'done',
        tasks: [],
        dependencies: [],
      },
      { syncDb: false }
    );

    mockLog.mockClear();
    await runReady({}, createCommand());

    const output = mockLog.mock.calls.map((call) => call[0]).join('\n');
    expect(output).toContain('DB Ready Plan');
    expect(output).not.toContain('Local Not Ready Plan');
  });

  test('does not fall back to local plans when SQLite has no synced plans', async () => {
    await createPlan(
      {
        id: 32,
        goal: 'Local Fallback Plan',
        status: 'pending',
        tasks: [],
        dependencies: [],
      },
      { syncDb: false }
    );

    mockLog.mockClear();
    await runReady({}, createCommand());

    const output = mockLog.mock.calls.map((call) => call[0]).join('\n');
    expect(output).toContain('No plans are currently ready to execute.');
    expect(output).not.toContain('Local Fallback Plan');
  });

  test('filters ready plans by epic id when loading plans from SQLite', async () => {
    await createPlan({
      id: 40,
      uuid: 'plan-40',
      goal: 'Epic Plan',
      status: 'pending',
      epic: true,
      tasks: [],
      dependencies: [],
    });
    await createPlan({
      id: 41,
      uuid: 'plan-41',
      goal: 'Child Plan',
      status: 'pending',
      parent: 40,
      tasks: [],
      dependencies: [],
    });
    await createPlan({
      id: 42,
      uuid: 'plan-42',
      goal: 'Grandchild Plan',
      status: 'pending',
      parent: 41,
      tasks: [],
      dependencies: [],
    });
    await createPlan({
      id: 43,
      uuid: 'plan-43',
      goal: 'Unrelated Plan',
      status: 'pending',
      tasks: [],
      dependencies: [],
    });

    upsertDbPlan({
      id: 40,
      uuid: 'plan-40',
      goal: 'Epic Plan',
      status: 'pending',
      epic: true,
      tasks: [],
      dependencies: [],
    });
    upsertDbPlan({
      id: 41,
      uuid: 'plan-41',
      goal: 'Child Plan',
      status: 'pending',
      parent: 40,
      tasks: [],
      dependencies: [],
    });
    upsertDbPlan({
      id: 42,
      uuid: 'plan-42',
      goal: 'Grandchild Plan',
      status: 'pending',
      parent: 41,
      tasks: [],
      dependencies: [],
    });
    upsertDbPlan({
      id: 43,
      uuid: 'plan-43',
      goal: 'Unrelated Plan',
      status: 'pending',
      tasks: [],
      dependencies: [],
    });

    mockLog.mockClear();
    await runReady({ epic: 40 }, createCommand());

    const output = mockLog.mock.calls.map((call) => call[0]).join('\n');
    expect(output).toContain('Epic Plan');
    expect(output).toContain('Child Plan');
    expect(output).toContain('Grandchild Plan');
    expect(output).not.toContain('Unrelated Plan');
  });

  test('displays tags in list output', async () => {
    await createPlan({
      id: 17,
      goal: 'Tagged Work',
      status: 'pending',
      tags: ['frontend', 'urgent'],
      tasks: [],
      dependencies: [],
    });

    mockLog.mockClear();
    await runReady({}, createCommand());

    const output = mockLog.mock.calls.map((call) => call[0]).join('\n');
    expect(output).toMatch(/Tags:\s+frontend, urgent/);
  });

  test('displays tags column in table output', async () => {
    await createPlan({
      id: 18,
      goal: 'Table View Plan',
      status: 'pending',
      tags: ['frontend', 'urgent'],
      tasks: [],
      dependencies: [],
    });

    mockTable.mockClear();
    await runReady({ format: 'table' }, createCommand());

    const tableData = mockTable.mock.calls[0][0];
    const headers = tableData[0];
    expect(headers).toContain('Tags');
    const tagsIndex = headers.indexOf('Tags');
    expect(tableData[1][tagsIndex]).toBe('frontend, urgent');
  });

  test('includes tags array in json output', async () => {
    await createPlan({
      id: 19,
      goal: 'JSON Plan with Tags',
      status: 'pending',
      tags: ['frontend', 'urgent'],
      tasks: [],
      dependencies: [],
    });

    mockLog.mockClear();
    await runReady({ format: 'json' }, createCommand());

    const jsonOutput = mockLog.mock.calls.at(-1)?.[0] ?? '';
    const parsed = JSON.parse(jsonOutput);
    expect(parsed.plans[0].tags).toEqual(['frontend', 'urgent']);
  });

  test('uses the configured repo root for repository identity under --config', async () => {
    const configRepo = path.join(tempDir, 'configured-repo');
    currentConfigPath = path.join(configRepo, '.tim.yml');
    await fs.mkdir(configRepo, { recursive: true });
    await fs.writeFile(currentConfigPath, 'paths:\n  tasks: tasks\n', 'utf-8');

    await runReady({}, createCommand());

    expect(vi.mocked(getRepositoryIdentity)).toHaveBeenCalledWith({ cwd: configRepo });
  });
});
