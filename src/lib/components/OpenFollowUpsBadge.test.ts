import { render } from 'svelte/server';
import { describe, expect, test } from 'vitest';

import OpenFollowUpsBadge from './OpenFollowUpsBadge.svelte';

function renderText(count: number): string {
  const { body } = render(OpenFollowUpsBadge, { props: { count } });
  return body
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

describe('OpenFollowUpsBadge', () => {
  test('renders nothing when there are no open follow-ups', () => {
    expect(renderText(0)).toBe('');
    expect(renderText(-1)).toBe('');
  });

  test('uses the singular form for one open follow-up', () => {
    expect(renderText(1)).toBe('1 open follow-up');
  });

  test('uses the plural form for more than one open follow-up', () => {
    expect(renderText(2)).toBe('2 open follow-ups');
  });
});
