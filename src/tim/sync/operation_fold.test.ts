import { describe, expect, test } from 'vitest';
import { mergeText } from './operation_fold.js';

describe('mergeText', () => {
  test('ignores a trailing newline that only the current text has', () => {
    expect(mergeText('A\n', 'A', 'A\nB')).toBe('A\nB');
  });

  test('merges a separate edit when the trailing newline is different', () => {
    const base = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join('\n');
    const current = `${base.replace('line 2\n', 'line 2 changed\n')}\n`;

    expect(mergeText(current, base, `${base}\nappended`)).toBe(`${current.trimEnd()}\nappended`);
  });

  test('keeps the current text when the patch has no effect except trailing whitespace', () => {
    expect(mergeText('changed\n', 'A\nB\n', 'A\nB')).toBe('changed\n');
    expect(mergeText('A\nB\n', 'A', 'A\nB')).toBe('A\nB\n');
  });

  test('does not duplicate text that current already has with a trailing newline', () => {
    expect(mergeText('A\nB\n', 'A\n', 'A\nB')).toBe('A\nB\n');
  });

  test('applies a whitespace-only change when current is equal to base', () => {
    expect(mergeText('A\n', 'A\n', 'A')).toBe('A');
  });

  test('returns null for overlapping edits', () => {
    expect(mergeText('A\ncurrent\nC\n', 'A\nB\nC', 'A\nincoming\nC')).toBeNull();
    expect(mergeText('A\ncurrent\nC\n', 'A\nB\nC\n', 'A\nincoming\nC\n')).toBeNull();
  });

  test('keeps trailing whitespace when the exact merge succeeds', () => {
    expect(mergeText('A\n', 'A\n', 'B\n\n')).toBe('B\n\n');
    expect(mergeText('A\nB\nC\n', 'A\nB\n', 'X\nB\n')).toBe('X\nB\nC\n');
  });
});
