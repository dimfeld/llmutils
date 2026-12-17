import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { computePatchMap, runGit } from '../../common/patch_identity.js';
import {
  getProofCurrency,
  keepProofCommits,
  proofBaseRefName,
  proofRefName,
  type ProofCurrency,
} from './currency.js';

const PLAN_UUID = '22222222-2222-4222-8222-222222222222';
const LINES = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`);

let repo: string;
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function gitIn(dir: string, ...args: string[]): Promise<string> {
  return (await runGit(dir, args)).trim();
}

async function git(...args: string[]): Promise<string> {
  return await gitIn(repo, ...args);
}

async function write(file: string, content: string, dir: string = repo): Promise<void> {
  await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
  await fs.writeFile(path.join(dir, file), content);
}

async function commit(message: string, dir: string = repo): Promise<string> {
  await gitIn(dir, 'add', '-A');
  await gitIn(dir, 'commit', '-q', '--allow-empty', '-m', message);
  return await gitIn(dir, 'rev-parse', 'HEAD');
}

async function initRepo(dir: string): Promise<void> {
  await gitIn(dir, 'init', '-q', '-b', 'main');
  await gitIn(dir, 'config', 'user.email', 'test@example.com');
  await gitIn(dir, 'config', 'user.name', 'Test');
  await gitIn(dir, 'config', 'commit.gpgsign', 'false');
}

interface CheckedRun {
  checkedCommit: string;
  baseCommit: string;
  patchFiles: Record<string, string>;
}

/** main has src/app.ts and src/other.ts. The feature branch changes line 10 of src/app.ts. */
async function setUpCheckedFeature(): Promise<CheckedRun> {
  await write('src/app.ts', `${LINES.join('\n')}\n`);
  await write('src/other.ts', 'other\n');
  const baseCommit = await commit('base');
  await git('checkout', '-q', '-b', 'feature');
  await write(
    'src/app.ts',
    `${LINES.map((line, i) => (i === 9 ? 'line 10 changed' : line)).join('\n')}\n`
  );
  const checkedCommit = await commit('feature');
  return {
    checkedCommit,
    baseCommit,
    patchFiles: await computePatchMap(repo, baseCommit, checkedCommit),
  };
}

async function currency(run: CheckedRun, headCommit?: string): Promise<ProofCurrency> {
  return await getProofCurrency({
    run,
    gitRoot: repo,
    headCommit: headCommit ?? (await git('rev-parse', 'HEAD')),
    baseBranch: 'main',
  });
}

/** Adds a commit to main and rebases the feature branch onto it. */
async function moveMainAndRebase(file: string, content: string): Promise<void> {
  await git('checkout', '-q', 'main');
  await write(file, content);
  await commit('main moves');
  await git('checkout', '-q', 'feature');
  await git('rebase', '-q', 'main');
}

beforeEach(async () => {
  repo = await makeTempDir('tim-proof-currency-');
  await initRepo(repo);
});

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('getProofCurrency in a Git repository', () => {
  test('the checked commit is current', async () => {
    const run = await setUpCheckedFeature();
    expect(await currency(run)).toEqual({
      state: 'current',
      changedFiles: [],
      baseMoved: 0,
      reason: expect.any(String),
    });
  });

  test('a rebase onto a base that changed other files stays current', async () => {
    const run = await setUpCheckedFeature();
    await moveMainAndRebase('src/other.ts', 'other changed\n');
    expect(await currency(run)).toMatchObject({ state: 'current', baseMoved: 1 });
  });

  test('an amend without a code change stays current', async () => {
    const run = await setUpCheckedFeature();
    await git('commit', '-q', '--amend', '-m', 'new message');
    expect(await git('rev-parse', 'HEAD')).not.toBe(run.checkedCommit);
    expect(await currency(run)).toMatchObject({ state: 'current' });
  });

  test('a code change makes the result stale and names the file', async () => {
    const run = await setUpCheckedFeature();
    await write('src/new.ts', 'new\n');
    await commit('code');
    expect(await currency(run)).toMatchObject({ state: 'stale', changedFiles: ['src/new.ts'] });
  });

  test('a lockfile change makes the result stale', async () => {
    const run = await setUpCheckedFeature();
    await write('bun.lock', 'lock\n');
    await commit('lock');
    expect(await currency(run)).toMatchObject({ state: 'stale', changedFiles: ['bun.lock'] });
  });

  test('documentation and test changes keep the result current', async () => {
    const run = await setUpCheckedFeature();
    await write('docs/guide.md', 'docs\n');
    await write('src/app.test.ts', 'test\n');
    await commit('docs and tests');
    expect(await currency(run)).toMatchObject({ state: 'current' });
  });

  test('a base change in the same file, outside the changed lines, stays current', async () => {
    const run = await setUpCheckedFeature();
    // Line 8 is in the context lines of the change, so the patch hash of the file changes.
    await moveMainAndRebase(
      'src/app.ts',
      `${LINES.map((line, i) => (i === 7 ? 'line 8 from main' : line)).join('\n')}\n`
    );
    const result = await currency(run);
    expect(result).toMatchObject({ state: 'current', baseMoved: 1 });
    expect(result.reason).toContain('after the base changes');
  });

  test('a base change on the same lines makes the result stale', async () => {
    const run = await setUpCheckedFeature();
    await git('checkout', '-q', 'main');
    await write(
      'src/app.ts',
      `${LINES.map((line, i) => (i === 9 ? 'main line 10' : line)).join('\n')}\n`
    );
    await commit('main changes line 10');
    await git('checkout', '-q', 'feature');
    // The rebase conflicts. Resolve it with the content of the feature.
    await runGit(repo, ['rebase', '-q', 'main']).catch(() => undefined);
    await write(
      'src/app.ts',
      `${LINES.map((line, i) => (i === 9 ? 'line 10 changed' : line)).join('\n')}\n`
    );
    await git('add', '-A');
    await gitIn(repo, '-c', 'core.editor=true', 'rebase', '--continue');

    const result = await currency(run);
    expect(result).toMatchObject({ state: 'stale', changedFiles: ['src/app.ts'] });
    expect(result.reason).toContain('the same lines');
  });

  test('a merged lower PR of a split stack keeps the result current', async () => {
    await write('src/app.ts', 'app\n');
    const baseCommit = await commit('base');
    await git('checkout', '-q', '-b', 'feature');
    await write('src/lower.ts', 'lower\n');
    await commit('lower PR');
    await write('src/upper.ts', 'upper\n');
    const checkedCommit = await commit('upper PR');
    const run = {
      checkedCommit,
      baseCommit,
      patchFiles: await computePatchMap(repo, baseCommit, checkedCommit),
    };

    // The lower PR is squash-merged into main, and the upper branch is rebased onto main.
    await git('checkout', '-q', 'main');
    await write('src/lower.ts', 'lower\n');
    await commit('Squash merge of the lower PR');
    await git('checkout', '-q', '-B', 'upper', 'main');
    await write('src/upper.ts', 'upper\n');
    const head = await commit('upper PR');

    expect(await currency(run, head)).toMatchObject({ state: 'current', baseMoved: 1 });
  });

  test('without the checked commit, the patch maps decide', async () => {
    const run = await setUpCheckedFeature();
    const missing = { ...run, checkedCommit: 'f'.repeat(40) };
    expect(await currency(missing)).toMatchObject({ state: 'current', baseMoved: null });

    await write('src/new.ts', 'new\n');
    await commit('code');
    const result = await currency(missing);
    expect(result).toMatchObject({ state: 'stale', changedFiles: ['src/new.ts'] });
    expect(result.reason).toContain('not available');
  });

  test('is unknown without a stored patch identity or a head commit', async () => {
    const run = await setUpCheckedFeature();
    expect(await currency({ ...run, patchFiles: null } as never)).toMatchObject({
      state: 'unknown',
    });
    expect(await currency(run, 'e'.repeat(40))).toMatchObject({ state: 'unknown' });
  });
});

describe('keepProofCommits', () => {
  test('fetches the refs into a different clone', async () => {
    const run = await setUpCheckedFeature();
    const primary = await makeTempDir('tim-proof-primary-');
    await initRepo(primary);
    await write('README', 'primary\n', primary);
    await commit('primary', primary);

    await keepProofCommits({
      planUuid: PLAN_UUID,
      workspaceRoot: repo,
      primaryRoot: primary,
      checkedCommit: run.checkedCommit,
      baseCommit: run.baseCommit,
    });

    expect(await gitIn(primary, 'rev-parse', proofRefName(PLAN_UUID))).toBe(run.checkedCommit);
    expect(await gitIn(primary, 'rev-parse', proofBaseRefName(PLAN_UUID))).toBe(run.baseCommit);
  });

  test('updates the refs directly in the same repository', async () => {
    const run = await setUpCheckedFeature();
    const worktree = path.join(await makeTempDir('tim-proof-worktree-'), 'wt');
    await git('worktree', 'add', '-q', '--detach', worktree, 'main');

    await keepProofCommits({
      planUuid: PLAN_UUID,
      workspaceRoot: worktree,
      primaryRoot: repo,
      checkedCommit: run.checkedCommit,
      baseCommit: run.baseCommit,
    });

    expect(await git('rev-parse', proofRefName(PLAN_UUID))).toBe(run.checkedCommit);
  });
});

describe.skipIf(!process.env.SLOW_TESTS)('getProofCurrency in a jj repository', () => {
  async function jj(...args: string[]): Promise<string> {
    const proc = Bun.spawn(['jj', ...args], { cwd: repo, stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) throw new Error(`jj ${args.join(' ')} failed: ${stderr}`);
    return stdout.trim();
  }

  async function commitId(rev: string): Promise<string> {
    return await jj('log', '-r', rev, '--no-graph', '-T', 'commit_id');
  }

  test('a rebase and a rewrite stay current, and a code change is stale', async () => {
    await jj('git', 'init', '--colocate');
    await jj('config', 'set', '--repo', 'user.email', 'test@example.com');
    await jj('config', 'set', '--repo', 'user.name', 'Test');
    await write('src/app.ts', `${LINES.join('\n')}\n`);
    await jj('commit', '-m', 'base');
    await jj('bookmark', 'create', 'main', '-r', '@-');
    await write(
      'src/app.ts',
      `${LINES.map((line, i) => (i === 9 ? 'changed' : line)).join('\n')}\n`
    );
    await jj('commit', '-m', 'feature');
    const baseCommit = await commitId('main');
    const checkedCommit = await commitId('@-');
    const featureChange = await jj('log', '-r', '@-', '--no-graph', '-T', 'change_id');
    const run = {
      checkedCommit,
      baseCommit,
      patchFiles: await computePatchMap(repo, baseCommit, checkedCommit),
    };

    // main moves, and the feature is rebased onto it. jj rewrites the commit IDs.
    await jj('new', 'main');
    await write('src/other.ts', 'other\n');
    await jj('commit', '-m', 'main moves');
    await jj('bookmark', 'set', 'main', '-r', '@-');
    await jj('rebase', '-s', featureChange, '-d', 'main');
    await jj('new', featureChange);
    const rebased = await commitId(featureChange);
    expect(rebased).not.toBe(checkedCommit);
    expect(await currency(run, rebased)).toMatchObject({ state: 'current', baseMoved: 1 });

    await write('src/new.ts', 'new\n');
    await jj('commit', '-m', 'code');
    expect(await currency(run, await commitId('@-'))).toMatchObject({
      state: 'stale',
      changedFiles: ['src/new.ts'],
    });
  });
});
