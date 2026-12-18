import type {
  FixedProofFailure,
  StoredProofCheck,
  StoredProofResult,
  StoredProofScenario,
} from './results_schema.js';
import {
  checkTitleKey,
  notAttemptedCheck,
  PLACEHOLDER_CHECK_TITLE,
  scenarioIdKey,
} from './stored_result.js';

const UNCONFIRMED_FIX_TEXT = 'A later proof run did not confirm that this failure is fixed.';

export interface MergeProofResultsOptions {
  runId: string;
  /** The result of this run, from `buildStoredProofResult()`. */
  current: StoredProofResult;
  /** The newest stored result of the plan before this run. */
  earlier: { runId: string; result: StoredProofResult };
  /** The scenarios that this run had to check. Absent when the run was complete. */
  selectedScenarioIds?: string[];
}

function isDecided(check: StoredProofCheck): boolean {
  return check.state === 'pass' || check.state === 'outdated';
}

/**
 * Finds the checks of this run that decide an earlier failure. Returns an empty list when this run
 * does not decide it.
 */
function findDecidingChecks(
  failure: StoredProofCheck,
  currentChecks: StoredProofCheck[]
): StoredProofCheck[] {
  const sameTitle = currentChecks.filter(
    (check) => checkTitleKey(check.title) === checkTitleKey(failure.title)
  );
  const candidates = sameTitle.length > 0 ? sameTitle : currentChecks;
  return candidates.every(isDecided) ? candidates : [];
}

/**
 * Joins the result of a run with the earlier result of the plan.
 *
 * - An earlier failure stays a failure until a run without an executor error decides it.
 * - In a run of selected scenarios, the other scenarios keep their earlier result when they did
 *   not run.
 * - A failure that a later run checked as `pass` goes to the history of fixed failures.
 */
export function mergeProofResults(options: MergeProofResultsOptions): StoredProofResult {
  const { current, earlier, runId } = options;
  const selected = options.selectedScenarioIds
    ? new Set(options.selectedScenarioIds.map(scenarioIdKey))
    : undefined;
  const earlierScenarios = new Map(
    earlier.result.scenarios.map((scenario) => [scenarioIdKey(scenario.id), scenario])
  );
  const fixedFailures: FixedProofFailure[] = [...(earlier.result.fixedFailures ?? [])];

  function mergeScenario(
    scenario: StoredProofScenario,
    earlierScenario: StoredProofScenario
  ): StoredProofScenario {
    const ran = scenario.checkedByRunId === runId;
    const keepsEarlierResult =
      !ran && selected !== undefined && !selected.has(scenarioIdKey(scenario.id));

    const unfixed: StoredProofCheck[] = [];
    for (const failure of earlierScenario.checks.filter((check) => check.state === 'fail')) {
      const failedRunId =
        failure.carriedOver?.fromRunId ?? earlierScenario.checkedByRunId ?? earlier.runId;
      const deciding =
        ran && current.runError === undefined ? findDecidingChecks(failure, scenario.checks) : [];
      if (deciding.length === 0) {
        unfixed.push({
          ...failure,
          carriedOver: { fromRunId: failedRunId, explanation: UNCONFIRMED_FIX_TEXT },
        });
      } else if (deciding.some((check) => check.state === 'pass')) {
        fixedFailures.push({
          scenarioId: scenario.id,
          scenarioTitle: scenario.title,
          check: failure,
          failedRunId,
          fixedRunId: runId,
        });
      }
    }

    if (keepsEarlierResult) {
      return {
        ...earlierScenario,
        // The plan can have a new title or expected result.
        title: scenario.title,
        expected: scenario.expected ?? earlierScenario.expected,
        checks: [...unfixed, ...earlierScenario.checks.filter((check) => check.state !== 'fail')],
      };
    }
    if (unfixed.length === 0) {
      return scenario;
    }

    // This run can report the same failure again. Then the new check replaces the earlier one,
    // but a reason from a fix agent stays.
    const failedAgain = new Set(
      scenario.checks
        .filter((check) => check.state === 'fail')
        .map((check) => checkTitleKey(check.title))
    );
    const earlierReasons = new Map(
      unfixed.map((check) => [checkTitleKey(check.title), check.notDefectReason])
    );
    const kept = unfixed.filter((check) => !failedAgain.has(checkTitleKey(check.title)));
    const keptTitles = new Set(kept.map((check) => checkTitleKey(check.title)));
    return {
      ...scenario,
      expected: scenario.expected ?? earlierScenario.expected,
      checkedByRunId: scenario.checkedByRunId ?? earlierScenario.checkedByRunId,
      checks: [
        ...kept,
        ...scenario.checks
          .filter(
            (check) =>
              !keptTitles.has(checkTitleKey(check.title)) &&
              (kept.length === 0 || check.title !== PLACEHOLDER_CHECK_TITLE)
          )
          .map((check) => {
            const notDefectReason =
              check.state === 'fail' ? earlierReasons.get(checkTitleKey(check.title)) : undefined;
            return notDefectReason ? { ...check, notDefectReason } : check;
          }),
      ],
    };
  }

  const scenarios = current.scenarios.map((scenario) => {
    const earlierScenario = earlierScenarios.get(scenarioIdKey(scenario.id));
    return earlierScenario ? mergeScenario(scenario, earlierScenario) : scenario;
  });

  // The current result always contains each scenario of the plan. Thus, an earlier acceptance
  // scenario that is absent here is no longer in the plan.
  const currentIds = new Set(current.scenarios.map((scenario) => scenarioIdKey(scenario.id)));
  for (const [key, earlierScenario] of earlierScenarios) {
    if (earlierScenario.source !== 'added' || currentIds.has(key)) {
      continue;
    }
    const hasFailure = earlierScenario.checks.some((check) => check.state === 'fail');
    if (selected || hasFailure) {
      const absent: StoredProofScenario = {
        ...earlierScenario,
        checkedByRunId: undefined,
        checks: [notAttemptedCheck('The results file does not contain this scenario.')],
      };
      scenarios.push(mergeScenario(absent, earlierScenario));
    }
  }

  return {
    ...current,
    scenarios,
    fixedFailures: fixedFailures.length > 0 ? fixedFailures : undefined,
  };
}
