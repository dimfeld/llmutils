import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { invokeCommand, invokeQuery } from '#lib/test-utils/invoke_command.js';
import { openDatabase } from '$tim/db/database.js';
import { createRunnerHost } from '$tim/db/host.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { setProjectHostLocation } from '$tim/db/project_host_location.js';
import { getProjectSetting } from '$tim/db/project_settings.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import type { SpawnDetachedTimProcess } from '$tim/launch/spawn_process.js';
import { RunnerLaunchHandler } from '$tim/runner/launch_handler.js';
import {
  RUNNER_PATH,
  RUNNER_PROTOCOL_VERSION,
  type ServerToRunnerMessage,
} from '$tim/runner/protocol.js';

import { RemoteLaunchClient } from '#lib/server/remote_launch.js';
import { RunnerHub } from '#lib/server/runner_hub.js';
import { SessionManager } from '#lib/server/session_manager.js';
import { startWebSocketServer, type WebSocketServerHandle } from '#lib/server/ws_server.js';
import { setRemoteLaunchClient, setRunnerHub } from '#lib/server/session_context.js';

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

const { spawnProjectChatProcessMock } = vi.hoisted(() => ({
  spawnProjectChatProcessMock: vi.fn(async () => ({ success: true as const })),
}));

let currentDb: Database;
let runnerDb: Database;
let manager: SessionManager | undefined;
let hub: RunnerHub | undefined;
let remoteLaunchClient: RemoteLaunchClient | undefined;
let server: WebSocketServerHandle | undefined;
const runnerSockets: WebSocket[] = [];

vi.mock('#lib/server/init.js', () => ({
  getServerContext: async () => ({ config: {}, db: currentDb }),
}));

vi.mock('#lib/server/plan_actions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/server/plan_actions.js')>();
  return { ...actual, spawnProjectChatProcess: spawnProjectChatProcessMock };
});

import { getTrunkChatOptions, startTrunkChat } from './trunk_chat_actions.remote.js';

describe('getTrunkChatOptions', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'trunk-chat-'));
    currentDb = openDatabase(':memory:');
    runnerDb = openDatabase(':memory:');
    spawnProjectChatProcessMock.mockClear();
    spawnProjectChatProcessMock.mockResolvedValue({ success: true });
  });

  afterEach(async () => {
    for (const socket of runnerSockets.splice(0)) socket.close();
    hub?.stop();
    server?.stop();
    manager?.stop();
    setRemoteLaunchClient(null);
    setRunnerHub(null);
    hub = undefined;
    remoteLaunchClient = undefined;
    server = undefined;
    manager = undefined;
    runnerDb.close(false);
    currentDb.close(false);
    delete process.env.TIM_WS_PORT;
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function connectRunnerWithHandler(
    token: string,
    spawn: SpawnDetachedTimProcess
  ): Promise<{ messages: ServerToRunnerMessage[] }> {
    process.env.TIM_WS_PORT = '0';
    manager = new SessionManager(currentDb, { autoPruneIntervalMs: 0 });
    hub = new RunnerHub(currentDb, {
      serverHost: { hostId: 'server-node', name: 'server', platform: 'linux', version: 'test' },
    });
    remoteLaunchClient = new RemoteLaunchClient(hub);
    hub.setLaunchHandler(remoteLaunchClient);
    hub.start();
    server = startWebSocketServer(manager, { headless: {} }, { getRunnerHub: () => hub ?? null });
    setRunnerHub(hub);
    setRemoteLaunchClient(remoteLaunchClient);

    const ws = new WebSocketWithHeaders(`ws://127.0.0.1:${server.port}${RUNNER_PATH}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    runnerSockets.push(ws);
    const messages: ServerToRunnerMessage[] = [];
    const runnerSocket = { ws: null as WebSocket | null };
    const handler = new RunnerLaunchHandler({
      db: runnerDb,
      spawn,
      send: (message) => {
        if (runnerSocket.ws?.readyState !== WebSocket.OPEN) return false;
        runnerSocket.ws.send(JSON.stringify(message));
        return true;
      },
    });
    ws.addEventListener('message', (event: MessageEvent) => {
      const message = JSON.parse(String(event.data)) as ServerToRunnerMessage;
      messages.push(message);
      if (message.type === 'launch_request') void handler.handleLaunchRequest(message);
    });
    await new Promise<void>((resolve) => ws.addEventListener('open', () => resolve()));
    runnerSocket.ws = ws;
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
    return { messages };
  }

  test('is available only with a primary workspace', async () => {
    const projectId = getOrCreateProject(currentDb, 'github.com__owner__repo', {
      origin: 'created',
    }).id;
    expect(await invokeQuery(getTrunkChatOptions, { projectId })).toEqual({
      available: false,
      chatExecutorOptions: [],
      chatPrompts: [],
    });

    recordWorkspace(currentDb, { projectId, workspacePath: dir, workspaceType: 'primary' });
    const options = await invokeQuery(getTrunkChatOptions, { projectId });
    expect(options.available).toBe(true);
    expect(options.chatExecutorOptions.length).toBeGreaterThan(0);
  });

  test('starts a project trunk chat through the server launch path with no policy', async () => {
    const projectId = getOrCreateProject(currentDb, 'github.com__owner__repo', {
      origin: 'created',
    }).id;
    recordWorkspace(currentDb, { projectId, workspacePath: dir, workspaceType: 'primary' });

    await expect(
      invokeCommand(startTrunkChat, { projectId, executor: 'claude', initialPrompt: 'Hello' })
    ).resolves.toMatchObject({ status: 'started', chatId: expect.any(String) });
    expect(spawnProjectChatProcessMock).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: dir, projectKind: 'repository' }),
      undefined
    );
  });

  test('a default runner policy that is offline gives an error and does not start on the server', async () => {
    const projectId = getOrCreateProject(currentDb, 'github.com__owner__repo', {
      origin: 'created',
    }).id;
    recordWorkspace(currentDb, { projectId, workspacePath: dir, workspaceType: 'primary' });
    createRunnerHost(currentDb, { hostId: 'laptop', name: 'Laptop' });
    setProjectSetting(currentDb, projectId, 'hostPolicy', { mode: 'default', hostId: 'laptop' });

    await expect(
      invokeCommand(startTrunkChat, { projectId, executor: 'claude' })
    ).rejects.toMatchObject({ status: 400 });
    expect(spawnProjectChatProcessMock).not.toHaveBeenCalled();
    await expect(invokeQuery(getTrunkChatOptions, { projectId })).resolves.toMatchObject({
      available: false,
    });
    expect(getProjectSetting(currentDb, projectId, 'hostPolicy')).toEqual({
      mode: 'default',
      hostId: 'laptop',
    });
  });

  test('a required connected runner runs the trunk chat with no server workspace', async () => {
    const projectId = getOrCreateProject(currentDb, 'github.com__owner__repo', {
      origin: 'created',
    }).id;
    const { token } = createRunnerHost(currentDb, { hostId: 'laptop', name: 'Laptop' });
    setProjectSetting(currentDb, projectId, 'hostPolicy', { mode: 'required', hostId: 'laptop' });
    setProjectHostLocation(currentDb, {
      projectId,
      hostId: 'laptop',
      path: dir,
      state: 'ready',
    });
    const runnerSpawn = vi.fn<SpawnDetachedTimProcess>(async () => ({ success: true }));
    const { messages } = await connectRunnerWithHandler(token, runnerSpawn);

    await expect(invokeQuery(getTrunkChatOptions, { projectId })).resolves.toMatchObject({
      available: true,
    });
    await expect(
      invokeCommand(startTrunkChat, { projectId, executor: 'claude', initialPrompt: 'Hello' })
    ).resolves.toMatchObject({ status: 'started', chatId: expect.any(String) });

    expect(spawnProjectChatProcessMock).not.toHaveBeenCalled();
    expect(runnerSpawn).toHaveBeenCalledTimes(1);
    expect(runnerSpawn.mock.calls[0][0]).toMatchObject({ cwd: dir });
    expect(runnerSpawn.mock.calls[0][0].args).toContain('--trunk');
    expect(messages.find((message) => message.type === 'launch_request')).toMatchObject({
      launch: {
        target: {
          type: 'project',
          repositoryId: 'github.com__owner__repo',
          path: dir,
          projectKind: 'repository',
        },
      },
    });
  });
});
