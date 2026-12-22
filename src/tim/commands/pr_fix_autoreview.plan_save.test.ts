import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  repoRoot: '',
  config: {} as Record<string, unknown>,
  execute: vi.fn(),
  setupWorkspace: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../../logging.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../logging.js')>()),
  error: mocks.error,
}));
vi.mock('../../logging/tunnel_client.js', () => ({ isTunnelActive: vi.fn(() => false) }));
vi.mock('../../common/github/pr_status.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../common/github/pr_status.js')>()),
  fetchPrIssueComments: vi.fn(async () => []),
}));
vi.mock('../../common/github/pr_status_service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../common/github/pr_status_service.js')>()),
  refreshPrStatus: vi.fn(async (db: Database, prUrl: string) =>
    getPrStatusByUrl(db, prUrl, { includeReviewThreads: true })
  ),
}));
vi.mock('../headless.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../headless.js')>()),
  runWithHeadlessAdapterIfEnabled: vi.fn(async (options: any) => options.callback()),
}));
vi.mock('../plan_repo_root.js', () => ({ resolveRepoRoot: vi.fn(async () => mocks.repoRoot) }));
vi.mock('../configLoader.js', () => ({ loadEffectiveConfig: vi.fn(async () => mocks.config) }));
vi.mock('../executors/index.js', () => ({
  buildExecutorAndLog: vi.fn(() => ({ execute: mocks.execute, filePathPrefix: '' })),
  DEFAULT_EXECUTOR: 'claude-code',
  defaultModelForExecutor: vi.fn(() => undefined),
}));
vi.mock('../workspace/workspace_setup.js', () => ({ setupWorkspace: mocks.setupWorkspace }));

import type { Database } from 'bun:sqlite';
import { getDatabase } from '../db/database.js';
import { getPrStatusByUrl } from '../db/pr_status.js';
import { PlanRunFixture, replaceInFile } from '../plan_run_test_helpers.js';
import { addFixturePr, fixturePrUrl, unresolvedThread } from '../shepherd_bot/test_fixtures.js';
import { handleAutoreviewCommand } from './autoreview.js';
import { handlePrFixCommand } from './pr.js';

const PLAN_ID = 8;

const commands = {
  autoreview: (options: { workspaceSync?: boolean } = {}): Promise<void> =>
    handleAutoreviewCommand(
      PLAN_ID,
      { workspace: 'task-1', nonInteractive: true, ...options },
      { parent: { opts: () => ({}) } }
    ),
  'pr fix': (options: { workspaceSync?: boolean } = {}): Promise<void> =>
    handlePrFixCommand(
      PLAN_ID,
      { workspace: 'task-1', nonInteractive: true, ...options },
      { parent: { parent: { opts: () => ({}) } } }
    ),
};

describe.each(['autoreview', 'pr fix'] as const)('plan save of tim %s', (name) => {
  const run = commands[name];
  let fixture: PlanRunFixture;
  let planFile: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.execute.mockReset();
    vi.stubEnv('GITHUB_TOKEN', 'test-token');
    fixture = await PlanRunFixture.create();
    mocks.repoRoot = fixture.repoRoot;
    mocks.config = { terminalInput: false };
    planFile = path.join(fixture.workspaceDir, '.tim', 'plans', `${PLAN_ID}.plan.md`);
    mocks.setupWorkspace.mockImplementation(() => fixture.setupWorkspaceResult(PLAN_ID));
    addFixturePr(getDatabase(), 42, {
      head: PlanRunFixture.branch,
      reviewThreads: [unresolvedThread('thread-1')],
    });
    await fixture.createPlan({
      id: PLAN_ID,
      title: 'Session plan',
      goal: 'goal',
      status: 'in_progress',
      pullRequest: [fixturePrUrl(42)],
    });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fixture.destroy();
  });

  async function editFileAndDatabase(): Promise<void> {
    await replaceInFile(planFile, 'Third paragraph', 'Third paragraph (agent)');
    await fixture.changePlanElsewhere(PLAN_ID, (plan) => {
      plan.details = plan.details?.replace('First paragraph', 'First paragraph (user)');
      plan.note = 'User note';
    });
  }

  async function makeConflict(): Promise<void> {
    await replaceInFile(planFile, 'Second paragraph', 'Agent paragraph');
    await fixture.changePlanElsewhere(PLAN_ID, (plan) => {
      plan.details = plan.details?.replace('Second paragraph', 'User paragraph');
    });
  }

  async function expectBothChanges(): Promise<void> {
    const plan = await fixture.readPlan(PLAN_ID);
    expect(plan.note).toBe('User note');
    expect(plan.details).toContain('First paragraph (user)');
    expect(plan.details).toContain('Third paragraph (agent)');
  }

  test('keeps the edits of the file and the changes made elsewhere', async () => {
    mocks.execute.mockImplementation(editFileAndDatabase);

    await run();

    await expectBothChanges();
    await expect(fs.access(planFile)).rejects.toThrow();
  });

  test('saves the edits without a workspace sync', async () => {
    mocks.execute.mockImplementation(editFileAndDatabase);

    await run({ workspaceSync: false });

    await expectBothChanges();
  });

  test('saves the edits of a lifecycle shutdown command', async () => {
    mocks.config.lifecycle = {
      commands: [
        {
          title: 'Edit plan',
          command: 'true',
          shutdown: `sed -i.bak 's/Third paragraph/Third paragraph (shutdown)/' .tim/plans/${PLAN_ID}.plan.md`,
        },
      ],
    };

    await run();

    expect((await fixture.readPlan(PLAN_ID)).details).toContain('Third paragraph (shutdown)');
  });

  test('saves the edits when the executor fails', async () => {
    mocks.execute.mockImplementation(async () => {
      await editFileAndDatabase();
      throw new Error('executor failed');
    });

    await expect(run()).rejects.toThrow('executor failed');

    await expectBothChanges();
  });

  test('a conflict fails the command after the workspace sync, and a copy stays', async () => {
    mocks.execute.mockImplementation(async () => {
      await fs.writeFile(path.join(fixture.workspaceDir, 'code.txt'), 'changed\n');
      await makeConflict();
    });

    const error = await run().then(
      () => undefined,
      (err: Error) => err
    );

    const copies = await fixture.listUnsavedCopies();
    expect(copies).toHaveLength(1);
    const copy = path.join(copies[0], `${PLAN_ID}.plan.md`);
    expect(error?.message).toContain('The details of plan 8 changed in the same place');
    expect(error?.message).toContain(copy);
    expect(await fs.readFile(copy, 'utf8')).toContain('Agent paragraph');
    await expect(fs.access(planFile)).rejects.toThrow();
    const committed = await Bun.$`git show HEAD:code.txt`.cwd(fixture.workspaceDir).text();
    expect(committed).toBe('changed\n');
    expect((await fixture.readPlan(PLAN_ID)).details).toContain('User paragraph');
  });

  test('an executor error has priority over a conflict, and the copy is shown', async () => {
    mocks.execute.mockImplementation(async () => {
      await makeConflict();
      throw new Error('executor failed');
    });

    await expect(run()).rejects.toThrow('executor failed');

    const copies = await fixture.listUnsavedCopies();
    expect(copies).toHaveLength(1);
    expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining(copies[0]));
  });
});
