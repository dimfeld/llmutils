import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { clearAllTimCaches } from '../../testing.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { getOrCreateProject, listProjects } from '../db/project.js';
import { handleProjectDeleteCommand, handleProjectListCommand } from './project.js';

vi.mock('../../logging.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logging.js')>();
  return { ...actual, log: vi.fn() };
});

describe('tim project commands in a directory with no project', () => {
  let tempRoot: string;
  let cwdDir: string;
  let originalCwd: string;
  let originalXdgConfigHome: string | undefined;

  beforeEach(async () => {
    clearAllTimCaches();
    closeDatabaseForTesting();
    tempRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-project-cmd-')));
    originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(tempRoot, 'config');
    cwdDir = path.join(tempRoot, 'unrelated');
    await fs.mkdir(cwdDir, { recursive: true });
    originalCwd = process.cwd();
    process.chdir(cwdDir);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    clearAllTimCaches();
    closeDatabaseForTesting();
    if (originalXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    }
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  test('list adds no project', async () => {
    getOrCreateProject(getDatabase(), 'example.com__owner__one', { origin: 'created' });

    await handleProjectListCommand({ format: 'json' });

    expect(listProjects(getDatabase()).map((project) => project.repository_id)).toEqual([
      'example.com__owner__one',
    ]);
  });

  test('delete removes only the chosen project and adds none for the cwd', async () => {
    const db = getDatabase();
    const doomed = getOrCreateProject(db, 'example.com__owner__one', { origin: 'created' });
    getOrCreateProject(db, 'example.com__owner__two', { origin: 'created' });

    await handleProjectDeleteCommand(String(doomed.id), { yes: true }, { opts: () => ({}) });

    expect(listProjects(getDatabase()).map((project) => project.repository_id)).toEqual([
      'example.com__owner__two',
    ]);
  });
});
