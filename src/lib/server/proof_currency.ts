import type { Database } from 'bun:sqlite';

import {
  findMergeBase,
  isPatchIdentityIgnored,
  mergeOntoNewBase,
  resolveBaseBranchCommit,
  tryEnsureCommits,
} from '$common/patch_identity.js';
import { loadDiffFiles, type PrDiffFile } from '$lib/server/pr_diff.js';
import {
  getCachedProofCurrency,
  type ProofComparisonTarget,
} from '$tim/proof/comparison_target.js';
import type { LinkedPlanSummary, PrStatusRow } from '$tim/db/pr_status.js';
import { loadProofDisplayWithCurrency, loadProofSummary } from '$tim/proof/display.js';
import { toManualCheckInfo, type ManualCheckInfo } from '$tim/proof/manual_checks.js';
import type { StoredProofResult } from '$tim/proof/results_schema.js';
import { summarizeProofRun, type ProofResultSummary } from '$tim/proof/summary.js';

export {
  clearProofCurrencyCache,
  findProofComparisonTarget,
  getCachedProofCurrency,
  type ProofComparisonTarget,
} from '$tim/proof/comparison_target.js';

/** The result of a plan with the manual checks and the currency, for the proof page. */
export interface ProofPageResult {
  summary: ProofResultSummary;
  /** The stored result with the valid manual checks. */
  result: StoredProofResult;
  manualChecks: ManualCheckInfo[];
}

/** Null when the plan has no readable result. */
export async function loadProofPageResult(
  db: Database,
  options: { planUuid: string; prUrl?: string }
): Promise<ProofPageResult | null> {
  const loaded = await loadProofDisplayWithCurrency(db, options);
  if (!loaded) return null;
  const { display, currency } = loaded;
  return {
    summary: {
      ...summarizeProofRun({
        runId: display.run.runId,
        result: display.result,
        createdAt: display.run.createdAt,
      }),
      currency,
    },
    result: display.result,
    manualChecks: display.manualChecks.map(toManualCheckInfo),
  };
}

/**
 * The summary of the newest result of a plan for a detail page: the valid manual checks applied,
 * and the currency. Null when the plan has no readable result.
 */
export async function loadProofStatus(
  db: Database,
  options: { planUuid: string; prUrl?: string }
): Promise<ProofResultSummary | null> {
  return await loadProofSummary(db, options);
}

/** The time that a list waits for one comparison. The comparison continues after it. */
const LIST_PROOF_TIMEOUT_MS = 1500;

/**
 * loadProofStatus() for a list. Null also when the comparison fails or takes longer than
 * `timeoutMs`. A slow comparison continues in the background and fills the cache for the next load.
 */
export async function loadListProofStatus(
  db: Database,
  options: { planUuid: string; prUrl?: string },
  timeoutMs: number = LIST_PROOF_TIMEOUT_MS
): Promise<ProofResultSummary | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    return await Promise.race([loadProofStatus(db, options), timeout]);
  } catch (err) {
    console.warn(
      `[proof] Could not compare the proof result of ${options.prUrl ?? `plan ${options.planUuid}`}`,
      err
    );
    return null;
  } finally {
    clearTimeout(timer);
  }
}

interface ProofListRow {
  status: Pick<PrStatusRow, 'pr_url' | 'state'>;
  linkedPlans: LinkedPlanSummary[];
}

/**
 * Gives each open PR of a list the proof summary of its linked plans with the valid manual checks
 * and the currency for the PR head. The comparisons use the cache, so only a new head or a new
 * result does Git work. A comparison that takes longer than `timeoutMs` continues in the
 * background and fills the cache: the row keeps the stored summary until the next load.
 */
export async function withListProofStatus<T extends ProofListRow>(
  db: Database,
  prs: readonly T[],
  timeoutMs: number = LIST_PROOF_TIMEOUT_MS
): Promise<T[]> {
  return await Promise.all(
    prs.map(async (pr): Promise<T> => {
      if (pr.status.state !== 'open') {
        return pr;
      }
      const linkedPlans = await Promise.all(
        pr.linkedPlans.map(async (plan): Promise<LinkedPlanSummary> => {
          if (plan.proof?.kind !== 'result') {
            return plan;
          }
          const proof = await loadListProofStatus(
            db,
            { planUuid: plan.planUuid, prUrl: pr.status.pr_url },
            timeoutMs
          );
          return proof ? { ...plan, proof } : plan;
        })
      );
      return { ...pr, linkedPlans };
    })
  );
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

  if (target.tips) {
    return await filesOnly('The epic has more than one tip, so tim cannot show one diff.');
  }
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
