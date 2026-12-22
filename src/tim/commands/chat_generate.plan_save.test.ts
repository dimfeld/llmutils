import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  repoRoot: '',
  execute: vi.fn(),
  setupWorkspace: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../../logging.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../logging.js')>()),
  error: mocks.error,
}));
vi.mock('../../common/git.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../common/git.js')>();
  return {
    ...actual,
    getGitRoot: vi.fn(async (cwd?: string) => (cwd ? actual.getGitRoot(cwd) : mocks.repoRoot)),
  };
});
vi.mock('../../logging/tunnel_client.js', () => ({ isTunnelActive: vi.fn(() => false) }));
vi.mock('../headless.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../headless.js')>()),
  runWithHeadlessAdapterIfEnabled: vi.fn(async (options: any) => options.callback()),
  updateHeadlessSessionInfo: vi.fn(),
}));
vi.mock('../plan_repo_root.js', () => ({ resolveRepoRoot: vi.fn(async () => mocks.repoRoot) }));
vi.mock('../configLoader.js', () => ({
  loadEffectiveConfig: vi.fn(async () => ({ terminalInput: false })),
}));
vi.mock('../executors/index.js', () => ({
  buildExecutorAndLog: vi.fn(() => ({ execute: mocks.execute, filePathPrefix: '' })),
  DEFAULT_EXECUTOR: 'claude-code',
  defaultModelForExecutor: vi.fn(() => undefined),
}));
vi.mock('../workspace/workspace_setup.js', () => ({ setupWorkspace: mocks.setupWorkspace }));
vi.mock('./prompts.js', () => ({ buildPromptText: vi.fn(async () => 'Generate the plan') }));

import { PlanServerFixture } from '../../lib/test-utils/plan_server_fixture.js';
import { getDatabase } from '../db/database.js';
import { PlanRunFixture, replaceInFile } from '../plan_run_test_helpers.js';
import { handleChatCommand } from './chat.js';
import { handleGenerateCommand } from './generate.js';

const PLAN_ID = 8;
const GUIDE = '\n\n## Implementation Guide\n\n1. Do it.\n';

const commands = {
  chat: () =>
    handleChatCommand(
      'Help me',
      { plan: PLAN_ID, workspace: 'task-1', nonInteractive: true, terminalInput: false },
      {}
    ),
  generate: () =>
    handleGenerateCommand(
      PLAN_ID,
      { workspace: 'task-1', nonInteractive: true, terminalInput: false },
      { parent: { opts: () => ({}) } }
    ),
};

describe.each(['chat', 'generate'] as const)('plan save of tim %s', (name) => {
  const run = commands[name];
  let fixture: PlanRunFixture;
  let planFile: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.execute.mockReset();
    fixture = await PlanRunFixture.create();
    mocks.repoRoot = fixture.repoRoot;
    planFile = path.join(fixture.workspaceDir, '.tim', 'plans', `${PLAN_ID}.plan.md`);
    mocks.setupWorkspace.mockImplementation(() => fixture.setupWorkspaceResult(PLAN_ID));
    await fixture.createPlan({
      id: PLAN_ID,
      title: 'Session plan',
      goal: 'goal',
      status: 'pending',
    });
  });

  afterEach(async () => {
    await fixture.destroy();
  });

  async function makeConflict(): Promise<void> {
    await replaceInFile(planFile, 'Second paragraph', 'Agent paragraph');
    await fixture.changePlanElsewhere(PLAN_ID, (plan) => {
      plan.details = plan.details?.replace('Second paragraph', 'User paragraph');
    });
  }

  test('keeps changes made elsewhere during the session', async () => {
    mocks.execute.mockImplementation(async () => {
      await fs.appendFile(planFile, GUIDE);
      await fixture.changePlanElsewhere(PLAN_ID, (plan) => {
        plan.details = plan.details?.replace('First paragraph', 'First paragraph (user)');
        plan.note = 'User note';
      });
    });

    await run();

    const plan = await fixture.readPlan(PLAN_ID);
    expect(plan.note).toBe('User note');
    expect(plan.details).toContain('First paragraph (user)');
    expect(plan.details).toContain('## Implementation Guide');
    // Only generate marks the plan as planned.
    expect(Boolean(plan.planGeneratedAt)).toBe(name === 'generate');
  });

  test('on a remote host, keeps a change of the server', async () => {
    const planUuid = (await fixture.readPlan(PLAN_ID)).uuid!;
    const server = new PlanServerFixture();
    try {
      await server.adoptLocalData(getDatabase());
      mocks.execute.mockImplementation(async () => {
        await fs.appendFile(planFile, GUIDE);
        await server.replaceInDetails(planUuid, 'First paragraph', 'First paragraph (user)');
        server.requests.length = 0;
      });

      await run();

      expect(server.requests[0]).toBe('plan-manifest');
      const { details } = server.readPlan(planUuid);
      expect(details).toContain('First paragraph (user)');
      expect(details).toContain('## Implementation Guide');
    } finally {
      server.close();
    }
  });

  test('a conflict fails the command, and the copy stays after the workspace sync', async () => {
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
    const pushed = await Bun.$`git show origin/${PlanRunFixture.branch}:code.txt`
      .cwd(fixture.workspaceDir)
      .text();
    expect(pushed).toBe('changed\n');
    expect((await fixture.readPlan(PLAN_ID)).details).toContain('User paragraph');
  });

  test('keeps the edits when the executor fails', async () => {
    mocks.execute.mockImplementation(async () => {
      await fs.appendFile(planFile, GUIDE);
      throw new Error('executor failed');
    });

    await expect(run()).rejects.toThrow('executor failed');

    const plan = await fixture.readPlan(PLAN_ID);
    expect(plan.details).toContain('## Implementation Guide');
    expect(plan.planGeneratedAt).toBeFalsy();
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
