import {
  PROOF_FAILURE_MARKERS,
  PROOF_RESULT_MARKERS,
  removeMarkedBlock,
  setMarkedBlockAtEnd,
  setMarkedBlockAtStart,
} from './marked_block.js';
import {
  countProofChecks,
  formatProofCheckCounts,
  getProofFailureSentence,
  countManualChecks,
  getProofDisplayResult,
  PROOF_OVERALL_LABELS,
} from './outcome.js';
import { buildProofNoteText } from './plan_note.js';
import {
  PROOF_GAP_REASON_LABELS,
  renderTable,
  scenarioLabel,
  simulatedText,
  toInlineMarkdown,
} from './report.js';
import type { StoredProofCheck, StoredProofResult, StoredProofScenario } from './results_schema.js';

/** The maximum length that GitHub accepts. */
export const PR_BODY_LIMIT = 65_536;
/** The maximum length of an agent text in a table cell. The report has the full text. */
const CELL_TEXT_LIMIT = 300;
const TABLE_HEADINGS = ['Scenario', 'Result', 'Details'];

/**
 * Makes agent and plan text harmless in a PR. A zero-width space stops a `@name` from notifying a
 * person, `#123` and `GH-123` from making a link to an issue, and HTML from hiding other text. Unlike
 * an entity or a backslash, it also works in a code span.
 */
export function neutralizeGitHubText(text: string): string {
  return text
    .replace(/(?<![a-z0-9])@(?=[a-z0-9])/gi, '@\u200b')
    .replace(/#(?=\d)/g, '#\u200b')
    .replace(/\bGH-(?=\d)/gi, '$&\u200b')
    .replace(/<(?=[a-z/!?])/gi, '<\u200b');
}

function shortText(text: string): string {
  // A relative link points to a proof file, which the PR does not have.
  const inline = toInlineMarkdown(text).replace(
    /!?\[([^\]]*)\]\((?![a-z][a-z0-9+.-]*:)[^)]*\)/gi,
    '$1'
  );
  return inline.length > CELL_TEXT_LIMIT ? `${inline.slice(0, CELL_TEXT_LIMIT)}…` : inline;
}

function checkDetails(check: StoredProofCheck): string | undefined {
  const title = `${toInlineMarkdown(check.title)}${simulatedText(check)}`;
  if (check.manualCheck) {
    const label = check.manualCheck.kind === 'accepted' ? 'Accepted by hand' : 'Checked by hand';
    return `${label}: ${title} — ${shortText(check.manualCheck.note)}`;
  }
  switch (check.state) {
    case 'fail':
      return [
        `Failed: ${title}`,
        ...(check.observed ? [shortText(check.observed)] : []),
        ...(check.notDefectReason
          ? [`The fix agent says that this is not a defect: ${shortText(check.notDefectReason)}`]
          : []),
      ].join(' — ');
    case 'not_verified': {
      const reason = check.reason ? PROOF_GAP_REASON_LABELS[check.reason] : 'Unknown reason';
      return `Not verified: ${title} — ${reason}${check.service ? ` (${check.service})` : ''}`;
    }
    case 'outdated':
      return `Outdated: ${title}`;
    case 'pass':
      return check.simulated?.length ? `Passed: ${title}` : undefined;
  }
}

function scenarioResult(scenario: StoredProofScenario): { label: string; rank: number } {
  if (scenario.checks.every((check) => check.state === 'outdated')) {
    return { label: 'Outdated', rank: 3 };
  }
  const overall = getProofDisplayResult({ scenarios: [scenario] });
  const rank = {
    failed: 0,
    not_verified: 1,
    passed_with_gaps: 1,
    accepted_by_hand: 1,
    passed: 2,
  }[overall];
  return { label: PROOF_OVERALL_LABELS[overall], rank };
}

function manualCheckText(result: StoredProofResult): string {
  const count = countManualChecks(result);
  return count > 0 ? `, ${count} by hand` : '';
}

/**
 * Makes the text of the results block. Failures are first, so that the important rows stay when the
 * table is too long. Returns undefined when not even the overall result fits.
 */
export function buildPrProofResults(
  result: StoredProofResult,
  maxLength: number
): string | undefined {
  const summary = [
    '## Proof results',
    `**${PROOF_OVERALL_LABELS[getProofDisplayResult(result)]}** (${formatProofCheckCounts(countProofChecks(result))}${manualCheckText(result)})`,
    ...(result.runError !== undefined ? ['The proof run ended with an error.'] : []),
    ...(result.validationError !== undefined
      ? ['tim was not able to use the results file of the proof run.']
      : []),
  ].join('\n\n');

  const rows = result.scenarios
    .map((scenario) => ({ scenario, ...scenarioResult(scenario) }))
    .toSorted((a, b) => a.rank - b.rank)
    .map(({ scenario, label }) =>
      [
        scenarioLabel(scenario),
        label,
        scenario.checks
          .map(checkDetails)
          .filter((details) => details !== undefined)
          .join('; '),
      ].map(neutralizeGitHubText)
    );

  const build = (count: number): string => {
    const hidden = rows.length - count;
    return [
      summary,
      ...(count > 0 ? [renderTable(TABLE_HEADINGS, rows.slice(0, count))] : []),
      ...(hidden > 0
        ? [
            `The table does not show ${hidden} more ${hidden === 1 ? 'scenario' : 'scenarios'}, because the PR description is too long.`,
          ]
        : []),
    ].join('\n\n');
  };
  const complete = build(rows.length);
  if (complete.length <= maxLength) {
    return complete;
  }
  if (build(0).length > maxLength) {
    return undefined;
  }
  // Find the largest number of rows that fits.
  let low = 0;
  let high = rows.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (build(middle).length <= maxLength) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return build(low);
}

/** Removes the two blocks, for example from a lower PR of a split stack. */
export function removeProofBlocks(body: string): string {
  return removeMarkedBlock(removeMarkedBlock(body, PROOF_FAILURE_MARKERS), PROOF_RESULT_MARKERS);
}

/**
 * Puts the proof result in a PR body: the remaining failures at the start, and the scenario table at
 * the end, or where the table already is. The other text does not change. A block that does not fit
 * in the PR body is shorter or absent.
 */
export function setProofBlocks(body: string, result: StoredProofResult): string {
  const withoutFailures = removeMarkedBlock(body, PROOF_FAILURE_MARKERS);
  const withoutBlocks = removeProofBlocks(body);

  let text = withoutFailures;
  const sentence = getProofFailureSentence(result);
  const failureTexts = [buildProofNoteText(result), sentence && `**${sentence}**`];
  for (const failureText of failureTexts) {
    if (!failureText) {
      continue;
    }
    const content = neutralizeGitHubText(failureText);
    // A very long list of failed scenarios must leave space for the table.
    const fits =
      setMarkedBlockAtStart(withoutBlocks, PROOF_FAILURE_MARKERS, content).length <=
      (PR_BODY_LIMIT + withoutBlocks.length) / 2;
    if (fits) {
      text = setMarkedBlockAtStart(withoutFailures, PROOF_FAILURE_MARKERS, content);
      break;
    }
  }

  const overhead = setMarkedBlockAtEnd(
    removeMarkedBlock(text, PROOF_RESULT_MARKERS),
    PROOF_RESULT_MARKERS,
    ''
  ).length;
  const results = buildPrProofResults(result, PR_BODY_LIMIT - overhead);
  return results === undefined
    ? removeMarkedBlock(text, PROOF_RESULT_MARKERS)
    : setMarkedBlockAtEnd(text, PROOF_RESULT_MARKERS, results);
}
