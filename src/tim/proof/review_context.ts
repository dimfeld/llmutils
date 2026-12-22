import { warn } from '../../logging.js';
import { getDatabase } from '../db/database.js';
import type { TimConfig } from '../configSchema.js';
import { getLatestProofRun, type ProofRun } from '../db/proof_run.js';
import { refreshProofState } from '../results/proof_state.js';
import type { PlanSchema } from '../planSchema.js';
import { getWorkspaceProofCurrency, type ProofCurrency } from './currency.js';
import { loadWorkspaceProofDisplay } from './display.js';
import {
  renderProofFailures,
  renderProofGaps,
  renderProofOutdated,
  renderProofSummary,
  renderSection,
  scenarioLabel,
  simulatedText,
  toInlineMarkdown,
} from './report.js';
import type { StoredProofResult } from './results_schema.js';

const REVIEW_RULES = [
  'How to use this result:',
  '',
  '- The severity rules do not change.',
  '- A failure is already known, and proof tracks it. Do not only repeat it as a finding. Use it as a reason to examine the related code, and report the defect in the code if you find it.',
  '- A check that is not verified is a gap in the proof. It is information and not automatically a finding.',
  '- An outdated expectation was changed on purpose. The table shows the recorded decision.',
  '- A check that names a simulated service did not use the real service.',
  '- A manual check is a decision of the user. Do not report an accepted failure again as a finding, unless the code has a different defect.',
].join('\n');

/** The scenarios with a check that passed, without the observed results. */
function renderPassList(result: StoredProofResult): string | undefined {
  const lines = result.scenarios.flatMap((scenario) => {
    const checks = scenario.checks
      .filter((check) => check.state === 'pass')
      .map((check) => `${toInlineMarkdown(check.title)}${simulatedText(check)}`);
    return checks.length > 0 ? [`- ${scenarioLabel(scenario)} — ${checks.join('; ')}`] : [];
  });
  return renderSection('Passed', lines.length > 0 ? [lines.join('\n')] : []);
}

/** The valid manual checks of the user, from applyManualChecks(). */
function renderManualChecks(result: StoredProofResult): string | undefined {
  const lines = result.scenarios.flatMap((scenario) =>
    scenario.checks.flatMap((check) =>
      check.manualCheck
        ? [
            `- ${scenarioLabel(scenario)} — ${toInlineMarkdown(check.title)}: ${
              check.manualCheck.kind === 'accepted'
                ? 'the user accepted this failure by hand'
                : 'the user checked this gap by hand'
            }. Note: ${toInlineMarkdown(check.manualCheck.note)}`,
          ]
        : []
    )
  );
  return renderSection('Manual checks', lines.length > 0 ? [lines.join('\n')] : []);
}

function renderFixedList(result: StoredProofResult): string | undefined {
  const lines = (result.fixedFailures ?? []).map(
    ({ scenarioId, scenarioTitle, check }) =>
      `- ${toInlineMarkdown(scenarioId)}: ${toInlineMarkdown(scenarioTitle)} — ${toInlineMarkdown(check.title)}`
  );
  return renderSection(
    'Failures that a fix session corrected',
    lines.length > 0 ? [lines.join('\n')] : []
  );
}

function currencyText(createdAt: string, currency: ProofCurrency | undefined): string {
  const intro = `tim ran the product in named scenarios. This result is from ${createdAt}`;
  if (currency?.state === 'current') {
    return `${intro}. It is current: the committed code has the same patch as the code that proof checked.`;
  }
  if (currency?.state === 'stale') {
    const files = currency.changedFiles.map((file) => `\`${file}\``).join(', ');
    return `${intro}. It is stale: these files changed after proof: ${files}. Proof did not check these changes.`;
  }
  return `${intro}, and the code can be newer.`;
}

/** Makes the text for a reviewer. It has no evidence files, because the reviewer cannot open them. */
export function buildProofReviewContext(
  run: Pick<ProofRun, 'result' | 'createdAt'>,
  currency?: ProofCurrency
): string {
  const { result } = run;
  const sections = [
    renderProofSummary(result),
    currencyText(run.createdAt, currency),
    REVIEW_RULES,
    renderManualChecks(result),
    renderProofFailures(result, { evidence: false }),
    renderProofGaps(result, { evidence: false }),
    renderProofOutdated(result),
    renderFixedList(result),
    renderPassList(result),
  ];
  return sections.filter((section) => section !== undefined).join('\n\n');
}

/**
 * Returns the newest proof result of a plan as text for the review prompt, or undefined without a
 * result. With a workspace, the text says if the result is current for the committed HEAD. An error
 * does not stop the review.
 */
export async function loadProofReviewContext(
  plan: PlanSchema,
  workspace?: { gitRoot: string; config: TimConfig }
): Promise<string | undefined> {
  if (!plan.uuid) {
    return undefined;
  }
  await refreshProofState(plan.uuid);
  let run: ProofRun | null;
  try {
    run = getLatestProofRun(getDatabase(), plan.uuid);
  } catch (err) {
    warn(`Could not load the proof result for the review: ${err as Error}`);
    return '# Proof result\n\nThe proof result of this plan is not available, because tim could not load it.';
  }
  if (!run) {
    return undefined;
  }
  let currency: ProofCurrency | undefined;
  let result = run.result;
  if (workspace) {
    try {
      currency = await getWorkspaceProofCurrency({ run, plan, ...workspace });
      result = (await loadWorkspaceProofDisplay(getDatabase(), run, { plan, ...workspace })).result;
    } catch (err) {
      warn(`Could not compare the proof result with the current code: ${err as Error}`);
    }
  }
  return buildProofReviewContext({ ...run, result }, currency);
}
