import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { buildWorkspaceCommandEnv } from '../common/env.js';
import { clearAllTimCaches } from '../testing.js';
import { loadEffectiveConfig } from './configLoader.js';
import { buildHeadlessSessionInfo } from './headless.js';

// A directory chat runs `tim chat` in a plain directory that is not in a repository. These are
// the parts of the launch and the session setup that look at the directory.
describe('directory chat outside a repository', () => {
  let tempDir: string;
  let directory: string;
  const originalCwd = process.cwd();
  const originalEnv = { ...process.env };

  beforeEach(async () => {
    clearAllTimCaches();
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-directory-chat-')));
    directory = path.join(tempDir, 'notes');
    await fs.mkdir(directory);
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'config');
    process.chdir(directory);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    process.env = { ...originalEnv };
    clearAllTimCaches();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('the session info uses the directory and has no remote', async () => {
    const info = await buildHeadlessSessionInfo('chat', true);
    expect(info.workspacePath).toBe(directory);
    expect(info.gitRemote).toBeUndefined();
  });

  test('the config and the command environment load without a repository', async () => {
    const config = await loadEffectiveConfig(undefined, { cwd: directory, quiet: true });
    expect(config).toBeDefined();

    const env = await buildWorkspaceCommandEnv(directory, { EXTRA: '1' });
    expect(env.EXTRA).toBe('1');
    expect(env.PATH).toBeTruthy();
  });
});
