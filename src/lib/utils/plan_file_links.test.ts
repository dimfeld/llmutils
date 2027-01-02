import { describe, expect, test } from 'vitest';

import { findPlanFileLinkNumbers, parseMarkdownWithDiffs } from './markdown_parser.js';
import { planFileLinkNumber } from './plan_file_links.js';

const HREF = '/projects/1/plans/uuid-123';

function render(content: string): string {
  return parseMarkdownWithDiffs(content, {
    openExternalLinksInNewTab: true,
    planLinks: { 123: HREF },
  })
    .map((segment) => (segment.type === 'html' ? segment.content : ''))
    .join('');
}

describe('plan file links', () => {
  test.each([
    '.tim/plans/123.plan.md',
    './.tim/plans/123.plan.md',
    '/home/x/repo/.tim/plans/123.plan.md',
    'file:///home/x/repo/.tim/plans/123.plan.md',
    '.tim/plans/123.plan.md:12',
    '/home/x/repo/.tim/plans/123.plan.md:12:3',
    '.tim/plans/123.plan.md#L12',
  ])('changes %s to the in-app link', (url) => {
    expect(render(`See [the plan](${url}).`)).toBe(`<p>See <a href="${HREF}">the plan</a>.</p>`);
  });

  test('changes reference links', () => {
    expect(render('See [the plan][p].\n\n[p]: .tim/plans/123.plan.md')).toBe(
      `<p>See <a href="${HREF}">the plan</a>.</p>`
    );
  });

  test.each([
    'tasks/123.plan.md',
    'my.tim/plans/123.plan.md',
    '.tim/plans/123.plan.md.bak',
    '.tim/plans/notes.md',
    'https://github.com/a/b/blob/main/.tim/plans/123.plan.md',
    '/projects/2/plans/uuid-9',
  ])('does not use %s', (url) => {
    expect(planFileLinkNumber(url)).toBeNull();
  });

  test('keeps a link to a plan with no target', () => {
    expect(render('[other](.tim/plans/9.plan.md)')).toContain('href=".tim/plans/9.plan.md"');
  });

  test('keeps code as written, and does not look up its numbers', () => {
    const content =
      '`[a](.tim/plans/123.plan.md)`\n\n```md\n[b](.tim/plans/123.plan.md)\n```\n\n[c](.tim/plans/7.plan.md) [d](.tim/plans/7.plan.md)';
    const html = render(content);
    expect(html).not.toContain(HREF);
    expect(findPlanFileLinkNumbers(content)).toEqual([7]);
  });
});
