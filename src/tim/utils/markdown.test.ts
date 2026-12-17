import type { Nodes } from 'mdast';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { describe, expect, test } from 'vitest';

import { escapeMarkdown, formatMarkdownField, formatMarkdownLink } from './markdown.js';

const parser = unified().use(remarkParse).use(remarkGfm);

/** The node types of a document, without the root, as the web page parses it. */
function nodeTypes(markdown: string): string[] {
  const visit = (node: Nodes): string[] => [
    node.type,
    ...('children' in node ? node.children.flatMap(visit) : []),
  ];
  return visit(parser.runSync(parser.parse(markdown))).slice(1);
}

describe('escapeMarkdown', () => {
  test.each([
    '# Heading',
    '- item',
    '1. item',
    '> quote',
    '=== x',
    'a\n\n# Heading\n```\ncode',
    '<script>alert(1)</script> <!-- x -->',
    '[x](https://evil.example) ![x](javascript:alert)',
    'https://evil.example www.evil.example a@evil.example <https://evil.example>',
    '*a* **b** _c_ ~~d~~ [^1] &lt; | x |',
    '``a`` ` b \\',
  ])('keeps %j as text', (text) => {
    for (const markdown of [escapeMarkdown(text), `- ${escapeMarkdown(text)}`]) {
      const allowed = new Set(['list', 'listItem', 'paragraph', 'text', 'inlineCode']);
      expect(nodeTypes(markdown).filter((type) => !allowed.has(type))).toEqual([]);
      expect(nodeTypes(markdown).filter((type) => type === 'list').length).toBeLessThan(2);
    }
  });

  test('keeps code spans, and removes control characters', () => {
    expect(escapeMarkdown('Use `foo_bar()` not foo_bar')).toBe('Use `foo_bar()` not foo\\_bar');
    expect(escapeMarkdown('a\u001b[31mb')).toBe('a\\[31mb');
  });
});

test('formatMarkdownLink accepts only HTTPS, and the URL cannot end the link', () => {
  expect(formatMarkdownLink('PR #1', 'https://github.com/o/r/pull/1#discussion_r1')).toBe(
    '[PR #1](https://github.com/o/r/pull/1#discussion_r1)'
  );
  expect(formatMarkdownLink('x', 'javascript:alert(1)')).toBe('x');
  expect(formatMarkdownLink('x', null)).toBe('x');
  expect(formatMarkdownLink('a](b', 'https://e.com/a) [b](c')).toBe(
    '[a\\](b](https://e.com/a%29%20[b]%28c)'
  );
});

test('formatMarkdownField puts text with more than one line in a fence that it cannot close', () => {
  expect(formatMarkdownField('Change', 'Add *x*')).toBe('**Change:** Add \\*x\\*');
  const markdown = formatMarkdownField('Change', 'a\n```\n# Heading\n~~~');
  expect(nodeTypes(markdown)).toEqual(['paragraph', 'strong', 'text', 'code']);
});
