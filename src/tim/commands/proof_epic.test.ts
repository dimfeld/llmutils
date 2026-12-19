import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { clearAllTimCaches } from '../../testing.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { getPlanByUuid } from '../db/plan.js';
import { getLatestProofRun } from '../db/proof_run.js';
import { buildExecutorAndLog } from '../executors/index.js';
import type { Executor } from '../executors/types.js';
import type { PlanSchemaInput } from '../planSchema.js';
import { writePlanToDb } from '../plans.js';
import { loadEpicProofScope, resolveEpicTips, type EpicProofTip } from '../proof/epic_tips.js';
import { setupWorkspace } from '../workspace/workspace_setup.js';
import { handleProofCommand } from './proof.js';

vi.mock('../executors/index.js', () => ({
  buildExecutorAndLog: vi.fn(),
  DEFAULT_EXECUTOR: 'codex-cli',
  defaultModelForExecutor: vi.fn(() => 'test-model'),
}));

// The workspace selection has its own tests. Here, the workspace is the clone of the test.
vi.mock('../workspace/workspace_setup.js', () => ({ setupWorkspace: vi.fn() }));

const EPIC_UUID = '55555555-5555-4555-8555-555555555555';

function childUuid(id: number): string {
  return `66666666-6666-4666-8666-${String(id).padStart(12, '0')}`;
}

/** A remote has `main`, `lower` (on main), `tip` (on lower), and `other` (on main). */
describe('tim proof for an epic', () => {
  let tempDir: string;
  let remote: string;
  let repo: string;
  let originalCwd: string;
  let savedEnv: Record<string, string | undefined>;
  let prompts: string[];
  let proofStates: ('pass' | 'fail')[];

  async function git(cwd: string, ...args: string[]): Promise<string> {
    return (await Bun.$`git ${args}`.cwd(cwd).quiet().text()).trim();
  }

  async function addBranch(branch: string, base: string): Promise<string> {
    await git(repo, 'checkout', '-q', '-b', branch, base);
    await fs.writeFile(path.join(repo, `${branch}.txt`), branch);
    await git(repo, 'add', '-A');
    await git(repo, 'commit', '-q', '-m', branch);
    await git(repo, 'push', '-q', 'origin', branch);
    return await git(repo, 'rev-parse', 'HEAD');
  }

  async function writeChild(id: number, overrides: Partial<PlanSchemaInput>): Promise<void> {
    await writePlanToDb(
      {
        id,
        uuid: childUuid(id),
        title: `Child ${id}`,
        goal: `Goal ${id}`,
        details: '',
        status: 'needs_review',
        parent: 1,
        tasks: [],
        ...overrides,
      },
      { cwdForIdentity: repo }
    );
  }

  async function runProof(options: Parameters<typeof handleProofCommand>[1] = {}): Promise<void> {
    await handleProofCommand(
      1,
      { terminalInput: false, ...options },
      { parent: { opts: () => ({ config: path.join(repo, '.tim/config/tim.yml') }) } }
    );
  }

  async function resolveTips(): Promise<EpicProofTip[]> {
    return await resolveEpicTips(repo, loadEpicProofScope(getDatabase(), EPIC_UUID)!);
  }

  beforeEach(async () => {
    savedEnv = {
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    };
    originalCwd = process.cwd();
    clearAllTimCaches();
    closeDatabaseForTesting();
    vi.clearAllMocks();
    prompts = [];
    proofStates = [];

    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-proof-epic-')));
    process.env.XDG_DATA_HOME = path.join(tempDir, 'data');
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'config');
    remote = path.join(tempDir, 'remote.git');
    repo = path.join(tempDir, 'repo');
    await git(tempDir, 'init', '-q', '--bare', '-b', 'main', remote);
    await git(tempDir, 'clone', '-q', remote, repo);
    await git(repo, 'config', 'user.email', 'test@example.com');
    await git(repo, 'config', 'user.name', 'Test');
    await git(repo, 'config', 'commit.gpgsign', 'false');
    await git(repo, 'checkout', '-q', '-B', 'main');
    await fs.writeFile(path.join(repo, 'code.txt'), 'broken');
    await git(repo, 'add', '-A');
    await git(repo, 'commit', '-q', '-m', 'Initial');
    await git(repo, 'push', '-q', 'origin', 'main');
    await git(repo, 'remote', 'set-head', 'origin', 'main');
    await addBranch('lower', 'main');
    await addBranch('tip', 'lower');
    await addBranch('other', 'main');
    await git(repo, 'checkout', '-q', 'main');

    await fs.writeFile(path.join(repo, '.git/info/exclude'), '.tim\n');
    await fs.mkdir(path.join(repo, '.tim/config'), { recursive: true });
    await fs.writeFile(
      path.join(repo, '.tim/config/tim.yml'),
      'defaultExecutor: codex-cli\nproofGeneration:\n  instructions: Run it\n'
    );
    process.chdir(repo);
    clearAllTimCaches();

    await writePlanToDb(
      {
        id: 1,
        uuid: EPIC_UUID,
        title: 'Orders epic',
        goal: 'Store orders',
        details: '## Acceptance Scenarios\n\n### AS-1: One\nExpected: One works.\n',
        status: 'in_progress',
        epic: true,
        tasks: [],
      },
      { cwdForIdentity: repo }
    );
    await writeChild(2, { branch: 'lower' });
    await writeChild(3, { branch: 'tip', dependencies: [2] });

    vi.mocked(setupWorkspace).mockImplementation(async (options) => {
      await git(repo, 'checkout', '-q', options.checkoutBranch!);
      return { baseDir: repo, planFile: '' } as Awaited<ReturnType<typeof setupWorkspace>>;
    });
    vi.mocked(buildExecutorAndLog).mockImplementation(
      () =>
        ({
          execute: async (prompt: string) => {
            prompts.push(prompt);
            if (prompt.startsWith('# Fix Proof Failures')) {
              await fs.writeFile(path.join(repo, 'code.txt'), 'fixed');
              return;
            }
            await fs.writeFile(
              path.join(repo, '.tim/proofs/results.json'),
              JSON.stringify({
                scenarios: [
                  {
                    id: 'AS-1',
                    source: 'acceptance',
                    title: 'T',
                    expected: 'E',
                    checks: [{ title: 'Works', state: proofStates.shift() ?? 'pass' }],
                  },
                ],
              })
            );
          },
        }) as unknown as Executor
    );
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    clearAllTimCaches();
    closeDatabaseForTesting();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('checks out the tip in a workspace and does not change the epic', async () => {
    await runProof();

    expect(setupWorkspace).toHaveBeenCalledTimes(1);
    expect(vi.mocked(setupWorkspace).mock.calls[0][0]).toMatchObject({
      autoWorkspace: true,
      planUuid: EPIC_UUID,
      checkoutBranch: 'tip',
      createBranch: false,
      requireWorkspace: true,
      skipBaseTracking: true,
    });
    expect(getPlanByUuid(getDatabase(), EPIC_UUID)).toMatchObject({
      branch: null,
      base_branch: null,
      base_commit: null,
    });
    expect(getLatestProofRun(getDatabase(), EPIC_UUID)).toMatchObject({
      checkedCommit: await git(repo, 'rev-parse', 'tip'),
      result: { scope: { tips: [{ id: 3, branch: 'tip', merged: false }] } },
    });
    expect(getLatestProofRun(getDatabase(), childUuid(3))).toBeNull();
  });

  test('--fix works on the stack of the child plans, and the next proof run checks the new commit', async () => {
    const before = await git(repo, 'rev-parse', 'tip');
    proofStates = ['fail', 'pass'];
    await runProof({ fix: true });

    expect(prompts[1]).toContain('- `lower` (based on `main`)\n- `tip` (based on `lower`)');
    const run = getLatestProofRun(getDatabase(), EPIC_UUID);
    expect(run?.overall).toBe('passed');
    expect(run?.checkedCommit).not.toBe(before);
    expect(run?.checkedCommit).toBe(await git(repo, 'rev-parse', 'tip'));
    expect(await git(remote, 'rev-parse', 'tip')).toBe(run?.checkedCommit);
    expect(getPlanByUuid(getDatabase(), EPIC_UUID)?.branch).toBeNull();
  });

  test('--fix is refused before any work when there is more than one tip', async () => {
    await writeChild(4, { branch: 'other' });
    await expect(runProof({ fix: true })).rejects.toThrow('it has more than one tip (plans 3, 4)');
    expect(setupWorkspace).not.toHaveBeenCalled();
    expect(prompts).toEqual([]);
  });

  test('--fix is refused when the tip is merged', async () => {
    await git(remote, 'branch', '-D', 'tip');
    await writeChild(3, { status: 'done', branch: 'tip', dependencies: [2] });
    await expect(runProof({ fix: true })).rejects.toThrow('the work of plan 3 is already merged');
    expect(setupWorkspace).not.toHaveBeenCalled();
  });

  test('a done plan without a branch on origin has its work on trunk', async () => {
    await git(remote, 'branch', '-D', 'tip');
    await writeChild(3, { status: 'done', branch: 'tip', dependencies: [2] });
    await runProof();
    expect(vi.mocked(setupWorkspace).mock.calls[0][0]).toMatchObject({ checkoutBranch: 'main' });
    // The patch of merged work is empty, so the result has no patch identity.
    expect(getLatestProofRun(getDatabase(), EPIC_UUID)).toMatchObject({
      checkedCommit: await git(repo, 'rev-parse', 'main'),
      patchFiles: null,
      result: { scope: { tips: [{ id: 3, branch: 'main', merged: true }] } },
    });
  });

  test('a tip with its own branch comes before a merged tip', async () => {
    await writeChild(3, { status: 'done', dependencies: [2] });
    await writeChild(4, { status: 'done', branch: 'other' });
    expect((await resolveTips()).map((tip) => [tip.plan.id, tip.branch, tip.merged])).toEqual([
      [4, 'other', false],
      [3, 'main', true],
    ]);
  });

  test('a tip without code is an error that names the plan', async () => {
    await writeChild(3, { branch: 'absent', dependencies: [2] });
    await expect(runProof()).rejects.toThrow(
      'The branch absent of plan 3 (Child 3) does not exist, and the plan is not done.'
    );
    await writeChild(3, { branch: undefined, dependencies: [2] });
    await expect(runProof()).rejects.toThrow('Plan 3 (Child 3) has no branch and is not done.');
    expect(setupWorkspace).not.toHaveBeenCalled();
  });

  test('with several tips, an old local copy of a branch does not hide the newest commit', async () => {
    await writeChild(4, { branch: 'other' });
    const clone = path.join(tempDir, 'clone');
    await git(tempDir, 'clone', '-q', '-b', 'other', remote, clone);
    await git(clone, 'config', 'user.email', 'test@example.com');
    await git(clone, 'config', 'user.name', 'Test');
    await git(clone, 'config', 'commit.gpgsign', 'false');
    await git(clone, 'commit', '-q', '--allow-empty', '-m', 'New');
    await git(clone, 'push', '-q', 'origin', 'other');

    await runProof();
    expect(getLatestProofRun(getDatabase(), EPIC_UUID)?.result.scope?.tips).toMatchObject([
      { id: 3, commit: await git(repo, 'rev-parse', 'tip') },
      { id: 4, commit: await git(clone, 'rev-parse', 'HEAD') },
    ]);
  });
});
