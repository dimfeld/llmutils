import * as z from 'zod/v4';

import {
  getPlanSectionText,
  parsePlanScenarios,
  type PlanScenario,
} from './acceptance_scenarios.js';
import { isProofCheckFinished } from './outcome.js';
import {
  agentProofResultsSchema,
  PROOF_RESULTS_FILENAME,
  type AgentProofResults,
  type AgentProofScenario,
  type StoredProofCheck,
  type StoredProofResult,
  type StoredProofScenario,
} from './results_schema.js';

const CHANGES_SECTION = 'Changes Made During Implementation';

export interface BuildStoredProofResultOptions {
  /** The text of `results.json`, or undefined when the agent did not write the file. */
  agentFileText: string | undefined;
  planDetails: string;
  /** The details of the child plans of an epic. They can also have the decision for an outdated check. */
  childPlanDetails?: readonly string[];
  runId: string;
  /** The error message when the executor failed. */
  executorError?: string;
}

function parseAgentFile(
  text: string | undefined
): { results: AgentProofResults } | { error: string } {
  if (text === undefined) {
    return { error: `The proof agent did not write ${PROOF_RESULTS_FILENAME}.` };
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return { error: `${PROOF_RESULTS_FILENAME} is not valid JSON: ${(error as Error).message}` };
  }

  const parsed = agentProofResultsSchema.safeParse(json);
  return parsed.success
    ? { results: parsed.data }
    : { error: `${PROOF_RESULTS_FILENAME} is not valid:\n${z.prettifyError(parsed.error)}` };
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Changes a state that the agent gave without the information that it needs. */
function verifyCheckState(check: StoredProofCheck, recordedChanges: string[]): StoredProofCheck {
  if (check.state === 'not_verified' && !check.reason) {
    return { ...check, reason: 'inconclusive' };
  }
  if (check.state !== 'outdated') {
    return check;
  }
  const decision = normalizeWhitespace(check.decision ?? '');
  if (decision && recordedChanges.some((changes) => changes.includes(decision))) {
    return check;
  }
  return {
    ...check,
    state: 'fail',
    stateChange: {
      from: 'outdated',
      explanation: decision
        ? `The agent marked this check as outdated, but its decision quote is not in the "${CHANGES_SECTION}" section of the plan.`
        : `The agent marked this check as outdated, but it did not quote a decision from the "${CHANGES_SECTION}" section of the plan.`,
    },
  };
}

/** Title of the check that tim adds when the agent gave no checks for a scenario. */
export const PLACEHOLDER_CHECK_TITLE = 'Run the scenario';

export function notAttemptedCheck(observed: string): StoredProofCheck {
  return {
    title: PLACEHOLDER_CHECK_TITLE,
    state: 'not_verified',
    reason: 'not_attempted',
    observed,
    unblock: 'Run proof again for this scenario.',
  };
}

export function scenarioIdKey(id: string): string {
  return id.toUpperCase();
}

/** Agents can repeat a check title with different white space or letter case. */
export function checkTitleKey(title: string): string {
  return normalizeWhitespace(title).toLowerCase();
}

/** The plan always supplies the requirement. Only a runbook uses the expected result of the agent. */
function planScenarioFields(
  planScenario: PlanScenario,
  agentScenario?: AgentProofScenario
): Pick<StoredProofScenario, 'id' | 'source' | 'title' | 'expected'> {
  const isRunbook = planScenario.id.startsWith('RB-');
  return {
    id: planScenario.id,
    source: 'acceptance',
    title: planScenario.title,
    expected: isRunbook ? agentScenario?.expected : (planScenario.expected ?? planScenario.text),
  };
}

/**
 * Makes the stored result from the file that the agent wrote and the scenarios in the plan. Each
 * scenario with a finished check gets the run ID. `mergeProofResults()` uses this to find the
 * scenarios that ran.
 */
export function buildStoredProofResult(options: BuildStoredProofResultOptions): StoredProofResult {
  const planScenarios = parsePlanScenarios(options.planDetails);
  const agentFile = parseAgentFile(options.agentFileText);
  const runError = options.executorError;

  if ('error' in agentFile) {
    return {
      scenarios: planScenarios.map((planScenario) => ({
        ...planScenarioFields(planScenario),
        checks: [
          {
            title: PLACEHOLDER_CHECK_TITLE,
            state: 'not_verified',
            reason: 'environment',
            observed: 'The proof run did not give a valid results file.',
            unblock: 'Run proof again.',
          },
        ],
      })),
      runError,
      validationError: agentFile.error,
    };
  }

  const recordedChanges = [options.planDetails, ...(options.childPlanDetails ?? [])].map(
    (details) => normalizeWhitespace(getPlanSectionText(details, CHANGES_SECTION))
  );

  // Merge entries with the same ID, so that a duplicate cannot hide a failure.
  const agentScenarios = new Map<string, AgentProofScenario>();
  for (const scenario of agentFile.results.scenarios) {
    const key = scenarioIdKey(scenario.id);
    const existing = agentScenarios.get(key);
    agentScenarios.set(
      key,
      existing ? { ...existing, checks: [...existing.checks, ...scenario.checks] } : scenario
    );
  }

  function buildChecks(
    scenario: AgentProofScenario
  ): Pick<StoredProofScenario, 'checks' | 'checkedByRunId'> {
    const checks =
      scenario.checks.length > 0
        ? scenario.checks.map((check) => verifyCheckState(check, recordedChanges))
        : [notAttemptedCheck('The results file has no checks for this scenario.')];
    return {
      checks,
      checkedByRunId: checks.some(isProofCheckFinished) ? options.runId : undefined,
    };
  }

  const scenarios = planScenarios.map((planScenario): StoredProofScenario => {
    const agentScenario = agentScenarios.get(scenarioIdKey(planScenario.id));
    if (!agentScenario) {
      return {
        ...planScenarioFields(planScenario),
        checks: [notAttemptedCheck('The results file does not contain this scenario.')],
      };
    }
    return {
      ...planScenarioFields(planScenario, agentScenario),
      steps: agentScenario.steps,
      ...buildChecks(agentScenario),
    };
  });

  const planIds = new Set(planScenarios.map((scenario) => scenarioIdKey(scenario.id)));
  for (const [key, agentScenario] of agentScenarios) {
    if (!planIds.has(key)) {
      scenarios.push({
        id: agentScenario.id,
        source: 'added',
        title: agentScenario.title,
        expected: agentScenario.expected,
        steps: agentScenario.steps,
        ...buildChecks(agentScenario),
      });
    }
  }

  return { scenarios, runError };
}
