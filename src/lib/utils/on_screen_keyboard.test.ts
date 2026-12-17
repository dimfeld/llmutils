import { describe, expect, test } from 'vitest';

import { getHeightAboveKeyboard } from './on_screen_keyboard.js';

describe('getHeightAboveKeyboard', () => {
  test('returns the visible height when a keyboard covers the page', () => {
    expect(getHeightAboveKeyboard({ height: 480.4, scale: 1 }, 800)).toBe(480);
  });

  test('ignores small differences from browser chrome', () => {
    expect(getHeightAboveKeyboard({ height: 740, scale: 1 }, 800)).toBeNull();
  });

  test('ignores a pinch zoom', () => {
    expect(getHeightAboveKeyboard({ height: 400, scale: 2 }, 800)).toBeNull();
  });
});
