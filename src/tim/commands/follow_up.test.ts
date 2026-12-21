import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { clearAllTimCaches } from '../../testing.js';
import { closeDatabaseForTesting } from '../db/database.js';
import { clearPlanSyncContext } from '../db/plan_sync.js';
import { resolvePlanByNumericId, writePlanFile } from '../plans.js';
import type { PlanSchema } from '../planSchema.js';
import { isPlanReadyToFinish } from './finish.js';
import {
  handleFollowUpAddCommand,
  handleFollowUpDoneCommand,
  handleFollowUpRemoveCommand,
} from './follow_up.js';

vi.mock('../../logging.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../logging.js')>()),
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

const STRUCTURAL_REVIEW_AT = '2026-01-01T00:00:00.000Z';

describe('follow-up command handlers', () => {
  let tempDir: string;
  let tasksDir: string;
  let configPath: string;
  let originalCwd: string;
  let originalXdg: string | undefined;
  let globalOpts: { config: string };
  let logSpy: ReturnType<typeof vi.fn>;
  let warnSpy: ReturnType<typeof vi.fn>;

  async function seedPlan(tasks: PlanSchema['tasks'], extra: Partial<PlanSchema> = {}) {
    await writePlanFile(
      path.join(tasksDir, '100-follow-up.plan.md'),
      {
        id: 100,
        title: 'Follow-up Plan',
        goal: 'Track follow-up items',
        status: 'in_progress',
        tasks,
        ...extra,
      },
      { cwdForIdentity: tempDir }
    );
  }

  async function readPlan(): Promise<PlanSchema> {
    return (await resolvePlanByNumericId(100, tempDir)).plan;
  }

  function logOutput(): string {
    return logSpy.mock.calls.flat().map(String).join('\n');
  }

  beforeEach(async () => {
    clearAllTimCaches();
    closeDatabaseForTesting();
    clearPlanSyncContext();
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-follow-up-')));
    tasksDir = path.join(tempDir, 'tasks');
    await fs.mkdir(tasksDir, { recursive: true });
    await Bun.$`git init -b main`.cwd(tempDir).quiet();
    await Bun.$`git remote add origin https://example.com/acme/follow-up.git`.cwd(tempDir).quiet();
    configPath = path.join(tempDir, '.tim.yml');
    await fs.writeFile(configPath, 'paths:\n  tasks: tasks\n');
    globalOpts = { config: configPath };
    originalXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'config');
    originalCwd = process.cwd();
    process.chdir(tempDir);

    const loggingModule = await import('../../logging.js');
    logSpy = vi.mocked(loggingModule.log);
    warnSpy = vi.mocked(loggingModule.warn);
    logSpy.mockReset();
    warnSpy.mockReset();
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    if (originalXdg === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdg;
    }
    vi.clearAllMocks();
    clearAllTimCaches();
    closeDatabaseForTesting();
    clearPlanSyncContext();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  describe('add', () => {
    test('adds an open item with only a title', async () => {
      await seedPlan([]);

      await handleFollowUpAddCommand(100, '  Add tests  ', {}, globalOpts);

      const plan = await readPlan();
      expect(plan.tasks).toHaveLength(1);
      expect(plan.tasks[0]).toMatchObject({ title: 'Add tests', description: '', done: false });
      expect(logOutput()).toContain('Added follow-up item "Add tests" to plan 100');
      expect(logOutput()).not.toContain('index');
    });

    test('reopens a needs_review plan, which then cannot be finished', async () => {
      await seedPlan([{ title: 'Done', description: '', done: true }], { status: 'needs_review' });
      expect(isPlanReadyToFinish(await readPlan())).toBe(true);

      await handleFollowUpAddCommand(100, 'Fix review finding', { review: true }, globalOpts);

      const plan = await readPlan();
      expect(plan.status).toBe('in_progress');
      expect(isPlanReadyToFinish(plan)).toBe(false);
      expect(logOutput()).toContain('Plan 100 reopened to in_progress.');
    });

    test.each(['cancelled', 'deferred'] as const)(
      'keeps the status of a %s plan',
      async (status) => {
        await seedPlan([], { status });

        await handleFollowUpAddCommand(100, 'Late item', {}, globalOpts);

        const plan = await readPlan();
        expect(plan.tasks).toHaveLength(1);
        expect(plan.status).toBe(status);
      }
    );

    test('adds an item with a description', async () => {
      await seedPlan([{ title: 'Existing', description: 'old', done: false }]);

      await handleFollowUpAddCommand(100, 'Add logging', { description: 'Use logger' }, globalOpts);

      const plan = await readPlan();
      expect(plan.tasks.map((task) => task.title)).toEqual(['Existing', 'Add logging']);
      expect(plan.tasks[1].description).toBe('Use logger');
    });

    test('--review keeps structuralReviewAt', async () => {
      await seedPlan([], { structuralReviewAt: STRUCTURAL_REVIEW_AT });

      await handleFollowUpAddCommand(100, 'Fix null check', { review: true }, globalOpts);

      const plan = await readPlan();
      expect(plan.tasks).toHaveLength(1);
      expect(plan.structuralReviewAt).toBe(STRUCTURAL_REVIEW_AT);
    });

    test('an ordinary title clears structuralReviewAt', async () => {
      await seedPlan([], { structuralReviewAt: STRUCTURAL_REVIEW_AT });

      await handleFollowUpAddCommand(100, 'New feature work', {}, globalOpts);

      expect((await readPlan()).structuralReviewAt).toBeUndefined();
    });

    test('refuses an empty title', async () => {
      await seedPlan([]);

      await expect(handleFollowUpAddCommand(100, '   ', {}, globalOpts)).rejects.toThrow(
        'A follow-up item title is required.'
      );
      await expect(handleFollowUpAddCommand(100, undefined, {}, globalOpts)).rejects.toThrow(
        'A follow-up item title is required.'
      );
      expect((await readPlan()).tasks).toHaveLength(0);
    });
  });

  describe('done', () => {
    test('marks an item done by exact title, then the last item by unique prefix completes the plan', async () => {
      await seedPlan([
        { title: 'Write docs', description: '', done: false },
        { title: 'Fix the parser bug', description: '', done: false },
      ]);

      await handleFollowUpDoneCommand(100, { title: 'Write docs' }, globalOpts);
      let plan = await readPlan();
      expect(plan.tasks.map((task) => task.done)).toEqual([true, false]);
      expect(plan.status).toBe('in_progress');

      await handleFollowUpDoneCommand(100, { title: 'Fix the' }, globalOpts);
      plan = await readPlan();
      expect(plan.tasks.map((task) => task.done)).toEqual([true, true]);
      expect(plan.status).toBe('needs_review');
    });

    test('fails for an unknown or ambiguous title and changes nothing', async () => {
      await seedPlan([
        { title: 'Fix parser', description: '', done: false },
        { title: 'Fix lexer', description: '', done: false },
      ]);

      await expect(
        handleFollowUpDoneCommand(100, { title: 'Missing item' }, globalOpts)
      ).rejects.toThrow('Follow-up item with title "Missing item" not found in plan');
      await expect(handleFollowUpDoneCommand(100, { title: 'Fix' }, globalOpts)).rejects.toThrow(
        /Multiple follow-up items match prefix "Fix":\n {2}- "Fix parser"\n {2}- "Fix lexer"/
      );

      expect((await readPlan()).tasks.map((task) => task.done)).toEqual([false, false]);
    });

    test('refuses a missing title', async () => {
      await seedPlan([{ title: 'Item', description: '', done: false }]);
      await expect(handleFollowUpDoneCommand(100, {}, globalOpts)).rejects.toThrow('--title');
    });
  });

  describe('remove', () => {
    test('removes the middle item by title without an index warning', async () => {
      await seedPlan([
        { title: 'Item One', description: '', done: false },
        { title: 'Item Two', description: '', done: false },
        { title: 'Item Three', description: '', done: true },
      ]);

      await handleFollowUpRemoveCommand(100, { title: 'item two' }, globalOpts);

      const plan = await readPlan();
      expect(plan.tasks.map((task) => task.title)).toEqual(['Item One', 'Item Three']);
      expect(logOutput()).toContain('Removed follow-up item "Item Two" from plan 100');
      expect(logOutput()).not.toContain('index');
      expect(warnSpy).not.toHaveBeenCalled();
    });

    test('refuses when the plan has no items', async () => {
      await seedPlan([]);
      await expect(
        handleFollowUpRemoveCommand(100, { title: 'Anything' }, globalOpts)
      ).rejects.toThrow('Plan has no follow-up items to remove.');
    });

    test('refuses an unknown title and changes nothing', async () => {
      await seedPlan([{ title: 'Item One', description: '', done: false }]);
      await expect(handleFollowUpRemoveCommand(100, { title: 'Nope' }, globalOpts)).rejects.toThrow(
        'No follow-up item found with title containing "Nope".'
      );
      expect((await readPlan()).tasks).toHaveLength(1);
    });
  });
});
