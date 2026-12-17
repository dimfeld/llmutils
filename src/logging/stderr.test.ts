import { afterEach, describe, expect, test, vi } from 'vitest';

import { setDebug } from '../common/process_state.js';
import { stderrLogger } from './stderr.js';

describe('stderrLogger', () => {
  afterEach(() => {
    setDebug(false);
    vi.restoreAllMocks();
  });

  test('prints debug messages only in debug mode', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    stderrLogger.debugLog('hidden');
    expect(consoleError).not.toHaveBeenCalled();

    setDebug(true);
    stderrLogger.debugLog('shown');
    expect(consoleError).toHaveBeenCalledExactlyOnceWith('[DEBUG]', 'shown');
  });
});
