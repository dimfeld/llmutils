import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { SessionManager } from '#lib/server/session_manager.js';
import {
  setRemoteLaunchClient,
  setRunnerHub,
  setSessionManager,
} from '#lib/server/session_context.js';
import { invokeCommand, invokeQuery } from '#lib/test-utils/invoke_command.js';
import { RunnerTestServer } from '#lib/test-utils/runner_connection.js';
import type { TimConfig } from '$tim/configSchema.js';
import { openDatabase } from '$tim/db/database.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { getProjectHostLocation, setProjectHostLocation } from '$tim/db/project_host_location.js';
import { recordWorkspace } from '$tim/db/workspace.js';

let currentDb: Database;

vi.mock('#lib/server/init.js', () => ({
  getServerContext: async () => ({ config: {} as TimConfig, db: currentDb }),
}));

import {
  getProjectHosts,
  removeProjectHostLocation,
  setUpProjectOnHost,
} from './project_hosts.remote.js';

describe('project hosts remote functions', () => {
  let server: RunnerTestServer;
  let manager: SessionManager;
  let projectId: number;

  beforeEach(() => {
    currentDb = openDatabase(':memory:');
    server = new RunnerTestServer(currentDb);
    server.addHost('laptop', 'Laptop');
    manager = new SessionManager(currentDb, { autoPruneIntervalMs: 0 });
    setRunnerHub(server.hub);
    setRemoteLaunchClient(server.client);
    setSessionManager(manager);
    projectId = getOrCreateProject(currentDb, 'github.com__acme__app', {
      origin: 'created',
      remoteUrl: 'https://github.com/acme/app.git',
    }).id;
  });

  afterEach(() => {
    setRunnerHub(null);
    setRemoteLaunchClient(null);
    setSessionManager(null);
    server.stop();
    manager.stop();
    currentDb.close(false);
  });

  test('lists the hosts with their state and location', async () => {
    recordWorkspace(currentDb, { projectId, workspacePath: '/srv/app', workspaceType: 'primary' });
    server.addHost('desk', 'Desk');
    await server.connect('desk');
    setProjectHostLocation(currentDb, {
      projectId,
      hostId: 'laptop',
      path: '',
      state: 'failed',
      error: 'Clone failed',
    });
    const result = await invokeQuery(getProjectHosts, { projectId });
    expect(result).toMatchObject({
      projectId,
      projectKind: 'repository',
      hasRemote: true,
      primaryWorkspacePath: '/srv/app',
    });
    expect(new Map(result.hosts.map((host) => [host.hostId, host]))).toEqual(
      new Map([
        [
          'server-node',
          {
            hostId: 'server-node',
            name: 'server',
            kind: 'server',
            state: 'online',
            location: null,
          },
        ],
        ['desk', expect.objectContaining({ kind: 'runner', state: 'online', location: null })],
        [
          'laptop',
          {
            hostId: 'laptop',
            name: 'Laptop',
            kind: 'runner',
            state: 'never_connected',
            location: { hostId: 'laptop', path: '', state: 'failed', error: 'Clone failed' },
          },
        ],
      ])
    );
    await expect(invokeQuery(getProjectHosts, { projectId: 999 })).rejects.toMatchObject({
      status: 404,
    });
  });

  test('sets up a directory, tells the clients, and gives a failed clone as a result', async () => {
    const updated: string[] = [];
    manager.subscribe('host:updated', ({ hostId }) => updated.push(hostId));
    await server.connect('laptop', (message, runner) => {
      if (message.type === 'inspect_directory') {
        runner.send({
          type: 'directory_info',
          requestId: message.requestId,
          ok: true,
          path: message.path,
          exists: true,
          isGitRepository: true,
          gitRoot: message.path,
          repositoryId: 'github.com__acme__app',
        });
      } else if (message.type === 'clone_repository') {
        runner.send({
          type: 'clone_result',
          requestId: message.requestId,
          ok: false,
          error: 'No access',
        });
      }
    });

    const target = { projectId, hostId: 'laptop' };
    await expect(
      invokeCommand(setUpProjectOnHost, { ...target, method: 'existing', path: ' /work/app ' })
    ).resolves.toEqual({
      location: { hostId: 'laptop', path: '/work/app', state: 'ready', error: null },
    });
    expect(updated).toEqual(['laptop']);
    await expect(
      invokeCommand(setUpProjectOnHost, { ...target, method: 'clone' })
    ).resolves.toEqual({
      location: { hostId: 'laptop', path: '', state: 'failed', error: 'No access' },
    });

    await invokeCommand(removeProjectHostLocation, target);
    expect(getProjectHostLocation(currentDb, projectId, 'laptop')).toBeNull();
    expect(updated).toEqual(['laptop', 'laptop', 'laptop', 'laptop']);
  });

  test('maps refusals to 400 errors and validates the input', async () => {
    const target = { projectId, hostId: 'laptop' };
    await expect(
      invokeCommand(setUpProjectOnHost, { ...target, method: 'clone' })
    ).rejects.toMatchObject({ status: 400, body: { message: 'Host Laptop is offline.' } });
    await expect(
      invokeCommand(removeProjectHostLocation, { projectId, hostId: 'server-node' })
    ).rejects.toMatchObject({ status: 400 });

    for (const input of [
      { ...target, method: 'existing' },
      { ...target, method: 'existing', path: '  ' },
      { ...target, method: 'copy', path: '/a' },
      { ...target, hostId: '', method: 'clone' },
    ]) {
      await expect(invokeCommand(setUpProjectOnHost, input as never)).rejects.toMatchObject({
        name: 'ValidationError',
      });
    }
  });
});
