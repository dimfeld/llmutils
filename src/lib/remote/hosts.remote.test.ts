import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { invokeCommand, invokeQuery } from '#lib/test-utils/invoke_command.js';
import type { TimConfig } from '$tim/configSchema.js';
import { openDatabase } from '$tim/db/database.js';
import {
  createRunnerHost,
  ensureServerHost,
  getHost,
  recordHostConnected,
  recordHostReport,
  revokeHost as revokeHostInDb,
} from '$tim/db/host.js';
import {
  createManagedMachine,
  linkManagedMachineHost,
  setManagedMachinePhase,
} from '$tim/db/managed_machine.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { RUNNER_CLOSE_CODES, RUNNER_PROTOCOL_VERSION } from '$tim/runner/protocol.js';
import { hostState } from '#lib/server/hosts.js';
import { RunnerHub } from '#lib/server/runner_hub.js';
import { setRunnerHub } from '#lib/server/session_context.js';

let currentDb: Database;
let currentConfig: TimConfig;

vi.mock('#lib/server/init.js', () => ({
  getServerContext: async () => ({ config: currentConfig, db: currentDb }),
}));

import {
  addHost,
  createHostToken,
  listHostsWithStatus,
  removeHost,
  revokeHost,
} from './hosts.remote.js';

const SERVER_HOST = { hostId: 'server-node', name: 'server', platform: 'linux', version: 'v1' };

interface FakeSocket {
  sent: string[];
  closedWith: number | null;
}

/** Connects a host to the hub through its socket interface, as the WebSocket server does. */
function connectHost(hub: RunnerHub, hostId: string): FakeSocket {
  const socket: FakeSocket = { sent: [], closedWith: null };
  const connection = hub.handleOpen(
    {
      send: (data) => socket.sent.push(data),
      close: (code) => {
        socket.closedWith = code;
      },
    },
    { status: 'valid', hostId }
  )!;
  hub.handleMessage(
    connection,
    JSON.stringify({
      type: 'hello',
      protocolVersion: RUNNER_PROTOCOL_VERSION,
      hostId,
      name: 'Laptop',
      platform: 'darwin',
      version: 'v2',
    })
  );
  return socket;
}

describe('hosts remote functions', () => {
  let hub: RunnerHub;

  beforeEach(() => {
    currentDb = openDatabase(':memory:');
    currentConfig = { headless: { listenAddress: '100.64.0.1' } } as TimConfig;
    hub = new RunnerHub(currentDb, { serverHost: SERVER_HOST });
    hub.start();
    setRunnerHub(hub);
  });

  afterEach(() => {
    setRunnerHub(null);
    hub.stop();
    currentDb.close(false);
  });

  test('hostState maps the host rows', () => {
    const runner = { kind: 'runner' as const, revoked_at: null, last_connected_at: null };
    expect(hostState(runner, false)).toBe('never_connected');
    expect(hostState({ ...runner, last_connected_at: 'x' }, false)).toBe('offline');
    expect(hostState({ ...runner, last_connected_at: 'x' }, true)).toBe('online');
    expect(hostState({ ...runner, revoked_at: 'x' }, true)).toBe('revoked');
    expect(hostState({ ...runner, kind: 'server' }, false)).toBe('online');
  });

  test('lists hosts with state and matched projects, without token hashes', async () => {
    const serverProject = getOrCreateProject(currentDb, 'github.com__owner__shared', {
      origin: 'created',
    });
    const laptop = createRunnerHost(currentDb, { name: 'Laptop', hostId: 'laptop' });
    const old = createRunnerHost(currentDb, { name: 'Old', hostId: 'old', ephemeral: true });
    createRunnerHost(currentDb, { name: 'New', hostId: 'new' });
    const revoked = createRunnerHost(currentDb, { name: 'Gone', hostId: 'gone' });
    recordHostConnected(currentDb, 'old', {
      platform: 'linux',
      version: 'v1',
      protocolVersion: 1,
    });
    revokeHostInDb(currentDb, 'gone');
    connectHost(hub, 'laptop');
    recordHostReport(currentDb, 'laptop', {
      projects: [
        { repositoryId: 'github.com__owner__shared', remoteUrl: null, gitRoot: '/src/shared' },
        { repositoryId: 'local__other', remoteUrl: null, gitRoot: '/src/other' },
      ],
      workspaces: [
        {
          repositoryId: 'github.com__owner__shared',
          path: '/src/shared-1',
          name: null,
          branch: 'main',
          workspaceType: 0,
          locked: true,
          disabled: false,
        },
      ],
    });

    const hosts = await invokeQuery(listHostsWithStatus);
    const byId = new Map(hosts.map((host) => [host.hostId, host]));
    expect(hosts.map((host) => host.hostId)).toEqual([
      'server-node',
      'gone',
      'laptop',
      'new',
      'old',
    ]);
    expect(byId.get('server-node')?.state).toBe('online');
    expect(byId.get('laptop')).toMatchObject({ state: 'online', platform: 'darwin' });
    expect(byId.get('new')?.state).toBe('never_connected');
    expect(byId.get('old')).toMatchObject({ state: 'offline', ephemeral: true });
    expect(byId.get('gone')?.state).toBe('revoked');
    expect(byId.get('laptop')?.report?.projects).toEqual([
      {
        repositoryId: 'github.com__owner__shared',
        remoteUrl: null,
        gitRoot: '/src/shared',
        serverProject: { id: serverProject.id, repositoryId: 'github.com__owner__shared' },
      },
      {
        repositoryId: 'local__other',
        remoteUrl: null,
        gitRoot: '/src/other',
        serverProject: null,
      },
    ]);
    expect(byId.get('laptop')?.report?.workspaces[0]).toMatchObject({ locked: true });
    // The report of the server host comes from the server DB.
    expect(byId.get('server-node')?.report?.projects).toEqual([
      expect.objectContaining({
        repositoryId: 'github.com__owner__shared',
        serverProject: { id: serverProject.id, repositoryId: 'github.com__owner__shared' },
      }),
    ]);

    const json = JSON.stringify(hosts);
    for (const { host, token } of [laptop, old, revoked]) {
      expect(json).not.toContain(host.token_hash!);
      expect(json).not.toContain(token);
    }
    expect(json).not.toContain('token');
  });

  test('without a hub, runner hosts are offline and the server host is online', async () => {
    setRunnerHub(null);
    ensureServerHost(currentDb, SERVER_HOST);
    createRunnerHost(currentDb, { name: 'Laptop', hostId: 'laptop' });
    recordHostConnected(currentDb, 'laptop', {
      platform: 'linux',
      version: 'v1',
      protocolVersion: 1,
    });

    const hosts = await invokeQuery(listHostsWithStatus);
    expect(hosts.map((host) => [host.hostId, host.state])).toEqual([
      ['server-node', 'online'],
      ['laptop', 'offline'],
    ]);
  });

  test('addHost returns the token and configure command once', async () => {
    const result = await invokeCommand(addHost, {
      name: 'Laptop',
      hostId: 'laptop',
      ephemeral: true,
    });

    expect(result.hostId).toBe('laptop');
    expect(result.token).toMatch(/^timh_/);
    expect(result.serverUrl).toBe('ws://100.64.0.1:8123');
    expect(result.configureCommand).toBe(
      `tim runner configure --server ws://100.64.0.1:8123 --host-id laptop --token ${result.token} --name Laptop`
    );
    expect(getHost(currentDb, 'laptop')).toMatchObject({ ephemeral: true });
    expect(JSON.stringify(await invokeQuery(listHostsWithStatus))).not.toContain(result.token);

    const generated = await invokeCommand(addHost, { name: 'CI', hostId: '', ephemeral: false });
    expect(generated.hostId).not.toBe('');
    expect(getHost(currentDb, generated.hostId)?.ephemeral).toBe(false);
  });

  test('addHost gives a clear error for an invalid or used host ID', async () => {
    createRunnerHost(currentDb, { name: 'Laptop', hostId: 'laptop' });
    await expect(
      invokeCommand(addHost, { name: 'x', hostId: 'Bad ID', ephemeral: false })
    ).rejects.toMatchObject({
      status: 400,
      body: { message: expect.stringContaining('Invalid host ID') },
    });
    await expect(
      invokeCommand(addHost, { name: 'x', hostId: 'laptop', ephemeral: false })
    ).rejects.toMatchObject({
      status: 400,
      body: { message: expect.stringContaining('already in use') },
    });
    await expect(
      invokeCommand(addHost, { name: 'x', hostId: 'server-node', ephemeral: false })
    ).rejects.toMatchObject({ status: 400 });
  });

  test('revokeHost revokes the token and disconnects the runner at once', async () => {
    createRunnerHost(currentDb, { name: 'Laptop', hostId: 'laptop' });
    const socket = connectHost(hub, 'laptop');
    expect(hub.isOnline('laptop')).toBe(true);

    await invokeCommand(revokeHost, { hostId: 'laptop' });

    expect(getHost(currentDb, 'laptop')?.revoked_at).not.toBeNull();
    expect(hub.isOnline('laptop')).toBe(false);
    expect(socket.closedWith).toBe(RUNNER_CLOSE_CODES.unauthorized);
    expect(JSON.parse(socket.sent.at(-1)!)).toMatchObject({ type: 'error', code: 'revoked' });
    const hosts = await invokeQuery(listHostsWithStatus);
    expect(hosts.find((host) => host.hostId === 'laptop')?.state).toBe('revoked');
  });

  test('removeHost deletes the host and disconnects the runner', async () => {
    createRunnerHost(currentDb, { name: 'Laptop', hostId: 'laptop' });
    const socket = connectHost(hub, 'laptop');

    await invokeCommand(removeHost, { hostId: 'laptop' });

    expect(getHost(currentDb, 'laptop')).toBeNull();
    expect(socket.closedWith).toBe(RUNNER_CLOSE_CODES.unauthorized);
    expect(hub.isOnline('laptop')).toBe(false);
  });

  test('the server host and unknown hosts cannot be revoked or removed', async () => {
    await expect(invokeCommand(revokeHost, { hostId: 'server-node' })).rejects.toMatchObject({
      status: 400,
    });
    await expect(invokeCommand(removeHost, { hostId: 'server-node' })).rejects.toMatchObject({
      status: 400,
    });
    await expect(invokeCommand(revokeHost, { hostId: 'missing' })).rejects.toMatchObject({
      status: 404,
    });
    expect(getHost(currentDb, 'server-node')).not.toBeNull();
  });

  test('a managed host cannot be removed, but can be revoked', async () => {
    createRunnerHost(currentDb, { name: 'Machine', hostId: 'machine' });
    const machine = createManagedMachine(currentDb, {
      provider: 'sprites',
      resourceName: 'tim-1',
      ownerId: 'server-node',
      projectId: null,
    });
    linkManagedMachineHost(currentDb, machine.id, 'machine');
    const socket = connectHost(hub, 'machine');

    expect(await invokeQuery(listHostsWithStatus)).toContainEqual(
      expect.objectContaining({ hostId: 'machine', managed: true })
    );
    await expect(invokeCommand(removeHost, { hostId: 'machine' })).rejects.toMatchObject({
      status: 409,
      body: { message: expect.stringContaining('managed machine') },
    });
    expect(socket.closedWith).toBeNull();
    expect(hub.isOnline('machine')).toBe(true);

    await invokeCommand(revokeHost, { hostId: 'machine' });
    expect(getHost(currentDb, 'machine')?.revoked_at).not.toBeNull();
    expect(socket.closedWith).toBe(RUNNER_CLOSE_CODES.unauthorized);

    setManagedMachinePhase(currentDb, machine.id, 'destroyed');
    await invokeCommand(removeHost, { hostId: 'machine' });
    expect(getHost(currentDb, 'machine')).toBeNull();
  });

  test('gives a new token only to a host that never connected', async () => {
    const { token } = createRunnerHost(currentDb, { name: 'Laptop', hostId: 'laptop' });
    const tokenHash = () =>
      currentDb.prepare("SELECT token_hash FROM host WHERE host_id = 'laptop'").get();
    const before = tokenHash();

    const renewed = await invokeCommand(createHostToken, { hostId: 'laptop' });
    expect(renewed.token).not.toBe(token);
    expect(renewed.configureCommand).toContain(renewed.token);
    expect(tokenHash()).not.toEqual(before);

    recordHostConnected(currentDb, 'laptop', {
      platform: 'linux',
      version: 'v2',
      protocolVersion: RUNNER_PROTOCOL_VERSION,
    });
    await expect(invokeCommand(createHostToken, { hostId: 'laptop' })).rejects.toMatchObject({
      status: 409,
    });
  });
});
