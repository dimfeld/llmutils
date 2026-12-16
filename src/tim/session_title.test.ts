import { describe, expect, test } from 'vitest';
import { cleanSessionTitle } from './session_title.js';

describe('cleanSessionTitle', () => {
  test.each([
    ['Fix login redirect', 'Fix login redirect'],
    ['  \n Fix   login\tredirect \n\nMore text', 'Fix login redirect'],
    ['"Fix login redirect"', 'Fix login redirect'],
    ['“Fix login redirect”', 'Fix login redirect'],
    ['Rename "foo" to "bar"', 'Rename "foo" to "bar"'],
    ['"foo" and "bar"', '"foo" and "bar"'],
  ])('cleans %j', (input, expected) => {
    expect(cleanSessionTitle(input)).toBe(expected);
  });

  test.each(['', ' \n ', '""'])('returns undefined for %j', (input) => {
    expect(cleanSessionTitle(input)).toBeUndefined();
  });

  test('limits the length', () => {
    const title = cleanSessionTitle('word '.repeat(50));
    expect(title).toHaveLength(80);
    expect(title?.endsWith('…')).toBe(true);
  });
});
