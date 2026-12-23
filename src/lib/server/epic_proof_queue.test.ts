import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { constructGitHubRepositoryId } from '$common/github/pull_requests.js';
import { computePatchMap, runGit } from '$common/patch_identity.js';
import type { EpicReadyForProof } from '#lib/utils/epic_proof.js';
import { loadEffectiveConfig } from '$tim/configLoader.js';
import { openDatabase } from '$tim/db/database.js';
import { nonSyncedUpsertPlan, type UpsertPlanInput } from '$tim/db/plan.js';
import { getPrStatusByUrl, linkPlanToPr, type UpsertPrStatusInput } from '$tim/db/pr_status.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { insertProofRun } from '$tim/db/proof_run.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import {
  addFixturePr,
  FAILING_CHECKS,
  FIXTURE_OWNER,
  FIXTURE_REPO,
  fixturePrUrl,
  unresolvedThread,
} from '$tim/shepherd_bot/test_fixtures.js';
import { listEpicsReadyForProof } from './epic_proof_queue.js';
import { clearProofCurrencyCache } from './proof_currency.js';

vi.mock('$tim/configLoader.js', () => ({ loadEffectiveConfig: vi.fn() }));

const EPIC = 100;

describe('listEpicsReadyForProof', () => {
  let db: Database;
  let repo: string;
  let projectId: number;

  beforeEach(async () => {
    clearProofCurrencyCache();
    vi.mocked(loadEffectiveConfig).mockResolvedValue({
      proofGeneration: { instructions: 'Check it' },
    } as Awaited<ReturnType<typeof loadEffectiveConfig>>);
    db = openDatabase(':memory:');
    projectId = getOrCreateProject(db, constructGitHubRepositoryId(FIXTURE_OWNER, FIXTURE_REPO), {
      origin: 'created',
    }).id;
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-epic-proof-queue-'));
    recordWorkspace(db, {
      projectId,
      taskId: 'primary',
      workspacePath: repo,
      workspaceType: 'primary',
    });
  });

  afterEach(async () => {
    db.close(false);
    await fs.rm(repo, { recursive: true, force: true });
  });

  const uuid = (id: number): string => `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`;

  function addPlan(
    id: number,
    status: UpsertPlanInput['status'],
    options: {
      parent?: number;
      epic?: boolean;
      branch?: string;
      prs?: number[];
      tasks?: UpsertPlanInput['tasks'];
    } = {}
  ): void {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: uuid(id),
      planId: id,
      title: `Plan ${id}`,
      status,
      epic: options.epic ?? false,
      parentUuid: options.parent ? uuid(options.parent) : null,
      branch: options.branch ?? null,
      pullRequest: (options.prs ?? []).map(fixturePrUrl),
      tasks: options.tasks,
    });
  }

  function addPr(prNumber: number, options: Partial<UpsertPrStatusInput> = {}): void {
    addFixturePr(db, prNumber, options);
  }

  function addEpic(status: UpsertPlanInput['status'] = 'in_progress'): void {
    addPlan(EPIC, status, { epic: true });
  }

  const list = (): Promise<EpicReadyForProof[]> => listEpicsReadyForProof(db, projectId);
  const listIds = async (): Promise<number[]> => (await list()).map(({ planId }) => planId);

  test('lists an epic when each child is reviewed, done, cancelled, or deferred', async () => {
    addEpic();
    addPlan(1, 'reviewed', { parent: EPIC });
    addPlan(2, 'done', { parent: EPIC });
    addPlan(3, 'cancelled', { parent: EPIC });
    addPlan(4, 'deferred', { parent: EPIC });
    expect(await list()).toEqual([
      {
        planUuid: uuid(EPIC),
        planId: EPIC,
        title: `Plan ${EPIC}`,
        projectId,
        reason: 'no_result',
        planCount: 2,
        merged: false,
        hints: { unresolvedThreads: 0, failingPrs: 0, unapprovedPrs: 0 },
      },
    ]);
    expect(await listEpicsReadyForProof(db, 'all')).toHaveLength(1);
  });

  test.each([
    'pending',
    'in_progress',
    'needs_attention',
    'needs_review',
    'review_deferred',
  ] as const)('does not list an epic with a child that is %s and has no PR', async (status) => {
    addEpic();
    addPlan(1, 'reviewed', { parent: EPIC });
    addPlan(2, status, { parent: EPIC });
    expect(await list()).toEqual([]);
  });

  test('does not list an epic when an in-progress child has done follow-up items', async () => {
    addEpic();
    addPlan(1, 'reviewed', { parent: EPIC });
    addPlan(2, 'in_progress', {
      parent: EPIC,
      tasks: [{ title: 'Done follow-up', description: '', done: true }],
    });
    expect(await list()).toEqual([]);
  });

  test.each(['done', 'cancelled', 'deferred'] as const)(
    'does not list an epic that is %s',
    async (status) => {
      addEpic(status);
      addPlan(1, 'reviewed', { parent: EPIC });
      expect(await list()).toEqual([]);
    }
  );

  test('does not list epics without children or without a proof configuration', async () => {
    addEpic();
    expect(await list()).toEqual([]);
    addPlan(1, 'reviewed', { parent: EPIC });
    expect(await listIds()).toEqual([EPIC]);
    vi.mocked(loadEffectiveConfig).mockResolvedValue(
      {} as Awaited<ReturnType<typeof loadEffectiveConfig>>
    );
    expect(await list()).toEqual([]);
  });

  test('accepts a needs_review child when its PRs are merged or not drafts', async () => {
    addEpic();
    addPlan(1, 'needs_review', { parent: EPIC, prs: [1, 2, 3] });
    addPr(1);
    addPr(2, { state: 'merged' });
    // tim does not have the state of PR 3.
    expect(await list()).toEqual([]);
    addPr(3, { draft: true });
    expect(await list()).toEqual([]);
    addPr(3, { draft: true, state: 'closed' });
    expect(await listIds()).toEqual([EPIC]);
  });

  test('uses the automatically linked PRs, and does not accept only closed PRs', async () => {
    addEpic();
    addPlan(1, 'needs_review', { parent: EPIC });
    addPr(1, { state: 'closed' });
    linkPlanToPr(db, uuid(1), getPrStatusByUrl(db, fixturePrUrl(1))!.status.id, 'auto');
    expect(await list()).toEqual([]);
    addPr(1);
    expect(await listIds()).toEqual([EPIC]);
  });

  test('gives hints for the open PRs, and counts a shared PR one time', async () => {
    addEpic();
    addPlan(1, 'reviewed', { parent: EPIC, prs: [1] });
    addPlan(2, 'reviewed', { parent: EPIC, prs: [1, 2] });
    addPr(1, {
      ...FAILING_CHECKS,
      reviewDecision: 'REVIEW_REQUIRED',
      reviewThreads: [unresolvedThread('t1'), unresolvedThread('t2')],
    });
    addPr(2, { state: 'merged', reviewThreads: [unresolvedThread('t3')] });
    expect(await list()).toMatchObject([
      { merged: false, hints: { unresolvedThreads: 2, failingPrs: 1, unapprovedPrs: 1 } },
    ]);
  });

  test('marks merged epics and puts them last', async () => {
    addEpic();
    addPlan(1, 'done', { parent: EPIC, prs: [1] });
    addPlan(2, 'done', { parent: EPIC });
    addPr(1, { state: 'merged' });
    addPlan(50, 'reviewed', { epic: true });
    addPlan(51, 'reviewed', { parent: 50 });
    expect((await list()).map(({ planId, merged }) => [planId, merged])).toEqual([
      [50, false],
      [EPIC, true],
    ]);
  });

  test('lists a nested epic only while the epic above it is not ready', async () => {
    addEpic();
    addPlan(10, 'in_progress', { epic: true, parent: EPIC });
    addPlan(11, 'reviewed', { parent: 10 });
    addPlan(12, 'pending', { parent: EPIC });
    expect(await listIds()).toEqual([10]);
    addPlan(12, 'reviewed', { parent: EPIC });
    expect(await listIds()).toEqual([EPIC]);
  });

  describe('with a stored result', () => {
    const git = async (...args: string[]): Promise<string> => (await runGit(repo, args)).trim();

    async function commitFile(content: string): Promise<string> {
      await fs.writeFile(path.join(repo, 'app.ts'), content);
      await git('add', '-A');
      await git('commit', '-q', '-m', 'change');
      return await git('rev-parse', 'HEAD');
    }

    async function storeResult(state: 'pass' | 'fail', withScope = true): Promise<void> {
      const checkedCommit = await git('rev-parse', 'feature');
      const baseCommit = await git('rev-parse', 'main');
      const plan = { id: 1, title: 'Plan 1' };
      insertProofRun(db, {
        runId: 'run-1',
        planUuid: uuid(EPIC),
        projectId,
        overall: state === 'pass' ? 'passed' : 'failed',
        result: {
          scenarios: [
            {
              id: 'AS-1',
              title: 'Scenario',
              source: 'acceptance',
              checks: [{ id: 'C1', title: 'Check', expected: 'It works', state, observed: 'Seen' }],
            },
          ],
          ...(withScope
            ? {
                scope: {
                  plans: [plan],
                  tips: [{ ...plan, branch: 'feature', commit: checkedCommit, merged: false }],
                },
              }
            : {}),
        },
        checkedCommit,
        baseCommit,
        patchFiles: await computePatchMap(repo, baseCommit, checkedCommit),
      });
    }

    beforeEach(async () => {
      await git('init', '-q', '-b', 'main');
      await git('config', 'user.email', 'test@example.com');
      await git('config', 'user.name', 'Test');
      await commitFile('base\n');
      await git('checkout', '-q', '-b', 'feature');
      await commitFile('feature\n');
      addEpic();
      addPlan(1, 'reviewed', { parent: EPIC, branch: 'feature' });
    });

    test('removes an epic with a good result until the code changes', async () => {
      await storeResult('pass');
      expect(await list()).toEqual([]);
      await commitFile('new feature\n');
      expect(await list()).toMatchObject([{ planId: EPIC, reason: 'stale' }]);
    });

    test('keeps an epic with a failed result', async () => {
      await storeResult('fail');
      expect(await list()).toMatchObject([{ planId: EPIC, reason: 'failed' }]);
    });

    test('does not use a result from before the epic had implemented child plans', async () => {
      await storeResult('pass', false);
      expect(await list()).toMatchObject([{ planId: EPIC, reason: 'no_result' }]);
    });

    test('keeps the stored result when the comparison is too slow', async () => {
      await storeResult('pass');
      await commitFile('new feature\n');
      expect(await listEpicsReadyForProof(db, projectId, { timeoutMs: 0 })).toEqual([]);
    });
  });
});
