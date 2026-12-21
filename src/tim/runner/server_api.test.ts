import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { RunnerTestServer } from '../../lib/test-utils/runner_connection.js';
import { openDatabase } from '../db/database.js';
import { revokeHost } from '../db/host.js';
import { getProjectHostLocation } from '../db/project_host_location.js';
import { getOrCreateProject, listProjects } from '../db/project.js';
import { createRunnerServerApi, runnerApiBaseUrl, type RunnerServerApi } from './server_api.js';

const APP_ID = 'github.com__acme__app';

test.each([
  ['ws://server:8123', 'http://server:8123/tim-runner/api/'],
  ['ws://server:8123/', 'http://server:8123/tim-runner/api/'],
  ['ws://server:8123/tim-runner', 'http://server:8123/tim-runner/api/'],
  ['wss://server.example.com/tim-runner/', 'https://server.example.com/tim-runner/api/'],
  ['wss://example.com/tim', 'https://example.com/tim/tim-runner/api/'],
])('runnerApiBaseUrl converts %s', (serverUrl, expected) => {
  expect(runnerApiBaseUrl(serverUrl)).toBe(expected);
});

test('runnerApiBaseUrl refuses other schemes', () => {
  expect(() => runnerApiBaseUrl('http://server:8123')).toThrow('must start with ws:// or wss://');
});

describe('createRunnerServerApi', () => {
  let db: Database;
  let server: RunnerTestServer;
  let api: RunnerServerApi;

  beforeEach(() => {
    db = openDatabase(':memory:');
    server = new RunnerTestServer(db);
    api = apiWithToken(server.addHost('laptop', 'Laptop'));
  });

  afterEach(() => {
    server.stop();
    db.close(false);
  });

  function apiWithToken(token: string): RunnerServerApi {
    return createRunnerServerApi({ serverUrl: server.url, hostId: 'laptop', token });
  }

  const notes = { source: 'directory', kind: 'directory', path: '/home/me/notes' } as const;

  test('lists projects, adds a location, and creates a project', async () => {
    const app = getOrCreateProject(db, APP_ID, { origin: 'created', name: 'App' });
    expect(await api.listProjects()).toMatchObject([{ uuid: app.uuid, name: 'App' }]);

    const location = await api.addProjectLocation({
      project: app.uuid,
      path: '/home/me/app',
      repositoryId: APP_ID,
    });
    expect(location).toMatchObject({ path: '/home/me/app', previousPath: null });
    expect(getProjectHostLocation(db, app.id, 'laptop')?.path).toBe('/home/me/app');

    expect(await api.checkProjectCreate(notes)).toMatchObject({ action: 'create', name: 'notes' });
    expect(listProjects(db)).toHaveLength(1);
    const created = await api.createProject(notes);
    expect(created).toMatchObject({ action: 'create', project: { name: 'notes' } });
    expect(getProjectHostLocation(db, created.project.id, 'laptop')?.path).toBe('/home/me/notes');
    expect(server.apiHostUpdates).toEqual(['laptop', 'laptop']);
  });

  test('throws the message of the server for 401, 403, and 409', async () => {
    getOrCreateProject(db, APP_ID, { origin: 'created', name: 'App' });
    await expect(apiWithToken('timh_wrong').listProjects()).rejects.toThrow(
      /^The host token is not valid\. Register this host again\.$/
    );
    await expect(api.createProject({ ...notes, name: 'App' })).rejects.toThrow(
      /^The project name "App" is in use by project/
    );
    revokeHost(db, 'laptop');
    await expect(api.listProjects()).rejects.toThrow(/^The token of host Laptop was revoked\./);
  });

  test('names the server URL for a closed port and for an answer that is not from the API', async () => {
    const httpUrl = server.url.replace('ws:', 'http:');
    const runner = { serverUrl: server.url, hostId: 'laptop', token: 'timh_x' };
    const textServer = createRunnerServerApi(
      runner,
      async () => new Response('Not Found\n', { status: 404 })
    );
    await expect(textServer.listProjects()).rejects.toThrow(
      `The server at ${httpUrl} gave an unexpected answer (HTTP 404).`
    );

    server.stop();
    await expect(api.listProjects()).rejects.toThrow(`Cannot reach the tim server at ${httpUrl}: `);
  });
});
