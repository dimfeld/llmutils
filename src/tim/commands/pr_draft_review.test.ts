import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { runWithLogger } from '../../logging.js';
import { SilentAdapter } from '../../logging/silent.js';
import { clearAllTimCaches } from '../../testing.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { readDraftReviewResult } from '../results/draft_review_result.js';
import { resetLaunchRequestIdForTests, TIM_LAUNCH_REQUEST_ID_ENV } from '../session_environment.js';
import { program } from '../tim.js';

describe('tim pr draft-review', () => {
  let tempDir: string;
  let originalCwd: string;

  beforeEach(async () => {
    clearAllTimCaches();
    closeDatabaseForTesting();
    resetLaunchRequestIdForTests();
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-draft-review-')));
    vi.stubEnv('HOME', tempDir);
    vi.stubEnv('XDG_CONFIG_HOME', path.join(tempDir, 'config'));
    vi.stubEnv('XDG_DATA_HOME', path.join(tempDir, 'data'));
    vi.stubEnv('TIM_NO_SERVER', '1');
    // An invalid project config stops the run before it uses GitHub or an executor.
    await fs.mkdir(path.join(tempDir, '.tim', 'config'), { recursive: true });
    await fs.writeFile(path.join(tempDir, '.tim', 'config', 'tim.yml'), 'reviewGuideComments: 1\n');
    originalCwd = process.cwd();
    process.chdir(tempDir);
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.chdir(originalCwd);
    resetLaunchRequestIdForTests();
    clearAllTimCaches();
    closeDatabaseForTesting();
    vi.unstubAllEnvs();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('keeps the launch ID that the preAction hook removed from the environment', async () => {
    vi.stubEnv(TIM_LAUNCH_REQUEST_ID_ENV, 'launch-1');
    const errors: string[] = [];
    const adapter = new SilentAdapter();
    adapter.error = (...args): void => void errors.push(args.join(' '));

    await expect(
      runWithLogger(adapter, () =>
        program.parseAsync([
          'node',
          'tim',
          'pr',
          'draft-review',
          'https://github.com/acme/app/pull/1',
          '--review',
          '--no-terminal-input',
        ])
      )
    ).rejects.toThrow('exit 1');

    expect(errors.join('\n')).not.toContain('only runs as a launch');
    expect(process.env[TIM_LAUNCH_REQUEST_ID_ENV]).toBeUndefined();
    expect(readDraftReviewResult(getDatabase(), 'launch-1')).toMatchObject({
      launchRequestId: 'launch-1',
      reviewUuid: null,
      errors: { review: expect.any(String), guide: null },
    });
  });
});
