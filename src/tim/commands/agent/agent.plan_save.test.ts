import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  repoRoot: '',
  config: {} as Record<string, unknown>,
  execute: vi.fn(),
  setupWorkspace: vi.fn(),
  runUpdateDocs: vi.fn(),
  handleReviewCommand: vi.fn(),
  promptConfirm: vi.fn(),
  closeAgentSession: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../../../logging.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../logging.js')>()),
  error: mocks.error,
  warn: mocks.warn,
}));
vi.mock('../../../common/git.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../common/git.js')>();
  return {
    ...actual,
    getGitRoot: vi.fn(async (cwd?: string) => (cwd ? actual.getGitRoot(cwd) : mocks.repoRoot)),
  };
});
vi.mock('../../../common/input.js', () => ({ promptConfirm: mocks.promptConfirm }));
vi.mock('../../configLoader.js', () => ({
  loadEffectiveConfig: vi.fn(async () => mocks.config),
  loadGlobalConfigForNotifications: vi.fn(async () => ({})),
}));
vi.mock('../../headless.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../headless.js')>()),
  runWithHeadlessAdapterIfEnabled: vi.fn(async (options: any) => options.callback()),
}));
vi.mock('../../executors/index.js', () => ({
  buildExecutorAndLog: vi.fn(() => ({ execute: mocks.execute, filePathPrefix: '' })),
  DEFAULT_EXECUTOR: 'claude-code',
  defaultModelForExecutor: vi.fn(() => undefined),
}));
vi.mock('../../workspace/workspace_setup.js', () => ({ setupWorkspace: mocks.setupWorkspace }));
vi.mock('../update-docs.js', () => ({ runUpdateDocs: mocks.runUpdateDocs }));
vi.mock('../review.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../review.js')>()),
  handleReviewCommand: mocks.handleReviewCommand,
}));
vi.mock('./collaborative_session.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./collaborative_session.js')>()),
  CollaborativeAgentSession: {
    create: vi.fn(async () => ({ close: mocks.closeAgentSession })),
  },
}));

import { PlanServerFixture } from '../../../lib/test-utils/plan_server_fixture.js';
import { getDatabase } from '../../db/database.js';
import type { PlanSchema } from '../../planSchema.js';
import { refreshBeforeRead } from '../../plan_server/activation.js';
import { withPlanAutoSync } from '../../plan_materialize.js';
import { PlanRunFixture, replaceInFile } from '../../plan_run_test_helpers.js';
import { setPlanStatusById } from '../../plans.js';
import { timAgent } from './agent.js';

const PLAN_ID = 6;

describe('plan save of tim agent', () => {
  let fixture: PlanRunFixture;
  let planFile: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    for (const mock of [mocks.execute, mocks.runUpdateDocs, mocks.handleReviewCommand]) {
      mock.mockReset();
    }
    mocks.closeAgentSession.mockReset();
    fixture = await PlanRunFixture.create();
    mocks.repoRoot = fixture.repoRoot;
    mocks.config = { simplify: { mode: 'never' } };
    planFile = path.join(fixture.workspaceDir, '.tim', 'plans', `${PLAN_ID}.plan.md`);
    mocks.setupWorkspace.mockImplementation(() => fixture.setupWorkspaceResult(PLAN_ID));
  });

  afterEach(async () => {
    await fixture.destroy();
  });

  async function createPlan(overrides: Partial<PlanSchema> = {}): Promise<void> {
    await fixture.createPlan({
      id: PLAN_ID,
      title: 'Agent plan',
      goal: 'goal',
      status: 'in_progress',
      ...overrides,
    });
  }

  function runAgent(options: Record<string, unknown> = {}): Promise<void> {
    return timAgent(
      PLAN_ID,
      { log: false, summary: false, nonInteractive: true, steps: '1', ...options } as any,
      {}
    );
  }

  /** One agent iteration that changes code, so that the loop does not see it as a no-op. */
  async function changeCode(content = 'changed\n'): Promise<void> {
    await fs.writeFile(path.join(fixture.workspaceDir, 'code.txt'), content);
  }

  async function markComplete(): Promise<void> {
    await withPlanAutoSync(PLAN_ID, fixture.workspaceDir, () =>
      setPlanStatusById(PLAN_ID, 'needs_review', fixture.workspaceDir)
    );
  }

  async function changeDetailsElsewhere(from: string, to: string): Promise<void> {
    await fixture.changePlanElsewhere(PLAN_ID, (plan) => {
      plan.details = plan.details?.replace(from, to);
    });
  }

  async function makeConflict(): Promise<void> {
    await replaceInFile(planFile, 'Second paragraph', 'Agent paragraph');
    await changeDetailsElsewhere('Second paragraph', 'User paragraph');
  }

  async function getRejection(promise: Promise<unknown>): Promise<Error> {
    return promise.then(
      () => {
        throw new Error('Expected the run to fail');
      },
      (err: Error) => err
    );
  }

  test('keeps changes made elsewhere during the run', async () => {
    await createPlan({ status: 'pending' });
    mocks.execute.mockImplementation(async () => {
      await changeCode();
      await replaceInFile(planFile, 'Third paragraph', 'Third paragraph (agent)');
      await fixture.changePlanElsewhere(PLAN_ID, (plan) => {
        plan.details = plan.details?.replace('First paragraph', 'First paragraph (user)');
        plan.note = 'User note';
        plan.priority = 'urgent';
        plan.status = 'deferred';
      });
    });

    await runAgent();

    const plan = await fixture.readPlan(PLAN_ID);
    expect(plan.details).toContain('First paragraph (user)');
    expect(plan.details).toContain('Third paragraph (agent)');
    expect(plan).toMatchObject({
      note: 'User note',
      priority: 'urgent',
      status: 'deferred',
      branch: PlanRunFixture.branch,
    });
  });

  test('the last save keeps a change made after the iteration loop', async () => {
    await createPlan();
    mocks.config = { ...mocks.config, experimental: { agentMessaging: true } };
    mocks.execute.mockImplementation(() => changeCode());
    mocks.closeAgentSession.mockImplementation(async () => {
      await replaceInFile(planFile, 'Third paragraph', 'Third paragraph (agent)');
      await changeDetailsElsewhere('First paragraph', 'First paragraph (user)');
    });

    await runAgent();

    const { details } = await fixture.readPlan(PLAN_ID);
    expect(details).toContain('First paragraph (user)');
    expect(details).toContain('Third paragraph (agent)');
  });

  test('a failed run sets needs_attention and keeps the edits of both sides', async () => {
    await createPlan();
    mocks.execute.mockImplementation(async () => {
      await replaceInFile(planFile, 'Third paragraph', 'Third paragraph (agent)');
      await changeDetailsElsewhere('First paragraph', 'First paragraph (user)');
      throw new Error('executor failed');
    });

    await expect(runAgent()).rejects.toThrow('Agent stopped due to error.');

    const plan = await fixture.readPlan(PLAN_ID);
    expect(plan.status).toBe('needs_attention');
    expect(plan.details).toContain('First paragraph (user)');
    expect(plan.details).toContain('Third paragraph (agent)');
  });

  test('a plan file that stays after a failed run has the new status', async () => {
    await createPlan();
    mocks.execute.mockRejectedValue(new Error('executor failed'));

    await expect(runAgent({ workspaceSync: false })).rejects.toThrow('Agent stopped due to error.');

    expect(await fs.readFile(planFile, 'utf8')).toContain('status: needs_attention');
  });

  test.each(['deferred', 'cancelled', 'needs_review'] as const)(
    'a failed run does not replace the status %s that was set during the run',
    async (status) => {
      await createPlan();
      mocks.execute.mockImplementation(async () => {
        await fixture.changePlanElsewhere(PLAN_ID, (plan) => {
          plan.status = status;
        });
        throw new Error('executor failed');
      });

      await expect(runAgent()).rejects.toThrow('Agent stopped due to error.');

      expect((await fixture.readPlan(PLAN_ID)).status).toBe(status);
    }
  );

  test('a failed run with a conflict sets needs_attention and shows the copy', async () => {
    await createPlan();
    mocks.execute.mockImplementation(async () => {
      await makeConflict();
      throw new Error('executor failed');
    });

    await expect(runAgent()).rejects.toThrow('Agent stopped due to error.');

    const plan = await fixture.readPlan(PLAN_ID);
    expect(plan.status).toBe('needs_attention');
    expect(plan.details).toContain('User paragraph');
    const [copyDir] = await fixture.listUnsavedCopies();
    expect(mocks.error).toHaveBeenCalledWith(
      expect.stringContaining(path.join(copyDir, '6.plan.md'))
    );
  });

  test('a conflict fails the command, commits the code, and keeps a copy after the next run', async () => {
    await createPlan();
    mocks.execute.mockImplementationOnce(async () => {
      await changeCode();
      await makeConflict();
    });

    const error = await getRejection(runAgent());

    const [copyDir] = await fixture.listUnsavedCopies();
    const copy = path.join(copyDir, '6.plan.md');
    expect(error.message).toContain('The details of plan 6 changed in the same place');
    expect(error.message).toContain(copy);
    const { details } = await fixture.readPlan(PLAN_ID);
    expect(details).toContain('User paragraph');
    expect(details).not.toContain('Agent paragraph');

    // The workspace sync still pushed the code and deleted the plan files.
    const pushed = await Bun.$`git show origin/${PlanRunFixture.branch}:code.txt`
      .cwd(fixture.workspaceDir)
      .text();
    expect(pushed).toBe('changed\n');
    await expect(fs.access(planFile)).rejects.toThrow();

    mocks.execute.mockImplementationOnce(() => changeCode('changed again\n'));
    await runAgent();
    expect(await fs.readFile(copy, 'utf8')).toContain('Agent paragraph');
  });

  test('a save error has priority over an agent shutdown error', async () => {
    await createPlan();
    mocks.config = { ...mocks.config, experimental: { agentMessaging: true } };
    mocks.execute.mockImplementation(() => changeCode());
    mocks.closeAgentSession.mockImplementation(async () => {
      await makeConflict();
      throw new Error('session close failed');
    });

    const error = await getRejection(runAgent());

    const [copyDir] = await fixture.listUnsavedCopies();
    expect(error.message).toContain(path.join(copyDir, '6.plan.md'));
    expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('session close failed'));
    // The execution did not fail.
    expect((await fixture.readPlan(PLAN_ID)).status).toBe('in_progress');
  });

  describe('steps after an iteration', () => {
    const doneTask = { title: 'Earlier item', description: 'Done before', done: true };

    beforeEach(async () => {
      // A done follow-up item makes the final review run.
      await createPlan({ tasks: [doneTask] as PlanSchema['tasks'] });
      mocks.execute.mockImplementation(async () => {
        await changeCode();
        await markComplete();
      });
    });

    test('status and docs time writes keep edits of the file and a new note', async () => {
      mocks.handleReviewCommand.mockImplementation(async () => {
        await replaceInFile(planFile, 'Second paragraph', 'Second paragraph (review)');
        return { tasksAppended: 0, issuesSaved: 1 };
      });
      mocks.runUpdateDocs.mockImplementation(async () => {
        await replaceInFile(planFile, 'Third paragraph', 'Third paragraph (docs)');
        await fixture.changePlanElsewhere(PLAN_ID, (plan) => {
          plan.note = 'User note';
        });
      });

      await runAgent({ updateDocs: 'after-review' });

      const plan = await fixture.readPlan(PLAN_ID);
      expect(plan.status).toBe('needs_review');
      expect(plan.note).toBe('User note');
      expect(plan.docsUpdatedAt).toBeTruthy();
      expect(plan.details).toContain('Second paragraph (review)');
      expect(plan.details).toContain('Third paragraph (docs)');
    });

    test('an edit during the prompt after the final review stays', async () => {
      const { persistReviewIssueDisposition } = await import('../review.js');
      mocks.handleReviewCommand.mockImplementation(async () => {
        const issue = { severity: 'major', category: 'bug', content: 'Fix the parser' } as const;
        const result = await persistReviewIssueDisposition(
          PLAN_ID,
          { kind: 'append', tasksToAppend: [issue], issuesToSave: [], issuesToResolve: [] } as any,
          fixture.workspaceDir
        );
        return { tasksAppended: result.appendedTaskCount, issuesSaved: 0 };
      });
      mocks.promptConfirm.mockImplementation(async () => {
        await replaceInFile(planFile, 'First paragraph', 'First paragraph (prompt)');
        return false;
      });

      await runAgent();

      expect(mocks.promptConfirm).toHaveBeenCalledTimes(1);
      const plan = await fixture.readPlan(PLAN_ID);
      expect(plan.details).toContain('First paragraph (prompt)');
      expect(plan.status).toBe('in_progress');
      expect(plan.tasks.map((task) => task.done)).toEqual([true, false]);
    });
  });

  describe('on a remote host', () => {
    let server: PlanServerFixture;
    let planUuid: string;

    beforeEach(async () => {
      await createPlan();
      planUuid = (await fixture.readPlan(PLAN_ID)).uuid!;
      server = new PlanServerFixture();
      await server.adoptLocalData(getDatabase());
    });

    afterEach(() => {
      server.close();
    });

    test('a completion on the server ends the loop, and the changes of both sides stay', async () => {
      mocks.execute.mockImplementation(async () => {
        await changeCode();
        await replaceInFile(planFile, 'Third paragraph', 'Third paragraph (agent)');
        await server.replaceInDetails(planUuid, 'First paragraph', 'First paragraph (user)');
        await server.setText(planUuid, 'note', 'User note');
        await server.setField(planUuid, 'status', 'needs_review');
      });

      await runAgent({ steps: '3' });

      expect(mocks.execute).toHaveBeenCalledTimes(1);
      const plan = server.readPlan(planUuid);
      expect(plan).toMatchObject({ status: 'needs_review', note: 'User note' });
      expect(plan.details).toContain('First paragraph (user)');
      expect(plan.details).toContain('Third paragraph (agent)');
    });

    test('the next iteration starts with the changes of the server', async () => {
      const files: string[] = [];
      mocks.execute.mockImplementation(async () => {
        files.push(await fs.readFile(planFile, 'utf8'));
        await changeCode(`change ${files.length}\n`);
        if (files.length === 1) {
          await server.replaceInDetails(planUuid, 'First paragraph', 'First paragraph (user)');
        }
      });

      await runAgent({ steps: '2' });

      expect(files).toHaveLength(2);
      expect(files[1]).toContain('First paragraph (user)');
    });

    test('a conflict stops the run, and the plan file keeps its text', async () => {
      mocks.execute.mockImplementation(async () => {
        await changeCode();
        await replaceInFile(planFile, 'Second paragraph', 'Agent paragraph');
        await server.replaceInDetails(planUuid, 'Second paragraph', 'User paragraph');
      });

      const error = await getRejection(runAgent({ steps: '3', workspaceSync: false }));

      expect(error.message).toContain('The details of plan 6 changed in the same place');
      expect(mocks.execute).toHaveBeenCalledTimes(1);
      expect(server.readPlan(planUuid).details).toContain('User paragraph');
      expect(await fs.readFile(planFile, 'utf8')).toContain('Agent paragraph');
    });

    test('continues after a short server problem, with one warning', async () => {
      mocks.execute.mockImplementation(async () => {
        await changeCode();
        server.mode = 'down';
        await refreshBeforeRead();
        await refreshBeforeRead();
        server.mode = 'normal';
        await server.replaceInDetails(planUuid, 'First paragraph', 'First paragraph (user)');
        await replaceInFile(planFile, 'Third paragraph', 'Third paragraph (agent)');
      });

      await runAgent();

      const warnings = mocks.warn.mock.calls.filter(([text]) =>
        String(text).includes('Last refresh')
      );
      expect(warnings).toHaveLength(1);
      const { details } = server.readPlan(planUuid);
      expect(details).toContain('First paragraph (user)');
      expect(details).toContain('Third paragraph (agent)');
    });
  });
});
