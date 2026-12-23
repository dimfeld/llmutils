import type { Database } from 'bun:sqlite';

import { getTrunkBranch } from '../../common/git.js';
import {
  computePatchMap,
  findMergeBase,
  resolveBaseBranchCommit,
  resolveBranchHead,
  tryEnsureCommits,
  type PatchMap,
} from '../../common/patch_identity.js';
import { getPlanByUuid, getPlansByProject } from '../db/plan.js';
import { getPrStatusByUrl } from '../db/pr_status.js';
import { readLatestProofRun, type ProofRun } from '../db/proof_run.js';
import { resolveEffectivePlanBaseDisplay } from '../plans/base_plan_resolution.js';
import { planRowToSchemaInput } from '../plans_db.js';
import { getPreferredProjectGitRoot } from '../workspace/workspace_info.js';
import { getProofCurrency, type ProofCurrency, type ProofCurrencyInput } from './currency.js';
import { computeTipsPatchMap, loadEpicProofScope, type ProofTipCommit } from './epic_tips.js';

/**
 * The code that tim compares a stored proof result with, outside a workspace: the head of a PR or
 * of the plan branch in the primary clone. The web pages and the PR description use it.
 */

/** What tim compares the stored result with. */
export interface ProofComparisonTarget {
  run: ProofRun;
  gitRoot: string;
  headSha: string;
  /** The effective base branch of the plan, never the base branch of a PR in a split stack. */
  baseBranch: string;
  /** All tips of an epic with more than one tip. `headSha` is then the commit of the first tip. */
  tips?: ProofTipCommit[];
}

export type ProofComparisonLookup =
  | { target: ProofComparisonTarget }
  /** There is a result, but tim has nothing to compare it with. */
  | { unknownReason: string; run: ProofRun }
  /** The plan has no readable result. */
  | null;

/** The head of the newest open PR that is linked to the plan. */
function findNewestOpenPrHead(db: Database, planUuid: string): string | null {
  const row = db
    .prepare(
      `SELECT ps.head_sha
       FROM pr_status ps
       INNER JOIN plan_pr pp ON pp.pr_status_id = ps.id
       WHERE pp.plan_uuid = ? AND ps.state = 'open' AND ps.head_sha IS NOT NULL
       ORDER BY ps.pr_number DESC, ps.id DESC
       LIMIT 1`
    )
    .get(planUuid) as { head_sha: string } | null;
  return row?.head_sha ?? null;
}

/** The effective base branch, as the plan page shows it. A branch that the clone does not have gives trunk. */
async function resolvePlanBaseBranch(
  db: Database,
  planUuid: string,
  gitRoot: string
): Promise<string> {
  const plan = getPlanByUuid(db, planUuid);
  if (plan) {
    const projectPlans = getPlansByProject(db, plan.project_id);
    const uuidToPlanId = new Map(projectPlans.map((row) => [row.uuid, row.plan_id]));
    const byPlanId = new Map(projectPlans.map((row) => [row.plan_id, row]));
    const { baseBranch, basePlan } = resolveEffectivePlanBaseDisplay({
      plan: planRowToSchemaInput(plan, [], [], [], uuidToPlanId),
      resolvePlanById: (planId) => {
        const row = byPlanId.get(planId);
        return row ? planRowToSchemaInput(row, [], [], [], uuidToPlanId) : undefined;
      },
    });
    const mergedBase = basePlan?.uuid
      ? db
          .prepare(`SELECT 1 FROM plan_pr pp JOIN pr_status ps ON ps.id = pp.pr_status_id
          WHERE pp.plan_uuid = ? AND ps.state = 'merged'
          AND NOT EXISTS (SELECT 1 FROM plan_pr active JOIN pr_status open_pr
            ON open_pr.id = active.pr_status_id
            WHERE active.plan_uuid = pp.plan_uuid AND open_pr.state = 'open') LIMIT 1`)
          .get(basePlan.uuid)
      : null;
    if (!mergedBase && baseBranch && (await resolveBaseBranchCommit(gitRoot, baseBranch))) {
      return baseBranch;
    }
  }
  return await getTrunkBranch(gitRoot);
}

/** The head of the newest open linked PR, else the plan branch in the clone. */
async function findPlanHead(
  db: Database,
  gitRoot: string,
  planUuid: string,
  branch: string | null | undefined
): Promise<string | null> {
  return (
    findNewestOpenPrHead(db, planUuid) ?? (branch ? await resolveBranchHead(gitRoot, branch) : null)
  );
}

/** The heads of the current tips of an epic. */
async function findEpicHeads(
  db: Database,
  gitRoot: string,
  epicUuid: string
): Promise<{ tips: ProofTipCommit[] } | { unknownReason: string }> {
  let scope: ReturnType<typeof loadEpicProofScope>;
  try {
    scope = loadEpicProofScope(db, epicUuid);
  } catch (err) {
    return { unknownReason: (err as Error).message };
  }
  if (!scope) {
    return { unknownReason: 'The epic has no implemented child plan.' };
  }
  const tips: ProofTipCommit[] = [];
  for (const plan of scope.tips) {
    const commit = await findPlanHead(db, gitRoot, plan.uuid!, plan.branch);
    if (!commit) {
      return {
        unknownReason: `Plan ${plan.id} of the epic has no open PR and no branch to compare with.`,
      };
    }
    tips.push({ planId: plan.id, commit });
  }
  return { tips };
}

/**
 * Finds the stored result of a plan and the code to compare it with: the head of the given PR, else
 * the head of the newest open linked PR, else the plan branch in the primary workspace. A result
 * that covered an epic is compared with the heads of the current tips.
 */
export async function findProofComparisonTarget(
  db: Database,
  options: { planUuid: string; prUrl?: string }
): Promise<ProofComparisonLookup> {
  const plan = getPlanByUuid(db, options.planUuid);
  const read = plan ? readLatestProofRun(db, options.planUuid) : null;
  if (!plan || !read || !('run' in read)) {
    return null;
  }
  const gitRoot = getPreferredProjectGitRoot(db, plan.project_id);
  if (!gitRoot) {
    return { unknownReason: 'The project has no local clone.', run: read.run };
  }
  let headSha: string | null;
  let tips: ProofTipCommit[] | undefined;
  if (options.prUrl) {
    headSha = getPrStatusByUrl(db, options.prUrl)?.status.head_sha ?? null;
  } else if (read.run.result.scope) {
    const heads = await findEpicHeads(db, gitRoot, options.planUuid);
    if ('unknownReason' in heads) {
      return { ...heads, run: read.run };
    }
    headSha = heads.tips[0].commit;
    tips = heads.tips.length > 1 ? heads.tips : undefined;
  } else {
    headSha = await findPlanHead(db, gitRoot, options.planUuid, plan.branch);
  }
  if (!headSha) {
    return {
      unknownReason: 'The plan has no open PR and no branch to compare with.',
      run: read.run,
    };
  }
  return {
    target: {
      run: read.run,
      gitRoot,
      headSha,
      baseBranch: await resolvePlanBaseBranch(db, options.planUuid, gitRoot),
      ...(tips ? { tips } : {}),
    },
  };
}

const CACHE_LIMIT = 500;
const currencyCache = new Map<string, Promise<ProofCurrency>>();
/**
 * The newest finished answer for each stored result (or manual check) and head commit, for readers
 * that cannot do Git work, such as the shepherd bot prompt.
 */
const knownCurrencies = new Map<string, ProofCurrency>();

function limitSize(map: Map<string, unknown>): void {
  if (map.size > CACHE_LIMIT) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

/** Computes a currency once for each key. A failed computation is not kept. */
function cachedCurrency(
  key: string,
  knownKey: string,
  input: ProofCurrencyInput
): Promise<ProofCurrency> {
  const cached = currencyCache.get(key);
  if (cached) {
    return cached;
  }
  const promise = getProofCurrency(input);
  currencyCache.set(key, promise);
  promise.then(
    (currency) => {
      knownCurrencies.delete(knownKey);
      knownCurrencies.set(knownKey, currency);
      limitSize(knownCurrencies);
    },
    () => currencyCache.delete(key)
  );
  limitSize(currencyCache);
  return promise;
}

/** The compared heads, for a cache key. */
function headKey({ headSha, tips }: Pick<ProofComparisonTarget, 'headSha' | 'tips'>): string {
  return tips ? tips.map(({ planId, commit }) => `${planId}:${commit}`).join(',') : headSha;
}

function runKnownKey(runId: string, headSha: string): string {
  return `run\0${runId}\0${headSha}`;
}

function patchKnownKey(key: string, headSha: string): string {
  return `patch\0${key}\0${headSha}`;
}

/** The last computed currency of a stored result for a head commit, without Git work. */
export function peekProofCurrency(runId: string, headSha: string): ProofCurrency | undefined {
  return knownCurrencies.get(runKnownKey(runId, headSha));
}

/** The last computed currency of the patch of a manual check, without Git work. */
export function peekPatchCurrency(key: string, headSha: string): ProofCurrency | undefined {
  return knownCurrencies.get(patchKnownKey(key, headSha));
}

/**
 * The currency of a result, cached by run, head commits, and base branch. A new head or a new run
 * computes it again.
 */
export function getCachedProofCurrency(target: ProofComparisonTarget): Promise<ProofCurrency> {
  return cachedCurrency(
    `run\0${target.run.runId}\0${headKey(target)}\0${target.baseBranch}`,
    runKnownKey(target.run.runId, headKey(target)),
    {
      run: target.run,
      gitRoot: target.gitRoot,
      headCommit: target.headSha,
      baseBranch: target.baseBranch,
      tips: target.tips,
    }
  );
}

/**
 * The currency of the patch that a manual check recorded, cached by the manual check, its time,
 * the head commit, and the base branch.
 */
export function getCachedPatchCurrency(
  key: string,
  patch: ProofCurrencyInput['run'],
  target: Omit<ProofComparisonTarget, 'run'>
): Promise<ProofCurrency> {
  return cachedCurrency(
    `patch\0${key}\0${headKey(target)}\0${target.baseBranch}`,
    patchKnownKey(key, headKey(target)),
    {
      run: patch,
      gitRoot: target.gitRoot,
      headCommit: target.headSha,
      baseBranch: target.baseBranch,
      tips: target.tips,
    }
  );
}

export function clearProofCurrencyCache(): void {
  currencyCache.clear();
  knownCurrencies.clear();
}

/** The patch of the compared code, as a manual check stores it. Null when tim cannot make it. */
export async function computeTargetPatch(
  target: Omit<ProofComparisonTarget, 'run'>
): Promise<{ headCommit: string; baseCommit: string; patchFiles: PatchMap } | null> {
  try {
    const commits = target.tips?.map(({ commit }) => commit) ?? [target.headSha];
    if (!(await tryEnsureCommits(target.gitRoot, commits))) {
      return null;
    }
    const baseRef = await resolveBaseBranchCommit(target.gitRoot, target.baseBranch);
    const baseCommit = baseRef
      ? await findMergeBase(target.gitRoot, target.headSha, baseRef)
      : null;
    if (!baseCommit) {
      return null;
    }
    const patchFiles = target.tips
      ? await computeTipsPatchMap(target.gitRoot, target.tips, target.baseBranch)
      : await computePatchMap(target.gitRoot, baseCommit, target.headSha);
    return patchFiles && { headCommit: target.headSha, baseCommit, patchFiles };
  } catch {
    return null;
  }
}
