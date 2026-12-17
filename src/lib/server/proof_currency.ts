import type { Database } from 'bun:sqlite';

import { getTrunkBranch } from '$common/git.js';
import {
  findMergeBase,
  isPatchIdentityIgnored,
  mergeOntoNewBase,
  resolveBaseBranchCommit,
  tryEnsureCommits,
} from '$common/patch_identity.js';
import { loadDiffFiles, type PrDiffFile } from '$lib/server/pr_diff.js';
import { getPlanByUuid, getPlansByProject } from '$tim/db/plan.js';
import { getPrStatusByUrl } from '$tim/db/pr_status.js';
import { readLatestProofRun, type ProofRun } from '$tim/db/proof_run.js';
import { resolveEffectivePlanBaseDisplay } from '$tim/plans/base_plan_resolution.js';
import { planRowToSchemaInput } from '$tim/plans_db.js';
import { getProofCurrency, resolveBranchHead, type ProofCurrency } from '$tim/proof/currency.js';
import { getPreferredProjectGitRoot } from '$tim/workspace/workspace_info.js';

/** What the web server compares the stored result with. */
export interface ProofComparisonTarget {
  run: ProofRun;
  gitRoot: string;
  headSha: string;
  /** The effective base branch of the plan, never the base branch of a PR in a split stack. */
  baseBranch: string;
}

export type ProofComparisonLookup =
  | { target: ProofComparisonTarget }
  /** There is a result, but tim has nothing to compare it with. */
  | { unknownReason: string }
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
    const { baseBranch } = resolveEffectivePlanBaseDisplay({
      plan: planRowToSchemaInput(plan, [], [], [], uuidToPlanId),
      resolvePlanById: (planId) => {
        const row = byPlanId.get(planId);
        return row ? planRowToSchemaInput(row, [], [], [], uuidToPlanId) : undefined;
      },
    });
    if (baseBranch && (await resolveBaseBranchCommit(gitRoot, baseBranch))) {
      return baseBranch;
    }
  }
  return await getTrunkBranch(gitRoot);
}

/**
 * Finds the stored result of a plan and the code to compare it with: the head of the given PR, else
 * the head of the newest open linked PR, else the plan branch in the primary workspace.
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
    return { unknownReason: 'The project has no local clone.' };
  }
  let headSha: string | null;
  if (options.prUrl) {
    headSha = getPrStatusByUrl(db, options.prUrl)?.status.head_sha ?? null;
  } else {
    headSha =
      findNewestOpenPrHead(db, options.planUuid) ??
      (plan.branch ? await resolveBranchHead(gitRoot, plan.branch) : null);
  }
  if (!headSha) {
    return { unknownReason: 'The plan has no open PR and no branch to compare with.' };
  }
  return {
    target: {
      run: read.run,
      gitRoot,
      headSha,
      baseBranch: await resolvePlanBaseBranch(db, options.planUuid, gitRoot),
    },
  };
}

const CACHE_LIMIT = 500;
const currencyCache = new Map<string, Promise<ProofCurrency>>();

/**
 * The currency of a result, cached by run, head commit, and base branch. A new head or a new run
 * computes it again.
 */
export function getCachedProofCurrency(target: ProofComparisonTarget): Promise<ProofCurrency> {
  const key = `${target.run.runId}\0${target.headSha}\0${target.baseBranch}`;
  const cached = currencyCache.get(key);
  if (cached) {
    return cached;
  }
  const promise = getProofCurrency({
    run: target.run,
    gitRoot: target.gitRoot,
    headCommit: target.headSha,
    baseBranch: target.baseBranch,
  });
  currencyCache.set(key, promise);
  // Do not keep an error. The next request tries again.
  promise.catch(() => currencyCache.delete(key));
  if (currencyCache.size > CACHE_LIMIT) {
    const oldest = currencyCache.keys().next().value;
    if (oldest !== undefined) currencyCache.delete(oldest);
  }
  return promise;
}

export function clearProofCurrencyCache(): void {
  currencyCache.clear();
}

/** The currency of the newest result of a plan. Null when the plan has no readable result. */
export async function loadProofCurrency(
  db: Database,
  options: { planUuid: string; prUrl?: string }
): Promise<ProofCurrency | null> {
  const lookup = await findProofComparisonTarget(db, options);
  if (!lookup) return null;
  if ('unknownReason' in lookup) {
    return { state: 'unknown', changedFiles: [], baseMoved: null, reason: lookup.unknownReason };
  }
  return await getCachedProofCurrency(lookup.target);
}

export type ProofChanges =
  | {
      status: 'diff';
      files: PrDiffFile[];
      /** The base changed the same lines as the checked patch. The old side has conflict markers. */
      conflict: boolean;
      /** Files of the diff that do not make the result stale. */
      ignoredFiles: string[];
      headSha: string;
    }
  /** The checked commit is not available. Only the patch maps can name the files. */
  | { status: 'files'; changedFiles: string[]; reason: string; headSha: string }
  | { status: 'unavailable'; reason: string };

/**
 * The changes after proof, without the changes that come only from the base: the checked patch,
 * applied onto the new base, compared with the head.
 */
export async function loadProofChanges(target: ProofComparisonTarget): Promise<ProofChanges> {
  const { run, gitRoot, headSha, baseBranch } = target;
  const filesOnly = async (reason: string): Promise<ProofChanges> => {
    const currency = await getCachedProofCurrency(target);
    if (currency.state === 'unknown') {
      return { status: 'unavailable', reason: currency.reason };
    }
    return { status: 'files', changedFiles: currency.changedFiles, reason, headSha };
  };

  if (!run.checkedCommit || !run.baseCommit) {
    return { status: 'unavailable', reason: 'The result has no checked commit.' };
  }
  if (!(await tryEnsureCommits(gitRoot, [headSha]))) {
    return {
      status: 'unavailable',
      reason: `The commit ${headSha.slice(0, 12)} is not available.`,
    };
  }
  const baseCommit = await resolveBaseBranchCommit(gitRoot, baseBranch);
  const newBase = baseCommit ? await findMergeBase(gitRoot, headSha, baseCommit) : null;
  if (!newBase) {
    return { status: 'unavailable', reason: `The base branch ${baseBranch} is not available.` };
  }
  if (!(await tryEnsureCommits(gitRoot, [run.checkedCommit, run.baseCommit]))) {
    return await filesOnly('The checked commit is not available, so tim cannot show the diff.');
  }
  const merged = await mergeOntoNewBase(gitRoot, {
    oldBase: run.baseCommit,
    newBase,
    checkedCommit: run.checkedCommit,
  });
  if (merged.status === 'error') {
    return await filesOnly(
      `tim could not apply the checked patch onto the new base: ${merged.message}`
    );
  }
  const files = await loadDiffFiles(gitRoot, merged.tree, headSha);
  return {
    status: 'diff',
    files,
    conflict: merged.status === 'conflict',
    ignoredFiles: files
      .filter(
        (file) =>
          isPatchIdentityIgnored(file.path) &&
          (!file.oldPath || isPatchIdentityIgnored(file.oldPath))
      )
      .map((file) => file.path),
    headSha,
  };
}
