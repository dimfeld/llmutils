import { warn } from '../../logging.js';
import { getDatabase } from '../db/database.js';
import { getLatestProofRun, type ProofRun } from '../db/proof_run.js';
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

/** Makes the text for a reviewer. It has no evidence files, because the reviewer cannot open them. */
export function buildProofReviewContext(run: Pick<ProofRun, 'result' | 'createdAt'>): string {
  const { result } = run;
  const sections = [
    renderProofSummary(result),
    // The current or stale state of the result goes here.
    `tim ran the product in named scenarios. This result is from ${run.createdAt}, and the code can be newer.`,
    REVIEW_RULES,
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
 * result. An error does not stop the review.
 */
export function loadProofReviewContext(planUuid: string | undefined): string | undefined {
  if (!planUuid) {
    return undefined;
  }
  try {
    const run = getLatestProofRun(getDatabase(), planUuid);
    return run ? buildProofReviewContext(run) : undefined;
  } catch (err) {
    warn(`Could not load the proof result for the review: ${err as Error}`);
    return '# Proof result\n\nThe proof result of this plan is not available, because tim could not load it.';
  }
}
