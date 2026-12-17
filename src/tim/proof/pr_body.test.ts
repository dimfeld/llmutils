import { describe, expect, test } from 'vitest';

import { renderMarkdown } from '../../lib/utils/markdown_parser.js';
import { PROOF_FAILURE_MARKERS, PROOF_RESULT_MARKERS } from './marked_block.js';
import {
  buildPrProofResults,
  neutralizeGitHubText,
  PR_BODY_LIMIT,
  removeProofBlocks,
  setProofBlocks,
} from './pr_body.js';
import type { StoredProofCheck, StoredProofResult } from './results_schema.js';

function resultWith(...checks: StoredProofCheck[]): StoredProofResult {
  return {
    scenarios: checks.map((check, index) => ({
      id: `AS-${index + 1}`,
      source: 'acceptance',
      title: `Scenario ${index + 1}`,
      checks: [check],
    })),
  };
}

const PASSED = resultWith({ title: 'Message is stored', state: 'pass' });
const FAILED = resultWith(
  { title: 'Message is stored', state: 'pass', simulated: ['Slack API'] },
  { title: 'Reply is sent', state: 'fail', observed: 'No reply, see [log](AS-2/run.log).' },
  {
    title: 'Channel is found',
    state: 'not_verified',
    reason: 'external_service',
    service: 'Slack',
  }
);

const isBefore = (text: string, first: string, second: string): boolean =>
  text.includes(first) && text.indexOf(first) < text.indexOf(second);

describe('setProofBlocks', () => {
  test.each(['', 'Summary', '## Summary\n\n- One\n', '\n\n  Text\r\n\r\nMore\r\n\r\n'])(
    'inserts, replaces, and removes the blocks without a change to the other text: %j',
    (body) => {
      const failed = setProofBlocks(body, FAILED);
      expect(failed.startsWith(PROOF_FAILURE_MARKERS.start)).toBe(true);
      expect(failed.endsWith(PROOF_RESULT_MARKERS.end)).toBe(true);
      expect(failed).toContain(body);
      expect(setProofBlocks(failed, FAILED)).toBe(failed);

      const passed = setProofBlocks(failed, PASSED);
      expect(passed).not.toContain(PROOF_FAILURE_MARKERS.start);
      expect(passed).toBe(setProofBlocks(body, PASSED));
      expect(setProofBlocks(passed, FAILED)).toBe(failed);

      expect(removeProofBlocks(failed)).toBe(body);
      expect(removeProofBlocks(passed)).toBe(body);
    }
  );

  test('shows the failures at the start and one row for each scenario', () => {
    const body = setProofBlocks('Summary', FAILED);
    expect(body).toContain('Proof found failures.');
    expect(isBefore(body, '- AS-2: Scenario 2', 'Summary')).toBe(true);
    expect(body).toContain(
      [
        '## Proof results',
        '',
        '**Failed** (1 failed, 1 not verified, 1 passed)',
        '',
        '| Scenario | Result | Details |',
        '| --- | --- | --- |',
        '| AS-2: Scenario 2 | Failed | Failed: Reply is sent — No reply, see log. |',
        '| AS-3: Scenario 3 | Not verified | Not verified: Channel is found — External service (Slack) |',
        '| AS-1: Scenario 1 | Passed | Passed: Message is stored (simulated: Slack API) |',
      ].join('\n')
    );
  });

  test('replaces the table in place when a split put text after it', () => {
    const split = `${setProofBlocks('Summary', FAILED)}\n\n## Split\n\n1. This PR`;
    const body = setProofBlocks(split, PASSED);
    expect(body.startsWith('Summary\n\n')).toBe(true);
    expect(body.endsWith(`${PROOF_RESULT_MARKERS.end}\n\n## Split\n\n1. This PR`)).toBe(true);
    expect(body.split('## Proof results')).toHaveLength(2);
  });

  test('moves the failures to the start when the split agent put text before them', () => {
    const body = setProofBlocks(`## Split\n\n${setProofBlocks('Summary', FAILED)}`, FAILED);
    expect(body.startsWith(PROOF_FAILURE_MARKERS.start)).toBe(true);
    expect(body.split(PROOF_FAILURE_MARKERS.start)).toHaveLength(2);
  });

  test('escapes the text of the agent', async () => {
    const result = resultWith({
      title: 'Uses `a|b` | pipe',
      state: 'fail',
      observed: `@octocat saw #12\nand GH-34 in <details> ${PROOF_RESULT_MARKERS.end}`,
    });
    const body = setProofBlocks('Summary', result);
    expect(body).not.toMatch(/@octocat|#12|GH-34|<details>/);
    // The marker in the agent text does not end the block.
    expect(removeProofBlocks(body)).toBe('Summary');

    const html = renderMarkdown(buildPrProofResults(result, PR_BODY_LIMIT)!);
    expect(html.match(/<tr>/g)).toHaveLength(2);
    expect(html.match(/<td>/g)).toHaveLength(3);
  });

  test('shortens the table when the body is too long, and keeps the failures', () => {
    const long = resultWith(
      ...Array.from(
        { length: 600 },
        (): StoredProofCheck => ({
          title: 'x'.repeat(200),
          state: 'pass',
          simulated: ['Slack API'],
        })
      ),
      { title: 'Reply is sent', state: 'fail' }
    );
    const summary = 's'.repeat(20_000);
    const body = setProofBlocks(summary, long);
    expect(body.length).toBeLessThanOrEqual(PR_BODY_LIMIT);
    expect(body.length).toBeGreaterThan(PR_BODY_LIMIT - 500);
    expect(body).toContain('Failed: Reply is sent');
    expect(body).toMatch(
      /The table does not show \d+ more scenarios, because the PR description is too long\./
    );
    expect(removeProofBlocks(body)).toBe(summary);
  });

  test('uses only the sentence when the list of failed scenarios is too long', () => {
    const result = resultWith(
      ...Array.from({ length: 5000 }, (): StoredProofCheck => ({ title: 'Check', state: 'fail' }))
    );
    const body = setProofBlocks('Summary', result);
    expect(body.length).toBeLessThanOrEqual(PR_BODY_LIMIT);
    expect(body).toContain('**Proof found failures.**');
    expect(body).not.toContain('Failed scenarios:');
    expect(body).toContain('| AS-1: Scenario 1 | Failed |');
  });

  test('does not change a body that has no space', () => {
    const body = 's'.repeat(PR_BODY_LIMIT - 10);
    expect(setProofBlocks(body, FAILED)).toBe(body);
  });
});

test('neutralizeGitHubText keeps email addresses and ordinary text', () => {
  const text = 'Mail a@example.com about C# and a < b, step # 3.';
  expect(neutralizeGitHubText(text)).toBe(text);
});
