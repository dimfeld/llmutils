import type { ProofManualCheck, ProofManualCheckKind } from '../db/proof_manual_check.js';
import type { ProofCurrency } from './currency.js';
import type {
  ProofCheckState,
  StoredProofCheck,
  StoredProofResult,
  StoredProofScenario,
} from './results_schema.js';
import { scenarioIdKey } from './stored_result.js';

/**
 * The rules for manual checks. They are pure, so that the CLI and the web server use the same
 * rules. A manual check applies only while all of these are true:
 *
 * 1. The newest result still has the check, with the state that the user saw (`not_verified` for a
 *    gap that the user checked, `fail` for a failure that the user accepted).
 * 2. No later run checked the scenario: its `checkedByRunId` is still the recorded one.
 * 3. The patch that the user checked is current for the code that tim compares with.
 */

/** `replaced`: rule 1 or 2 is false. `stale` or `unknown`: the currency of rule 3. */
export type ManualCheckStatus = 'active' | 'replaced' | 'stale' | 'unknown';

export interface ManualCheckView {
  check: ProofManualCheck;
  status: ManualCheckStatus;
  /** Why the manual check does not apply. Absent for an active check. */
  reason?: string;
}

export const MANUAL_CHECK_STATE: Record<ProofManualCheckKind, ProofCheckState> = {
  checked: 'not_verified',
  accepted: 'fail',
};

export const MANUAL_CHECK_LABELS: Record<ProofManualCheckKind, string> = {
  checked: 'Checked by hand',
  accepted: 'Accepted by hand',
};

/** Finds a check of the result by its scenario ID and its exact title. */
export function findProofCheck(
  result: StoredProofResult,
  scenarioId: string,
  checkTitle: string
): { scenario: StoredProofScenario; check: StoredProofCheck } | undefined {
  const key = scenarioIdKey(scenarioId);
  const scenario = result.scenarios.find((item) => scenarioIdKey(item.id) === key);
  const check = scenario?.checks.find((item) => item.title === checkTitle);
  return scenario && check ? { scenario, check } : undefined;
}

/** The reason why rule 1 or 2 is false, or undefined when both are true. */
export function getManualCheckReplacement(
  result: StoredProofResult,
  check: Pick<ProofManualCheck, 'scenarioId' | 'checkTitle' | 'kind' | 'scenarioCheckedByRunId'>
): string | undefined {
  const found = findProofCheck(result, check.scenarioId, check.checkTitle);
  if (!found || found.check.state !== MANUAL_CHECK_STATE[check.kind]) {
    return 'The newest proof result does not have this check with the same state.';
  }
  if ((found.scenario.checkedByRunId ?? null) !== check.scenarioCheckedByRunId) {
    return 'A later proof run checked this scenario.';
  }
  return undefined;
}

/**
 * Gives the status of each manual check. `currencies` has the currency of the checked patch of each
 * check that is not replaced, by check ID. A missing currency is `unknown`.
 */
export function resolveManualCheckViews(
  result: StoredProofResult,
  checks: readonly ProofManualCheck[],
  currencies: ReadonlyMap<number, ProofCurrency>
): ManualCheckView[] {
  return checks.map((check) => {
    const replaced = getManualCheckReplacement(result, check);
    if (replaced) {
      return { check, status: 'replaced', reason: replaced };
    }
    const currency = currencies.get(check.id);
    if (currency?.state === 'current') {
      return { check, status: 'active' };
    }
    if (currency?.state === 'stale') {
      return {
        check,
        status: 'stale',
        reason: `The code changed after the manual check: ${currency.changedFiles.join(', ')}`,
      };
    }
    return {
      check,
      status: 'unknown',
      reason: currency?.reason ?? 'tim cannot compare the checked code with the current code.',
    };
  });
}

/**
 * Adds the active manual checks to a copy of the result, as `manualCheck` on each check. The stored
 * result does not change.
 */
export function applyManualChecks(
  result: StoredProofResult,
  views: readonly ManualCheckView[]
): StoredProofResult {
  const active = views.filter((view) => view.status === 'active');
  if (active.length === 0) {
    return result;
  }
  return {
    ...result,
    scenarios: result.scenarios.map((scenario) => ({
      ...scenario,
      checks: scenario.checks.map((check) => {
        const view = active.find(
          (item) =>
            scenarioIdKey(item.check.scenarioId) === scenarioIdKey(scenario.id) &&
            item.check.checkTitle === check.title
        );
        return view
          ? {
              ...check,
              manualCheck: {
                kind: view.check.kind,
                note: view.check.note,
                createdAt: view.check.createdAt,
              },
            }
          : check;
      }),
    })),
  };
}

/** A manual check without its patch, for the proof page. */
export interface ManualCheckInfo {
  scenarioId: string;
  checkTitle: string;
  kind: ProofManualCheckKind;
  note: string;
  createdAt: string;
  status: ManualCheckStatus;
  reason?: string;
}

export function toManualCheckInfo(view: ManualCheckView): ManualCheckInfo {
  return {
    scenarioId: view.check.scenarioId,
    checkTitle: view.check.checkTitle,
    kind: view.check.kind,
    note: view.check.note,
    createdAt: view.check.createdAt,
    status: view.status,
    ...(view.reason ? { reason: view.reason } : {}),
  };
}
