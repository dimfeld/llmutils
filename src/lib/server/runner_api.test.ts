import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { TimConfig } from '$tim/configSchema.js';
import { openDatabase } from '$tim/db/database.js';
import { createRunnerHost, getHost, revokeHost } from '$tim/db/host.js';
import { getProjectHostLocation, setProjectHostLocation } from '$tim/db/project_host_location.js';
import { getOrCreateProject, getProjectById } from '$tim/db/project.js';
import { getProjectSetting, setProjectSetting } from '$tim/db/project_settings.js';
import { findWorkspacesByProjectId } from '$tim/db/workspace.js';
import type { ProjectCreateResponse } from '$tim/runner/server_api_schema.js';
import { handleRunnerApiRequest } from './runner_api.js';
import { RunnerHub } from './runner_hub.js';

const APP_ID = 'github.com__acme__app';
const APP_URL = 'https://github.com/acme/app.git';
const LAPTOP_REQUIRED = { mode: 'required', hostId: 'laptop' };

describe('runner HTTP API', () => {
  let db: Database;
  let hub: RunnerHub;
  let token: string;
  let updatedHosts: string[];

  beforeEach(() => {
    db = openDatabase(':memory:');
    hub = new RunnerHub(db, {
      serverHost: { hostId: 'server-node', name: 'server', platform: 'linux', version: 'v1' },
    });
    token = createRunnerHost(db, { name: 'Laptop', hostId: 'laptop' }).token;
    createRunnerHost(db, { name: 'Desktop', hostId: 'desktop' });
    updatedHosts = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close(false);
  });

  async function send(
    action: string,
    init: RequestInit
  ): Promise<{ status: number; body: unknown }> {
    const response = await handleRunnerApiRequest(
      new Request(`http://server:8123/tim-runner/api/${action}`, init),
      {
        db,
        config: { nodeId: 'server-node' } as TimConfig,
        hub,
        onHostUpdated: (hostId) => updatedHosts.push(hostId),
      }
    );
    return { status: response.status, body: await response.json() };
  }

  function post(
    action: string,
    body: unknown,
    bearer: string | null = token
  ): Promise<{ status: number; body: unknown }> {
    return send(action, {
      method: 'POST',
      headers: bearer ? { Authorization: `Bearer ${bearer}` } : {},
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  }

  function snapshot(): unknown[] {
    return ['project', 'workspace', 'project_host_location', 'project_setting'].map((table) =>
      db.prepare(`SELECT * FROM ${table}`).all()
    );
  }

  /** Sends a request that the server must refuse without a write. */
  async function expectRefused(
    request: () => Promise<{ status: number; body: unknown }>,
    status: number,
    message: string
  ): Promise<void> {
    const before = snapshot();
    expect(await request()).toEqual({
      status,
      body: { ok: false, error: expect.stringContaining(message) },
    });
    expect(snapshot()).toEqual(before);
  }

  describe('request checks', () => {
    const create = { source: 'directory', kind: 'directory', path: '/home/me/notes' };

    test('refuses a missing and an unknown token', async () => {
      for (const bearer of [null, 'timh_wrong']) {
        await expectRefused(
          () => post('project-create', create, bearer),
          401,
          'The host token is not valid. Register this host again.'
        );
      }
      expect(updatedHosts).toEqual([]);
    });

    test('refuses a revoked token and records the attempt', async () => {
      revokeHost(db, 'laptop');
      await expectRefused(
        () => post('project-create', create),
        403,
        'The token of host Laptop was revoked.'
      );
      expect(getHost(db, 'laptop')?.last_error).toBe('A revoked token was used');
      expect(updatedHosts).toEqual(['laptop']);
    });

    test('refuses other methods and unknown actions', async () => {
      await expectRefused(() => send('projects', { method: 'GET' }), 405, 'Use POST');
      await expectRefused(() => post('unknown', {}), 404, 'Unknown runner API action: unknown');
    });

    test.each([
      ['project-create', '{', 'not valid JSON'],
      ['project-create', { ...create, path: 'notes' }, 'path: must be an absolute path'],
      ['project-create', { ...create, repositoryId: 'local__x' }, 'must come from an origin'],
      [
        'project-create',
        { ...create, hostPolicy: { mode: 'required', hostId: 'desktop' } },
        'hostPolicy: Unrecognized key: "hostId"',
      ],
      ['project-location', { path: '/home/me/app' }, 'project: '],
    ])('refuses an invalid body for %s: %j', async (action, body, message) => {
      await expectRefused(() => post(action, body), 400, message);
    });

    test('an unexpected error gives a 500 without details', async () => {
      const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
      db.exec('DROP TABLE project_host_location');
      expect(await post('projects', {})).toEqual({
        status: 500,
        body: { ok: false, error: 'The server had an internal error. See the server log.' },
      });
      expect(errorLog).toHaveBeenCalledTimes(1);
    });
  });

  test('projects lists the normal projects with the location on the host of the token', async () => {
    const app = getOrCreateProject(db, APP_ID, {
      origin: 'created',
      kind: 'repository',
      name: 'App',
      remoteUrl: APP_URL,
    });
    const notes = getOrCreateProject(db, 'local__notes', {
      origin: 'created',
      kind: 'directory',
      name: 'Notes',
    });
    getOrCreateProject(db, 'github.com__acme__found', { origin: 'discovered' });
    const old = getOrCreateProject(db, 'github.com__acme__old', { origin: 'created' });
    db.prepare('UPDATE project SET archived_at = ? WHERE id = ?').run('2026-01-01', old.id);
    const location = { state: 'ready' as const, path: '/home/me/app' };
    setProjectHostLocation(db, { projectId: app.id, hostId: 'laptop', ...location });
    setProjectHostLocation(db, { projectId: notes.id, hostId: 'desktop', ...location });

    const { status, body } = await post('projects', {});
    expect(status).toBe(200);
    expect(body).toEqual({
      ok: true,
      projects: expect.arrayContaining([
        {
          id: app.id,
          uuid: app.uuid,
          name: 'App',
          repositoryId: APP_ID,
          kind: 'repository',
          remoteUrl: APP_URL,
          location,
        },
        expect.objectContaining({ id: notes.id, location: null }),
      ]),
    });
    expect((body as { projects: unknown[] }).projects).toHaveLength(2);
  });

  describe('project-location', () => {
    const checkout = { path: '/home/me/app/src', gitRoot: '/home/me/app', repositoryId: APP_ID };

    function createApp(): number {
      return getOrCreateProject(db, APP_ID, { origin: 'created', kind: 'repository', name: 'App' })
        .id;
    }

    test('writes the Git root for a repository project and returns the replaced path', async () => {
      const id = createApp();
      expect(await post('project-location', { project: 'app', ...checkout })).toMatchObject({
        status: 200,
        body: { ok: true, project: { id }, path: '/home/me/app', previousPath: null },
      });
      expect(getProjectHostLocation(db, id, 'laptop')).toMatchObject({
        path: '/home/me/app',
        state: 'ready',
      });
      expect(getProjectHostLocation(db, id, 'desktop')).toBeNull();

      // Without a Git root, the path is the Git root.
      const moved = { project: APP_ID, path: '/home/me/app2', repositoryId: APP_ID };
      expect(await post('project-location', moved)).toMatchObject({
        body: { path: '/home/me/app2', previousPath: '/home/me/app' },
      });
      expect(updatedHosts).toEqual(['laptop', 'laptop']);
    });

    test('replaces a failed location and refuses one that is being set up', async () => {
      const projectId = createApp();
      const target = { projectId, hostId: 'laptop', path: '' };
      setProjectHostLocation(db, { ...target, state: 'setting_up' });
      await expectRefused(
        () => post('project-location', { project: 'App', ...checkout }),
        409,
        'A setup of this project on host Laptop is in progress'
      );

      setProjectHostLocation(db, { ...target, state: 'failed', error: 'no network' });
      expect(await post('project-location', { project: 'App', ...checkout })).toMatchObject({
        status: 200,
        body: { previousPath: null },
      });
      expect(getProjectHostLocation(db, projectId, 'laptop')).toMatchObject({
        path: '/home/me/app',
        state: 'ready',
        error: null,
      });
    });

    test('refuses a different repository, a plain directory, and an unknown project', async () => {
      createApp();
      const other = { ...checkout, repositoryId: 'github.com__acme__other' };
      await expectRefused(
        () => post('project-location', { project: 'App', ...other }),
        400,
        `is a different repository: github.com__acme__other, not ${APP_ID}.`
      );
      await expectRefused(
        () => post('project-location', { project: 'App', path: '/home/me' }),
        400,
        'is not a Git repository'
      );
      await expectRefused(
        () => post('project-location', { project: 'nothing', ...checkout }),
        404,
        'Project not found: nothing'
      );
      expect(updatedHosts).toEqual([]);
    });

    test('a repository project without a remote needs a Git root and is not compared', async () => {
      const { id } = getOrCreateProject(db, 'local__scratch', {
        origin: 'created',
        kind: 'repository',
        name: 'Scratch',
      });
      await expectRefused(
        () => post('project-location', { project: 'Scratch', path: '/home/me/scratch' }),
        400,
        'is not a Git repository'
      );
      const body = { project: 'Scratch', path: '/home/me/scratch', gitRoot: '/home/me/scratch' };
      expect(await post('project-location', body)).toMatchObject({
        status: 200,
        body: { path: '/home/me/scratch', note: expect.stringContaining('could not be compared') },
      });
      expect(getProjectHostLocation(db, id, 'laptop')?.state).toBe('ready');
    });

    test('a directory project uses the directory, also in a repository', async () => {
      const { id } = getOrCreateProject(db, 'local__notes', {
        origin: 'created',
        kind: 'directory',
        name: 'Notes',
      });
      for (const body of [{ path: '/home/me/notes' }, checkout]) {
        expect((await post('project-location', { project: 'Notes', ...body })).status).toBe(200);
        expect(getProjectHostLocation(db, id, 'laptop')?.path).toBe(body.path);
      }
    });
  });

  describe('project-create', () => {
    const repository = {
      source: 'local',
      kind: 'repository',
      repositoryId: APP_ID,
      remoteUrl: APP_URL,
      gitRoot: '/home/me/app',
      path: '/home/me/app',
    };
    const directory = { source: 'directory', kind: 'directory', path: '/home/me/notes' };

    test('creates a directory project only on the host, which is the required host', async () => {
      const { status, body } = await post('project-create', {
        ...directory,
        description: 'Meeting notes',
      });
      expect(status).toBe(200);
      const { project, action, path } = body as ProjectCreateResponse;
      expect({ action, path }).toEqual({ action: 'create', path: '/home/me/notes' });
      expect(getProjectById(db, project.id)).toMatchObject({
        repository_id: `local__${project.uuid}`,
        kind: 'directory',
        origin: 'created',
        name: 'notes',
        description: 'Meeting notes',
        last_git_root: null,
      });
      expect(getProjectHostLocation(db, project.id, 'laptop')).toMatchObject({
        path: '/home/me/notes',
        state: 'ready',
      });
      expect(getProjectSetting(db, project.id, 'hostPolicy')).toEqual(LAPTOP_REQUIRED);
      expect(findWorkspacesByProjectId(db, project.id)).toEqual([]);
      expect(updatedHosts).toEqual(['laptop']);
    });

    test('creates a repository project with a remote and a default policy', async () => {
      const { body } = await post('project-create', {
        ...repository,
        name: 'My App',
        hostPolicy: { mode: 'default' },
      });
      const { project } = body as ProjectCreateResponse;
      expect(getProjectById(db, project.id)).toMatchObject({
        repository_id: APP_ID,
        remote_url: APP_URL,
        name: 'My App',
      });
      expect(getProjectSetting(db, project.id, 'hostPolicy')).toEqual({
        mode: 'default',
        hostId: 'laptop',
      });
    });

    test('adopts a discovered project, and the policy "any" removes an old policy', async () => {
      const found = getOrCreateProject(db, APP_ID, { origin: 'discovered' });
      setProjectSetting(db, found.id, 'hostPolicy', LAPTOP_REQUIRED);
      const { body } = await post('project-create', { ...repository, hostPolicy: { mode: 'any' } });
      expect(body).toMatchObject({ action: 'adopt', project: { id: found.id } });
      expect(getProjectById(db, found.id)?.origin).toBe('created');
      expect(getProjectSetting(db, found.id, 'hostPolicy')).toBeNull();
    });

    test('the check gives the result of a create and writes nothing', async () => {
      const existing = getOrCreateProject(db, APP_ID, { origin: 'created', name: 'App' });
      const before = snapshot();

      expect(await post('project-create', { ...directory, check: true })).toEqual({
        status: 200,
        body: { ok: true, action: 'create', name: 'notes', existingProject: null, problems: [] },
      });
      expect(await post('project-create', { ...repository, check: true })).toMatchObject({
        status: 200,
        body: {
          action: 'refuse',
          existingProject: { id: existing.id, name: 'App', origin: 'created' },
          problems: [expect.stringContaining('A project already exists')],
        },
      });
      for (const [name, problem] of [
        ['app', 'The project name "app" is in use'],
        [' ', 'must not be empty'],
      ]) {
        expect(await post('project-create', { ...directory, name, check: true })).toMatchObject({
          status: 200,
          body: { action: 'refuse', problems: [expect.stringContaining(problem)] },
        });
      }

      expect(snapshot()).toEqual(before);
      expect(updatedHosts).toEqual([]);
    });

    test('refuses an existing project, a name in use, an occupied path, and an empty name', async () => {
      const { id } = getOrCreateProject(db, APP_ID, { origin: 'created', name: 'App' });
      setProjectHostLocation(db, {
        projectId: id,
        hostId: 'laptop',
        path: '/home/me/used',
        state: 'ready',
      });
      await expectRefused(
        () => post('project-create', repository),
        409,
        'A project already exists for this location'
      );
      await expectRefused(
        () => post('project-create', { ...directory, name: 'app' }),
        409,
        'The project name "app" is in use'
      );
      await expectRefused(
        () => post('project-create', { ...directory, path: '/home/me/used' }),
        409,
        '/home/me/used is already the location of project'
      );
      await expectRefused(
        () => post('project-create', { ...directory, name: ' ' }),
        400,
        'The project name must not be empty.'
      );
      expect(updatedHosts).toEqual([]);
    });
  });
});
