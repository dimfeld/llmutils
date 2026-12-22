import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { getOctokit } from '../../common/github/octokit.js';
import { clearAllTimCaches } from '../../testing.js';
import { PlanServerFixture } from '../../lib/test-utils/plan_server_fixture.js';
import { log } from '../../logging.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { getLatestProofRun, insertProofRun } from '../db/proof_run.js';
import { upsertProofManualCheck } from '../db/proof_manual_check.js';
import { linkPlanToPrs, upsertPrStatus } from '../db/pr_status.js';
import { buildExecutorAndLog } from '../executors/index.js';
import type { Executor } from '../executors/types.js';
import { resolvePlanByUuid, writePlanToDb } from '../plans.js';
import { sendPendingResults } from '../results/send.js';
import { handleProofCommand } from './proof.js';

vi.mock('../executors/index.js', () => ({
  buildExecutorAndLog: vi.fn(),
  DEFAULT_EXECUTOR: 'codex-cli',
  defaultModelForExecutor: vi.fn(() => 'test-model'),
}));

// Proof writes its result to the PR description. The tests must not send requests to GitHub.
vi.mock('../../common/github/octokit.js', () => ({ getOctokit: vi.fn() }));

vi.mock('../../logging.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../logging.js')>()),
  log: vi.fn(),
}));

const PLAN_UUID = '44444444-4444-4444-8444-444444444444';

type CheckState = 'pass' | 'fail';

describe('tim proof --fix and --only-failed', () => {
  let tempDir: string;
  let repo: string;
  let originalCwd: string;
  let savedEnv: Record<string, string | undefined>;
  let sessions: string[];
  let prompts: string[];
  /** The states of AS-1 and AS-2 in the next proof runs. */
  let proofStates: [CheckState, CheckState][];
  let fix: () => Promise<void>;
  const updatePr = vi.fn(async (_input: { pull_number: number; body: string }) => {});

  async function git(cwd: string, ...args: string[]): Promise<string> {
    return (await Bun.$`git ${args}`.cwd(cwd).quiet().text()).trim();
  }

  async function writeCode(content: string): Promise<void> {
    await fs.writeFile(path.join(repo, 'code.txt'), content);
  }

  async function runProof(options: Parameters<typeof handleProofCommand>[1] = {}): Promise<void> {
    await handleProofCommand(
      1,
      { terminalInput: false, ...options },
      { parent: { opts: () => ({ config: path.join(repo, '.tim/config/tim.yml') }) } }
    );
  }

  function addPr(number: number, head: string, base: string, linked = true, state = 'open'): void {
    const db = getDatabase();
    const { status } = upsertPrStatus(db, {
      prUrl: `https://github.com/acme/repo/pull/${number}`,
      owner: 'acme',
      repo: 'repo',
      prNumber: number,
      title: head,
      state,
      draft: false,
      headBranch: head,
      baseBranch: base,
      lastFetchedAt: new Date().toISOString(),
    });
    if (linked) {
      linkPlanToPrs(db, PLAN_UUID, [status.id], 'auto');
    }
  }

  async function writeConfig(extra = ''): Promise<void> {
    await fs.writeFile(
      path.join(repo, '.tim/config/tim.yml'),
      `defaultExecutor: codex-cli\nproofGeneration:\n  instructions: Run it\n${extra}`
    );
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
    vi.mocked(getOctokit).mockReturnValue({
      rest: {
        pulls: { get: vi.fn(async () => ({ data: { body: 'Summary' } })), update: updatePr },
      },
    } as unknown as ReturnType<typeof getOctokit>);
    sessions = [];
    prompts = [];
    proofStates = [];
    fix = async () => {
      await writeCode('fixed');
    };

    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-proof-cli-fix-')));
    process.env.XDG_DATA_HOME = path.join(tempDir, 'data');
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'config');
    const remote = path.join(tempDir, 'remote.git');
    repo = path.join(tempDir, 'repo');
    await git(tempDir, 'init', '--bare', '-b', 'main', remote);
    await git(tempDir, 'clone', remote, repo);
    await git(repo, 'config', 'user.email', 'test@example.com');
    await git(repo, 'config', 'user.name', 'Test');
    await git(repo, 'config', 'commit.gpgsign', 'false');
    await git(repo, 'checkout', '-B', 'main');
    await writeCode('broken');
    await git(repo, 'add', '-A');
    await git(repo, 'commit', '-m', 'Initial');
    await git(repo, 'push', 'origin', 'main');
    for (const branch of ['lower', 'tip']) {
      await git(repo, 'checkout', '-b', branch);
      await git(repo, 'commit', '--allow-empty', '-m', branch);
      await git(repo, 'push', 'origin', branch);
    }
    await fs.writeFile(path.join(repo, '.git/info/exclude'), '.tim\n');
    await fs.mkdir(path.join(repo, '.tim/config'), { recursive: true });
    await writeConfig();
    process.chdir(repo);
    clearAllTimCaches();

    await writePlanToDb(
      {
        id: 1,
        uuid: PLAN_UUID,
        title: 'Orders',
        goal: 'Store orders',
        details:
          '## Acceptance Scenarios\n\n### AS-1: One\nExpected: One works.\n\n### AS-2: Two\nExpected: Two works.\n',
        status: 'done',
        branch: 'tip',
        tasks: [],
      },
      { cwdForIdentity: repo }
    );

    vi.mocked(buildExecutorAndLog).mockImplementation(
      () =>
        ({
          execute: async (prompt: string) => {
            prompts.push(prompt);
            if (prompt.startsWith('# Fix Proof Failures')) {
              sessions.push('fix');
              await fix();
              return;
            }
            sessions.push('proof');
            const states = proofStates.shift()!;
            await fs.writeFile(
              path.join(repo, '.tim/proofs/results.json'),
              JSON.stringify({
                scenarios: states.map((state, index) => ({
                  id: `AS-${index + 1}`,
                  source: 'acceptance',
                  title: 'T',
                  expected: 'E',
                  checks: [{ title: 'Works', state }],
                })),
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

  async function remoteFile(branch: string): Promise<string> {
    return await git(path.join(tempDir, 'remote.git'), 'show', `${branch}:code.txt`);
  }

  test('--max-fix-rounds requires --fix', async () => {
    await expect(runProof({ maxFixRounds: 1 })).rejects.toThrow('--max-fix-rounds requires --fix');
  });

  test('--only-failed without a stored failure starts nothing', async () => {
    await runProof({ onlyFailed: true });
    await runProof({ onlyFailed: true, fix: true });
    expect(log).toHaveBeenCalledWith('The plan has no stored proof failures.');
    expect(sessions).toEqual([]);
  });

  test('--only-failed runs proof for the failed scenarios', async () => {
    proofStates = [
      ['pass', 'fail'],
      ['pass', 'fail'],
    ];
    await runProof();
    await runProof({ onlyFailed: true });
    expect(sessions).toEqual(['proof', 'proof']);
    expect(prompts[1]).toContain('AS-1: One [optional]');
    expect(prompts[1]).toContain('AS-2: Two [necessary]');
  });

  test('--only-failed finds a failure that is only stored on the server', async () => {
    const server = new PlanServerFixture();
    try {
      const db = getDatabase();
      await server.adoptLocalData(db);
      const plan = server.readPlan(PLAN_UUID);
      insertProofRun(server.db, {
        runId: '77777777-7777-4777-8777-777777777777',
        planUuid: PLAN_UUID,
        projectId: plan.project_id,
        overall: 'failed',
        result: {
          scenarios: [
            {
              id: 'AS-2',
              source: 'acceptance',
              title: 'Two',
              checks: [{ title: 'Works', state: 'fail' }],
            },
          ],
        },
        checkedCommit: null,
        baseCommit: null,
      });
      proofStates = [['pass', 'pass']];

      await runProof({ onlyFailed: true });

      expect(prompts[0]).toContain('AS-1: One [optional]');
      expect(prompts[0]).toContain('AS-2: Two [necessary]');
    } finally {
      server.close();
    }
  });

  test('an acceptance made during a fix session stops the next session and updates the plan note', async () => {
    const server = new PlanServerFixture();
    try {
      const db = getDatabase();
      await server.adoptLocalData(db);
      proofStates = [['fail', 'pass']];
      await runProof();
      await sendPendingResults(db);
      const serverRun = getLatestProofRun(server.db, PLAN_UUID)!;

      fix = async () => {
        const scenario = serverRun.result.scenarios.find((item) => item.id === 'AS-1')!;
        upsertProofManualCheck(server.db, {
          planUuid: PLAN_UUID,
          projectId: serverRun.projectId,
          scenarioId: 'AS-1',
          checkTitle: 'Works',
          kind: 'accepted',
          note: 'This failure is accepted for now.',
          runId: serverRun.runId,
          scenarioCheckedByRunId: scenario.checkedByRunId ?? null,
          headCommit: serverRun.checkedCommit,
          baseCommit: serverRun.baseCommit,
          patchFiles: serverRun.patchFiles,
        });
      };

      await runProof({ onlyFailed: true, fix: true });

      expect(sessions).toEqual(['proof', 'fix']);
      expect(getLatestProofRun(db, PLAN_UUID)?.result.fixLoop?.stopReason).toBe('not_a_defect');
      const { plan } = await resolvePlanByUuid(PLAN_UUID, repo);
      expect(plan.note ?? '').not.toContain('AS-1: One');
      expect(plan.note ?? '').not.toContain('Proof result: Failed');
    } finally {
      server.close();
    }
  });

  test('--only-failed --fix starts with a fix session, and does not push without a PR', async () => {
    proofStates = [
      ['pass', 'fail'],
      ['pass', 'pass'],
    ];
    await runProof();
    expect((await resolvePlanByUuid(PLAN_UUID, repo)).plan.note).toContain('AS-2: Two');
    await runProof({ onlyFailed: true, fix: true });
    expect(sessions).toEqual(['proof', 'fix', 'proof']);
    expect(getLatestProofRun(getDatabase(), PLAN_UUID)?.overall).toBe('passed');
    expect(await remoteFile('tip')).toBe('broken');

    const { plan } = await resolvePlanByUuid(PLAN_UUID, repo);
    expect(plan.note ?? '').toBe('');
    expect(plan.status).toBe('done');
  });

  test('--max-fix-rounds overrides the config, and a failed result is not an error', async () => {
    await writeConfig('  maxFixRounds: 2\n');
    proofStates = [
      ['pass', 'fail'],
      ['pass', 'fail'],
    ];
    await runProof({ fix: true, maxFixRounds: 1 });
    expect(sessions).toEqual(['proof', 'fix', 'proof']);
    expect(log).toHaveBeenCalledWith('Proof result: Failed (1 failed, 1 passed)');
  });

  test('pushes the branch of an open PR, also when failures remain', async () => {
    addPr(1, 'tip', 'main');
    proofStates = [
      ['fail', 'fail'],
      ['pass', 'fail'],
    ];
    await runProof({ fix: true, maxFixRounds: 1 });
    expect(prompts[1]).toContain('Do not commit and do not push.');
    expect(await remoteFile('tip')).toBe('fixed');
    expect(updatePr).toHaveBeenLastCalledWith(
      expect.objectContaining({ pull_number: 1, body: expect.stringContaining('AS-2') })
    );
  });

  test('does not push when a fix session changed nothing', async () => {
    addPr(1, 'tip', 'main');
    await git(repo, 'commit', '--allow-empty', '-m', 'Local');
    fix = async () => {};
    proofStates = [['fail', 'fail']];
    await runProof({ fix: true });
    expect(await git(repo, 'rev-parse', 'origin/tip')).toBe(await git(repo, 'rev-parse', 'HEAD~1'));
  });

  test('gives the split stack of the plan to the fix agent', async () => {
    addPr(1, 'lower', 'main');
    addPr(2, 'tip', 'lower');
    addPr(3, 'other-work', 'tip', false);
    fix = async () => {
      await git(repo, 'checkout', 'lower');
      await writeCode('fixed');
      await git(repo, 'commit', '-am', 'Fix');
      await git(repo, 'rebase', 'lower', 'tip');
      await git(repo, 'push', '--force-with-lease', 'origin', 'lower', 'tip');
    };
    // The post-apply change goes on the tip, and tim pushes it.
    await writeConfig(
      'postApplyCommands:\n  - title: Format\n    command: echo formatted >> code.txt\n'
    );
    proofStates = [
      ['fail', 'pass'],
      ['pass', 'pass'],
    ];
    await runProof({ fix: true });
    expect(prompts[1]).toContain('- `lower` (based on `main`)\n- `tip` (based on `lower`)');
    expect(prompts[1]).not.toContain('other-work');
    expect(await remoteFile('lower')).toBe('fixed');
    expect(await remoteFile('tip')).toBe('fixedformatted');
  });

  test('requires the branch of the PR', async () => {
    addPr(1, 'tip', 'main');
    await git(repo, 'checkout', 'main');
    await expect(runProof({ fix: true })).rejects.toThrow('Check out tip');
    expect(sessions).toEqual([]);
  });

  test('a post-apply failure is an error, and tim does not push', async () => {
    addPr(1, 'tip', 'main');
    await writeConfig('postApplyCommands:\n  - title: Type check\n    command: "false"\n');
    proofStates = [['fail', 'pass']];
    await expect(runProof({ fix: true })).rejects.toThrow('Required command "Type check" failed');
    expect(await remoteFile('tip')).toBe('broken');
  });

  test('an executor error of the fix session is an error', async () => {
    fix = async () => {
      throw new Error('session limit');
    };
    proofStates = [['fail', 'pass']];
    await expect(runProof({ fix: true })).rejects.toThrow('session limit');
  });
});
