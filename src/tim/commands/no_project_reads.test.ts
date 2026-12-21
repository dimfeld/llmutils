import { $ } from 'bun';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { log } from '../../logging.js';
import { clearAllTimCaches } from '../../testing.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { listProjects } from '../db/project.js';
import { handleCleanupTempCommand } from './cleanup-temp.js';
import { handleReviewGuideListIssuesCommand } from './review_guide_manage.js';

vi.mock('../../logging.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logging.js')>();
  return { ...actual, log: vi.fn() };
});

describe('review and cleanup reads in a repository with no project', () => {
  let tempRoot: string;
  let repoDir: string;
  let originalCwd: string;
  let originalXdgConfigHome: string | undefined;

  beforeEach(async () => {
    clearAllTimCaches();
    closeDatabaseForTesting();
    tempRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-no-project-reads-')));
    originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(tempRoot, 'config');
    repoDir = path.join(tempRoot, 'repo');
    await fs.mkdir(repoDir);
    await $`git init -b main`.cwd(repoDir).quiet();
    originalCwd = process.cwd();
    process.chdir(repoDir);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    vi.mocked(log).mockClear();
    clearAllTimCaches();
    closeDatabaseForTesting();
    if (originalXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    }
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  test('review guide list-issues reports no stored review and adds no project', async () => {
    await expect(handleReviewGuideListIssuesCommand('12', {})).rejects.toThrow(
      'No stored review guide found for "12"'
    );
    expect(listProjects(getDatabase())).toEqual([]);
  });

  test('cleanup-temp has nothing to clean and adds no project', async () => {
    await handleCleanupTempCommand({}, { parent: { opts: () => ({}) } });

    expect(vi.mocked(log)).toHaveBeenCalledWith(
      expect.stringContaining('No temporary plan files found.')
    );
    expect(listProjects(getDatabase())).toEqual([]);
  });
});
