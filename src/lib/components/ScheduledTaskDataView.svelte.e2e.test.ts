import { describe, expect, test } from 'vitest';
import { render } from 'vitest-browser-svelte';

import ScheduledTaskDataView from './ScheduledTaskDataView.svelte';

describe('ScheduledTaskDataView', () => {
  function show(value: unknown): HTMLElement {
    return render(ScheduledTaskDataView, { props: { value } }).container as HTMLElement;
  }

  function texts(parent: Element, selector: string): string[] {
    return [...parent.querySelectorAll(selector)].map((node) => node.textContent?.trim() ?? '');
  }

  test('shows an object as labelled fields, also a nested one', () => {
    const container = show({ name: 'sync', stats: { failed: 2, fixed: false }, owner: null });
    expect(texts(container, 'dt')).toEqual(['name', 'stats', 'failed', 'fixed', 'owner']);
    expect(texts(container, 'dl dl dd')).toEqual(['2', 'false']);
    expect(container.querySelector('dd')?.textContent?.trim()).toBe('sync');
    expect(texts(container, 'pre')).toEqual(['2', 'false', 'null']);
  });

  test('shows a list of equal objects as a table, also with a different order of the fields', () => {
    const container = show([
      { test: 'a', links: [{ url: 'u1' }] },
      { links: ['x'], test: 'b' },
    ]);
    expect(texts(container.querySelector('table')!, ':scope > thead th')).toEqual([
      'test',
      'links',
    ]);
    const cells = container.querySelectorAll('table > tbody')[0].children;
    expect(cells).toHaveLength(2);
    // A cell can have a table of its own.
    expect(cells[0].querySelectorAll('table th')).toHaveLength(1);
    expect(cells[1].textContent).toContain('b');
    expect(JSON.parse(cells[1].querySelector('pre')!.textContent!)).toEqual(['x']);
  });

  test.each([
    ['different objects', [{ a: 1 }, { b: 2 }]],
    ['an extra field', [{ a: 1 }, { a: 1, b: 2 }]],
    ['empty objects', [{}, {}]],
    ['a list of values', [1, 'two', null]],
    ['an empty list', []],
    ['an empty object', {}],
    ['an empty text', ''],
    ['a number', 0],
    ['a boolean', false],
  ])('shows %s as JSON', (_label, value) => {
    const container = show(value);
    expect(container.querySelector('table, dl')).toBeNull();
    expect(JSON.parse(container.querySelector('pre')!.textContent!)).toEqual(value);
  });

  test('shows HTML as text', () => {
    const html = '<img src="x" onerror="window.hacked = true">';
    const container = show({ html, [html]: [{ cell: html }] });
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent?.split(html)).toHaveLength(4);
  });
});
