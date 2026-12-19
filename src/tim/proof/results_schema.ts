import * as z from 'zod/v4';

/** Name of the file that the proof agent writes in the proof directory. */
export const PROOF_RESULTS_FILENAME = 'results.json';
/** Keeps the text of an agent file that tim could not use. */
export const PROOF_INVALID_RESULTS_FILENAME = 'results.invalid.txt';

export const proofCheckStateSchema = z.enum(['pass', 'fail', 'not_verified', 'outdated']);
export type ProofCheckState = z.infer<typeof proofCheckStateSchema>;

export const proofGapReasonSchema = z.enum([
  /** A third-party service was not available, for example a connected Slack workspace. */
  'external_service',
  /** The account, role, or record was not available and could not be created. */
  'missing_access',
  /** The server, browser, or database did not work. */
  'environment',
  /** The check did not run, for example because the run ended early. */
  'not_attempted',
  /** The check ran, but its result does not decide the question. */
  'inconclusive',
]);
export type ProofGapReason = z.infer<typeof proofGapReasonSchema>;

export const proofScenarioSourceSchema = z.enum(['acceptance', 'added']);
export type ProofScenarioSource = z.infer<typeof proofScenarioSourceSchema>;

// Agents often write `null` or an empty string for a field that does not apply.
const agentText = z
  .string()
  .nullish()
  .transform((value) => (value?.trim() ? value : undefined));
const agentTextList = z
  .array(z.string())
  .nullish()
  .transform((value) => (value?.length ? value : undefined));

// `reproduction` and `reason` are optional here, although the prompt asks for them. A file that is
// rejected because one field is absent would hide the failures that it reports.
const agentProofCheckSchema = z.object({
  title: z.string().trim().min(1),
  state: proofCheckStateSchema,
  observed: agentText,
  reproduction: agentText,
  reason: proofGapReasonSchema.nullish().transform((value) => value ?? undefined),
  service: agentText,
  unblock: agentText,
  simulated: agentTextList,
  decision: agentText,
  evidence: agentTextList,
});

/** The `results.json` file that the proof agent writes. */
export const agentProofResultsSchema = z.object({
  scenarios: z.array(
    z.object({
      id: z.string().trim().min(1),
      source: proofScenarioSourceSchema,
      title: z.string().trim().min(1),
      expected: z.string(),
      steps: agentTextList,
      checks: z.array(agentProofCheckSchema),
    })
  ),
});
export type AgentProofResults = z.infer<typeof agentProofResultsSchema>;
/** The file as the agent writes it, before validation. */
export type AgentProofResultsInput = z.input<typeof agentProofResultsSchema>;
export type AgentProofScenario = AgentProofResults['scenarios'][number];

export const storedProofCheckSchema = z.object({
  title: z.string(),
  state: proofCheckStateSchema,
  /** What the agent saw, as Markdown. */
  observed: z.string().optional(),
  reproduction: z.string().optional(),
  reason: proofGapReasonSchema.optional(),
  service: z.string().optional(),
  /** The action that would make a `not_verified` check possible. */
  unblock: z.string().optional(),
  /** Names of the stand-ins that the check used, for example "Slack API". */
  simulated: z.array(z.string()).optional(),
  /** Quote of the recorded decision for an `outdated` check. */
  decision: z.string().optional(),
  /** Evidence files, relative to the proof directory. */
  evidence: z.array(z.string()).optional(),
  /** The entries of `evidence` that are not files in the proof directory. */
  missingEvidence: z.array(z.string()).optional(),
  /** Set when tim did not accept the state that the agent gave. */
  stateChange: z.object({ from: proofCheckStateSchema, explanation: z.string() }).optional(),
  /** Set on a failure from an earlier run that no later run decided. */
  carriedOver: z.object({ fromRunId: z.string(), explanation: z.string() }).optional(),
  /** Why a fix agent concluded that this failure is not a defect. The check stays `fail`. */
  notDefectReason: z.string().optional(),
  /**
   * A valid manual check of the user. `applyManualChecks()` adds it for display only. tim never
   * stores it in a result.
   */
  manualCheck: z
    .object({
      kind: z.enum(['checked', 'accepted']),
      note: z.string(),
      createdAt: z.string(),
    })
    .optional(),
});
export type StoredProofCheck = z.infer<typeof storedProofCheckSchema>;

export const storedProofScenarioSchema = z.object({
  id: z.string(),
  source: proofScenarioSourceSchema,
  title: z.string(),
  /** Absent only for a runbook scenario that has no result from the agent. */
  expected: z.string().optional(),
  steps: z.array(z.string()).optional(),
  /** Never empty when tim made the result. */
  checks: z.array(storedProofCheckSchema),
  /** The proof run that last checked this scenario. Absent when no run finished a check of it. */
  checkedByRunId: z.string().optional(),
});
export type StoredProofScenario = z.infer<typeof storedProofScenarioSchema>;

/** A failure from an earlier run that a fix session corrected. */
export const fixedProofFailureSchema = z.object({
  scenarioId: z.string(),
  scenarioTitle: z.string(),
  check: storedProofCheckSchema,
  failedRunId: z.string(),
  fixedRunId: z.string(),
});
export type FixedProofFailure = z.infer<typeof fixedProofFailureSchema>;

/** Why tim started no more fix sessions. */
export const proofFixStopReasonSchema = z.enum([
  /** No check failed. There can be gaps. */
  'passed_or_gaps',
  /** A check failed, and the caller asked only for a report. */
  'report_only',
  'limit',
  /** The fix agent gave a reason for each remaining failure. */
  'not_a_defect',
  'no_change',
  'fix_error',
  'post_apply_failed',
  'proof_error',
  'shutdown',
]);
export type ProofFixStopReason = z.infer<typeof proofFixStopReasonSchema>;

/** The plans and the finished products that a proof run of an epic covered. */
export const proofEpicScopeSchema = z.object({
  /** The child plans, in dependency order. */
  plans: z.array(z.object({ id: z.number(), title: z.string() })),
  /** The plans with the finished product. The first one was checked out. */
  tips: z.array(
    z.object({
      id: z.number(),
      title: z.string(),
      /** The trunk branch for a merged tip. */
      branch: z.string(),
      commit: z.string(),
      merged: z.boolean(),
    })
  ),
});
export type ProofEpicScope = z.infer<typeof proofEpicScopeSchema>;

/** The result that tim makes from the agent file and the plan. */
export const storedProofResultSchema = z.object({
  scenarios: z.array(storedProofScenarioSchema),
  /** The error that ended the executor. */
  runError: z.string().optional(),
  /** Why tim could not use the agent file. */
  validationError: z.string().optional(),
  fixedFailures: z.array(fixedProofFailureSchema).optional(),
  /** Set when fix sessions ran for this result. */
  fixLoop: z
    .object({
      sessions: z.number().int().positive(),
      stopReason: proofFixStopReasonSchema,
    })
    .optional(),
  /** Set only for a run that covered the child plans of an epic. */
  scope: proofEpicScopeSchema.optional(),
});
export type StoredProofResult = z.infer<typeof storedProofResultSchema>;
