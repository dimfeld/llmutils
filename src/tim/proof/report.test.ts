import { describe, expect, test } from 'vitest';

import { extractHeadings, renderMarkdown } from '../../lib/utils/markdown_parser.js';
import { buildProofReport, escapeTableCell } from './report.js';
import {
  storedProofResultSchema,
  type StoredProofCheck,
  type StoredProofResult,
} from './results_schema.js';

function resultWith(...checks: StoredProofCheck[]): StoredProofResult {
  return {
    scenarios: checks.map((check, index) => ({
      id: `AS-${index + 1}`,
      source: 'acceptance',
      title: `Scenario ${index + 1}`,
      expected: 'The expected result.',
      checks: [check],
    })),
  };
}

const PASS: StoredProofCheck = { title: 'Pass check', state: 'pass', simulated: ['Slack API'] };
const GAP: StoredProofCheck = {
  title: 'Gap | check',
  state: 'not_verified',
  reason: 'external_service',
  service: 'Slack',
  observed: 'Line one\nline `a|b`',
  unblock: 'Connect Slack.',
};

describe('buildProofReport', () => {
  test.each<[string, StoredProofResult]>([
    ['Failed', resultWith({ title: 'Check', state: 'fail' }, PASS)],
    ['Not verified', resultWith(GAP)],
    ['Passed with gaps', resultWith(PASS, GAP)],
    ['Passed', resultWith(PASS)],
  ])('starts with the overall result %s', (label, result) => {
    const report = buildProofReport(result, []);
    const sentence = label === 'Failed' ? '**Proof found failures.**\n\n' : '';
    expect(report.startsWith(`# Proof result: ${label}\n\n${sentence}Checks: `)).toBe(true);
    expect(report.toLowerCase()).not.toContain('mixed results');
  });

  test('says that tim was not able to fix the failures only after a fix session', () => {
    const failed = resultWith({ title: 'Check', state: 'fail' });
    expect(buildProofReport(failed, [])).not.toContain('not able to fix');
    const report = buildProofReport(
      { ...failed, fixLoop: { sessions: 2, stopReason: 'limit' } },
      []
    );
    expect(report).toContain(
      'tim was not able to fix all failures that proof found. It ran 2 fix sessions, and stopped because the limit for fix sessions was reached.'
    );
  });

  test('shows the plans and the tips of an epic, and the schema keeps them', () => {
    expect(buildProofReport(resultWith(PASS), [])).not.toContain('## Scope');
    const scope = {
      plans: [
        { id: 2, title: 'Lower' },
        { id: 3, title: 'Upper' },
      ],
      tips: [{ id: 3, title: 'Upper', branch: 'main', commit: 'a'.repeat(40), merged: true }],
    };
    const result = { ...resultWith(PASS), scope };
    expect(storedProofResultSchema.parse(result).scope).toEqual(scope);
    expect(storedProofResultSchema.parse(resultWith(PASS))).not.toHaveProperty('scope');
    const report = buildProofReport(result, []);
    expect(report).toContain('## Scope');
    expect(report).toContain('- Plan 2: Lower');
    expect(report).toContain(`- Plan 3: Upper (\`main\`, commit \`${'a'.repeat(12)}\`, merged)`);
  });

  test('shows the sections in order', () => {
    const result: StoredProofResult = {
      ...resultWith(
        PASS,
        GAP,
        { title: 'Old', state: 'outdated', decision: 'Uses email.' },
        {
          title: 'Broken',
          state: 'fail',
          observed: 'It is absent.',
          reproduction: 'Save it.',
          carriedOver: { fromRunId: 'run-1', explanation: 'Not confirmed.' },
        },
        {
          title: 'No decision',
          state: 'fail',
          stateChange: { from: 'outdated', explanation: 'No recorded decision.' },
        }
      ),
      runError: 'The executor stopped.',
      fixedFailures: [
        {
          scenarioId: 'AS-8',
          scenarioTitle: 'Fixed scenario',
          check: { title: 'Was broken', state: 'fail' },
          failedRunId: 'run-1',
          fixedRunId: 'run-2',
        },
      ],
    };
    const report = buildProofReport(result, ['AS-1/log.txt']);

    expect(
      extractHeadings(report)
        .filter((heading) => heading.depth <= 2)
        .map((heading) => heading.text)
    ).toEqual([
      'Proof result: Failed',
      'Failures',
      'Not verified',
      'Passed',
      'Outdated expectations',
      'Failures that were fixed',
      'Files',
    ]);
    for (const text of [
      'Checks: 2 failed, 1 not verified, 1 passed, 1 outdated.',
      '> The executor stopped.',
      '**Steps to reproduce:**\n\n> Save it.',
      '**Not confirmed.**',
      'No recorded decision.',
      'The agent gave no steps to reproduce this failure.',
      '| AS-2: Scenario 2 | Gap \\| check | External service: Slack | Line one line `a\\|b` | Connect Slack. |',
      '#### Pass check (simulated: Slack API)',
      '| AS-3: Scenario 3 | Old | Uses email. |',
      '| AS-8: Fixed scenario | Was broken |  |',
      '- [AS-1/log.txt](AS-1/log.txt)',
    ]) {
      expect(report).toContain(text);
    }
  });

  test('block Markdown from the agent does not change the structure', () => {
    const report = buildProofReport(
      resultWith({ ...PASS, observed: '## Agent heading\n\n```text\nnot closed\n# Output' }, PASS),
      []
    );
    expect(extractHeadings(report).map((heading) => heading.text)).not.toContain('Agent heading');
    expect(extractHeadings(report).map((heading) => heading.text)).toContain('AS-2: Scenario 2');
    expect(renderMarkdown(report)).toContain('<h3 id="as-2-scenario-2">');
  });

  test('links the evidence that exists, and shows images', () => {
    const report = buildProofReport(
      resultWith({
        ...PASS,
        evidence: ['AS-1/my log (1).txt', 'AS-1/page.png', '/etc/passwd'],
        missingEvidence: ['/etc/passwd'],
      }),
      []
    );
    expect(report).toContain('[AS-1/my log (1).txt](AS-1/my%20log%20%281%29.txt)');
    expect(report).toContain('![AS-1/page.png](AS-1/page.png)');
    expect(report).toContain('Evidence that is not in the proof files: /etc/passwd');
    expect(report).not.toContain('(/etc/passwd)');
  });
});

test('escapeTableCell keeps pipes that are already escaped', () => {
  expect(escapeTableCell('a|b\n\\|c \\\\|d')).toBe('a\\|b \\|c \\\\\\|d');
});
