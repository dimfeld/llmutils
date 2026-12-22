// The review guide commands on a remote host, with a real tim server. Only the agents and the GitHub
// requests are replaced.

import { $ } from 'bun';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createCheckout } from '../../lib/test-utils/git_remote.js';
import { PlanServerFixture } from '../../lib/test-utils/plan_server_fixture.js';
import { waitUntil } from '../../lib/test-utils/runner_connection.js';
import { warn } from '../../logging.js';
import { clearAllTimCaches } from '../../testing.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { nonSyncedUpsertPlan } from '../db/plan.js';
import { getOrCreateProject } from '../db/project.js';
import {
  getReviewIssues,
  getReviewsByPlanUuid,
  getReviewsByPrUrl,
  type ReviewRow,
} from '../db/review.js';
import { getReviewFiles } from '../db/review_file.js';
import { buildExecutorAndLog } from '../executors/index.js';
import { listPendingResults } from '../results/pending.js';
import { sendPendingResults } from '../results/send.js';
import { addFixturePr } from '../shepherd_bot/test_fixtures.js';
import { checkoutPrBranch, gatherPrContext } from '../utils/pr_context_gathering.js';
import { handlePlanReviewGuideCommand } from './review_plan.js';
import { handleReviewGuideCommand } from './review_pr.js';

vi.mock('../../logging.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../logging.js')>()),
  log: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../../logging/tunnel_client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../logging/tunnel_client.js')>()),
  isTunnelActive: () => false,
}));

vi.mock('../executors/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../executors/index.js')>()),
  buildExecutorAndLog: vi.fn(),
}));

vi.mock('../utils/pr_context_gathering.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/pr_context_gathering.js')>()),
  gatherPrContext: vi.fn(),
  checkoutPrBranch: vi.fn(),
}));

const PLAN = '11111111-1111-4111-8111-111111111111';
const PR_URL = 'https://github.com/acme/app/pull/7';
const GUIDE = `# Guide

The value changes.

<diff file="app.ts"/>

<annotation file="app.ts" line="1" type="behavior-change">Callers now see 2.</annotation>
`;
const COMMAND = { parent: { opts: () => ({}) } } as never;
const OPTIONS = { executor: 'claude-code', nonInteractive: true };

describe('review guides on a remote host', () => {
  let server: PlanServerFixture;
  let tempDir: string;
  let repo: string;
  let originalCwd: string;
  /** Runs when the agent writes the guide. */
  let duringRun: () => Promise<void> | void;

  beforeEach(async () => {
    vi.mocked(warn).mockClear();
    clearAllTimCaches();
    closeDatabaseForTesting();
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-review-results-')));
    vi.stubEnv('XDG_CONFIG_HOME', path.join(tempDir, 'config'));
    vi.stubEnv('XDG_CACHE_HOME', path.join(tempDir, 'cache'));
    vi.stubEnv('TIM_NO_SERVER', '');
    originalCwd = process.cwd();
    repo = await createCheckout(path.join(tempDir, 'app'), 'https://github.com/acme/app.git');
    process.chdir(repo);
    await commitValue(1);
    await $`git checkout -b feature`.cwd(repo).quiet();
    await commitValue(2);

    const { id } = getOrCreateProject(getDatabase(), 'github.com__acme__app', {
      origin: 'created',
      name: 'App',
    });
    nonSyncedUpsertPlan(getDatabase(), id, {
      uuid: PLAN,
      planId: 1,
      title: 'Plan',
      goal: 'Goal',
      status: 'in_progress',
    });
    server = new PlanServerFixture();
    duringRun = () => undefined;
    vi.mocked(buildExecutorAndLog).mockReturnValue({ execute: runAgent } as never);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    closeDatabaseForTesting();
    clearAllTimCaches();
    vi.unstubAllEnvs();
    server.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function commitValue(value: number): Promise<void> {
    await fs.writeFile(path.join(repo, 'app.ts'), `export const value = ${value};\n`);
    await $`git add app.ts`.cwd(repo).quiet();
    await $`git -c user.name=Test -c user.email=test@example.com commit -m ${`Value ${value}`}`
      .cwd(repo)
      .quiet();
  }

  async function runAgent(prompt: string, plan: { executionMode: string }): Promise<string> {
    if (plan.executionMode !== 'bare') {
      const issue = { severity: 'major', category: 'bug', content: 'Bug', file: 'app.ts' };
      return JSON.stringify({
        issues: [{ ...issue, line: '1', suggestion: 'Fix it' }],
        recommendations: [],
        actionItems: [],
      });
    }
    await duringRun();
    const guidePath = prompt.match(/`([^`]+review-guide\.md)`/)![1];
    await fs.mkdir(path.dirname(guidePath), { recursive: true });
    await fs.writeFile(guidePath, GUIDE);
    return 'done';
  }

  function runPlanGuide(options: { guideOnly?: boolean } = {}): Promise<void> {
    return handlePlanReviewGuideCommand('1', { ...OPTIONS, ...options }, COMMAND);
  }

  function serverReview(): ReviewRow | undefined {
    return getReviewsByPlanUuid(server.db, PLAN)[0];
  }

  function warnings(): string {
    return vi.mocked(warn).mock.calls.flat().join('\n');
  }

  /** Compares the review of the host and of the server, without the values of one machine. */
  function expectSameReview(host: ReviewRow, stored: ReviewRow): void {
    const local = {
      id: expect.any(Number),
      project_id: expect.any(Number),
      pr_status_id: null,
      created_at: expect.any(String),
      updated_at: expect.any(String),
    };
    expect(stored).toEqual({ ...host, ...local });
    const hostIssues = getReviewIssues(getDatabase(), host.id);
    expect(hostIssues.map((issue) => issue.annotationKind)).toEqual([null, 'behavior-change']);
    expect(getReviewIssues(server.db, stored.id)).toEqual(
      hostIssues.map((issue) => ({
        ...issue,
        id: expect.any(Number),
        review_id: stored.id,
        created_at: expect.any(String),
        updated_at: expect.any(String),
      }))
    );
    const files = getReviewFiles(server.db, stored.id);
    expect(files).toEqual(getReviewFiles(getDatabase(), host.id));
    expect(files).toMatchObject([
      {
        path: 'app.ts',
        oldContent: 'export const value = 1;\n',
        newContent: 'export const value = 2;\n',
      },
    ]);
  }

  // AS-1
  test('a plan guide shows on the server while it runs, and then completely', async () => {
    await server.adoptLocalData(getDatabase());
    duringRun = () => waitUntil(() => serverReview()?.status === 'in_progress');
    await runPlanGuide();

    const [host] = getReviewsByPlanUuid(getDatabase(), PLAN);
    expect(host).toMatchObject({
      status: 'complete',
      review_guide: expect.stringContaining('+export const value = 2;'),
    });
    expectSameReview(host, serverReview()!);
    expect(listPendingResults(getDatabase())).toEqual([]);
    expect(warnings()).toBe('');
  });

  // AS-2. `gatherPrContext()` and `checkoutPrBranch()` need GitHub.
  test('a PR guide is complete on a server that does not have the PR', async () => {
    await server.adoptLocalData(getDatabase());
    const [baseSha, headSha] = (await $`git rev-parse main feature`.cwd(repo).text()).split('\n');
    const pr = { prUrl: PR_URL, owner: 'acme', repo: 'app' };
    const prStatusId = addFixturePr(getDatabase(), 7, pr);
    vi.mocked(checkoutPrBranch).mockResolvedValue(undefined as never);
    vi.mocked(gatherPrContext).mockResolvedValue({
      ...pr,
      prNumber: 7,
      baseBranch: 'main',
      headBranch: 'feature',
      baseSha,
      headSha,
      prStatus: { id: prStatusId, title: 'PR', changed_files: 1 },
    } as never);

    await handleReviewGuideCommand(PR_URL, OPTIONS, COMMAND);

    const [host] = getReviewsByPrUrl(getDatabase(), PR_URL);
    expect(host).toMatchObject({ status: 'complete', pr_status_id: prStatusId });
    expectSameReview(host, getReviewsByPrUrl(server.db, PR_URL)[0]);
    expect(listPendingResults(getDatabase())).toEqual([]);
  });

  // AS-4
  test('a failed run shows its error on the server', async () => {
    await server.adoptLocalData(getDatabase());
    duringRun = () => {
      throw new Error('The agent stopped');
    };
    await expect(runPlanGuide({ guideOnly: true })).rejects.toThrow('The agent stopped');
    expect(serverReview()).toMatchObject({
      status: 'error',
      error_message: expect.stringContaining('The agent stopped'),
    });
    expect(listPendingResults(getDatabase())).toEqual([]);
  });

  // AS-5
  test('without the server, the run succeeds with a warning, and a later send has its time', async () => {
    await server.adoptLocalData(getDatabase());
    duringRun = async () => {
      await waitUntil(() => serverReview() !== undefined);
      server.mode = 'down';
    };
    await runPlanGuide();
    expect(warnings()).toMatch(/saved on this machine, and tim sends them later/);
    expect(serverReview()?.status).toBe('in_progress');

    // The send is hours later.
    const db = getDatabase();
    db.run(
      `UPDATE review SET created_at = '2026-01-01T10:00:00.000Z', updated_at = '2026-01-01T10:05:00.000Z'`
    );
    server.db.run('DELETE FROM review');
    server.mode = 'normal';
    expect(await sendPendingResults(db)).toMatchObject({ pending: 0, refused: 0 });
    const [host] = getReviewsByPlanUuid(db, PLAN);
    const stored = serverReview()!;
    expectSameReview(host, stored);
    for (const field of ['created_at', 'updated_at'] as const) {
      // Both machines have the same clock here.
      expect(Math.abs(Date.parse(stored[field]) - Date.parse(host[field]))).toBeLessThan(1000);
    }
  });

  // AS-8
  test('without a plan server, nothing is pending and there is no request', async () => {
    await runPlanGuide();
    expect(getReviewsByPlanUuid(getDatabase(), PLAN)).toMatchObject([{ status: 'complete' }]);
    expect(listPendingResults(getDatabase())).toEqual([]);
    expect(server.requests).toEqual([]);
  });
});
