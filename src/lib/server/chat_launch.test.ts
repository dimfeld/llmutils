import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  archiveAgentConversation,
  getAgentConversation,
  getOrCreateGlobalAgent,
  getOrCreateMainConversation,
  getOrCreateProjectAgent,
  setAgentConversationChat,
  type AgentConversationRow,
  type AgentIdentityRow,
} from '$tim/db/agent_conversation.js';
import { resolveAgentScope } from '$tim/db/agent_scope.js';
import { openDatabase } from '$tim/db/database.js';
import { createRunnerHost, deleteHost, revokeHost } from '$tim/db/host.js';
import { getLaunchedChat, listChildLaunchedChats } from '$tim/db/launched_chat.js';
import { getOrCreateProject, type Project } from '$tim/db/project.js';
import { setProjectHostLocation } from '$tim/db/project_host_location.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import { listRecentDirectories } from '$tim/db/recent_directory.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import type { SpawnDetachedTimProcess } from '$tim/launch/spawn_process.js';
import { RunnerLaunchHandler } from '$tim/runner/launch_handler.js';
import {
  RUNNER_PATH,
  RUNNER_PROTOCOL_VERSION,
  type LaunchRequestMessage,
  type ServerToRunnerMessage,
} from '$tim/runner/protocol.js';
import {
  ChatLaunchError,
  launchChat,
  listHostDirectories,
  type ChatLaunchDeps,
  type LaunchChatRequest,
  type LaunchChatResult,
} from './chat_launch.js';
import { CHAT_WAIT_INSTRUCTION } from './plan_actions.js';
import { LAUNCH_TIMEOUT_ERROR, RemoteLaunchClient } from './remote_launch.js';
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
    if (Date.now() > deadline) {
      throw new Error('timed out');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

interface TestRunner {
  ws: WebSocket;
  messages: ServerToRunnerMessage[];
  send: (message: Record<string, unknown>) => void;
  closed: Promise<void>;
}

describe('chat launch service', () => {
  let tempDir: string;
  let db: Database;
  let runnerDb: Database;
  let manager: SessionManager;
  let hub: RunnerHub;
  let client: RemoteLaunchClient;
  let server: WebSocketServerHandle;
  let serverSpawn: ReturnType<typeof vi.fn<SpawnDetachedTimProcess>>;
  const sockets: WebSocket[] = [];
  const tokens = new Map<string, { token: string; name: string }>();

  function startServer(
    options: { launchTimeoutMs?: number; directoryListTimeoutMs?: number } = {}
  ): void {
    process.env.TIM_WS_PORT = '0';
    hub = new RunnerHub(db, {
      serverHost: { hostId: 'server-node', name: 'server', platform: 'linux', version: 'v1' },
    });
    client = new RemoteLaunchClient(hub, options);
    hub.setLaunchHandler(client);
    hub.start();
    server = startWebSocketServer(manager, { headless: {} }, { getRunnerHub: () => hub });
  }

  function deps(): ChatLaunchDeps {
    return { db, hub, remoteLaunchClient: client, spawn: serverSpawn };
  }

  function addHost(hostId: string, name = hostId): void {
    tokens.set(hostId, { token: createRunnerHost(db, { name, hostId }).token, name });
  }

  /**
   * Connects a runner. Each server message goes to `onMessage`; by default, a real
   * `RunnerLaunchHandler` answers launch and directory listing requests.
   */
  async function connectRunner(
    hostId: string,
    onMessage?: (message: ServerToRunnerMessage, runner: TestRunner) => void
  ): Promise<TestRunner> {
    const ws = new WebSocketWithHeaders(`ws://127.0.0.1:${server.port}${RUNNER_PATH}`, {
      headers: { Authorization: `Bearer ${tokens.get(hostId)?.token}` },
    });
    sockets.push(ws);
    const messages: ServerToRunnerMessage[] = [];
    const closed = new Promise<void>((resolve) => {
      ws.addEventListener('close', () => resolve());
    });
    const runner: TestRunner = {
      ws,
      messages,
      closed,
      send: (message) => ws.send(JSON.stringify(message)),
    };
    ws.addEventListener('message', (event: MessageEvent) => {
      const message = JSON.parse(String(event.data)) as ServerToRunnerMessage;
      messages.push(message);
      onMessage?.(message, runner);
    });
    await new Promise<void>((resolve) => ws.addEventListener('open', () => resolve()));
    runner.send({
      type: 'hello',
      protocolVersion: RUNNER_PROTOCOL_VERSION,
      hostId,
      name: tokens.get(hostId)?.name,
      platform: 'darwin',
      version: 'v1',
    });
    await waitUntil(() => messages.some((message) => message.type === 'welcome'));
    return runner;
  }

  /** A runner-side launch handler. `current` is the socket that its answers go to. */
  function createRunnerHandler(spawn: SpawnDetachedTimProcess): {
    handler: RunnerLaunchHandler;
    current: { ws: WebSocket | null };
    route: (message: ServerToRunnerMessage) => void;
  } {
    const current: { ws: WebSocket | null } = { ws: null };
    const handler = new RunnerLaunchHandler({
      db: runnerDb,
      spawn,
      send: (message) => {
        if (current.ws?.readyState !== WebSocket.OPEN) return false;
        current.ws.send(JSON.stringify(message));
        return true;
      },
    });
    const route = (message: ServerToRunnerMessage): void => {
      if (message.type === 'launch_request') void handler.handleLaunchRequest(message);
      if (message.type === 'list_directories') void handler.handleListDirectories(message);
    };
    return { handler, current, route };
  }

  async function connectWithHandler(
    hostId: string,
    runnerHandler: ReturnType<typeof createRunnerHandler>
  ): Promise<TestRunner> {
    const runner = await connectRunner(hostId, (message, r) => {
      runnerHandler.current.ws = r.ws;
      runnerHandler.route(message);
    });
    runnerHandler.current.ws = runner.ws;
    return runner;
  }

  beforeEach(async () => {
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-chat-launch-')));
    db = openDatabase(':memory:');
    runnerDb = openDatabase(':memory:');
    manager = new SessionManager(db, { autoPruneIntervalMs: 0 });
    serverSpawn = vi.fn<SpawnDetachedTimProcess>(async () => ({ success: true }));
    tokens.clear();
  });

  afterEach(async () => {
    for (const ws of sockets.splice(0)) {
      ws.close();
    }
    hub?.stop();
    server?.stop();
    manager.stop();
    db.close(false);
    runnerDb.close(false);
    delete process.env.TIM_WS_PORT;
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  describe('validation', () => {
    beforeEach(() => startServer());

    test('requires exactly one of project and directory', async () => {
      await expect(launchChat({ executor: 'claude' }, deps())).rejects.toThrow(
        'Choose either a project or a directory'
      );
      await expect(
        launchChat({ executor: 'claude', projectId: 1, directory: tempDir }, deps())
      ).rejects.toThrow('Choose either a project or a directory');
      expect(serverSpawn).not.toHaveBeenCalled();
    });

    test('refuses an unknown, revoked, or offline host before any send', async () => {
      addHost('laptop');
      await expect(
        launchChat({ executor: 'claude', hostId: 'nope', directory: tempDir }, deps())
      ).rejects.toThrow('Host nope does not exist.');

      await expect(
        launchChat({ executor: 'claude', hostId: 'laptop', directory: tempDir }, deps())
      ).rejects.toThrow('Host laptop is offline.');

      addHost('old');
      revokeHost(db, 'old');
      const error = await launchChat(
        { executor: 'claude', hostId: 'old', directory: tempDir },
        deps()
      ).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ChatLaunchError);
      expect((error as ChatLaunchError).status).toBe(400);
      expect((error as Error).message).toContain('revoked');
      expect(serverSpawn).not.toHaveBeenCalled();
    });
  });

  describe('server host', () => {
    beforeEach(() => startServer());

    test('a project chat runs in the primary workspace with the trunk chat argv', async () => {
      const project = getOrCreateProject(db, 'github.com/acme/app', { origin: 'created' });
      recordWorkspace(db, {
        projectId: project.id,
        taskId: 'primary',
        workspacePath: tempDir,
        workspaceType: 'primary',
      });

      const result = await launchChat(
        { executor: 'codex', projectId: project.id, title: 'Notes' },
        deps()
      );
      expect(result).toEqual({ status: 'started', chatId: result.chatId, hostId: 'server-node' });
      expect(serverSpawn).toHaveBeenCalledTimes(1);
      const call = serverSpawn.mock.calls[0][0];
      expect(call.cwd).toBe(tempDir);
      expect(call.logPrefix).toBe('[web-ui]');
      expect(call.args).toEqual([
        'chat',
        expect.stringContaining('trunk branch'),
        '--executor',
        'codex',
        '--trunk',
        '--project-chat-id',
        result.chatId,
        '--title',
        'Notes',
        '--no-terminal-input',
      ]);
      // A project chat does not record a recent directory.
      expect(listRecentDirectories(db, 'server-node')).toEqual([]);
    });

    test('a project without a primary workspace is refused', async () => {
      const project = getOrCreateProject(db, 'github.com/acme/app', { origin: 'created' });
      await expect(
        launchChat({ executor: 'claude', projectId: project.id }, deps())
      ).rejects.toThrow('is not on the server');
      expect(serverSpawn).not.toHaveBeenCalled();
    });

    test('a directory project chat runs in the project directory without trunk setup', async () => {
      const project = getOrCreateProject(db, 'local__notes', {
        origin: 'created',
        kind: 'directory',
      });
      recordWorkspace(db, {
        projectId: project.id,
        taskId: 'primary',
        workspacePath: tempDir,
        workspaceType: 'primary',
      });

      const result = await launchChat(
        { executor: 'claude', projectId: project.id, initialPrompt: 'Sort my notes' },
        deps()
      );
      expect(serverSpawn).toHaveBeenCalledTimes(1);
      const call = serverSpawn.mock.calls[0][0];
      expect(call.cwd).toBe(tempDir);
      expect(call.args).toEqual([
        'chat',
        expect.stringContaining('runs in the project directory'),
        '--executor',
        'claude',
        '--project-chat-id',
        result.chatId,
        '--no-terminal-input',
      ]);
      expect(call.args[1]).not.toContain('trunk');
      expect(call.args[1]).toContain('Sort my notes');
    });

    test('a directory project without a primary workspace is refused', async () => {
      const project = getOrCreateProject(db, 'local__notes', {
        origin: 'created',
        kind: 'directory',
      });
      await expect(
        launchChat({ executor: 'claude', projectId: project.id }, deps())
      ).rejects.toThrow('is not on the server');
      expect(serverSpawn).not.toHaveBeenCalled();
    });

    test('a directory chat runs in the directory and records it as recent', async () => {
      const result = await launchChat(
        { executor: 'claude', hostId: 'server-node', directory: tempDir },
        deps()
      );
      expect(result.hostId).toBe('server-node');
      const call = serverSpawn.mock.calls[0][0];
      expect(call.cwd).toBe(tempDir);
      expect(call.args).not.toContain('--trunk');
      expect(call.args[1]).toContain(`This chat runs in directory ${tempDir} on host server.`);
      expect(call.args[1]).toContain(CHAT_WAIT_INSTRUCTION);
      expect(listRecentDirectories(db, 'server-node').map((row) => row.path)).toEqual([tempDir]);
    });

    test('a failed directory chat shows the error and records nothing', async () => {
      await expect(
        launchChat({ executor: 'claude', directory: path.join(tempDir, 'missing') }, deps())
      ).rejects.toThrow('The directory does not exist');

      serverSpawn.mockResolvedValueOnce({ success: false, error: 'startup log: boom' });
      await expect(launchChat({ executor: 'claude', directory: tempDir }, deps())).rejects.toThrow(
        'startup log: boom'
      );
      expect(listRecentDirectories(db, 'server-node')).toEqual([]);
    });

    test('lists directories of the server itself', async () => {
      await fs.mkdir(path.join(tempDir, 'projects'));
      await fs.mkdir(path.join(tempDir, 'photos'));
      await fs.mkdir(path.join(tempDir, 'other'));
      const result = await listHostDirectories(null, `${tempDir}/p`, deps());
      expect(result).toEqual({ parent: `${tempDir}/`, entries: ['photos', 'projects'] });
    });
  });

  describe('runner host', () => {
    test('a project chat starts on the host in its primary workspace', async () => {
      startServer();
      addHost('laptop', 'Laptop');
      const serverProject = getOrCreateProject(db, 'github.com/acme/app', { origin: 'created' });
      setProjectHostLocation(db, {
        projectId: serverProject.id,
        hostId: 'laptop',
        path: tempDir,
        state: 'ready',
      });
      const runnerSpawn = vi.fn<SpawnDetachedTimProcess>(async () => ({ success: true }));
      const runner = await connectWithHandler('laptop', createRunnerHandler(runnerSpawn));

      const result = await launchChat(
        { executor: 'claude', hostId: 'laptop', projectId: serverProject.id, initialPrompt: 'Hi' },
        deps()
      );
      expect(result).toEqual({ status: 'started', chatId: result.chatId, hostId: 'laptop' });
      expect(serverSpawn).not.toHaveBeenCalled();
      expect(runnerSpawn).toHaveBeenCalledTimes(1);
      const call = runnerSpawn.mock.calls[0][0];
      expect(call.cwd).toBe(tempDir);
      expect(call.logPrefix).toBe('[runner]');
      expect(call.args).toContain('--trunk');
      expect(call.args[1]).toContain("The user's first request:\n\nHi");
      const launchMessage = runner.messages.find((message) => message.type === 'launch_request');
      expect(launchMessage).toMatchObject({
        launch: {
          target: {
            type: 'project',
            repositoryId: 'github.com/acme/app',
            path: tempDir,
            projectKind: 'repository',
          },
        },
      });
    });

    test('a required policy selects the runner when no host was requested', async () => {
      startServer();
      addHost('laptop', 'Laptop');
      const serverProject = getOrCreateProject(db, 'local__server-only', {
        origin: 'created',
        kind: 'directory',
      });
      setProjectSetting(db, serverProject.id, 'hostPolicy', { mode: 'required', hostId: 'laptop' });
      setProjectHostLocation(db, {
        projectId: serverProject.id,
        hostId: 'laptop',
        path: tempDir,
        state: 'ready',
      });
      const runnerSpawn = vi.fn<SpawnDetachedTimProcess>(async () => ({ success: true }));
      await connectWithHandler('laptop', createRunnerHandler(runnerSpawn));

      const result = await launchChat({ executor: 'claude', projectId: serverProject.id }, deps());
      expect(result.hostId).toBe('laptop');
      expect(serverSpawn).not.toHaveBeenCalled();
      expect(runnerSpawn.mock.calls[0][0].args).not.toContain('--trunk');
    });

    test('a required policy rejects a request for the server host', async () => {
      startServer();
      addHost('laptop', 'Laptop');
      const project = getOrCreateProject(db, 'github.com/acme/required', { origin: 'created' });
      setProjectSetting(db, project.id, 'hostPolicy', { mode: 'required', hostId: 'laptop' });
      setProjectHostLocation(db, {
        projectId: project.id,
        hostId: 'laptop',
        path: tempDir,
        state: 'ready',
      });

      await expect(
        launchChat({ executor: 'claude', hostId: 'server-node', projectId: project.id }, deps())
      ).rejects.toThrow('must run on host Laptop');
      expect(serverSpawn).not.toHaveBeenCalled();
      expect(hub.listOnlineHostIds()).toEqual(['server-node']);
    });

    test('an offline default policy host does not start the chat on the server', async () => {
      startServer();
      addHost('laptop', 'Laptop');
      const project = getOrCreateProject(db, 'github.com/acme/offline', { origin: 'created' });
      setProjectSetting(db, project.id, 'hostPolicy', { mode: 'default', hostId: 'laptop' });
      setProjectHostLocation(db, {
        projectId: project.id,
        hostId: 'laptop',
        path: tempDir,
        state: 'ready',
      });

      await expect(
        launchChat({ executor: 'claude', projectId: project.id }, deps())
      ).rejects.toThrow('Host Laptop is offline.');
      expect(serverSpawn).not.toHaveBeenCalled();
    });

    test('a directory chat records the resolved directory of the host', async () => {
      startServer();
      addHost('laptop', 'Laptop');
      const runnerSpawn = vi.fn<SpawnDetachedTimProcess>(async () => ({ success: true }));
      await connectWithHandler('laptop', createRunnerHandler(runnerSpawn));

      const originalHome = process.env.HOME;
      process.env.HOME = tempDir;
      try {
        await launchChat({ executor: 'claude', hostId: 'laptop', directory: '~' }, deps());
      } finally {
        process.env.HOME = originalHome;
      }
      expect(runnerSpawn.mock.calls[0][0].cwd).toBe(tempDir);
      expect(runnerSpawn.mock.calls[0][0].args[1]).toContain('directory ~ on host Laptop.');
      expect(listRecentDirectories(db, 'laptop').map((row) => row.path)).toEqual([tempDir]);
      expect(listRecentDirectories(db, 'server-node')).toEqual([]);
    });

    test('a startup failure on the host shows the host error and records nothing', async () => {
      startServer();
      addHost('laptop', 'Laptop');
      const runnerSpawn = vi.fn<SpawnDetachedTimProcess>(async () => ({
        success: false,
        error: 'tim chat exited: executor not installed',
      }));
      await connectWithHandler('laptop', createRunnerHandler(runnerSpawn));

      await expect(
        launchChat({ executor: 'claude', hostId: 'laptop', directory: tempDir }, deps())
      ).rejects.toThrow('Host Laptop: tim chat exited: executor not installed');
      await expect(
        launchChat(
          { executor: 'claude', hostId: 'laptop', directory: path.join(tempDir, 'missing') },
          deps()
        )
      ).rejects.toThrow('The directory does not exist');
      expect(listRecentDirectories(db, 'laptop')).toEqual([]);
    });

    test('a project that is not on the host fails with the host error', async () => {
      startServer();
      addHost('laptop', 'Laptop');
      const serverProject = getOrCreateProject(db, 'github.com/acme/app', { origin: 'created' });
      const runnerSpawn = vi.fn<SpawnDetachedTimProcess>(async () => ({ success: true }));
      const runner = await connectWithHandler('laptop', createRunnerHandler(runnerSpawn));

      await expect(
        launchChat({ executor: 'claude', hostId: 'laptop', projectId: serverProject.id }, deps())
      ).rejects.toThrow('Project github.com/acme/app is not on host Laptop.');
      setProjectHostLocation(db, {
        projectId: serverProject.id,
        hostId: 'laptop',
        path: tempDir,
        state: 'setting_up',
      });
      await expect(
        launchChat({ executor: 'claude', hostId: 'laptop', projectId: serverProject.id }, deps())
      ).rejects.toThrow('Project github.com/acme/app is not on host Laptop.');
      setProjectHostLocation(db, {
        projectId: serverProject.id,
        hostId: 'laptop',
        path: tempDir,
        state: 'failed',
        error: 'setup failed',
      });
      await expect(
        launchChat({ executor: 'claude', hostId: 'laptop', projectId: serverProject.id }, deps())
      ).rejects.toThrow('Project github.com/acme/app is not on host Laptop.');
      expect(runnerSpawn).not.toHaveBeenCalled();
      expect(runner.messages.filter((message) => message.type === 'launch_request')).toEqual([]);
    });

    test('a launch is sent again after a reconnect and starts one process (AS-9 case A)', async () => {
      startServer();
      addHost('laptop');
      let releaseSpawn!: () => void;
      const spawnGate = new Promise<void>((resolve) => {
        releaseSpawn = resolve;
      });
      const runnerSpawn = vi.fn<SpawnDetachedTimProcess>(async () => {
        await spawnGate;
        return { success: true };
      });
      const runnerHandler = createRunnerHandler(runnerSpawn);
      const first = await connectWithHandler('laptop', runnerHandler);

      const launch = launchChat(
        { executor: 'claude', hostId: 'laptop', directory: tempDir },
        deps()
      );
      await waitUntil(() => runnerSpawn.mock.calls.length === 1);

      // The connection drops while the host is still starting the process.
      first.ws.close();
      await first.closed;
      await waitUntil(() => !hub.isOnline('laptop'));
      runnerHandler.current.ws = null;

      const second = await connectWithHandler('laptop', runnerHandler);
      await waitUntil(() => second.messages.some((message) => message.type === 'launch_request'));
      const resent = second.messages.find(
        (message): message is LaunchRequestMessage => message.type === 'launch_request'
      )!;
      const original = first.messages.find(
        (message): message is LaunchRequestMessage => message.type === 'launch_request'
      )!;
      expect(resent.requestId).toBe(original.requestId);
      expect(resent.launch).toEqual(original.launch);

      releaseSpawn();
      const result = await launch;
      expect(result.hostId).toBe('laptop');
      expect(runnerSpawn).toHaveBeenCalledTimes(1);
      expect(listRecentDirectories(db, 'laptop').map((row) => row.path)).toEqual([tempDir]);
    });

    test('a host that does not answer gives the timeout error (AS-9 case B)', async () => {
      startServer({ launchTimeoutMs: 100 });
      addHost('laptop');
      const runner = await connectRunner('laptop');

      const launch = launchChat(
        { executor: 'claude', hostId: 'laptop', directory: tempDir },
        deps()
      );
      await waitUntil(() => runner.messages.some((message) => message.type === 'launch_request'));
      runner.ws.close();
      await expect(launch).rejects.toThrow(LAUNCH_TIMEOUT_ERROR);
      expect(listRecentDirectories(db, 'laptop')).toEqual([]);
    });

    test('removing or revoking the host fails a pending launch at once', async () => {
      startServer();
      addHost('laptop');
      addHost('desk');
      const laptop = await connectRunner('laptop');
      const desk = await connectRunner('desk');

      const removed = launchChat(
        { executor: 'claude', hostId: 'laptop', directory: tempDir },
        deps()
      );
      const revoked = launchChat(
        { executor: 'claude', hostId: 'desk', directory: tempDir },
        deps()
      );
      await waitUntil(() => laptop.messages.some((message) => message.type === 'launch_request'));
      await waitUntil(() => desk.messages.some((message) => message.type === 'launch_request'));

      deleteHost(db, 'laptop');
      hub.disconnectHost('laptop', 'removed');
      revokeHost(db, 'desk');
      hub.disconnectHost('desk', 'revoked');
      await expect(removed).rejects.toThrow('removed or its token was revoked');
      await expect(revoked).rejects.toThrow('removed or its token was revoked');
    });
  });

  describe('launch records', () => {
    function countRecords(): number {
      return db.query<{ n: number }, []>('SELECT count(*) AS n FROM launched_chat').get()!.n;
    }

    test('a chat without an origin gets no record', async () => {
      startServer();
      await launchChat({ executor: 'claude', directory: tempDir }, deps());
      await launchChat({ executor: 'claude', directory: tempDir, origin: {} }, deps());
      expect(countRecords()).toBe(0);
    });

    test('the record of a project chat exists before the process starts', async () => {
      startServer();
      const project = getOrCreateProject(db, 'github.com/acme/app', { origin: 'created' });
      recordWorkspace(db, {
        projectId: project.id,
        taskId: 'primary',
        workspacePath: tempDir,
        workspaceType: 'primary',
      });
      let recordsAtStart = 0;
      serverSpawn.mockImplementationOnce(async () => {
        recordsAtStart = countRecords();
        return { success: true };
      });

      const result = await launchChat(
        {
          executor: 'claude',
          projectId: project.id,
          title: 'Child',
          origin: { parentChatId: 'parent' },
        },
        deps()
      );
      expect(recordsAtStart).toBe(1);
      expect(getLaunchedChat(db, result.chatId)).toMatchObject({
        parent_chat_id: 'parent',
        host_id: 'server-node',
        project_id: project.id,
        title: 'Child',
        session_access: null,
      });
    });

    test('the origin selects the session tools on the server and on a runner host', async () => {
      startServer();
      addHost('laptop');
      const runnerSpawn = vi.fn<SpawnDetachedTimProcess>(async () => ({ success: true }));
      await connectWithHandler('laptop', createRunnerHandler(runnerSpawn));
      const cases = [
        [{ sessionAccess: 'children' }, 'manager'],
        [{ parentChatId: 'parent', sessionAccess: 'all' }, 'manager'],
        [{ parentChatId: 'parent' }, 'child'],
        [undefined, undefined],
      ] as const;
      for (const [origin, expected] of cases) {
        for (const [hostId, spawn] of [
          ['server-node', serverSpawn],
          ['laptop', runnerSpawn],
        ] as const) {
          await launchChat({ executor: 'claude', hostId, directory: tempDir, origin }, deps());
          const { args } = spawn.mock.lastCall![0];
          const index = args.indexOf('--session-tools');
          expect(index === -1 ? undefined : args[index + 1]).toBe(expected);
        }
      }
    });

    test('a refused request and a failed start leave no record', async () => {
      startServer();
      addHost('laptop');
      const origin = { parentChatId: 'parent' };
      await expect(
        launchChat({ executor: 'claude', hostId: 'laptop', directory: tempDir, origin }, deps())
      ).rejects.toThrow('Host laptop is offline.');
      await expect(
        launchChat({ executor: 'claude', directory: path.join(tempDir, 'missing'), origin }, deps())
      ).rejects.toThrow('The directory does not exist');

      serverSpawn.mockResolvedValueOnce({ success: false, error: 'boom' });
      const error = await launchChat(
        { executor: 'claude', directory: tempDir, origin },
        deps()
      ).catch((err: unknown) => err);
      expect((error as ChatLaunchError).message).toBe('boom');
      expect((error as ChatLaunchError).unconfirmedChatId).toBeUndefined();

      const runnerSpawn = vi.fn<SpawnDetachedTimProcess>(async () => ({
        success: false,
        error: 'no executor',
      }));
      await connectWithHandler('laptop', createRunnerHandler(runnerSpawn));
      await expect(
        launchChat({ executor: 'claude', hostId: 'laptop', directory: tempDir, origin }, deps())
      ).rejects.toThrow('no executor');
      expect(countRecords()).toBe(0);
    });

    test('a timeout keeps the record and tells the caller the chat ID', async () => {
      startServer({ launchTimeoutMs: 50 });
      addHost('laptop');
      await connectRunner('laptop');
      const error = await launchChat(
        {
          executor: 'claude',
          hostId: 'laptop',
          directory: tempDir,
          origin: { parentChatId: 'parent', sessionAccess: 'children' },
        },
        deps()
      ).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ChatLaunchError);
      expect((error as Error).message).toContain(LAUNCH_TIMEOUT_ERROR);
      const children = listChildLaunchedChats(db, 'parent');
      expect(children).toHaveLength(1);
      expect(children[0]).toMatchObject({ host_id: 'laptop', session_access: 'children' });
      expect((error as ChatLaunchError).unconfirmedChatId).toBe(children[0].chat_id);
    });
  });

  describe('chats of agents', () => {
    let project: Project;

    beforeEach(() => {
      startServer({ launchTimeoutMs: 2000 });
      project = createProject('github.com/acme/app');
    });

    function createProject(repositoryId: string, kind?: 'directory'): Project {
      const created = getOrCreateProject(db, repositoryId, { origin: 'created', kind });
      recordWorkspace(db, {
        projectId: created.id,
        taskId: repositoryId,
        workspacePath: tempDir,
        workspaceType: 'primary',
      });
      return created;
    }

    function mainConversation(agent: AgentIdentityRow): AgentConversationRow {
      return getOrCreateMainConversation(db, agent.id, {
        title: 'Agent',
        provider: 'claude',
        model: null,
        workingDirectory: tempDir,
      });
    }

    const overseer = () => mainConversation(getOrCreateGlobalAgent(db));
    const projectAgent = () => {
      setProjectSetting(db, project.id, 'projectAgent', { enabled: true });
      return mainConversation(getOrCreateProjectAgent(db, project.uuid));
    };
    const boundChat = (conversation: AgentConversationRow) =>
      getAgentConversation(db, conversation.id)!.chat_id;

    function launch(
      conversation: AgentConversationRow,
      request: Partial<LaunchChatRequest>
    ): Promise<LaunchChatResult> {
      return launchChat(
        { executor: 'claude', origin: { agentConversationId: conversation.id }, ...request },
        deps()
      );
    }

    async function expectRefusal(promise: Promise<unknown>, message: string): Promise<void> {
      await expect(promise).rejects.toMatchObject({
        status: 400,
        message: expect.stringContaining(message),
      });
      expect(serverSpawn).not.toHaveBeenCalled();
      expect(db.query('SELECT * FROM launched_chat').all()).toEqual([]);
    }

    test('binds the overseer and gives it all projects', async () => {
      const conversation = overseer();

      const { chatId } = await launch(conversation, { directory: tempDir });

      expect(boundChat(conversation)).toBe(chatId);
      const row = getLaunchedChat(db, chatId)!;
      expect(row).toMatchObject({ agent_id: conversation.agent_id, session_access: null });
      expect(resolveAgentScope(db, row)).toEqual({ kind: 'all' });
      const { args } = serverSpawn.mock.lastCall![0];
      expect(args[args.indexOf('--session-tools') + 1]).toBe('manager');
    });

    test.each([undefined, 'directory'] as const)(
      'gives a project agent its %s project',
      async (kind) => {
        if (kind) project = createProject('local__notes', kind);
        const conversation = projectAgent();

        const { chatId } = await launch(conversation, { projectId: project.id });

        expect(boundChat(conversation)).toBe(chatId);
        expect(resolveAgentScope(db, getLaunchedChat(db, chatId)!)).toEqual({
          kind: 'project',
          projectId: project.id,
        });
      }
    );

    test('a project agent uses the required host, and no other host', async () => {
      addHost('laptop');
      setProjectSetting(db, project.id, 'hostPolicy', { mode: 'required', hostId: 'laptop' });
      setProjectHostLocation(db, {
        projectId: project.id,
        hostId: 'laptop',
        path: tempDir,
        state: 'ready',
      });
      const conversation = projectAgent();
      await expectRefusal(
        launch(conversation, { projectId: project.id, hostId: 'server-node' }),
        'host'
      );

      recordWorkspace(runnerDb, {
        projectId: getOrCreateProject(runnerDb, project.repository_id, { origin: 'created' }).id,
        taskId: 'primary',
        workspacePath: tempDir,
        workspaceType: 'primary',
      });
      const runnerSpawn = vi.fn<SpawnDetachedTimProcess>(async () => ({ success: true }));
      await connectWithHandler('laptop', createRunnerHandler(runnerSpawn));
      const result = await launch(conversation, { projectId: project.id });

      expect(result.hostId).toBe('laptop');
      expect(runnerSpawn).toHaveBeenCalledTimes(1);
      expect(getLaunchedChat(db, result.chatId)).toMatchObject({
        host_id: 'laptop',
        agent_id: conversation.agent_id,
      });
    });

    test('refuses a disabled project agent', async () => {
      const conversation = projectAgent();
      setProjectSetting(db, project.id, 'projectAgent', { enabled: false });

      await expectRefusal(launch(conversation, { projectId: project.id }), 'disabled');
    });

    test('refuses a different project, a directory, and a managed machine', async () => {
      const other = createProject('github.com/acme/other');
      const conversation = projectAgent();

      await expectRefusal(launch(conversation, { projectId: other.id }), 'its own project');
      await expectRefusal(launch(conversation, { directory: tempDir }), 'its own project');
      await expectRefusal(
        launch(conversation, { projectId: project.id, provider: 'sprites' }),
        'managed machine'
      );
      setProjectSetting(db, project.id, 'hostPolicy', { mode: 'required', provider: 'sprites' });
      await expectRefusal(launch(conversation, { projectId: project.id }), 'managed machine');
      expect(boundChat(conversation)).toBeNull();
    });

    test('refuses an archived conversation and an ordinary grant together with it', async () => {
      const conversation = overseer();
      const request = { directory: tempDir };
      await expectRefusal(
        launch(conversation, {
          ...request,
          origin: { agentConversationId: conversation.id, sessionAccess: 'all' },
        }),
        'access level or a parent'
      );
      archiveAgentConversation(db, conversation.agent_id, conversation.id);
      await expectRefusal(launch(conversation, request), 'archived');
    });

    test('a failed start restores the earlier binding', async () => {
      const conversation = overseer();
      setAgentConversationChat(db, conversation.agent_id, conversation.id, 'earlier');
      serverSpawn.mockResolvedValueOnce({ success: false, error: 'boom' });

      await expect(launch(conversation, { projectId: project.id })).rejects.toThrow('boom');

      expect(boundChat(conversation)).toBe('earlier');
      expect(db.query('SELECT * FROM launched_chat').all()).toEqual([]);
    });

    test('a normal chat of a project gets a record without a permission', async () => {
      const { chatId } = await launchChat({ executor: 'claude', projectId: project.id }, deps());

      expect(getLaunchedChat(db, chatId)).toMatchObject({
        project_id: project.id,
        parent_chat_id: null,
        session_access: null,
        agent_id: null,
      });
      expect(serverSpawn.mock.lastCall![0].args).not.toContain('--session-tools');

      serverSpawn.mockResolvedValueOnce({ success: false, error: 'boom' });
      await expect(
        launchChat({ executor: 'claude', projectId: project.id }, deps())
      ).rejects.toThrow('boom');
      expect(db.query('SELECT * FROM launched_chat').all()).toHaveLength(1);
    });
  });

  describe('directory listing on a runner host', () => {
    test('lists the directories of the host', async () => {
      startServer();
      addHost('laptop');
      await fs.mkdir(path.join(tempDir, 'projects'));
      await fs.mkdir(path.join(tempDir, 'photos'));
      await fs.mkdir(path.join(tempDir, '.config'));
      await fs.writeFile(path.join(tempDir, 'profile.txt'), '');
      await connectWithHandler('laptop', createRunnerHandler(vi.fn()));

      expect(await listHostDirectories('laptop', `${tempDir}/p`, deps())).toEqual({
        parent: `${tempDir}/`,
        entries: ['photos', 'projects'],
      });
      expect(await listHostDirectories('laptop', `${tempDir}/.`, deps())).toEqual({
        parent: `${tempDir}/`,
        entries: ['.config'],
      });
      const missing = await listHostDirectories('laptop', `${tempDir}/missing/`, deps());
      expect(missing.parent).toBeNull();
      expect(missing.error).toBeTruthy();
    });

    test('an offline host gives no entries and an error', async () => {
      startServer();
      addHost('laptop');
      expect(await listHostDirectories('laptop', '/', deps())).toEqual({
        parent: null,
        entries: [],
        error: 'Host laptop is offline.',
      });
    });

    test('a host that does not answer times out', async () => {
      startServer({ directoryListTimeoutMs: 50 });
      addHost('laptop');
      await connectRunner('laptop');
      expect(await listHostDirectories('laptop', '/', deps())).toEqual({
        parent: null,
        entries: [],
        error: 'The host did not answer the directory listing request.',
      });
    });

    test('a disconnect fails a pending listing at once', async () => {
      startServer();
      addHost('laptop');
      const runner = await connectRunner('laptop');
      const listing = listHostDirectories('laptop', '/', deps());
      await waitUntil(() => runner.messages.some((message) => message.type === 'list_directories'));
      runner.ws.close();
      expect(await listing).toEqual({
        parent: null,
        entries: [],
        error: 'The host disconnected.',
      });
    });
  });
});
