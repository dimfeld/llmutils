import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { computePatchMap, runGit } from '$common/patch_identity.js';
import { openDatabase } from '$tim/db/database.js';
import { nonSyncedUpsertPlan } from '$tim/db/plan.js';
import { linkPlanToPr, upsertPrStatus } from '$tim/db/pr_status.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { insertProofRun } from '$tim/db/proof_run.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import {
  clearProofCurrencyCache,
  findProofComparisonTarget,
  loadProofChanges,
  loadProofStatus,
  withListProofStatus,
  type ProofComparisonTarget,
} from './proof_currency.js';
import { loadCachedProofSummary } from '$tim/proof/display.js';
import { setPrShepherdBotEnabled } from '$tim/db/pr_shepherd.js';
import { getPrStatusByUrl } from '$tim/db/pr_status.js';
import { loadShepherdBotContext, withCurrentProof } from '$tim/shepherd_bot/prompt.js';
import type { LinkedPlanSummary } from '$tim/db/pr_status.js';
import { summarizeProofRun } from '$tim/proof/summary.js';
import type { ProofCurrency } from '$tim/proof/currency.js';
import { computeTipsPatchMap } from '$tim/proof/epic_tips.js';

const PLAN_UUID = '33333333-3333-4333-8333-333333333333';
const PR_URL = 'https://github.com/example/repo/pull/9';
const LINES = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`);

let db: Database;
let repo: string;
let projectId: number;

async function git(...args: string[]): Promise<string> {
  return (await runGit(repo, args)).trim();
}

async function write(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(path.join(repo, file)), { recursive: true });
  await fs.writeFile(path.join(repo, file), content);
}

async function commit(message: string): Promise<string> {
  await git('add', '-A');
  await git('commit', '-q', '-m', message);
  return await git('rev-parse', 'HEAD');
}

function appWith(line10: string, line2 = 'line 2'): string {
  return `${LINES.map((line, i) => (i === 9 ? line10 : i === 1 ? line2 : line)).join('\n')}\n`;
}

/** Proof checked the feature branch, which changes line 10 of src/app.ts. */
async function storeCheckedFeature(): Promise<{ checkedCommit: string; baseCommit: string }> {
  await write('src/app.ts', appWith('line 10'));
  await write('src/other.ts', 'other\n');
  const baseCommit = await commit('base');
  await git('checkout', '-q', '-b', 'feature');
  await write('src/app.ts', appWith('feature line 10'));
  const checkedCommit = await commit('feature');
  insertProofRun(db, {
    runId: `run-${checkedCommit.slice(0, 8)}`,
    planUuid: PLAN_UUID,
    projectId,
    overall: 'passed',
    result: { scenarios: [] },
    checkedCommit,
    baseCommit,
    patchFiles: await computePatchMap(repo, baseCommit, checkedCommit),
  });
  return { checkedCommit, baseCommit };
}

function setPrHead(headSha: string): void {
  const pr = upsertPrStatus(db, {
    prUrl: PR_URL,
    owner: 'example',
    repo: 'repo',
    prNumber: 9,
    state: 'open',
    draft: false,
    headSha,
    baseBranch: 'feature-lower',
    lastFetchedAt: '2026-12-17T00:00:00.000Z',
  });
  linkPlanToPr(db, PLAN_UUID, pr.status.id);
}

async function target(): Promise<ProofComparisonTarget> {
  const lookup = await findProofComparisonTarget(db, { planUuid: PLAN_UUID, prUrl: PR_URL });
  if (!lookup || !('target' in lookup)) throw new Error('no target');
  return lookup.target;
}

/** main moves line 2 of src/app.ts, and the feature is rebased onto it. */
async function rebaseOntoMovedMain(): Promise<void> {
  await git('checkout', '-q', 'main');
  await write('src/app.ts', appWith('line 10', 'main line 2'));
  await commit('main moves');
  await git('checkout', '-q', 'feature');
  await git('rebase', '-q', 'main');
}

beforeEach(async () => {
  clearProofCurrencyCache();
  repo = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-web-proof-currency-'));
  await git('init', '-q', '-b', 'main');
  await git('config', 'user.email', 'test@example.com');
  await git('config', 'user.name', 'Test');
  await git('config', 'commit.gpgsign', 'false');
  db = openDatabase(':memory:');
  projectId = getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' }).id;
  recordWorkspace(db, { projectId, workspacePath: repo, workspaceType: 'primary' });
  nonSyncedUpsertPlan(db, projectId, {
    uuid: PLAN_UUID,
    planId: 1,
    title: 'Plan',
    branch: 'feature',
  });
});

afterEach(async () => {
  db.close(false);
  await fs.rm(repo, { recursive: true, force: true });
});

describe('findProofComparisonTarget', () => {
  test('uses trunk after a base plan merges even when its local branch remains', async () => {
    const baseUuid = '44444444-4444-4444-8444-444444444444';
    const { baseCommit } = await storeCheckedFeature();
    await git('branch', 'lower', baseCommit);
    nonSyncedUpsertPlan(db, projectId, {
      uuid: baseUuid,
      planId: 2,
      title: 'Lower',
      branch: 'lower',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: PLAN_UUID,
      planId: 1,
      title: 'Plan',
      branch: 'feature',
      basePlanUuid: baseUuid,
    });
    const lowerPr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/8',
      owner: 'example',
      repo: 'repo',
      prNumber: 8,
      state: 'merged',
      draft: false,
      lastFetchedAt: '2026-12-17T00:00:00.000Z',
    });
    linkPlanToPr(db, baseUuid, lowerPr.status.id);
    await git('checkout', '-q', 'main');
    await write('src/trunk.ts', 'trunk\n');
    await commit('trunk moves');
    await git('checkout', '-q', 'feature');
    await git('rebase', '-q', 'main');
    setPrHead(await git('rev-parse', 'HEAD'));

    expect(await target()).toMatchObject({ baseBranch: 'main' });
    expect(
      (await loadProofStatus(db, { planUuid: PLAN_UUID, prUrl: PR_URL }))?.currency
    ).toMatchObject({ state: 'current', changedFiles: [] });
  });

  test('uses the PR head and the effective base of the plan, not the PR base', async () => {
    await storeCheckedFeature();
    setPrHead('a'.repeat(40));
    expect(await target()).toMatchObject({
      gitRoot: repo,
      headSha: 'a'.repeat(40),
      baseBranch: 'main',
    });
  });

  test('without a PR, the plan page uses the plan branch', async () => {
    const { checkedCommit } = await storeCheckedFeature();
    const lookup = await findProofComparisonTarget(db, { planUuid: PLAN_UUID });
    expect(lookup).toMatchObject({ target: { headSha: checkedCommit } });
    expect((await loadProofStatus(db, { planUuid: PLAN_UUID }))?.currency).toMatchObject({
      state: 'current',
    });
  });

  test('is null without a result, and unknown without a head', async () => {
    expect(await findProofComparisonTarget(db, { planUuid: PLAN_UUID })).toBeNull();
    await storeCheckedFeature();
    nonSyncedUpsertPlan(db, projectId, { uuid: PLAN_UUID, planId: 1, title: 'Plan', branch: null });
    expect((await loadProofStatus(db, { planUuid: PLAN_UUID }))?.currency).toMatchObject({
      state: 'unknown',
    });
  });
});

test('the currency is cached by run and head, and a new head computes it again', async () => {
  await storeCheckedFeature();
  setPrHead(await git('rev-parse', 'HEAD'));
  expect(
    (await loadProofStatus(db, { planUuid: PLAN_UUID, prUrl: PR_URL }))?.currency
  ).toMatchObject({
    state: 'current',
  });

  // The same run and head give the cached answer, although a new computation gives `stale` now.
  db.prepare("UPDATE proof_run SET patch_files_json = '{}'").run();
  expect(
    (await loadProofStatus(db, { planUuid: PLAN_UUID, prUrl: PR_URL }))?.currency
  ).toMatchObject({
    state: 'current',
  });

  await write('src/new.ts', 'new\n');
  const newHead = await commit('code');
  setPrHead(newHead);
  expect(
    (await loadProofStatus(db, { planUuid: PLAN_UUID, prUrl: PR_URL }))?.currency
  ).toMatchObject({
    state: 'stale',
    changedFiles: ['src/new.ts'],
  });
});

describe('withListProofStatus', () => {
  function row(state: string): {
    status: { pr_url: string; state: string };
    linkedPlans: LinkedPlanSummary[];
  } {
    const proof = summarizeProofRun({
      runId: 'stored',
      result: { scenarios: [] },
      createdAt: '2026-12-17T00:00:00.000Z',
    });
    return {
      status: { pr_url: PR_URL, state },
      linkedPlans: [{ planUuid: PLAN_UUID, planId: 1, title: 'Plan', proof }],
    };
  }

  test('adds the currency for the PR head to the rows of open PRs, and the bot can read it', async () => {
    await storeCheckedFeature();
    const head = await git('rev-parse', 'HEAD');
    setPrHead(head);
    expect(loadCachedProofSummary(db, PLAN_UUID, head)?.currency).toBeUndefined();

    const [open, merged] = await withListProofStatus(db, [row('open'), row('merged')]);
    expect(open.linkedPlans[0].proof).toMatchObject({
      kind: 'result',
      currency: { state: 'current' },
    });
    expect(merged.linkedPlans[0].proof).not.toHaveProperty('currency');
    // The bot prompt reads the computed currency without Git work.
    expect(loadCachedProofSummary(db, PLAN_UUID, head)?.currency).toMatchObject({
      state: 'current',
    });
  });

  test('keeps the stored summary when the comparison is slower than the limit', async () => {
    await storeCheckedFeature();
    setPrHead(await git('rev-parse', 'HEAD'));
    const [open] = await withListProofStatus(db, [row('open')], 0);
    expect(open.linkedPlans[0].proof).toMatchObject({ runId: 'stored' });
    expect(open.linkedPlans[0].proof).not.toHaveProperty('currency');
  });
});

test('the shepherd bot compares the proof result with the PR head in its own process', async () => {
  await storeCheckedFeature();
  setPrHead(await git('rev-parse', 'HEAD'));
  setPrShepherdBotEnabled(db, getPrStatusByUrl(db, PR_URL)!.status.id, true, null);

  const context = loadShepherdBotContext(db, projectId, []);
  expect(context.stacks[0][0].proof[0].summary.currency).toBeUndefined();
  const compared = await withCurrentProof(db, context);
  expect(compared.stacks[0][0].proof[0]).toMatchObject({
    planId: 1,
    summary: { overall: 'not_verified', currency: { state: 'current' } },
  });
});

describe('loadProofChanges', () => {
  test('a rebase only gives an empty diff', async () => {
    await storeCheckedFeature();
    await rebaseOntoMovedMain();
    setPrHead(await git('rev-parse', 'HEAD'));
    expect(await loadProofChanges(await target())).toMatchObject({
      status: 'diff',
      files: [],
      conflict: false,
    });
  });

  test('a rebase with a fix shows only the fix, and marks the ignored files', async () => {
    await storeCheckedFeature();
    await rebaseOntoMovedMain();
    await write('src/other.ts', 'fixed\n');
    await write('docs/notes.md', 'notes\n');
    await commit('fix');
    setPrHead(await git('rev-parse', 'HEAD'));

    const changes = await loadProofChanges(await target());
    expect(changes.status).toBe('diff');
    if (changes.status !== 'diff') return;
    expect(changes.files.map((file) => file.path).toSorted()).toEqual([
      'docs/notes.md',
      'src/other.ts',
    ]);
    expect(changes.ignoredFiles).toEqual(['docs/notes.md']);
    expect(changes.conflict).toBe(false);
  });

  test('a base change on the same lines gives a conflict', async () => {
    await storeCheckedFeature();
    await git('checkout', '-q', 'main');
    await write('src/app.ts', appWith('main line 10'));
    await commit('main changes line 10');
    await git('checkout', '-q', '-B', 'rebased', 'main');
    await write('src/app.ts', appWith('feature line 10'));
    setPrHead(await commit('feature again'));

    const changes = await loadProofChanges(await target());
    expect(changes).toMatchObject({ status: 'diff', conflict: true });
  });

  test('without the checked commit, it lists the changed files', async () => {
    await storeCheckedFeature();
    db.prepare('UPDATE proof_run SET checked_commit = ?').run('f'.repeat(40));
    await write('src/new.ts', 'new\n');
    setPrHead(await commit('code'));

    expect(await loadProofChanges(await target())).toMatchObject({
      status: 'files',
      changedFiles: ['src/new.ts'],
      reason: expect.stringContaining('not available'),
    });
  });
});

describe('an epic', () => {
  const uuidOf = (planId: number): string =>
    `77777777-7777-4777-8777-${String(planId).padStart(12, '0')}`;

  function addChild(planId: number, branch: string, dependencyUuids: string[] = []): void {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: uuidOf(planId),
      planId,
      title: `Child ${planId}`,
      branch,
      status: 'needs_review',
      parentUuid: PLAN_UUID,
      dependencyUuids,
    });
  }

  /** Commits a file on a branch, and makes the branch from main when it does not exist. */
  async function commitOn(branch: string, file: string, content: string): Promise<string> {
    const exists = (await git('branch', '--list', branch)) !== '';
    await git('checkout', '-q', ...(exists ? [branch] : ['-b', branch, 'main']));
    await write(file, content);
    return await commit(`change ${file}`);
  }

  async function storeEpicRun(tips: { planId: number; commit: string }[]): Promise<void> {
    const baseCommit = await git('rev-parse', 'main');
    insertProofRun(db, {
      runId: 'run-epic',
      planUuid: PLAN_UUID,
      projectId,
      overall: 'passed',
      result: {
        scenarios: [],
        scope: {
          plans: tips.map(({ planId }) => ({ id: planId, title: `Child ${planId}` })),
          tips: tips.map(({ planId, commit: tipCommit }) => ({
            id: planId,
            title: `Child ${planId}`,
            branch: `child-${planId}`,
            commit: tipCommit,
            merged: false,
          })),
        },
      },
      checkedCommit: tips[0].commit,
      baseCommit,
      patchFiles:
        tips.length > 1
          ? await computeTipsPatchMap(repo, tips, 'main')
          : await computePatchMap(repo, baseCommit, tips[0].commit),
    });
  }

  async function currency(): Promise<ProofCurrency | undefined> {
    return (await loadProofStatus(db, { planUuid: PLAN_UUID }))?.currency;
  }

  beforeEach(async () => {
    await write('README.md', 'base');
    await commit('base');
    nonSyncedUpsertPlan(db, projectId, {
      uuid: PLAN_UUID,
      planId: 1,
      title: 'Epic',
      epic: true,
      status: 'in_progress',
    });
    addChild(2, 'child-2');
  });

  test('one tip: a commit on the tip and a new tip make the result stale', async () => {
    await storeEpicRun([{ planId: 2, commit: await commitOn('child-2', 'src/two.ts', 'two') }]);
    expect(await currency()).toMatchObject({ state: 'current' });

    // A later plan on top of the tip is the new tip.
    await git('branch', 'child-3');
    addChild(3, 'child-3', [uuidOf(2)]);
    expect(await currency()).toMatchObject({ state: 'current' });
    await commitOn('child-3', 'src/three.ts', 'three');
    expect(await currency()).toMatchObject({ state: 'stale', changedFiles: ['src/three.ts'] });

    addChild(4, 'child-4');
    await commitOn('child-4', 'src/four.ts', 'four');
    expect(await currency()).toMatchObject({
      state: 'stale',
      changedFiles: expect.arrayContaining(['#4:src/four.ts']),
    });
  });

  describe('with two tips', () => {
    beforeEach(async () => {
      addChild(3, 'child-3');
      await storeEpicRun([
        { planId: 2, commit: await commitOn('child-2', 'src/two.ts', 'two') },
        { planId: 3, commit: await commitOn('child-3', 'src/three.ts', 'three') },
      ]);
    });

    test.each([
      [2, 'src/two.ts'],
      [3, 'src/three.ts'],
    ])('a commit on the tip of plan %i makes the result stale', async (planId, file) => {
      expect(await currency()).toMatchObject({ state: 'current' });
      await commitOn(`child-${planId}`, file, 'changed');
      expect(await currency()).toMatchObject({
        state: 'stale',
        changedFiles: [`#${planId}:${file}`],
      });
      const lookup = await findProofComparisonTarget(db, { planUuid: PLAN_UUID });
      if (!lookup || !('target' in lookup)) throw new Error('no target');
      expect(await loadProofChanges(lookup.target)).toMatchObject({
        status: 'files',
        changedFiles: [`#${planId}:${file}`],
      });
    });

    test('a new tip makes the result stale', async () => {
      expect(await currency()).toMatchObject({ state: 'current' });
      addChild(4, 'child-4');
      await commitOn('child-4', 'src/four.ts', 'four');
      expect(await currency()).toMatchObject({
        state: 'stale',
        changedFiles: ['#4:src/four.ts'],
      });
    });

    test('a tip without a branch gives an unknown currency that names the plan', async () => {
      addChild(4, 'absent');
      expect(await currency()).toMatchObject({
        state: 'unknown',
        reason: expect.stringContaining('Plan 4'),
      });
    });
  });
});
