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
import type { ProofCurrency } from '$tim/proof/currency.js';
import { loadProofDisplay } from '$tim/proof/display.js';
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
  const display = await loadProofDisplay(db, options);
  if (!display) return null;
  const currency: ProofCurrency = display.target
    ? await getCachedProofCurrency(display.target)
    : {
        state: 'unknown',
        changedFiles: [],
        baseMoved: null,
        reason: display.unknownReason ?? 'tim has nothing to compare the result with.',
      };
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
  return (await loadProofPageResult(db, options))?.summary ?? null;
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
