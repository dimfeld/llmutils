import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { openDatabase } from './database.js';
import { createRunnerHost, deleteHost, ensureServerHost } from './host.js';
import {
  deleteProjectHostLocation,
  addLocationsFromReport,
  getProjectHostLocation,
  listLocationsForHost,
  listProjectHostLocations,
  setProjectHostLocation,
} from './project_host_location.js';
import { getOrCreateProject } from './project.js';

describe('project host locations', () => {
  let db: Database;

  beforeEach(() => {
    db = openDatabase(':memory:');
    ensureServerHost(db, {
      hostId: 'server-node',
      name: 'Server',
      platform: 'linux',
      version: 'test',
    });
  });

  afterEach(() => db.close(false));

  test('creates, lists, upserts, and deletes a location', () => {
    const project = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' });
    createRunnerHost(db, { hostId: 'laptop', name: 'Laptop' });

    expect(
      setProjectHostLocation(db, {
        projectId: project.id,
        hostId: 'laptop',
        path: '/work/repo',
        state: 'setting_up',
      })
    ).toMatchObject({ project_id: project.id, host_id: 'laptop', path: '/work/repo' });
    const ready = setProjectHostLocation(db, {
      projectId: project.id,
      hostId: 'laptop',
      path: '/work/repo-2',
      state: 'ready',
    });
    expect(ready).toMatchObject({ path: '/work/repo-2', state: 'ready', error: null });
    expect(getProjectHostLocation(db, project.id, 'laptop')).toEqual(ready);
    expect(listProjectHostLocations(db, project.id)).toEqual([ready]);
    expect(listLocationsForHost(db, 'laptop')).toEqual([ready]);
    expect(deleteProjectHostLocation(db, project.id, 'laptop')).toBe(true);
    expect(deleteProjectHostLocation(db, project.id, 'laptop')).toBe(false);
  });

  test('refuses invalid states, relative paths, unknown hosts, and the server host', () => {
    const project = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' });
    createRunnerHost(db, { hostId: 'laptop', name: 'Laptop' });
    const input = { projectId: project.id, hostId: 'laptop', path: '/work/repo' };

    expect(() => setProjectHostLocation(db, { ...input, state: 'unknown' as never })).toThrow(
      'Invalid project host location state'
    );
    expect(() =>
      setProjectHostLocation(db, { ...input, path: 'relative', state: 'ready' })
    ).toThrow('must be absolute');
    expect(() =>
      setProjectHostLocation(db, { ...input, hostId: 'missing', state: 'ready' })
    ).toThrow('does not exist');
    expect(() =>
      setProjectHostLocation(db, { ...input, hostId: 'server-node', state: 'ready' })
    ).toThrow('server location');
  });

  test('accepts an empty path only when the location is not ready', () => {
    const project = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' });
    createRunnerHost(db, { hostId: 'laptop', name: 'Laptop' });
    const input = { projectId: project.id, hostId: 'laptop', path: '' };

    expect(setProjectHostLocation(db, { ...input, state: 'setting_up' }).path).toBe('');
    expect(
      setProjectHostLocation(db, { ...input, state: 'failed', error: 'Clone failed' })
    ).toMatchObject({ path: '', state: 'failed', error: 'Clone failed' });
    expect(() => setProjectHostLocation(db, { ...input, state: 'ready' })).toThrow(
      'must be absolute'
    );
    expect(() =>
      setProjectHostLocation(db, { ...input, path: 'relative', state: 'setting_up' })
    ).toThrow('must be absolute');
  });

  test('project and host deletion remove their location rows', () => {
    const project = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' });
    const project2 = getOrCreateProject(db, 'github.com__owner__repo2', { origin: 'created' });
    createRunnerHost(db, { hostId: 'laptop', name: 'Laptop' });
    setProjectHostLocation(db, {
      projectId: project.id,
      hostId: 'laptop',
      path: '/work/repo',
      state: 'ready',
    });
    setProjectHostLocation(db, {
      projectId: project2.id,
      hostId: 'laptop',
      path: '/work/repo2',
      state: 'ready',
    });

    db.prepare('DELETE FROM project WHERE id = ?').run(project.id);
    expect(getProjectHostLocation(db, project.id, 'laptop')).toBeNull();

    db.exec('PRAGMA foreign_keys = OFF');
    expect(deleteHost(db, 'laptop')).toBe(true);
    expect(listProjectHostLocations(db, project2.id)).toEqual([]);
  });

  test('reports add only missing remote primary locations and do not replace existing rows', () => {
    const reported = getOrCreateProject(db, 'github.com__owner__reported', { origin: 'created' });
    const unchanged = getOrCreateProject(db, 'github.com__owner__unchanged', { origin: 'created' });
    getOrCreateProject(db, 'local__runner-only', { origin: 'created', kind: 'directory' });
    createRunnerHost(db, { hostId: 'laptop', name: 'Laptop' });
    setProjectHostLocation(db, {
      projectId: unchanged.id,
      hostId: 'laptop',
      path: '/existing/unchanged',
      state: 'failed',
      error: 'keep this row',
    });

    addLocationsFromReport(db, 'laptop', {
      projects: [],
      workspaces: [
        {
          repositoryId: 'github.com__owner__reported',
          path: '/laptop/reported',
          name: null,
          branch: 'main',
          workspaceType: 1,
          locked: false,
          disabled: false,
        },
        {
          repositoryId: 'github.com__owner__unchanged',
          path: '/reported/other-path',
          name: null,
          branch: 'main',
          workspaceType: 1,
          locked: false,
          disabled: false,
        },
        {
          repositoryId: 'local__runner-only',
          path: '/laptop/local',
          name: null,
          branch: null,
          workspaceType: 1,
          locked: false,
          disabled: false,
        },
        {
          repositoryId: 'github.com__owner__reported',
          path: '/laptop/secondary',
          name: null,
          branch: 'feature',
          workspaceType: 0,
          locked: true,
          disabled: false,
        },
        {
          repositoryId: 'github.com__owner__unknown',
          path: '/laptop/unknown',
          name: null,
          branch: 'main',
          workspaceType: 1,
          locked: false,
          disabled: false,
        },
      ],
    });

    expect(getProjectHostLocation(db, reported.id, 'laptop')).toMatchObject({
      path: '/laptop/reported',
      state: 'ready',
    });
    expect(getProjectHostLocation(db, unchanged.id, 'laptop')).toMatchObject({
      path: '/existing/unchanged',
      state: 'failed',
      error: 'keep this row',
    });
    expect(listLocationsForHost(db, 'laptop')).toHaveLength(2);
  });
});
