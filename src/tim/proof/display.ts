import type { Database } from 'bun:sqlite';

import { getCurrentCommitHash } from '../../common/git.js';
import type { TimConfig } from '../configSchema.js';
import { listProofManualChecks, type ProofManualCheck } from '../db/proof_manual_check.js';
import { readLatestProofRun, type ProofRun } from '../db/proof_run.js';
import type { PlanSchema } from '../planSchema.js';
import { resolveEffectivePlanBaseWithSource } from '../plans/base_plan_resolution.js';
import {
  findProofComparisonTarget,
  getCachedPatchCurrency,
  getCachedProofCurrency,
  peekPatchCurrency,
  peekProofCurrency,
  type ProofComparisonTarget,
} from './comparison_target.js';
import { getProofCurrency, type ProofCurrency } from './currency.js';
import {
  applyManualChecks,
  getManualCheckReplacement,
  resolveManualCheckViews,
  type ManualCheckView,
} from './manual_checks.js';
import type { StoredProofResult } from './results_schema.js';
import { summarizeProofRun, type ProofResultSummary } from './summary.js';

/** A stored result with the valid manual checks of the user, as tim shows it and acts on it. */
export interface ProofDisplay {
  run: ProofRun;
  /** The stored result with `manualCheck` on each check that has a valid manual check. */
  result: StoredProofResult;
  manualChecks: ManualCheckView[];
}

function manualCheckKey(check: ProofManualCheck): string {
  return `${check.id}\0${check.createdAt}`;
}

function patchOf(check: ProofManualCheck): {
  checkedCommit: string | null;
  baseCommit: string | null;
  patchFiles: Record<string, string> | null;
} {
  return {
    checkedCommit: check.headCommit,
    baseCommit: check.baseCommit,
    patchFiles: check.patchFiles,
  };
}

/**
 * Applies the manual checks of a run. `compare` gives the currency of a checked patch, or undefined
 * when tim has nothing to compare with. It runs only for checks that a later result did not replace.
 */
export async function evaluateManualChecks(
  run: ProofRun,
  checks: readonly ProofManualCheck[],
  compare: (check: ProofManualCheck) => Promise<ProofCurrency | undefined>
): Promise<ProofDisplay> {
  if (checks.length === 0) {
    return { run, result: run.result, manualChecks: [] };
  }
  const currencies = new Map<number, ProofCurrency>();
  for (const check of checks) {
    if (getManualCheckReplacement(run.result, check)) continue;
    try {
      const currency = await compare(check);
      if (currency) currencies.set(check.id, currency);
    } catch {
      // The check is then `unknown`, and it does not apply.
    }
  }
  const manualChecks = resolveManualCheckViews(run.result, checks, currencies);
  return { run, result: applyManualChecks(run.result, manualChecks), manualChecks };
}

/** Compares the manual checks with the code of a comparison target. The answers are cached. */
export async function evaluateManualChecksForTarget(
  run: ProofRun,
  checks: readonly ProofManualCheck[],
  target: Omit<ProofComparisonTarget, 'run'> | undefined
): Promise<ProofDisplay> {
  return await evaluateManualChecks(run, checks, async (check) =>
    target ? await getCachedPatchCurrency(manualCheckKey(check), patchOf(check), target) : undefined
  );
}

/**
 * The display of the newest result of a plan, compared with the same code as the web pages: the
 * given PR, else the newest open linked PR, else the plan branch. Null without a readable result.
 */
export async function loadProofDisplay(
  db: Database,
  options: { planUuid: string; prUrl?: string }
): Promise<(ProofDisplay & { target?: ProofComparisonTarget; unknownReason?: string }) | null> {
  const lookup = await findProofComparisonTarget(db, options);
  if (!lookup) {
    return null;
  }
  if ('unknownReason' in lookup) {
    const display = await evaluateManualChecksForTarget(
      lookup.run,
      listProofManualChecks(db, options.planUuid),
      undefined
    );
    return { ...display, unknownReason: lookup.unknownReason };
  }
  const { target } = lookup;
  const display = await evaluateManualChecksForTarget(
    target.run,
    listProofManualChecks(db, options.planUuid),
    target
  );
  return { ...display, target };
}

/**
 * Compares the manual checks with the committed HEAD of a workspace, as the batch mode, the fix
 * loop, and the review do. Without manual checks, it does no Git work.
 */
export async function loadWorkspaceProofDisplay(
  db: Database,
  run: ProofRun,
  options: { plan: PlanSchema; gitRoot: string; config: TimConfig }
): Promise<ProofDisplay> {
  const checks = listProofManualChecks(db, run.planUuid);
  if (checks.length === 0) {
    return { run, result: run.result, manualChecks: [] };
  }
  const headCommit = await getCurrentCommitHash(options.gitRoot);
  const { baseBranch } = await resolveEffectivePlanBaseWithSource({
    plan: options.plan,
    config: options.config,
    baseDir: options.gitRoot,
  });
  return await evaluateManualChecks(run, checks, async (check) =>
    headCommit
      ? await getProofCurrency({
          run: patchOf(check),
          gitRoot: options.gitRoot,
          headCommit,
          baseBranch,
        })
      : undefined
  );
}

/**
 * The summary of the newest result of a plan for a PR head, without Git work: it uses only the
 * currencies that tim already computed. A manual check without a known currency does not apply,
 * and the summary has no `currency` when it is not known. Null without a readable result.
 */
export function loadCachedProofSummary(
  db: Database,
  planUuid: string,
  headSha: string | null
): ProofResultSummary | null {
  const read = readLatestProofRun(db, planUuid);
  if (!read || !('run' in read)) {
    return null;
  }
  const { run } = read;
  const checks = listProofManualChecks(db, planUuid);
  const currencies = new Map<number, ProofCurrency>();
  for (const check of headSha ? checks : []) {
    const currency = peekPatchCurrency(manualCheckKey(check), headSha!);
    if (currency) currencies.set(check.id, currency);
  }
  const result = applyManualChecks(
    run.result,
    resolveManualCheckViews(run.result, checks, currencies)
  );
  const currency = headSha ? peekProofCurrency(run.runId, headSha) : undefined;
  return {
    ...summarizeProofRun({ runId: run.runId, result, createdAt: run.createdAt }),
    ...(currency ? { currency } : {}),
  };
}

/**
 * The display of the newest result of a plan and its currency for the code that the web pages
 * compare with (see loadProofDisplay()). The answers are cached. Null without a readable result.
 */
export async function loadProofDisplayWithCurrency(
  db: Database,
  options: { planUuid: string; prUrl?: string }
): Promise<{ display: ProofDisplay; currency: ProofCurrency } | null> {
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
  return { display, currency };
}

/** The summary of loadProofDisplayWithCurrency(). Null without a readable result. */
export async function loadProofSummary(
  db: Database,
  options: { planUuid: string; prUrl?: string }
): Promise<ProofResultSummary | null> {
  const loaded = await loadProofDisplayWithCurrency(db, options);
  if (!loaded) return null;
  const { display, currency } = loaded;
  return {
    ...summarizeProofRun({
      runId: display.run.runId,
      result: display.result,
      createdAt: display.run.createdAt,
    }),
    currency,
  };
}
