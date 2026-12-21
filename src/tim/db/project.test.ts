import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type { RepositoryIdentity } from '../assignments/workspace_identifier.js';
import { DATABASE_FILENAME, openDatabase } from './database.js';
import {
  getOrCreateProject,
  getOrCreateProjectForIdentity,
  getProject,
  getProjectById,
  listProjects,
  reserveNextPlanId,
  reserveNextPlanIdForProject,
  updateProject,
} from './project.js';
import { getPrimaryWorkspacePath, getWorkspaceByPath, recordWorkspace } from './workspace.js';

function remoteIdentity(repositoryId: string, remoteUrl: string | null = null): RepositoryIdentity {
  return {
    source: 'remote',
    repositoryId,
    remoteUrl,
    gitRoot: `/repos/${repositoryId}`,
    isGitRepository: true,
  };
}

function unregisteredIdentity(location: string, isGitRepository: boolean): RepositoryIdentity {
  return {
    source: 'unregistered',
    repositoryId: `unregistered__${location}`,
    remoteUrl: null,
    gitRoot: location,
    isGitRepository,
  };
}

describe('tim db/project', () => {
  let tempDir: string;
  let db: Database;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-project-db-test-'));
    db = openDatabase(path.join(tempDir, DATABASE_FILENAME));
  });

  afterEach(async () => {
    db.close(false);
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('getOrCreateProject creates and returns project', () => {
    const project = getOrCreateProject(db, 'repo-1', {
      origin: 'created',
      remoteUrl: 'https://example.com/repo-1.git',
      lastGitRoot: '/tmp/repo-1',
      externalConfigPath: '/tmp/repo-1/.rmfilter/config/tim.yml',
      externalTasksDir: '/tmp/repo-1/tasks',
      remoteLabel: 'origin/main',
      highestPlanId: 8,
    });

    expect(project.repository_id).toBe('repo-1');
    expect(project.remote_url).toBe('https://example.com/repo-1.git');
    expect(project.highest_plan_id).toBe(8);

    const fetched = getProject(db, 'repo-1');
    expect(fetched?.id).toBe(project.id);
  });

  test('getOrCreateProject returns existing project when already present', () => {
    const first = getOrCreateProject(db, 'repo-1', { origin: 'created', highestPlanId: 4 });
    const second = getOrCreateProject(db, 'repo-1', { origin: 'created', highestPlanId: 999 });

    expect(second.id).toBe(first.id);
    expect(second.highest_plan_id).toBe(4);
  });

  test('getProject returns null for non-existent repository', () => {
    expect(getProject(db, 'missing-repository')).toBeNull();
  });

  test('getProject returns an existing project by repository id', () => {
    const created = getOrCreateProject(db, 'repo-lookup', { origin: 'created' });
    const fetched = getProject(db, 'repo-lookup');

    expect(fetched?.id).toBe(created.id);
    expect(fetched?.repository_id).toBe('repo-lookup');
  });

  test('updateProject updates only provided fields and refreshes timestamp', () => {
    const created = getOrCreateProject(db, 'repo-1', {
      origin: 'created',
      remoteUrl: 'https://example.com/old.git',
      remoteLabel: 'old-label',
    });
    db.prepare("UPDATE project SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(
      created.id
    );

    const updated = updateProject(db, created.id, {
      remoteUrl: 'https://example.com/new.git',
      remoteLabel: null,
    });

    expect(updated).not.toBeNull();
    expect(updated?.remote_url).toBe('https://example.com/new.git');
    expect(updated?.remote_label).toBeNull();
    expect(updated?.updated_at).not.toBe('2000-01-01T00:00:00.000Z');
  });

  test('updateProject returns current row when no fields provided', () => {
    const created = getOrCreateProject(db, 'repo-1', { origin: 'created' });
    const updated = updateProject(db, created.id, {});

    expect(updated?.id).toBe(created.id);
    expect(updated?.repository_id).toBe('repo-1');
  });

  test('reserveNextPlanId uses current highest when local max is lower', () => {
    getOrCreateProject(db, 'repo-1', { origin: 'created', highestPlanId: 5 });

    const reserved = reserveNextPlanId(db, remoteIdentity('repo-1'), 3, 2);
    expect(reserved).toEqual({ startId: 6, endId: 7 });

    const project = getProject(db, 'repo-1');
    expect(project?.highest_plan_id).toBe(7);
  });

  test('reserveNextPlanId uses local max when it is higher than current', () => {
    getOrCreateProject(db, 'repo-1', { origin: 'created', highestPlanId: 5 });

    const reserved = reserveNextPlanId(db, remoteIdentity('repo-1'), 10, 3);
    expect(reserved).toEqual({ startId: 11, endId: 13 });

    const project = getProject(db, 'repo-1');
    expect(project?.highest_plan_id).toBe(13);
  });

  test('reserveNextPlanId returns contiguous ranges across repeated reservations', () => {
    getOrCreateProject(db, 'repo-1', { origin: 'created', highestPlanId: 1 });

    const first = reserveNextPlanId(db, remoteIdentity('repo-1'), 1, 2);
    const second = reserveNextPlanId(db, remoteIdentity('repo-1'), 1, 2);

    expect(first).toEqual({ startId: 2, endId: 3 });
    expect(second).toEqual({ startId: 4, endId: 5 });
  });

  test('reserveNextPlanId handles concurrent access from multiple connections', () => {
    const dbPath = path.join(tempDir, DATABASE_FILENAME);
    const db2 = openDatabase(dbPath);

    try {
      getOrCreateProject(db, 'concurrent-test', { origin: 'created' });

      const result1 = reserveNextPlanId(db, remoteIdentity('concurrent-test'), 0, 5);
      const result2 = reserveNextPlanId(db2, remoteIdentity('concurrent-test'), 0, 3);

      expect(result1).toEqual({ startId: 1, endId: 5 });
      expect(result2).toEqual({ startId: 6, endId: 8 });

      const project = getProject(db, 'concurrent-test');
      expect(project?.highest_plan_id).toBe(8);
    } finally {
      db2.close(false);
    }
  });

  test('reserveNextPlanId creates project when missing', () => {
    const reserved = reserveNextPlanId(db, remoteIdentity('repo-new'), 4, 1);
    expect(reserved).toEqual({ startId: 5, endId: 5 });

    const project = getProject(db, 'repo-new');
    expect(project).not.toBeNull();
    expect(project?.highest_plan_id).toBe(5);
  });

  test('reserveNextPlanId propagates remote URL when creating project', () => {
    reserveNextPlanId(db, remoteIdentity('repo-with-remote', 'https://example.com/repo.git'), 0, 1);
    const project = getProject(db, 'repo-with-remote');
    expect(project?.remote_url).toBe('https://example.com/repo.git');
  });

  test('reserveNextPlanId validates count', () => {
    expect(() => reserveNextPlanId(db, remoteIdentity('repo-1'), 0, 0)).toThrow(/positive integer/);
  });

  test('reserveNextPlanIdForProject reserves IDs for an existing project', () => {
    const project = getOrCreateProject(db, 'repo-1', { origin: 'created', highestPlanId: 2 });
    expect(reserveNextPlanIdForProject(db, project.id, 5)).toEqual({ startId: 6, endId: 6 });
    expect(getProjectById(db, project.id)?.highest_plan_id).toBe(6);
  });

  describe('getOrCreateProjectForIdentity', () => {
    test('creates a remote project as before', () => {
      const project = getOrCreateProjectForIdentity(
        db,
        remoteIdentity('github.com__acme__one', 'https://github.com/acme/one.git'),
        { origin: 'discovered' }
      );
      expect(project.repository_id).toBe('github.com__acme__one');
      expect(project.remote_url).toBe('https://github.com/acme/one.git');
      expect(project.last_git_root).toBe('/repos/github.com__acme__one');
      expect(getPrimaryWorkspacePath(db, project.id)).toBeNull();
    });

    test('creates a local__ repository project with a primary workspace for an unregistered Git root', () => {
      const identity = unregisteredIdentity('/repos/no-remote', true);
      const project = getOrCreateProjectForIdentity(db, identity, { origin: 'created' });

      expect(project.repository_id).toBe(`local__${project.uuid}`);
      expect(project.kind).toBe('repository');
      expect(project.origin).toBe('created');
      expect(project.remote_url).toBeNull();
      expect(project.last_git_root).toBe('/repos/no-remote');
      expect(getPrimaryWorkspacePath(db, project.id)).toBe('/repos/no-remote');

      // A stale unregistered identity finds the project that now exists.
      const again = getOrCreateProjectForIdentity(db, identity, { origin: 'created' });
      expect(again.id).toBe(project.id);
      expect(listProjects(db)).toHaveLength(1);
    });

    test('creates a directory project for an unregistered plain directory', () => {
      const project = getOrCreateProjectForIdentity(
        db,
        unregisteredIdentity('/home/user/notes', false),
        { origin: 'discovered' }
      );
      expect(project.kind).toBe('directory');
      expect(project.origin).toBe('discovered');
      expect(getPrimaryWorkspacePath(db, project.id)).toBe('/home/user/notes');

      // A later created origin promotes the project.
      const promoted = getOrCreateProjectForIdentity(
        db,
        unregisteredIdentity('/home/user/notes', false),
        { origin: 'created' }
      );
      expect(promoted.id).toBe(project.id);
      expect(promoted.origin).toBe('created');
    });

    test('refuses a path that is a workspace of another project', () => {
      const other = getOrCreateProject(db, 'github.com__acme__one', { origin: 'created' });
      recordWorkspace(db, { projectId: other.id, workspacePath: '/repos/taken' });

      expect(() =>
        getOrCreateProjectForIdentity(db, unregisteredIdentity('/repos/taken', true), {
          origin: 'created',
        })
      ).toThrow(/already a workspace of project github.com__acme__one/);
      expect(listProjects(db)).toHaveLength(1);
      expect(getWorkspaceByPath(db, '/repos/taken')?.project_id).toBe(other.id);
    });

    test('reserveNextPlanId creates a local__ project for an unregistered identity', () => {
      const reserved = reserveNextPlanId(db, unregisteredIdentity('/repos/fresh', true), 0);
      expect(reserved).toEqual({ startId: 1, endId: 1 });
      const [project] = listProjects(db);
      expect(project.repository_id).toBe(`local__${project.uuid}`);
      expect(project.highest_plan_id).toBe(1);
    });
  });

  test('listProjects returns projects ordered by repository_id', () => {
    getOrCreateProject(db, 'repo-c', { origin: 'created' });
    getOrCreateProject(db, 'repo-a', { origin: 'created' });
    getOrCreateProject(db, 'repo-b', { origin: 'created' });

    const projects = listProjects(db);
    expect(projects.map((project) => project.repository_id)).toEqual([
      'repo-a',
      'repo-b',
      'repo-c',
    ]);
  });

  describe('origin', () => {
    let previousUser: string | undefined;
    beforeEach(() => {
      previousUser = process.env.USER;
      process.env.USER = 'alice';
    });
    afterEach(() => {
      if (previousUser === undefined) {
        delete process.env.USER;
      } else {
        process.env.USER = previousUser;
      }
    });

    test('a new row gets the given origin and kind', () => {
      const discovered = getOrCreateProject(db, 'github.com__acme__one', { origin: 'discovered' });
      expect(discovered.origin).toBe('discovered');
      expect(discovered.kind).toBe('repository');
      expect(discovered.name).toBeNull();

      const created = getOrCreateProject(db, 'github.com__alice__two', {
        origin: 'created',
        kind: 'directory',
      });
      expect(created.origin).toBe('created');
      expect(created.kind).toBe('directory');
      expect(created.name).toBe('two');
    });

    test('created promotes a discovered row and names it', () => {
      const discovered = getOrCreateProject(db, 'github.com__acme__one', { origin: 'discovered' });
      db.prepare("UPDATE project SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(
        discovered.id
      );

      const promoted = getOrCreateProject(db, 'github.com__acme__one', { origin: 'created' });
      expect(promoted.id).toBe(discovered.id);
      expect(promoted.origin).toBe('created');
      expect(promoted.name).toBe('acme/one');
      expect(promoted.updated_at).not.toBe('2000-01-01T00:00:00.000Z');
    });

    test('discovered does not demote a created row', () => {
      getOrCreateProject(db, 'github.com__acme__one', { origin: 'created' });
      const again = getOrCreateProject(db, 'github.com__acme__one', { origin: 'discovered' });
      expect(again.origin).toBe('created');
      expect(again.name).toBe('acme/one');
    });

    test('promotion adds a suffix when the derived name is taken', () => {
      const first = getOrCreateProject(db, 'github.com__acme__one', { origin: 'created' });
      getOrCreateProject(db, 'gitlab.com__ACME__one', { origin: 'discovered' });
      getOrCreateProject(db, 'example.com__acme__one', { origin: 'created' });
      const promoted = getOrCreateProject(db, 'gitlab.com__ACME__one', { origin: 'created' });

      expect(getProjectById(db, first.id)?.name).toBe('acme/one');
      expect(getProject(db, 'example.com__acme__one')?.name).toBe('acme/one 2');
      expect(promoted.name).toBe('ACME/one 3');
    });

    test('reserveNextPlanId promotes a discovered project', () => {
      getOrCreateProject(db, 'github.com__acme__one', { origin: 'discovered' });
      reserveNextPlanId(db, remoteIdentity('github.com__acme__one'), 0);
      expect(getProject(db, 'github.com__acme__one')?.origin).toBe('created');
    });

    test('invalid origin or kind throws', () => {
      expect(() =>
        getOrCreateProject(db, 'repo-x', { origin: 'bogus' as unknown as 'created' })
      ).toThrow(/Invalid project origin/);
      expect(() =>
        getOrCreateProject(db, 'repo-x', {
          origin: 'created',
          kind: 'bogus' as unknown as 'directory',
        })
      ).toThrow(/Invalid project kind/);
      expect(getProject(db, 'repo-x')).toBeNull();
    });

    test('the unique index refuses a name that differs only in case', () => {
      getOrCreateProject(db, 'repo-a', { origin: 'created' });
      const other = getOrCreateProject(db, 'repo-b', { origin: 'created' });
      expect(() =>
        db.prepare('UPDATE project SET name = ? WHERE id = ?').run('REPO-A', other.id)
      ).toThrow(/UNIQUE/);
    });
  });
});
