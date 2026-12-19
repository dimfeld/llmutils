import {
  countProofChecks,
  formatProofCheckCounts,
  getProofFailureSentence,
  getProofDisplayResult,
  listProofGaps,
  PROOF_OVERALL_LABELS,
} from './outcome.js';
import type {
  ProofCheckState,
  ProofGapReason,
  StoredProofCheck,
  StoredProofResult,
  StoredProofScenario,
} from './results_schema.js';

export const PROOF_REPORT_FILENAME = 'report.md';

export const PROOF_GAP_REASON_LABELS: Record<ProofGapReason, string> = {
  external_service: 'External service',
  missing_access: 'Missing data or access',
  environment: 'Environment',
  not_attempted: 'Not attempted',
  inconclusive: 'Inconclusive',
};

const IMAGE_PATTERN = /\.(?:png|jpe?g|gif|webp|avif|svg)$/i;

/** Puts text on one line, for a heading or a list item. */
export function toInlineMarkdown(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Makes agent or plan text safe for a cell of a Markdown table. */
export function escapeTableCell(text: string): string {
  // A pipe that already has an odd number of backslashes before it is escaped.
  return toInlineMarkdown(text).replace(/(\\*)\|/g, (match, backslashes: string) =>
    backslashes.length % 2 === 1 ? match : `${backslashes}\\|`
  );
}

/** Puts block Markdown in a quote, so that its headings, lists, and fences stay inside it. */
function quoteMarkdown(text: string): string {
  return text
    .trim()
    .split(/\r?\n/)
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n');
}

function fileLink(filename: string): string {
  const label = filename.replace(/[\\[\]]/g, '\\$&');
  const url = filename
    .split('/')
    .map((segment) => encodeURIComponent(segment).replaceAll('(', '%28').replaceAll(')', '%29'))
    .join('/');
  return `[${label}](${url})`;
}

function availableEvidence(check: StoredProofCheck): string[] {
  const missing = new Set(check.missingEvidence);
  return (check.evidence ?? []).filter((filename) => !missing.has(filename));
}

function missingEvidenceText(check: StoredProofCheck): string | undefined {
  return check.missingEvidence?.length
    ? `Evidence that is not in the proof files: ${check.missingEvidence.map(toInlineMarkdown).join(', ')}`
    : undefined;
}

/** Names the stand-ins of a check, or returns an empty text. */
export function simulatedText(check: StoredProofCheck): string {
  return check.simulated?.length
    ? ` (simulated: ${check.simulated.map(toInlineMarkdown).join(', ')})`
    : '';
}

function renderEvidence(check: StoredProofCheck): string[] {
  const evidence = availableEvidence(check);
  const images = evidence.filter((filename) => IMAGE_PATTERN.test(filename));
  const files = evidence.filter((filename) => !IMAGE_PATTERN.test(filename));
  const missing = missingEvidenceText(check);
  return [
    ...(files.length > 0 ? [`**Evidence:** ${files.map(fileLink).join(', ')}`] : []),
    ...images.map((filename) => `!${fileLink(filename)}`),
    ...(missing ? [missing] : []),
  ];
}

function labeledBlock(label: string, text: string | undefined): string[] {
  return text?.trim() ? [`**${label}:**`, quoteMarkdown(text)] : [];
}

interface RenderOptions {
  /** With false, the text has no evidence files, for a reader that cannot open them. */
  evidence?: boolean;
}

function renderFailure(check: StoredProofCheck, options: RenderOptions = {}): string[] {
  return [
    `#### ${toInlineMarkdown(check.title)}${simulatedText(check)}`,
    ...(check.carriedOver ? [`**${toInlineMarkdown(check.carriedOver.explanation)}**`] : []),
    ...(check.stateChange ? [toInlineMarkdown(check.stateChange.explanation)] : []),
    ...labeledBlock('Decision that the agent gave', check.decision),
    ...labeledBlock('Observed', check.observed),
    ...(check.reproduction
      ? labeledBlock('Steps to reproduce', check.reproduction)
      : ['The agent gave no steps to reproduce this failure.']),
    ...labeledBlock('The fix agent says that this is not a defect', check.notDefectReason),
    ...(options.evidence === false ? [] : renderEvidence(check)),
  ];
}

function renderPass(check: StoredProofCheck): string[] {
  return [
    `#### ${toInlineMarkdown(check.title)}${simulatedText(check)}`,
    ...labeledBlock('Observed', check.observed),
    ...renderEvidence(check),
  ];
}

/** Renders the scenarios that have checks with this state, each with only these checks. */
function renderScenarios(
  result: StoredProofResult,
  state: ProofCheckState,
  renderCheck: (check: StoredProofCheck) => string[]
): string[] {
  return result.scenarios.flatMap((scenario) => {
    const checks = scenario.checks.filter((check) => check.state === state);
    if (checks.length === 0) {
      return [];
    }
    return [
      `### ${scenarioLabel(scenario)}`,
      ...labeledBlock('Expected', scenario.expected),
      ...checks.flatMap(renderCheck),
    ];
  });
}

export function scenarioLabel(
  scenario: Pick<StoredProofScenario, 'id' | 'title' | 'source'>
): string {
  const added = scenario.source === 'added' ? ' (added by the proof agent)' : '';
  return `${toInlineMarkdown(scenario.id)}: ${toInlineMarkdown(scenario.title)}${added}`;
}

export function renderTable(headings: string[], rows: string[][]): string {
  return [headings, headings.map(() => '---'), ...rows.map((row) => row.map(escapeTableCell))]
    .map((cells) => `| ${cells.join(' | ')} |`)
    .join('\n');
}

/** The overall result as a heading, what occurred to the failures, the counts, and the errors of the run. */
export function renderProofSummary(result: StoredProofResult): string {
  const failureSentence = getProofFailureSentence(result);
  return [
    `# Proof result: ${PROOF_OVERALL_LABELS[getProofDisplayResult(result)]}`,
    ...(failureSentence ? [`**${failureSentence}**`] : []),
    `Checks: ${formatProofCheckCounts(countProofChecks(result))}.`,
    ...labeledBlock('The proof run ended with an error', result.runError),
    ...labeledBlock('tim was not able to use the results file', result.validationError),
  ].join('\n\n');
}

export function renderProofFailures(
  result: StoredProofResult,
  options: RenderOptions = {}
): string | undefined {
  return renderSection(
    'Failures',
    renderScenarios(result, 'fail', (check) => renderFailure(check, options))
  );
}

export function renderProofGaps(
  result: StoredProofResult,
  options: RenderOptions = {}
): string | undefined {
  const rows = listProofGaps(result).map(({ scenario, check }) => {
    const reason = check.reason ? PROOF_GAP_REASON_LABELS[check.reason] : 'Unknown';
    const details = [
      check.observed,
      ...(options.evidence === false
        ? []
        : [availableEvidence(check).map(fileLink).join(', '), missingEvidenceText(check)]),
    ];
    return [
      scenarioLabel(scenario),
      `${check.title}${simulatedText(check)}`,
      check.service ? `${reason}: ${check.service}` : reason,
      details.filter(Boolean).join(' — '),
      check.unblock ?? 'The agent gave no action.',
    ];
  });
  return renderSection(
    'Not verified',
    rows.length > 0
      ? [renderTable(['Scenario', 'Check', 'Reason', 'Details', 'Action to verify it'], rows)]
      : []
  );
}

export function renderProofPasses(result: StoredProofResult): string | undefined {
  return renderSection('Passed', renderScenarios(result, 'pass', renderPass));
}

export function renderProofOutdated(result: StoredProofResult): string | undefined {
  const rows = result.scenarios.flatMap((scenario) =>
    scenario.checks
      .filter((check) => check.state === 'outdated')
      .map((check) => [scenarioLabel(scenario), check.title, check.decision ?? ''])
  );
  return renderSection(
    'Outdated expectations',
    rows.length > 0 ? [renderTable(['Scenario', 'Check', 'Recorded decision'], rows)] : []
  );
}

function renderFixedFailures(result: StoredProofResult): string | undefined {
  const rows = (result.fixedFailures ?? []).map((failure) => [
    scenarioLabel({ id: failure.scenarioId, title: failure.scenarioTitle, source: 'acceptance' }),
    failure.check.title,
    failure.check.observed ?? '',
  ]);
  return renderSection(
    'Failures that were fixed',
    rows.length > 0 ? [renderTable(['Scenario', 'Check', 'Earlier failure'], rows)] : []
  );
}

/** The plans of an epic and the tips that proof checked. */
function renderEpicScope({ scope }: StoredProofResult): string | undefined {
  if (!scope) {
    return undefined;
  }
  const planLabel = ({ id, title }: { id: number; title: string }): string =>
    toInlineMarkdown(`Plan ${id}: ${title}`);
  return renderSection('Scope', [
    `This result is for the finished product of an epic with these plans:\n\n${scope.plans.map((plan) => `- ${planLabel(plan)}`).join('\n')}`,
    `Proof checked the code of ${scope.tips.length === 1 ? 'this plan' : 'these plans'}:\n\n${scope.tips
      .map(
        (tip) =>
          `- ${planLabel(tip)} (\`${tip.branch}\`, commit \`${tip.commit.slice(0, 12)}\`${tip.merged ? ', merged' : ''})`
      )
      .join('\n')}`,
  ]);
}

export function renderSection(title: string, blocks: string[]): string | undefined {
  return blocks.length > 0 ? [`## ${title}`, ...blocks].join('\n\n') : undefined;
}

/** Makes `report.md`. `files` are the proof files, relative to the proof directory. */
export function buildProofReport(result: StoredProofResult, files: string[]): string {
  const sections = [
    renderProofSummary(result),
    renderEpicScope(result),
    renderProofFailures(result),
    renderProofGaps(result),
    renderProofPasses(result),
    renderProofOutdated(result),
    renderFixedFailures(result),
    renderSection(
      'Files',
      files.length > 0 ? [files.map((filename) => `- ${fileLink(filename)}`).join('\n')] : []
    ),
  ];
  return `${sections.filter((section) => section !== undefined).join('\n\n')}\n`;
}
