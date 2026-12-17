import { describe, expect, test } from 'vitest';

import {
  CODEX_CONNECTOR_LOGIN,
  hasAgentMarker,
  parseFindingComment,
  REVIEWFLOW_LOGIN,
} from './comment_parsers.js';

function reviewFlowBody(payload: string): string {
  return [
    '<!-- reviewflow-inline -->',
    '<!-- reviewflow-inline-id:cab62a291a14e0ee -->',
    `<!-- reviewflow-finding:${payload} -->`,
    '🟡 **[DEVICEFLOW] Comments describe uses that do not exist**',
    '',
    'The long test does not exist.',
    '',
    '<sub>ReviewFlow finding `RF-cab62a29`. Reply to this comment to answer it.</sub>',
  ].join('\n');
}

const REVIEWFLOW_TEXT =
  '🟡 **[DEVICEFLOW] Comments describe uses that do not exist**\n\nThe long test does not exist.';

describe('parseFindingComment', () => {
  test.each([
    ['critical', 'critical'],
    ['high', 'major'],
    ['medium', 'minor'],
    ['low', 'minor'],
  ])('reads a ReviewFlow payload with severity %s', (severity, expected) => {
    const payload = Buffer.from(
      JSON.stringify({ id: 'x', severity, agentType: 'thermo-nuclear', category: 'testing' })
    ).toString('base64url');
    expect(parseFindingComment(REVIEWFLOW_LOGIN, reviewFlowBody(payload))).toEqual({
      text: REVIEWFLOW_TEXT,
      severity: expected,
      category: 'testing',
      agentType: 'thermo-nuclear',
    });
  });

  test.each(['bm90IGpzb24', Buffer.from('[1]').toString('base64url')])(
    'uses the plain text when the ReviewFlow payload is not valid (%s)',
    (payload) => {
      expect(parseFindingComment(REVIEWFLOW_LOGIN, reviewFlowBody(payload))).toEqual({
        text: REVIEWFLOW_TEXT,
        severity: null,
        category: null,
        agentType: null,
      });
    }
  );

  test('removes the badge and the footer of a Codex comment', () => {
    const body =
      '**<sub><sub>![P1 Badge](https://img.shields.io/badge/P1-orange?style=flat)</sub></sub>  Block sending**\n\nThe POST can deliver the old record.\n\nUseful? React with 👍 / 👎.\n\n<!-- codex-code-review-finding:v1 -->';
    expect(parseFindingComment(CODEX_CONNECTOR_LOGIN, body)).toMatchObject({
      text: '**Block sending**\n\nThe POST can deliver the old record.',
      severity: 'major',
    });
  });

  test('keeps the text of tim comments and removes the location header', () => {
    expect(
      parseFindingComment(
        'tim-task-implementation-machine[bot]',
        'Location: src/a.ts:1-2, 5\n\nThe check is missing.\n\nSuggestion: Add it.'
      ).text
    ).toBe('The check is missing.\n\nSuggestion: Add it.');
  });

  test('keeps the text of a comment from a person', () => {
    expect(parseFindingComment('alice', '> quoted\n\nThis is hard to read <!-- x -->').text).toBe(
      '> quoted\n\nThis is hard to read'
    );
  });
});

test.each([
  ['**[autoreview D — major/bug — source: codex-cli]** Bad check.', true],
  ['Severity: minor\nSource: claude-code', true],
  ['AI reviewer: This import path does not resolve.', true],
  ['What is the source of this value?', false],
])('hasAgentMarker(%j) is %s', (body, expected) => {
  expect(hasAgentMarker(body)).toBe(expected);
});
