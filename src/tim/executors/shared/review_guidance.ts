import {
  ORCHESTRATOR_HYPOTHETICAL_RISK_GUIDANCE,
  REVIEW_SEVERITY_RUBRIC,
} from '../../review_severity.js';
import type { OrchestrationOptions } from './orchestration_options.js';

export function structuralPassApplies(options: OrchestrationOptions): boolean {
  return options.batchMode === true && options.structuralReviewCompleted !== true;
}

function reviewCommandName(options: OrchestrationOptions): string {
  return options.agentMessagingEnabled === true ? 'tim review' : 'tim subagent reviewer';
}

export function buildReviewCommand(planId: string, options: OrchestrationOptions): string {
  const commandName = reviewCommandName(options);
  const baseCommand = `${commandName} ${planId} --print --output-file <output_path>`;
  if (options.reviewExecutor) {
    return `${baseCommand} --executor ${options.reviewExecutor}`;
  }
  return baseCommand;
}

export function buildFullPlanReviewCommand(planId: string, options: OrchestrationOptions): string {
  return `${reviewCommandName(options)} ${planId} --print --output-file <output_path>`;
}

export function buildReviewRejectionGuidance(planId: string): string {
  return `After each rejection, immediately record the finding with \`tim review-issues reject ${planId} --from-review <output.json> --issue <n> --reason "..."\`. If you decide to leave a valid non-blocking finding unaddressed, record it with \`tim review-issues reject ${planId} --from-review <output.json> --issue <n> --state non-blocking --reason "..."\`. If multiple findings in the same review describe the same underlying issue, record only one disposition; do not add a separate rejected issue for a duplicate. This often happens when different reviewer subagents report the same issue. Use the same \`<output.json>\` path passed to the reviewer's \`--output-file\` and the finding's 1-based index in that output. Later reviews load these dispositions automatically, so do not re-type them.`;
}

/**
 * The orchestrator-owned chunk review produces no reviewer `--output-file`, so `--from-review`
 * has nothing to read. Recording those rejections still matters: without it, the final full-plan
 * reviewer re-raises findings the orchestrator already settled.
 */
export function buildBatchReviewRejectionGuidance(planId: string): string {
  return `   - When you reject one of your own chunk-review findings, record it with \`tim review-issues reject ${planId} --content "<the finding>" --file <path> --line <line> --reason "..."\`. If you decide to leave a valid non-blocking finding unaddressed, use the same command and add \`--state non-blocking\` instead. If multiple findings in the same review describe the same underlying issue, record only one disposition; do not add a separate rejected issue for a duplicate. This often happens when different reviewer subagents report the same issue. This review produces no reviewer output file, so use the explicit fields rather than \`--from-review\`. Recording it keeps the final full-plan review from re-raising a finding you already settled.`;
}

/**
 * Shared policy for an ordinary formal review phase.
 *
 * The review command and delegation wording vary by orchestration mode, but rejection
 * recording must remain identical in every prompt.
 */
export function buildFormalReviewScopeGuidance(planId: string): string {
  return `   - ${buildReviewRejectionGuidance(planId)}`;
}

function buildStructuralReviewCommand(planId: string, options: OrchestrationOptions): string {
  return `${reviewCommandName(options)} ${planId} --print --output-file <output_path> --structural-only`;
}

const CLOSING_FULL_SCOPE_REVIEW_GUIDANCE: string =
  'The closing full-scope review is the last ordinary review inside the four-review budget, never an extra review. If a diff-scoped review would otherwise be terminal, run the closing review in the next available budget slot. If the bound is reached, review #4 is the closing full-scope review, so leave that slot for it instead of spending it on a diff-scoped review. If the review that turns out to be terminal was already full scope, it IS the closing review: do not add another one.';

const REVIEW_COMMIT_HASH_CAPTURE_GUIDANCE: string =
  'record the current commit hash with `git rev-parse HEAD` (or `jj log --no-graph -r @- -T commit_id` in a Jujutsu workspace)';

/**
 * Renders the fix-verification review invocation shared by the places that describe
 * tier (2) of the review scope rule. The prose is deliberately identical so the policy reads
 * the same wherever it appears.
 */
function buildReviewFixVerificationInvocation(reviewCommand: string): string {
  return `\`${reviewCommand}\` with \`--since <that commit>\` and the same full-plan scope, and enumerate in \`--input\` (or provide through \`--input-file <paths...>\`) the specific findings being re-checked`;
}

export function buildFinalBatchReviewGuidance(
  planId: string,
  options: OrchestrationOptions
): string {
  if (!options.batchMode) {
    return '';
  }

  const structuralPassWillRun: boolean = structuralPassApplies(options);
  const reviewCommand = buildFullPlanReviewCommand(planId, options);
  const fixVerificationInvocation: string = buildReviewFixVerificationInvocation(reviewCommand);
  const postStructuralFixGuidance = structuralPassWillRun
    ? ' The post-structural validation review, when needed, is a separate full-plan exception after the structural pass.'
    : '';
  const postStructuralRejectionGuidance = structuralPassWillRun
    ? ', including the post-structural validation review'
    : '';
  const ordinaryFinalPlanReviewGuidance = `
   - When the implementation pass for the whole plan is complete (all planned work and open follow-up items are done), enter the final-plan review sequence. Review #1 is the full-plan bookend: run \`${reviewCommand}\` without \`--since\` so the entire completed plan state is reviewed before you stop. This ordinary review must inspect the entire completed plan scope.
   - If that full-plan review reports blocking issues, follow the Review Iteration Policy below. The ordinary final-plan sequence follows the same three tiers under its own separate four-review budget, counted independently of any orchestrator-owned chunk reviews: intermediate fix-verification reruns 2..n immediately before applying fixes ${REVIEW_COMMIT_HASH_CAPTURE_GUIDANCE}, then run ${fixVerificationInvocation}. ${CLOSING_FULL_SCOPE_REVIEW_GUIDANCE} This gives fresh eyes twice.${postStructuralFixGuidance}
   - ${buildReviewRejectionGuidance(planId)} This applies to every ordinary review in this final-plan sequence${postStructuralRejectionGuidance}.
`;

  if (!structuralPassWillRun) {
    return (
      ordinaryFinalPlanReviewGuidance +
      `   - The standalone structural simplification pass has already run for this plan, so this run has no structural pass and no post-structural validation review. ${options.agentMessagingEnabled === true ? 'Do not run a collaborative agent for the structural pass or improvise a substitute structural or simplification pass.' : 'Do not run `tim subagent reviewer` with `--structural-only`, and do not improvise a substitute structural or simplification pass.'} Stop when the ordinary review loop reaches a Review Iteration Policy stopping condition.
   - The final review covers the whole plan, including work from earlier iterations. The idea is a final quality pass on the entire plan.
`
    );
  }

  const structuralCommand = buildStructuralReviewCommand(planId, options);
  return (
    ordinaryFinalPlanReviewGuidance +
    `   - Only after the ordinary full-plan review loop has reached a Review Iteration Policy stopping condition—no new blocking findings, or the bounded handoff completed—run exactly one standalone structural simplification pass with \`${structuralCommand}\` over the whole plan. Use it to find code-layout, ownership, duplication, and structural smells.
   - The cascade "consolidation proposal" in the Review Iteration Policy is unrelated to this standalone \`--structural-only\` structural pass.
   - Resolve the structural findings you accept and run relevant targeted checks. If you make structural changes, run exactly one complete ordinary review afterward to validate the resulting plan state, even if four ordinary reviews already ran before the structural pass. This post-structural validation review is an explicit exception to the ordinary review run limit.
   - Do not restart the ordinary review loop after the post-structural validation review. Reject incorrect findings from that review with evidence and capture each remaining finding worth fixing in a follow-up item using the bounded handoff procedure.
   - Do not rerun the structural pass automatically.
   - The final review covers the whole plan, including work from earlier iterations. The idea is a final quality pass on the entire plan.
`
  );
}

/**
 * Indents every non-empty line of a block so it nests under the bullet that introduces it.
 * Blank lines stay empty so the markdown list is not broken by trailing whitespace.
 */
function indentBlock(text: string, indent: string): string {
  return text
    .split('\n')
    .map((line) => (line.length > 0 ? `${indent}${line}` : line))
    .join('\n');
}

/**
 * Renders the advisor-backed remediation-planning bullets of the Review Iteration Policy.
 *
 * Returns an empty string unless an advisor is configured, so a project that has not opted in
 * is never told to run a command it does not have. Exported so the orchestration prompts and
 * their tests share one definition of the advisor-conditional part of the policy.
 */
export function buildAdvisorRemediationGuidance(
  planId: string,
  options: OrchestrationOptions
): string {
  if (!options.advisor) {
    return '';
  }

  return `
- Before delegating fixes for a round with blocking findings, work from a remediation plan rather than from the finding list. When the review output carries an \`Advisor Remediation Plan\` section (\`remediationPlan\` in JSON output), that is the advisor's root-cause analysis of exactly these findings: treat it as the consolidation proposal, delegate in its order, and do not run a second remediation consultation over the same findings.
- When that section is absent—for example, a review you performed yourself—run \`tim subagent advisor ${planId} --input-file <output.json>\` yourself and ask for the same thing: shared root causes, the correct fix for each cause, ordered remediation steps with file scope, findings to reject, and verification. A literal fix at the reported line often relocates the defect instead of removing it, which is what turns one finding into another review round.
- The remediation plan is advice, not a verdict. Reject the parts you can show are wrong with concrete evidence, and record every finding's disposition exactly as described above.`;
}

export function buildReviewIterationGuidance(
  reviewCommand: string,
  planId: string,
  options: OrchestrationOptions
): string {
  const orchestratorReviewsChunks: boolean = options.batchMode === true;
  const structuralPassWillRun: boolean = structuralPassApplies(options);
  const fixVerificationInvocation: string = buildReviewFixVerificationInvocation(reviewCommand);
  const reviewScopeGuidance = orchestratorReviewsChunks
    ? `- For chunk review passes, perform the review yourself. You may use your own native subagent mechanism as an aid, but do not invoke ${options.agentMessagingEnabled === true ? 'the one-shot formal review command' : '`tim subagent reviewer`'}.
- When the implementation pass for the whole plan is complete, the separate final full-plan sequence follows the same three tiers under its own separate four-review budget, counted independently of the orchestrator-owned chunk reviews above: review #1 is full-plan with \`${reviewCommand}\` and no \`--since\`; intermediate reruns 2..n are fix-verification reviews, so immediately before applying fixes ${REVIEW_COMMIT_HASH_CAPTURE_GUIDANCE} and then run ${fixVerificationInvocation}. ${CLOSING_FULL_SCOPE_REVIEW_GUIDANCE} This is fresh eyes twice.`
    : `- Apply this budgeted three-tier scope rule to ordinary reviews. (1) The first ordinary review covers the full plan scope: run \`${reviewCommand}\` with no \`--since\`. (2) Intermediate fix-verification reviews are diff-scoped: immediately BEFORE applying fixes, ${REVIEW_COMMIT_HASH_CAPTURE_GUIDANCE}; after the fixes, run ${fixVerificationInvocation}. (3) Whenever the loop is about to stop because a complete review produced no new blocking findings or because the four-review bound is reached, the final review within the four-review budget is full declared scope again with no \`--since\`. ${CLOSING_FULL_SCOPE_REVIEW_GUIDANCE} This preserves full-scope fresh eyes at both bookends of the loop.`;
  const repeatReviewGuidance = orchestratorReviewsChunks
    ? '- After an accepted blocking consolidation change or other blocking fix, run relevant targeted checks and repeat your orchestrator-owned review. During the final full-plan sequence, use its full-plan, diff-scoped fix-verification, and full-plan bookend tiers.'
    : `- After an accepted blocking consolidation change, rerun \`${reviewCommand}\` according to the three-tier scope rule above.
- After accepted blocking fixes, run relevant targeted checks and repeat the ordinary review according to those scope tiers.`;
  // When the marker is set, neither the standalone structural pass nor its single post-structural
  // validation review runs, so no sentence in this policy may describe or authorize them. Each
  // fragment below is the conditional part only: stating the shared sentence once keeps the two
  // marker states from drifting apart, which is how the earlier duplicated wording went stale.
  // The first fragment leads with `\n` rather than being a blank bullet, because a blank line here
  // would split the policy into two markdown lists.
  const structuralReviewGuidance = structuralPassWillRun
    ? `\n- This gate applies to ordinary-review findings only. Findings from the standalone \`--structural-only\` structural pass are handled by that pass's instructions instead: accepting and fixing those findings, plus its single post-structural validation review, is expected and is not a gate violation.
- The post-structural validation review is outside the ordinary iteration loop. Its blocking findings do not trigger an in-loop fix or another ordinary review; handle them through the bounded handoff below instead by rejecting them with evidence or capturing them as follow-up items.`
    : '';
  const structuralValidationReviewAllowance = structuralPassWillRun
    ? ' A single ordinary review used to validate changes from the standalone structural pass is allowed in addition to this limit.'
    : '';
  const structuralValidationReviewHandoff = structuralPassWillRun
    ? ' and any post-structural validation review'
    : '';
  const advisorRemediationGuidance = buildAdvisorRemediationGuidance(planId, options);
  const followUpConsequence = orchestratorReviewsChunks
    ? 'a follow-up item in the current plan stays open, so the next iteration of this plan addresses it, and `tim mark-complete` refuses while it is open.'
    : 'a follow-up item in the current plan stays open until later work on this plan addresses it.';
  const reviewLimitGuidance = `- Allow at most 4 ordinary review runs per review loop. The limit bounds iterative review execution; it does not mean that remaining feedback should be discarded.${structuralValidationReviewAllowance}`;
  const finalHandoffGuidance = `- Once targeted checks pass and every finding from the fourth review${structuralValidationReviewHandoff} has been rejected or captured in a follow-up item, the review loop is complete.`;
  const reviewFixScopeGuidance =
    options.agentMessagingEnabled === true
      ? `- Scope every review-fix agent assignment with StartTimAgent or SendTimAgentMessage. Include the owning part of the plan, exact file scope, accepted findings, constraints, and verification in the initial or follow-up message. Keep the fix within that scope and use the canonical agent name returned by StartTimAgent or ListTimAgents.
- Prefer sending accepted review findings to the existing active implementer so it can continue across review and fix turns. Start a replacement only when the original agent has finished, is unavailable, or no longer fits the scope.
- An advisory StartTimAgent reviewer may also remain active while the implementer fixes feedback. When the changed scope is ready, send it directly to that reviewer for another read-only verification pass; the separate \`tim review\` command remains the formal gate.
- If the owning work was finished in an earlier iteration, describe the finding and its file scope in the message.
- Scope only review-fix assignments. Initial implementation, TDD test, and testing assignments use their normal plan and file scope; do not create a review-fix assignment until the finding is accepted.`
      : `- Scope every review-fix subagent run. When you dispatch a subagent to fix review findings, pass the findings being fixed and their file scope in \`--input\` or \`--input-file\`, and instruct the subagent not to touch code outside those findings.
- Scope only fix rounds. The first implementation, TDD-test, and testing runs cover the part of the plan you assigned; only a run that fixes review findings is scoped to findings.`;
  return `## Review Iteration Policy

${reviewScopeGuidance}
- Treat each complete review as capable of finding issues earlier passes missed. After each review, fix every blocking finding you accept and reject any incorrect finding with a concrete, evidence-based explanation. A finding that has been neither fixed, rejected, nor captured as a follow-up is unhandled.
- Use the reviewer severity as a default signal when deciding whether a finding blocks completion; it is not a fixed gate. Consider the actual impact, evidence, scope, and plan context before making the decision. The shared calibrated reviewer rubric below defines the four severity labels:
${indentBlock(REVIEW_SEVERITY_RUBRIC, '  ')}
- A \`critical\` or \`major\` finding normally blocks and a \`minor\` or \`info\` finding normally does not, but you may override that default when the evidence and context justify it. Fix accepted blocking findings in-loop. Record a valid finding with the \`non-blocking\` state and a concrete reason only if you decide to leave it unaddressed. Skip this record for findings you plan to fix or otherwise address, including findings you capture as follow-up items through the bounded handoff below. Findings that you decide are non-blocking must NEVER by themselves trigger an implementer round or another review rerun. At the end of the terminal review loop, fix every straightforward non-blocking finding and verify the fix. The reviewer's JSON output already carries a \`severity\` field per issue; for legacy free-text output, use \`CRITICAL\`/\`MAJOR\` as a default blocking signal and \`MINOR\` as a default non-blocking signal. When you perform a review yourself rather than running the reviewer command, assign one of the same four severities before making the context-based decision.
${ORCHESTRATOR_HYPOTHETICAL_RISK_GUIDANCE}${structuralReviewGuidance}
- Compare each new review result with the actual substance and cause of prior findings; do not rely only on category labels or filenames. Decide whether it is the same underlying defect, a different issue exposed by the fix, or a regression introduced by the fix. Keep this recurrence judgment in your own working notes; the review command does not classify it for you.
- Watch for cascading findings: the same underlying defect recurring, a fix exposing another defect in the same responsibility boundary, or repeated fixes moving the problem between duplicated implementations.
- On the FIRST review that reports the same defect class at multiple locations—the reviewer reports this as one multi-location finding—treat it as the cascade signal. Do not wait for a second occurrence across rounds. Pause instance-by-instance patching; as the orchestrator, inspect the implementation and prior findings yourself, identify the failed invariant, duplicated responsibility, or ownership problem, and write a concrete consolidation proposal before delegating more implementation.
- This root-cause checkpoint is orchestrator analysis, not a separate review mode and not a request for the reviewer to solve a difficult bug. Prefer correcting the shared structure or consolidating responsibility when that addresses the cause. Pass the consolidation proposal and the relevant findings to the implementer as ONE consolidated instruction instead of per-instance fixes.
${reviewFixScopeGuidance}${advisorRemediationGuidance}
${repeatReviewGuidance}
- Stop the ordinary review loop when either:
  1. targeted checks pass and a complete ordinary review produces no new blocking findings; a review whose only unhandled findings are non-blocking is terminal; or
  2. the fourth ordinary review has completed and the bounded handoff procedure below has been completed.
${reviewLimitGuidance}
- After the fourth ordinary review, do not run another ordinary review as part of this iteration loop. For every remaining finding, either reject it with a concrete, evidence-based explanation or create a specific follow-up item if it is worth fixing.
- New blocking findings extend the loop until the four-review bound. A finding captured in a follow-up item is handled for purposes of completing this review loop. Include the original finding, relevant files or locations, why it matters, and any consolidation analysis or proposed consolidation discovered during this review cycle.
- **Be careful where you file follow-up work:** ${followUpConsequence} When you file a finding as a follow-up item with \`tim follow-up add ${planId} "<title>" --description "..." --review\`, always pass \`--review\` so the item is marked as review cleanup and the completed-structural-review marker is not cleared, which would re-trigger the full final review sequence. If it depends on work scheduled for a later sibling plan, add it to that existing sibling plan instead. In rare cases, feedback that genuinely belongs at the end of the entire sibling-plan chain may require a new sibling plan.
${finalHandoffGuidance}
- When review finds a valid issue that you will not fix because it is pre-existing and out of scope for this plan, file a new plan for it with \`tim add "<title>" --discovered-from ${planId} --details "..."\` so that it is not lost. Do not add it as a follow-up item in the current plan. Include the finding, the relevant files or locations, and why it matters.
`;
}
