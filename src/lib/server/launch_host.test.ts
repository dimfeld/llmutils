import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { openDatabase } from '$tim/db/database.js';
import { createRunnerHost, deleteHost, ensureServerHost, revokeHost } from '$tim/db/host.js';
import { setProjectHostLocation } from '$tim/db/project_host_location.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import {
  RUNNER_PATH,
  RUNNER_PROTOCOL_VERSION,
  type ServerToRunnerMessage,
} from '$tim/runner/protocol.js';

import {
  createServerLaunchSkipLogger,
  LaunchHostError,
  requireServerLaunchCwd,
  resolveLaunchHostRow,
  resolveServerLaunchCwd,
  selectLaunchHost,
  serverLaunchCwdOrThrow,
} from './launch_host.js';
import {
  clearHostPolicy,
  getSkipMessages,
  SERVER_ONLY_MESSAGE,
  setRunnerHostPolicy,
} from './host_policy.test-helpers.js';
import { RunnerHub } from './runner_hub.js';
import { SessionManager } from './session_manager.js';
import { startWebSocketServer, type WebSocketServerHandle } from './ws_server.js';

const WebSocketWithHeaders = WebSocket as unknown as new (
  url: string,
  init: { headers: Record<string, string> }
) => WebSocket;

async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('selectLaunchHost', () => {
  let db: Database;
  let hub: RunnerHub;
  let manager: SessionManager | undefined;
  let server: WebSocketServerHandle | undefined;
  const sockets: WebSocket[] = [];

  beforeEach(() => {
    db = openDatabase(':memory:');
    hub = new RunnerHub(db, {
      serverHost: { hostId: 'server-node', name: 'Server', platform: 'linux', version: 'test' },
    });
    hub.start();
  });

  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.close();
    server?.stop();
    manager?.stop();
    hub.stop();
    db.close(false);
    delete process.env.TIM_WS_PORT;
  });

  function addProject(
    repositoryId = 'github.com__owner__repo',
    workspacePath = '/srv/repo'
  ): number {
    const project = getOrCreateProject(db, repositoryId, { origin: 'created' });
    recordWorkspace(db, {
      projectId: project.id,
      workspacePath,
      workspaceType: 'primary',
    });
    return project.id;
  }

  function addRunner(hostId = 'laptop'): string {
    return createRunnerHost(db, { hostId, name: 'Laptop' }).token;
  }

  async function connectRunner(token: string): Promise<ServerToRunnerMessage[]> {
    process.env.TIM_WS_PORT = '0';
    manager = new SessionManager(db, { autoPruneIntervalMs: 0 });
    server = startWebSocketServer(manager, { headless: {} }, { getRunnerHub: () => hub });
    const ws = new WebSocketWithHeaders(`ws://127.0.0.1:${server.port}${RUNNER_PATH}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    sockets.push(ws);
    const messages: ServerToRunnerMessage[] = [];
    ws.addEventListener('message', (event: MessageEvent) => {
      messages.push(JSON.parse(String(event.data)) as ServerToRunnerMessage);
    });
    await new Promise<void>((resolve) => ws.addEventListener('open', () => resolve()));
    ws.send(
      JSON.stringify({
        type: 'hello',
        protocolVersion: RUNNER_PROTOCOL_VERSION,
        hostId: 'laptop',
        name: 'Laptop',
        platform: 'darwin',
        version: 'test',
      })
    );
    await waitUntil(() => messages.some((message) => message.type === 'welcome'));
    return messages;
  }

  test('uses the server for any or absent policy and allows a default policy override', () => {
    const projectId = addProject();
    expect(selectLaunchHost(db, hub, { projectId })).toMatchObject({
      kind: 'server',
      host: { host_id: 'server-node' },
      path: '/srv/repo',
      projectKind: 'repository',
    });

    addRunner();
    setProjectSetting(db, projectId, 'hostPolicy', { mode: 'default', hostId: 'laptop' });
    expect(() => selectLaunchHost(db, hub, { projectId })).toThrow(
      expect.objectContaining({ code: 'host_offline' })
    );
    expect(selectLaunchHost(db, hub, { projectId, requestedHostId: 'server-node' })).toMatchObject({
      kind: 'server',
      path: '/srv/repo',
    });
  });

  test('a required policy rejects another host and names the required host', () => {
    const projectId = addProject();
    addRunner();
    setProjectSetting(db, projectId, 'hostPolicy', { mode: 'required', hostId: 'laptop' });
    expect(() => selectLaunchHost(db, hub, { projectId, requestedHostId: 'server-node' })).toThrow(
      'must run on host Laptop'
    );
    expect(() => selectLaunchHost(db, hub, { projectId, requestedHostId: 'server-node' })).toThrow(
      expect.objectContaining({ code: 'required_host_mismatch' })
    );
  });

  test('removed, revoked, and offline policy hosts fail without a fallback', () => {
    const projectId = addProject();
    addRunner();
    setProjectSetting(db, projectId, 'hostPolicy', { mode: 'default', hostId: 'laptop' });
    expect(() => selectLaunchHost(db, hub, { projectId })).toThrow(
      expect.objectContaining({ code: 'host_offline' })
    );

    revokeHost(db, 'laptop');
    expect(() => selectLaunchHost(db, hub, { projectId })).toThrow(
      expect.objectContaining({ code: 'host_revoked' })
    );
    deleteHost(db, 'laptop');
    setProjectSetting(db, projectId, 'hostPolicy', { mode: 'required', hostId: 'laptop' });
    for (const requestedHostId of [undefined, 'laptop']) {
      try {
        selectLaunchHost(db, hub, { projectId, requestedHostId });
        throw new Error('expected missing required host to fail');
      } catch (err) {
        expect(err).toMatchObject({ code: 'host_not_found' });
        expect((err as Error).message).toContain('Required host laptop does not exist');
      }
    }
    expect(() => selectLaunchHost(db, hub, { projectId, requestedHostId: 'server-node' })).toThrow(
      expect.objectContaining({ code: 'required_host_mismatch' })
    );
    expect(() => selectLaunchHost(db, hub, { projectId, requestedHostId: 'server-node' })).toThrow(
      'must run on host laptop'
    );
  });

  test('server-only rejects a runner policy before offline and revoke checks', () => {
    const projectId = addProject();
    addRunner();
    setProjectSetting(db, projectId, 'hostPolicy', { mode: 'default', hostId: 'laptop' });
    expect(() => selectLaunchHost(db, hub, { projectId, serverOnly: true })).toThrow(
      expect.objectContaining({ code: 'server_only' })
    );
    expect(resolveServerLaunchCwd(db, projectId)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('can only run on the server'),
    });

    setProjectSetting(db, projectId, 'hostPolicy', { mode: 'required', hostId: 'laptop' });
    expect(() => selectLaunchHost(db, hub, { projectId, serverOnly: true })).toThrow(
      expect.objectContaining({ code: 'server_only' })
    );
  });

  test('an online runner returns ready repository and directory paths and rejects setup states', async () => {
    const token = addRunner();
    await connectRunner(token);

    const repositoryProject = getOrCreateProject(db, 'github.com__owner__runner-repo', {
      origin: 'created',
    });
    setProjectSetting(db, repositoryProject.id, 'hostPolicy', {
      mode: 'default',
      hostId: 'laptop',
    });
    setProjectHostLocation(db, {
      projectId: repositoryProject.id,
      hostId: 'laptop',
      path: '/Users/me/repo',
      state: 'ready',
    });
    expect(selectLaunchHost(db, hub, { projectId: repositoryProject.id })).toMatchObject({
      host: { host_id: 'laptop' },
      kind: 'runner',
      path: '/Users/me/repo',
      projectKind: 'repository',
    });

    const directoryProject = getOrCreateProject(db, 'local__runner-directory', {
      origin: 'created',
      kind: 'directory',
    });
    setProjectSetting(db, directoryProject.id, 'hostPolicy', {
      mode: 'default',
      hostId: 'laptop',
    });
    setProjectHostLocation(db, {
      projectId: directoryProject.id,
      hostId: 'laptop',
      path: '/Users/me/notes',
      state: 'ready',
    });
    expect(selectLaunchHost(db, hub, { projectId: directoryProject.id })).toMatchObject({
      kind: 'runner',
      path: '/Users/me/notes',
      projectKind: 'directory',
    });

    for (const state of ['setting_up', 'failed'] as const) {
      setProjectHostLocation(db, {
        projectId: repositoryProject.id,
        hostId: 'laptop',
        path: '/Users/me/repo',
        state,
      });
      try {
        selectLaunchHost(db, hub, { projectId: repositoryProject.id });
        throw new Error(`expected ${state} location to fail`);
      } catch (err) {
        expect(err).toMatchObject({ code: 'project_not_on_host', setupAvailable: true });
      }
    }
  });

  test('server-only detects a missing policy host before applying the server-only rule', () => {
    const projectId = addProject();
    setProjectSetting(db, projectId, 'hostPolicy', { mode: 'default', hostId: 'missing-host' });
    expect(() => selectLaunchHost(db, hub, { projectId, serverOnly: true })).toThrow(
      expect.objectContaining({ code: 'host_not_found' })
    );
  });

  test('a missing server workspace is project_not_on_host and the helper returns a value', () => {
    const projectId = getOrCreateProject(db, 'github.com__owner__empty', { origin: 'created' }).id;
    try {
      selectLaunchHost(db, hub, { projectId });
      throw new Error('expected host selection to fail');
    } catch (err) {
      expect(err).toBeInstanceOf(LaunchHostError);
      expect(err).toMatchObject({ code: 'project_not_on_host', setupAvailable: false });
      expect((err as Error).message).toContain('not on the server');
    }
    expect(resolveServerLaunchCwd(db, projectId)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('not on the server'),
    });
  });

  test('server-only says that a runner project without a server workspace is not on the server', () => {
    const projectId = getOrCreateProject(db, 'local__notes', {
      origin: 'created',
      kind: 'directory',
      name: 'Notes',
    }).id;
    for (const mode of ['default', 'required'] as const) {
      setRunnerHostPolicy(db, projectId, mode);
      expect(() => selectLaunchHost(db, hub, { projectId, serverOnly: true })).toThrow(
        expect.objectContaining({
          code: 'project_not_on_host',
          message: 'Project Notes is not on the server.',
          setupAvailable: false,
        })
      );
    }
  });

  describe('server-only wrappers', () => {
    function expectRefusal(projectId: number, message: string): void {
      expect(() => serverLaunchCwdOrThrow(db, projectId)).toThrow(message);
      expect(() => requireServerLaunchCwd(db, projectId)).toThrow(
        expect.objectContaining({
          status: 400,
          body: expect.objectContaining({ message: expect.stringContaining(message) }),
        })
      );
    }

    test('give the primary workspace without a policy and for a policy of the server host', () => {
      const projectId = addProject();
      const expectServer = (): void => {
        expect(serverLaunchCwdOrThrow(db, projectId)).toBe('/srv/repo');
        expect(requireServerLaunchCwd(db, projectId)).toBe('/srv/repo');
      };
      expectServer();
      for (const mode of ['default', 'required']) {
        setProjectSetting(db, projectId, 'hostPolicy', { mode, hostId: 'server-node' });
        expectServer();
      }
    });

    test('refuse runner hosts, removed hosts, and projects that are not on the server', () => {
      const projectId = addProject();
      for (const mode of ['default', 'required'] as const) {
        setRunnerHostPolicy(db, projectId, mode);
        expectRefusal(projectId, SERVER_ONLY_MESSAGE);
      }
      deleteHost(db, 'laptop');
      expectRefusal(projectId, 'Required host laptop does not exist.');
      setProjectSetting(db, projectId, 'hostPolicy', { mode: 'default', hostId: 'laptop' });
      expectRefusal(projectId, 'Host laptop does not exist.');

      const empty = getOrCreateProject(db, 'github.com__owner__empty', { origin: 'created' }).id;
      expectRefusal(empty, 'Project owner/empty is not on the server.');
    });

    test('the skip logger logs once for each project and reason', () => {
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      try {
        const projectId = addProject();
        const otherId = addProject('github.com__owner__other', '/srv/other');
        const logger = createServerLaunchSkipLogger(db, '[test]');
        expect(logger.check(projectId)).toBe('/srv/repo');
        expect(getSkipMessages(info)).toEqual([]);

        setRunnerHostPolicy(db, projectId);
        expect(logger.check(projectId)).toBeNull();
        expect(logger.check(projectId)).toBeNull();
        expect(getSkipMessages(info)).toEqual([
          `[test] Skipping project ${projectId}: Project owner/repo ${SERVER_ONLY_MESSAGE}`,
        ]);

        setRunnerHostPolicy(db, otherId);
        expect(logger.check(otherId)).toBeNull();
        expect(getSkipMessages(info)).toHaveLength(2);

        // A different reason is logged again.
        deleteHost(db, 'laptop');
        expect(logger.check(projectId)).toBeNull();
        expect(logger.check(projectId)).toBeNull();
        expect(getSkipMessages(info)).toHaveLength(3);

        // The same reason is logged again after the project was on the server.
        clearHostPolicy(db, projectId);
        expect(logger.check(projectId)).toBe('/srv/repo');
        setProjectSetting(db, projectId, 'hostPolicy', { mode: 'required', hostId: 'laptop' });
        expect(logger.check(projectId)).toBeNull();
        expect(getSkipMessages(info)).toHaveLength(4);
      } finally {
        info.mockRestore();
      }
    });
  });

  test('host row resolution checks registration and server identity', () => {
    ensureServerHost(db, {
      hostId: 'server-node',
      name: 'Server',
      platform: 'linux',
      version: 'test',
    });
    expect(resolveLaunchHostRow(db, hub, 'server-node').kind).toBe('server');
    expect(() => resolveLaunchHostRow(db, hub, 'missing')).toThrow(
      expect.objectContaining({ code: 'host_not_found' })
    );
  });
});
