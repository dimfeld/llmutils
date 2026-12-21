import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type { TimConfig } from '../configSchema.js';
import { closeDatabaseForTesting, getDatabase } from '../db/database.js';
import { getOrCreateProject } from '../db/project.js';
import { recordWorkspace } from '../db/workspace.js';
import { createWorkspace } from '../workspace/workspace_manager.js';
import { setupTrunkWorkspace, setupWorkspace } from '../workspace/workspace_setup.js';
import { assertLocationSupportsGit, assertProjectSupportsGit } from './git_support.js';

const REFUSAL = 'Project Notes is a directory project and has no Git repository';

describe('Git features in a directory project', () => {
  let tempDir: string;
  let notesDir: string;
  let cloneLocation: string;
  let originalXdgConfigHome: string | undefined;

  const config = (): TimConfig => ({
    workspaceCreation: { cloneMethod: 'cp', sourceDirectory: notesDir, cloneLocation },
  });

  function workspaceRowCount(): number {
    const row = getDatabase().prepare('SELECT COUNT(*) AS count FROM workspace').get() as {
      count: number;
    };
    return row.count;
  }

  beforeEach(async () => {
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'git-support-test-')));
    notesDir = path.join(tempDir, 'notes');
    cloneLocation = path.join(tempDir, 'clones');
    await fs.mkdir(notesDir, { recursive: true });

    originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(tempDir, 'xdg-config');
    closeDatabaseForTesting();

    const db = getDatabase();
    const project = getOrCreateProject(db, 'local__notes', {
      origin: 'created',
      kind: 'directory',
      name: 'Notes',
    });
    recordWorkspace(db, {
      projectId: project.id,
      workspacePath: notesDir,
      workspaceType: 'primary',
    });
  });

  afterEach(async () => {
    closeDatabaseForTesting();
    if (originalXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    }
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('assertProjectSupportsGit refuses only directory projects', () => {
    expect(() =>
      assertProjectSupportsGit(
        { kind: 'directory', name: 'Notes', repository_id: 'local__notes' },
        'a branch'
      )
    ).toThrow(`${REFUSAL}; a branch is not available.`);
    expect(() =>
      assertProjectSupportsGit(
        { kind: 'repository', name: null, repository_id: 'github.com__a__b' },
        'a branch'
      )
    ).not.toThrow();
    expect(() =>
      assertProjectSupportsGit({ kind: null, name: null, repository_id: 'x' }, 'a branch')
    ).not.toThrow();
    expect(() => assertProjectSupportsGit(null, 'a branch')).not.toThrow();
  });

  test('a subdirectory of a directory project is refused too', async () => {
    const sub = path.join(notesDir, 'sub');
    await fs.mkdir(sub);
    await expect(assertLocationSupportsGit(sub, 'a workspace')).rejects.toThrow(REFUSAL);
  });

  test('an unrelated directory is not refused and gets no project', async () => {
    const other = path.join(tempDir, 'other');
    await fs.mkdir(other);
    const before = getDatabase().prepare('SELECT COUNT(*) AS count FROM project').get();
    await expect(assertLocationSupportsGit(other, 'a workspace')).resolves.toBeUndefined();
    expect(getDatabase().prepare('SELECT COUNT(*) AS count FROM project').get()).toEqual(before);
  });

  test('createWorkspace refuses and creates no directory and no workspace row', async () => {
    const rowsBefore = workspaceRowCount();
    await expect(createWorkspace(notesDir, 'task-1', undefined, config())).rejects.toThrow(
      `${REFUSAL}; workspace creation is not available.`
    );
    await expect(fs.stat(cloneLocation)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(workspaceRowCount()).toBe(rowsBefore);
  });

  test('setupWorkspace with --auto-workspace or --workspace refuses', async () => {
    for (const options of [{ autoWorkspace: true }, { workspace: 'task-1' }]) {
      await expect(
        setupWorkspace(options, notesDir, undefined, config(), 'tim agent')
      ).rejects.toThrow(REFUSAL);
    }
    await expect(fs.stat(cloneLocation)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('setupWorkspace without workspace options runs in the directory', async () => {
    const result = await setupWorkspace({}, notesDir, undefined, config(), 'tim agent');
    expect(result.baseDir).toBe(notesDir);
  });

  test('a trunk chat workspace refuses', async () => {
    await expect(setupTrunkWorkspace(notesDir, config(), 'tim chat')).rejects.toThrow(
      `${REFUSAL}; a trunk workspace is not available.`
    );
  });
});
