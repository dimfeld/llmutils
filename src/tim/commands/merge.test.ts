import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { clearAllTimCaches } from '../../testing.js';

const executorExecute = vi.hoisted(() => vi.fn());

vi.mock('../executors/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../executors/index.js')>()),
  buildExecutorAndLog: vi.fn(() => ({ execute: executorExecute })),
}));

vi.mock('../headless.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../headless.js')>()),
  runWithHeadlessAdapterIfEnabled: ({ callback }: { callback: () => Promise<void> }) => callback(),
  updateHeadlessSessionInfo: vi.fn(),
}));

import { closeDatabaseForTesting, getDatabase, openDatabase } from '../db/database.js';
import { setPlanBaseTracking } from '../db/plan.js';
import { clearPlanSyncContext } from '../db/plan_sync.js';
import { recordWorkspace } from '../db/workspace.js';
import { resolveProjectContext } from '../plan_materialize.js';
import type { PlanSchemaInput } from '../planSchema.js';
import { resolvePlanByNumericId, writePlanToDb } from '../plans.js';
import { finalizePlanBranch, handleMergeCommand, type MergeCommandOptions } from './merge.js';
import type { Executor } from '../executors/types.js';

type Vcs = 'git' | 'jj';

interface TestRepo {
  vcs: Vcs;
  tempRoot: string;
  originDir: string;
  /** A second Git clone that represents other people who push to origin. */
  upstreamDir: string;
  workDir: string;
}

const PLAN_UUID = '11111111-1111-4111-8111-111111111111';
const PARENT_UUID = '22222222-2222-4222-8222-222222222222';
const STACK_A_UUID = '33333333-3333-4333-8333-333333333333';
const STACK_B_UUID = '44444444-4444-4444-8444-444444444444';
const SIBLING_UUID = '55555555-5555-4555-8555-555555555555';
const BRANCH = 'feature/plan';

const jjAvailable = Bun.which('jj') !== null;
// The main merge path and the refusals run by default. The other cases run with SLOW_TESTS=1.
const slowTest = test.skipIf(!process.env.SLOW_TESTS);
const slowJjTest = test.skipIf(!process.env.SLOW_TESTS || !jjAvailable);
const command = { parent: { opts: () => ({}) } } as never;

function repoPaths(root: string): Pick<TestRepo, 'originDir' | 'upstreamDir' | 'workDir'> {
  return {
    originDir: path.join(root, 'origin.git'),
    upstreamDir: path.join(root, 'upstream'),
    workDir: path.join(root, 'work'),
  };
}

async function run(cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(args, { cwd, stdout: 'pipe', stderr: 'pipe' });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (exitCode !== 0) {
    throw new Error(`${args.join(' ')} failed (${exitCode}): ${stderr || stdout}`);
  }
  return stdout.trim();
}

async function configureGitUser(cwd: string): Promise<void> {
  await run(cwd, 'git', 'config', 'user.email', 'test@example.com');
  await run(cwd, 'git', 'config', 'user.name', 'Test User');
}

async function writeFiles(cwd: string, files: Record<string, string>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(cwd, name)), { recursive: true });
    await fs.writeFile(path.join(cwd, name), content);
  }
}

async function pushUpstream(repo: TestRepo, files: Record<string, string>): Promise<string> {
  await run(repo.upstreamDir, 'git', 'pull', '-q', 'origin', 'main');
  await writeFiles(repo.upstreamDir, files);
  await run(repo.upstreamDir, 'git', 'add', '-A');
  await run(repo.upstreamDir, 'git', 'commit', '-qm', 'upstream change');
  await run(repo.upstreamDir, 'git', 'push', '-q', 'origin', 'HEAD:main');
  return run(repo.upstreamDir, 'git', 'rev-parse', 'HEAD');
}

async function cloneRepo(vcs: Vcs, originDir: string, targetDir: string): Promise<void> {
  const parent = path.dirname(targetDir);
  if (vcs === 'git') {
    await run(parent, 'git', 'clone', '-q', originDir, targetDir);
    await configureGitUser(targetDir);
    return;
  }
  await run(parent, 'jj', 'git', 'clone', '--colocate', originDir, targetDir);
}

/**
 * Create origin, the upstream clone, the work clone, and an empty tim database in `root`. Process
 * starts and database migrations take much of the time of these tests, so each test copies a
 * template instead of doing all of this again.
 */
async function buildTemplate(root: string, vcs: Vcs, config: string): Promise<void> {
  const { originDir, upstreamDir, workDir } = repoPaths(root);
  await run(root, 'git', 'init', '-q', '--bare', '-b', 'main', originDir);
  await run(root, 'git', 'init', '-q', '-b', 'main', upstreamDir);
  await configureGitUser(upstreamDir);
  await run(upstreamDir, 'git', 'remote', 'add', 'origin', originDir);
  await writeFiles(upstreamDir, { 'shared.txt': 'base\n', '.tim/config/tim.yml': config });
  await run(upstreamDir, 'git', 'add', '-A');
  await run(upstreamDir, 'git', 'commit', '-qm', 'initial');
  await run(upstreamDir, 'git', 'push', '-q', 'origin', 'main');
  await cloneRepo(vcs, originDir, workDir);
  // The tests use `xdg` as XDG_CONFIG_HOME, so they find this database without migrations.
  openDatabase(path.join(root, 'xdg', 'tim', 'tim.db')).close(false);
  // The sample hooks are most of the files in a new repository, and make each copy slow.
  for (const gitDir of [originDir, path.join(upstreamDir, '.git'), path.join(workDir, '.git')]) {
    await fs.rm(path.join(gitDir, 'hooks'), { recursive: true, force: true });
    await fs.mkdir(path.join(gitDir, 'hooks'));
  }
}

/** Copy a template, and point the remotes of the copied clones at the copied origin. */
async function copyTemplate(templateRoot: string, targetRoot: string): Promise<void> {
  await fs.cp(templateRoot, targetRoot, { recursive: true, preserveTimestamps: true });
  const { upstreamDir, workDir } = repoPaths(targetRoot);
  for (const dir of [upstreamDir, workDir]) {
    const configPath = path.join(dir, '.git', 'config');
    const gitConfig = await fs.readFile(configPath, 'utf8');
    await fs.writeFile(configPath, gitConfig.replaceAll(templateRoot, targetRoot));
  }
}

async function commit(
  repo: TestRepo,
  message: string,
  files: Record<string, string>
): Promise<void> {
  await writeFiles(repo.workDir, files);
  if (repo.vcs === 'git') {
    await run(repo.workDir, 'git', 'add', '-A');
    await run(repo.workDir, 'git', 'commit', '-qm', message);
  } else {
    await run(repo.workDir, 'jj', 'commit', '-m', message);
  }
}

/** Create a pushed branch with one commit for each entry, and leave it checked out. */
async function createBranch(
  repo: TestRepo,
  branch: string,
  startPoint: string,
  commits: Record<string, string>[]
): Promise<void> {
  const { vcs, workDir } = repo;
  if (vcs === 'git') {
    await run(workDir, 'git', 'checkout', '-q', '-b', branch, startPoint);
  } else {
    await run(workDir, 'jj', 'new', startPoint);
  }
  for (const [index, files] of commits.entries()) {
    await commit(repo, `${branch} step ${index + 1}`, files);
  }
  if (vcs === 'git') {
    await run(workDir, 'git', 'push', '-q', '-u', 'origin', branch);
  } else {
    await run(workDir, 'jj', 'bookmark', 'set', branch, '-r', '@-');
    await run(workDir, 'jj', 'git', 'push', '--bookmark', branch);
  }
}

async function localBranch(repo: TestRepo, branch: string, cwd = repo.workDir): Promise<string> {
  return repo.vcs === 'git'
    ? run(cwd, 'git', 'for-each-ref', '--format=%(objectname)', `refs/heads/${branch}`)
    : run(cwd, 'jj', 'log', '--no-graph', '-r', `bookmarks(exact:"${branch}")`, '-T', 'commit_id');
}

async function originBranch(repo: TestRepo, branch: string): Promise<string> {
  return run(
    repo.originDir,
    'git',
    'for-each-ref',
    '--format=%(objectname)',
    `refs/heads/${branch}`
  );
}

async function originFile(repo: TestRepo, name: string): Promise<string> {
  return run(repo.originDir, 'git', 'show', `main:${name}`);
}

async function originSubjects(repo: TestRepo, range: string): Promise<string[]> {
  const output = await run(repo.originDir, 'git', 'log', '--format=%s', range);
  return output ? output.split('\n') : [];
}

// Each test runs many real git and jj processes, which become slow when the full suite uses all CPUs.
describe('handleMergeCommand', { timeout: 30_000 }, () => {
  const originalCwd = process.cwd();
  const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
  const originalJjConfig = process.env.JJ_CONFIG;
  const tempRoots: string[] = [];
  const templates = new Map<string, string>();

  beforeEach(() => {
    executorExecute.mockReset();
    clearAllTimCaches();
    closeDatabaseForTesting();
    clearPlanSyncContext();
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    if (originalJjConfig === undefined) {
      delete process.env.JJ_CONFIG;
    } else {
      process.env.JJ_CONFIG = originalJjConfig;
    }
    clearAllTimCaches();
    closeDatabaseForTesting();
    clearPlanSyncContext();
    for (const dir of tempRoots.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  afterAll(async () => {
    for (const dir of templates.values()) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempRoot(): Promise<string> {
    return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-merge-')));
  }

  async function createRepo(
    vcs: Vcs,
    config = 'developmentWorkflow: trunk-based\n'
  ): Promise<TestRepo> {
    const tempRoot = await makeTempRoot();
    tempRoots.push(tempRoot);
    const repo: TestRepo = { vcs, tempRoot, ...repoPaths(tempRoot) };
    process.env.XDG_CONFIG_HOME = path.join(tempRoot, 'xdg');
    process.env.JJ_CONFIG = path.join(tempRoot, 'jj.toml');
    await fs.writeFile(
      process.env.JJ_CONFIG,
      '[user]\nname = "Test User"\nemail = "test@example.com"\n'
    );

    const templateKey = `${vcs}:${config}`;
    let template = templates.get(templateKey);
    if (!template) {
      template = await makeTempRoot();
      // Do not leave the directory of an incomplete template.
      try {
        await buildTemplate(template, vcs, config);
      } catch (error) {
        await fs.rm(template, { recursive: true, force: true });
        throw error;
      }
      templates.set(templateKey, template);
    }
    await copyTemplate(template, tempRoot);
    process.chdir(repo.workDir);
    return repo;
  }

  async function seedPlan(repo: TestRepo, overrides: Partial<PlanSchemaInput> = {}): Promise<void> {
    await writePlanToDb(
      {
        id: 10,
        uuid: PLAN_UUID,
        title: 'Add the feature',
        goal: 'Add it',
        status: 'needs_review',
        branch: BRANCH,
        tasks: [],
        ...overrides,
      },
      { cwdForIdentity: repo.workDir }
    );
  }

  async function planStatus(repo: TestRepo, planId = 10): Promise<string> {
    return (await resolvePlanByNumericId(planId, repo.workDir)).plan.status;
  }

  async function merge(options: MergeCommandOptions = {}): Promise<void> {
    await handleMergeCommand(10, options, command);
  }

  async function expectMerged(repo: TestRepo): Promise<void> {
    expect(await localBranch(repo, 'main')).toBe(await originBranch(repo, 'main'));
    expect(await localBranch(repo, BRANCH)).toBe('');
    expect(await originBranch(repo, BRANCH)).toBe('');
    expect(await planStatus(repo)).toBe('done');
  }

  describe.each<Vcs>(['git', 'jj'])('%s', (vcs) => {
    const vcsTest = test.skipIf(vcs === 'jj' && !jjAvailable);
    const slowVcsTest = vcs === 'jj' ? slowJjTest : slowTest;
    // For cases where the Git run is enough by default, because jj starts slower processes.
    const slowIfJjTest = vcs === 'jj' ? slowJjTest : test;

    slowIfJjTest('finalizes a completed plan without an agent or a status change', async () => {
      const repo = await createRepo(vcs);
      await seedPlan(repo);
      await createBranch(repo, BRANCH, 'main', [{ 'one.txt': 'one\n' }, { 'two.txt': 'two\n' }]);
      const upstream = await pushUpstream(repo, { 'upstream.txt': 'upstream\n' });
      const plan = (await resolvePlanByNumericId(10, repo.workDir)).plan;
      const execute = vi.fn();
      const result = await finalizePlanBranch({
        baseDir: repo.workDir,
        isJj: vcs === 'jj',
        branchName: BRANCH,
        plan,
        planFile: '',
        config: {},
        executor: { execute } as unknown as Executor,
      });
      expect(result).toEqual({ merged: true });
      expect(await originSubjects(repo, `${upstream}..main`)).toEqual(['Add the feature']);
      expect(await originFile(repo, 'one.txt')).toBe('one');
      expect(await originBranch(repo, BRANCH)).toBe('');
      expect(await planStatus(repo)).toBe('needs_review');
      expect(execute).not.toHaveBeenCalled();
    });

    vcsTest('skips finalization when the base branch is not merged', async () => {
      const repo = await createRepo(vcs);
      await createBranch(repo, 'feature/base', 'main', [{ 'base.txt': 'base\n' }]);
      await createBranch(repo, BRANCH, 'feature/base', [{ 'one.txt': 'one\n' }]);
      await seedPlan(repo, { baseBranch: 'feature/base' });
      const trunk = await originBranch(repo, 'main');
      const planHead = await originBranch(repo, BRANCH);
      const localHead = await localBranch(repo, BRANCH);
      const plan = (await resolvePlanByNumericId(10, repo.workDir)).plan;
      const execute = vi.fn();

      const result = await finalizePlanBranch({
        baseDir: repo.workDir,
        isJj: vcs === 'jj',
        branchName: BRANCH,
        plan,
        planFile: '',
        config: {},
        executor: { execute } as unknown as Executor,
      });

      expect(result).toEqual({
        merged: false,
        note: 'Plan 10 was not merged because its base branch "feature/base" is unmerged.',
      });
      expect(await originBranch(repo, 'main')).toBe(trunk);
      expect(await originBranch(repo, BRANCH)).toBe(planHead);
      expect(await localBranch(repo, BRANCH)).toBe(localHead);
      expect(execute).not.toHaveBeenCalled();
    });

    slowVcsTest('uses the plan executor to resolve finalization conflicts', async () => {
      const repo = await createRepo(vcs);
      await seedPlan(repo);
      await createBranch(repo, BRANCH, 'main', [{ 'shared.txt': 'feature\n' }]);
      await pushUpstream(repo, { 'shared.txt': 'upstream\n' });
      const plan = (await resolvePlanByNumericId(10, repo.workDir)).plan;
      const execute = vi.fn(async () => {
        await writeFiles(repo.workDir, { 'shared.txt': 'resolved\n' });
        if (vcs === 'git') {
          await run(repo.workDir, 'git', 'add', 'shared.txt');
          await run(repo.workDir, 'git', '-c', 'core.editor=true', 'rebase', '--continue');
        } else {
          await run(repo.workDir, 'jj', 'squash');
        }
      });
      await finalizePlanBranch({
        baseDir: repo.workDir,
        isJj: vcs === 'jj',
        branchName: BRANCH,
        plan,
        planFile: '',
        config: {},
        executor: { execute } as unknown as Executor,
      });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(await originFile(repo, 'shared.txt')).toBe('resolved');
      expect(await planStatus(repo)).toBe('needs_review');
    });

    vcsTest('squashes, rebases, and pushes the branch when trunk advanced', async () => {
      const repo = await createRepo(vcs);
      await writePlanToDb(
        {
          id: 9,
          uuid: PARENT_UUID,
          title: 'Parent',
          goal: 'Parent goal',
          status: 'in_progress',
          epic: true,
          tasks: [],
        },
        { cwdForIdentity: repo.workDir }
      );
      await seedPlan(repo, { parent: 9 });
      await createBranch(repo, BRANCH, 'main', [{ 'one.txt': 'one\n' }, { 'two.txt': 'two\n' }]);
      const upstream = await pushUpstream(repo, { 'upstream.txt': 'upstream\n' });

      await merge();

      expect(await originSubjects(repo, `${upstream}..main`)).toEqual(['Add the feature']);
      expect(await originFile(repo, 'one.txt')).toBe('one');
      expect(await originFile(repo, 'two.txt')).toBe('two');
      expect(await originFile(repo, 'upstream.txt')).toBe('upstream');
      await expectMerged(repo);
      expect(await planStatus(repo, 9)).toBe('done');
      expect(executorExecute).not.toHaveBeenCalled();
      // The checkout is on trunk.
      expect(await fs.readFile(path.join(repo.workDir, 'one.txt'), 'utf8')).toBe('one\n');
      expect(
        vcs === 'git'
          ? await run(repo.workDir, 'git', 'branch', '--show-current')
          : await run(repo.workDir, 'jj', 'log', '--no-graph', '-r', '@-', '-T', 'bookmarks')
      ).toBe('main');
    });

    slowVcsTest('merges the unmerged plans of the stack below the plan', async () => {
      const repo = await createRepo(vcs);
      await createBranch(repo, 'feature/a', 'main', [
        { 'a.txt': 'draft\n' },
        { 'a.txt': 'final\n' },
      ]);
      await createBranch(repo, 'feature/b', 'feature/a', [
        { 'b.txt': 'b\n' },
        { 'a.txt': 'from b\n' },
      ]);
      await createBranch(repo, BRANCH, 'feature/b', [
        { 'one.txt': 'one\n' },
        { 'two.txt': 'two\n' },
      ]);
      await writePlanToDb(
        {
          id: 8,
          uuid: STACK_A_UUID,
          title: 'Base A',
          goal: 'A',
          status: 'reviewed',
          branch: 'feature/a',
          tasks: [],
        },
        { cwdForIdentity: repo.workDir }
      );
      await writePlanToDb(
        {
          id: 9,
          uuid: STACK_B_UUID,
          title: 'Base B',
          goal: 'B',
          status: 'needs_review',
          branch: 'feature/b',
          basePlan: 8,
          tasks: [],
        },
        { cwdForIdentity: repo.workDir }
      );
      await seedPlan(repo, { basePlan: 9 });
      // The squash of plan A makes new commits. A merge of plan B that includes the original
      // commits of plan A would conflict with them, and so would a merge of this plan that
      // includes the original commits of plan B.
      const upstream = await pushUpstream(repo, { 'upstream.txt': 'upstream\n' });

      await merge();

      expect(executorExecute).not.toHaveBeenCalled();
      expect(await originSubjects(repo, `${upstream}..main`)).toEqual([
        'Add the feature',
        'Base B',
        'Base A',
      ]);
      expect(await originFile(repo, 'a.txt')).toBe('from b');
      expect(await originFile(repo, 'b.txt')).toBe('b');
      expect(await originFile(repo, 'one.txt')).toBe('one');
      expect(await originBranch(repo, 'feature/a')).toBe('');
      expect(await originBranch(repo, 'feature/b')).toBe('');
      expect(await planStatus(repo, 8)).toBe('done');
      expect(await planStatus(repo, 9)).toBe('done');
      await expectMerged(repo);
    });

    slowVcsTest('uses the executor to resolve conflicts', async () => {
      const repo = await createRepo(vcs);
      await seedPlan(repo);
      await createBranch(repo, BRANCH, 'main', [{ 'shared.txt': 'feature\n' }]);
      const upstream = await pushUpstream(repo, { 'shared.txt': 'upstream\n' });
      executorExecute.mockImplementation(async () => {
        await writeFiles(repo.workDir, { 'shared.txt': 'resolved\n' });
        if (vcs === 'git') {
          await run(repo.workDir, 'git', 'add', 'shared.txt');
          await run(repo.workDir, 'git', '-c', 'core.editor=true', 'rebase', '--continue');
        } else {
          await run(repo.workDir, 'jj', 'squash');
        }
      });

      await merge();

      expect(executorExecute).toHaveBeenCalledTimes(1);
      expect(await originSubjects(repo, `${upstream}..main`)).toEqual([`${BRANCH} step 1`]);
      expect(await originFile(repo, 'shared.txt')).toBe('resolved');
      await expectMerged(repo);
    });

    slowVcsTest('changes nothing when conflicts remain', async () => {
      const repo = await createRepo(vcs);
      await seedPlan(repo);
      await createBranch(repo, BRANCH, 'main', [
        { 'shared.txt': 'feature\n' },
        { 'two.txt': 'two\n' },
      ]);
      const branchBefore = await localBranch(repo, BRANCH);
      const upstream = await pushUpstream(repo, { 'shared.txt': 'upstream\n' });

      await expect(merge()).rejects.toThrow('Conflicts remain');

      expect(executorExecute).toHaveBeenCalledTimes(1);
      expect(await originBranch(repo, 'main')).toBe(upstream);
      expect(await originBranch(repo, BRANCH)).toBe(branchBefore);
      expect(await localBranch(repo, BRANCH)).toBe(branchBefore);
      expect(await planStatus(repo)).toBe('needs_review');
      if (vcs === 'jj') {
        expect(await localBranch(repo, 'main')).toBe(
          await run(repo.workDir, 'jj', 'log', '--no-graph', '-r', 'main@origin', '-T', 'commit_id')
        );
      }
    });

    slowVcsTest('rebases again when trunk moves during the push', async () => {
      const repo = await createRepo(vcs);
      await seedPlan(repo);
      await createBranch(repo, BRANCH, 'main', [{ 'shared.txt': 'feature\n' }]);
      await pushUpstream(repo, { 'shared.txt': 'upstream\n' });
      let racing = '';
      executorExecute.mockImplementation(async () => {
        racing = await pushUpstream(repo, { 'racing.txt': 'racing\n' });
        await writeFiles(repo.workDir, { 'shared.txt': 'resolved\n' });
        if (vcs === 'git') {
          await run(repo.workDir, 'git', 'add', 'shared.txt');
          await run(repo.workDir, 'git', '-c', 'core.editor=true', 'rebase', '--continue');
        } else {
          await run(repo.workDir, 'jj', 'squash');
        }
      });

      await merge();

      expect(executorExecute).toHaveBeenCalledTimes(1);
      expect(await originSubjects(repo, `${racing}..main`)).toEqual([`${BRANCH} step 1`]);
      expect(await originFile(repo, 'shared.txt')).toBe('resolved');
      await expectMerged(repo);
    });

    slowVcsTest('moves only the own commits of a plan whose base was squash-merged', async () => {
      const repo = await createRepo(vcs);
      await createBranch(repo, 'feature/base', 'main', [
        { 'base1.txt': 'draft\n' },
        { 'base1.txt': 'final\n' },
      ]);
      const baseCommit = await originBranch(repo, 'feature/base');
      await createBranch(repo, BRANCH, 'feature/base', [
        { 'one.txt': 'one\n' },
        { 'two.txt': 'two\n' },
      ]);
      await seedPlan(repo, { baseBranch: 'feature/base' });
      await setPlanBaseTracking(getDatabase(), {}, PLAN_UUID, { baseCommit });
      // Somebody changed the file again after the base was squash-merged. A merge that includes
      // the base plan's commits would conflict with this.
      await pushUpstream(repo, { 'base1.txt': 'final\n' });
      const upstream = await pushUpstream(repo, { 'base1.txt': 'changed later\n' });
      await run(repo.upstreamDir, 'git', 'push', '-q', 'origin', '--delete', 'feature/base');

      await merge();

      expect(executorExecute).not.toHaveBeenCalled();
      expect(await originSubjects(repo, `${upstream}..main`)).toEqual(['Add the feature']);
      expect(await originFile(repo, 'base1.txt')).toBe('changed later');
      expect(await originFile(repo, 'two.txt')).toBe('two');
      await expectMerged(repo);
    });

    slowVcsTest(
      'completes the cleanup when trunk already contains the squashed changes',
      async () => {
        const repo = await createRepo(vcs);
        await seedPlan(repo);
        await createBranch(repo, BRANCH, 'main', [{ 'one.txt': 'one\n' }, { 'two.txt': 'two\n' }]);
        // This is the state after a run that pushed trunk and then failed.
        const upstream = await pushUpstream(repo, { 'one.txt': 'one\n', 'two.txt': 'two\n' });

        await merge();

        expect(await originBranch(repo, 'main')).toBe(upstream);
        await expectMerged(repo);
      }
    );
  });

  slowTest('completes the cleanup when the branch has no commits beyond trunk', async () => {
    const repo = await createRepo('git');
    await seedPlan(repo, { status: 'done' });
    await createBranch(repo, BRANCH, 'main', [{ 'one.txt': 'one\n' }]);
    await run(repo.workDir, 'git', 'push', '-q', 'origin', `${BRANCH}:main`);
    const trunk = await originBranch(repo, 'main');

    await merge();

    expect(await originBranch(repo, 'main')).toBe(trunk);
    await expectMerged(repo);
  });

  slowTest('merges all child plans of an epic and stops at an incomplete one', async () => {
    const repo = await createRepo('git');
    await writePlanToDb(
      {
        id: 9,
        uuid: PARENT_UUID,
        title: 'Epic',
        goal: 'Epic goal',
        status: 'in_progress',
        epic: true,
        tasks: [],
      },
      { cwdForIdentity: repo.workDir }
    );
    await createBranch(repo, BRANCH, 'main', [{ 'one.txt': 'one\n' }]);
    await createBranch(repo, 'feature/stacked', BRANCH, [{ 'stacked.txt': 'stacked\n' }]);
    await seedPlan(repo, { parent: 9 });
    const writeStacked = (status: PlanSchemaInput['status']): Promise<unknown> =>
      writePlanToDb(
        {
          id: 11,
          uuid: SIBLING_UUID,
          title: 'Stacked child',
          goal: 'Stacked',
          status,
          branch: 'feature/stacked',
          basePlan: 10,
          parent: 9,
          tasks: [],
        },
        { cwdForIdentity: repo.workDir }
      );
    await writeStacked('in_progress');
    const trunk = await originBranch(repo, 'main');

    await expect(handleMergeCommand(9, {}, command)).rejects.toThrow(
      'Epic 9 has child plans that are not complete: 11 (Stacked child): in_progress'
    );
    expect(await originBranch(repo, 'main')).toBe(trunk);

    await writeStacked('needs_review');
    await handleMergeCommand(9, {}, command);

    expect(await originSubjects(repo, `${trunk}..main`)).toEqual([
      'feature/stacked step 1',
      'feature/plan step 1',
    ]);
    expect(await originFile(repo, 'stacked.txt')).toBe('stacked');
    expect(await originBranch(repo, 'feature/stacked')).toBe('');
    expect(await planStatus(repo, 11)).toBe('done');
    expect(await planStatus(repo, 9)).toBe('done');
    await expectMerged(repo);
  });

  slowTest('restores the Git branch when the push fails for a different reason', async () => {
    const repo = await createRepo('git');
    await seedPlan(repo);
    await createBranch(repo, BRANCH, 'main', [{ 'one.txt': 'one\n' }, { 'two.txt': 'two\n' }]);
    const branchBefore = await localBranch(repo, BRANCH);
    await fs.writeFile(path.join(repo.originDir, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', {
      mode: 0o755,
    });

    await expect(merge()).rejects.toThrow('Failed to push to main');

    expect(await localBranch(repo, BRANCH)).toBe(branchBefore);
    expect(await planStatus(repo)).toBe('needs_review');
  });

  slowJjTest(
    'jj: merges a base branch while a stacked branch is on origin, and describes the commit',
    async () => {
      const repo = await createRepo('jj');
      await seedPlan(repo);
      await createBranch(repo, BRANCH, 'main', [{ 'one.txt': 'one\n' }, { 'two.txt': 'two\n' }]);
      await createBranch(repo, 'feature/child', BRANCH, [{ 'child.txt': 'child\n' }]);
      const trunk = await originBranch(repo, 'main');
      const child = await originBranch(repo, 'feature/child');
      // In a new clone the child bookmark is not tracked, so jj protects the commits below it.
      await fs.rm(repo.workDir, { recursive: true, force: true });
      await cloneRepo('jj', repo.originDir, repo.workDir);
      process.chdir(repo.workDir);

      await merge();

      expect(await originSubjects(repo, `${trunk}..main`)).toEqual(['Add the feature']);
      expect(await originBranch(repo, 'feature/child')).toBe(child);
      await expectMerged(repo);
    }
  );

  slowJjTest('jj: describes a single commit without a description', async () => {
    const repo = await createRepo('jj');
    await seedPlan(repo);
    const trunk = await originBranch(repo, 'main');
    await writeFiles(repo.workDir, { 'one.txt': 'one\n' });
    await run(repo.workDir, 'jj', 'bookmark', 'set', BRANCH, '-r', '@');
    await run(repo.workDir, 'jj', 'new');

    await merge();

    expect(await originSubjects(repo, `${trunk}..main`)).toEqual(['Add the feature']);
    await expectMerged(repo);
  });

  slowTest('accepts a workspace in which an update command changed files', async () => {
    const repo = await createRepo(
      'git',
      [
        'developmentWorkflow: trunk-based',
        'workspaceCreation:',
        '  workspaceUpdateCommands:',
        '    - title: Change a file',
        '      command: echo setup >> shared.txt',
        '',
      ].join('\n')
    );
    await seedPlan(repo);
    await createBranch(repo, BRANCH, 'main', [{ 'one.txt': 'one\n' }, { 'two.txt': 'two\n' }]);
    const workspacePath = path.join(repo.tempRoot, 'workspace');
    await cloneRepo('git', repo.originDir, workspacePath);
    const { projectId } = await resolveProjectContext(repo.workDir);
    recordWorkspace(getDatabase(), { projectId, taskId: 'merge-ws', workspacePath });

    await merge({ workspace: 'merge-ws' });

    expect(await originFile(repo, 'shared.txt')).toBe('base');
    expect(await originFile(repo, 'two.txt')).toBe('two');
    expect(await originBranch(repo, BRANCH)).toBe('');
    expect(await localBranch(repo, BRANCH, workspacePath)).toBe('');
    expect(await localBranch(repo, 'main', workspacePath)).toBe(await originBranch(repo, 'main'));
    expect(await planStatus(repo)).toBe('done');
  });

  describe('refuses to merge', () => {
    async function expectRefused(repo: TestRepo, message: string): Promise<void> {
      const trunk = await originBranch(repo, 'main');
      const status = await planStatus(repo);
      await expect(merge()).rejects.toThrow(message);
      expect(await originBranch(repo, 'main')).toBe(trunk);
      expect(await planStatus(repo)).toBe(status);
    }

    test('when the project is not trunk-based', async () => {
      const repo = await createRepo('git', 'developmentWorkflow: pr-based\n');
      await seedPlan(repo);
      await expectRefused(repo, 'only when developmentWorkflow is "trunk-based"');
    });

    test('when the plan is not complete', async () => {
      const repo = await createRepo('git');
      await seedPlan(repo, { status: 'in_progress' });
      await expectRefused(repo, 'has the status "in_progress"');
    });

    test('when the plan branch is trunk', async () => {
      const repo = await createRepo('git');
      await seedPlan(repo, { branch: 'main' });
      await expectRefused(repo, 'is the trunk branch "main"');
    });

    test('when the checkout has uncommitted changes', async () => {
      const repo = await createRepo('git');
      await seedPlan(repo);
      await createBranch(repo, BRANCH, 'main', [{ 'one.txt': 'one\n' }]);
      await writeFiles(repo.workDir, { 'unrelated.txt': 'unrelated\n' });
      await expectRefused(repo, 'has uncommitted changes');
      expect(await fs.readFile(path.join(repo.workDir, 'unrelated.txt'), 'utf8')).toBe(
        'unrelated\n'
      );
    });

    test('when the local trunk has commits that are not on origin', async () => {
      const repo = await createRepo('git');
      await seedPlan(repo);
      await createBranch(repo, BRANCH, 'main', [{ 'one.txt': 'one\n' }]);
      await run(repo.workDir, 'git', 'checkout', '-q', 'main');
      await commit(repo, 'local only', { 'local.txt': 'local\n' });
      await expectRefused(repo, 'has commits that are not on origin');
    });

    test('when the base branch is not merged', async () => {
      const repo = await createRepo('git');
      await createBranch(repo, 'feature/base', 'main', [{ 'base.txt': 'base\n' }]);
      await createBranch(repo, BRANCH, 'feature/base', [{ 'one.txt': 'one\n' }]);
      await seedPlan(repo, { baseBranch: 'feature/base' });
      await expectRefused(repo, 'is stacked on branch "feature/base"');
    });
  });
});
