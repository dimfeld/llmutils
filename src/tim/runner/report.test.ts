import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { openDatabase } from '../db/database.js';
import { getOrCreateProject } from '../db/project.js';
import { recordWorkspace, setWorkspaceDisabledAt } from '../db/workspace.js';
import { acquireWorkspaceLock } from '../db/workspace_lock.js';
import { buildRunnerReport } from './report.js';

describe('buildRunnerReport', () => {
  let db: Database;

  beforeEach(() => {
    db = openDatabase(':memory:');
  });

  afterEach(() => {
    db.close(false);
  });

  test('reports projects and workspaces with lock and disabled state', () => {
    const shared = getOrCreateProject(db, 'github.com__owner__shared', {
      origin: 'created',
      remoteUrl: 'git@github.com:owner/shared.git',
      lastGitRoot: '/src/shared',
    });
    getOrCreateProject(db, 'local__notes', { origin: 'created' });

    const primary = recordWorkspace(db, {
      projectId: shared.id,
      workspacePath: '/src/shared',
      workspaceType: 'primary',
      branch: 'main',
    });
    const locked = recordWorkspace(db, {
      projectId: shared.id,
      workspacePath: '/src/shared-1',
      name: 'one',
      branch: 'feature',
    });
    const disabled = recordWorkspace(db, { projectId: shared.id, workspacePath: '/src/shared-2' });
    acquireWorkspaceLock(db, locked.id, {
      lockType: 'pid',
      pid: process.pid,
      hostname: 'box',
      command: 'tim agent',
    });
    // A stale lock of a dead process does not count.
    acquireWorkspaceLock(db, disabled.id, {
      lockType: 'pid',
      pid: 999_999_999,
      hostname: 'box',
      command: 'tim agent',
    });
    setWorkspaceDisabledAt(db, disabled.workspace_path, new Date().toISOString());

    const report = buildRunnerReport(db);
    expect(report.projects).toEqual([
      {
        repositoryId: 'github.com__owner__shared',
        remoteUrl: 'git@github.com:owner/shared.git',
        gitRoot: '/src/shared',
      },
      { repositoryId: 'local__notes', remoteUrl: null, gitRoot: null },
    ]);
    const byPath = new Map(report.workspaces.map((workspace) => [workspace.path, workspace]));
    expect(byPath.get('/src/shared')).toEqual({
      repositoryId: 'github.com__owner__shared',
      path: '/src/shared',
      name: null,
      branch: 'main',
      workspaceType: primary.workspace_type,
      locked: false,
      disabled: false,
    });
    expect(byPath.get('/src/shared-1')).toMatchObject({ name: 'one', locked: true });
    expect(byPath.get('/src/shared-2')).toMatchObject({ locked: false, disabled: true });
  });
});
