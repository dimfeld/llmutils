import { afterEach, describe, expect, test } from 'vitest';

import {
  consumeLaunchRequestId,
  resetLaunchRequestIdForTests,
  TIM_LAUNCH_REQUEST_ID_ENV,
} from './session_environment.js';

describe('consumeLaunchRequestId', () => {
  afterEach(() => {
    resetLaunchRequestIdForTests();
  });

  test('keeps the ID and removes it from the environment of child processes', () => {
    process.env[TIM_LAUNCH_REQUEST_ID_ENV] = 'launch-1';
    expect(consumeLaunchRequestId()).toBe('launch-1');
    expect(process.env[TIM_LAUNCH_REQUEST_ID_ENV]).toBeUndefined();
    expect(consumeLaunchRequestId()).toBe('launch-1');
  });
});
