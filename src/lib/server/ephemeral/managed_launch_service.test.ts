/**
 * The dispatch, sessions, and exit of managed chats. The preparation is a stub. The launch goes to
 * the real `RunnerLaunchHandler`, which starts a waiting process in place of `tim chat`.
 */
import type { Subprocess } from 'bun';
import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { RunnerTestServer, waitUntil, type TestRunner } from '#lib/test-utils/runner_connection.js';
import type { TimConfig } from '$tim/configSchema.js';
import { openDatabase } from '$tim/db/database.js';
import { recordJobStart } from '$tim/db/job.js';
import { getLaunchedChat } from '$tim/db/launched_chat.js';
import {
  getManagedLaunch,
  getManagedMachine,
  linkManagedMachineHost,
} from '$tim/db/managed_machine.js';
import { nonSyncedUpsertPlan } from '$tim/db/plan.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { setProjectHostLocation } from '$tim/db/project_host_location.js';
import type {
  SpawnDetachedTimProcess,
  SpawnDetachedTimProcessOptions,
} from '$tim/launch/spawn_process.js';
import { RunnerLaunchHandler } from '$tim/runner/launch_handler.js';

import { ChatLaunchError, launchChat, type LaunchChatRequest } from '../chat_launch.js';
import type { RemoteLaunchClientOptions } from '../remote_launch.js';
import { FAKE_ORGANIZATION, FAKE_TOKEN, FakeSprites } from './fake_sprites.test-helpers.js';
import {
  getManagedChatStatus,
  ManagedLaunchService,
  type ManagedChatStatus,
} from './managed_launch_service.js';
import { SpritesAdapter } from './sprites_adapter.js';
import { SpritesClient } from './sprites_client.js';

let db: Database;
let sprites: FakeSprites;
let adapter: SpritesAdapter;
let server: RunnerTestServer;
let service: ManagedLaunchService;
let projectId: number;
let otherProjectId: number;
let runners: Map<string, TestRunner>;
let launches: SpawnDetachedTimProcessOptions[];
let processes: Subprocess[];
/** False holds the answers of the runner back. */
let answering: boolean;
let held: Array<() => void>;

const config = (): TimConfig =>
  ({ managedMachines: { provider: 'sprites', runnerUrl: server.url } }) as TimConfig;

/** A real process with the environment of the launch, so that the process check finds it. */
const spawn: SpawnDetachedTimProcess = async (options) => {
  launches.push(options);
  processes.push(Bun.spawn(['sleep', '120'], { env: { ...options.envOverrides } }));
  return { success: true };
};

/** A runner with its own memory of the request IDs, like `tim runner`. */
const handlers = new Map<string, RunnerLaunchHandler>();

async function connectRunner(hostId: string): Promise<TestRunner> {
  let handler = handlers.get(hostId);
  if (!handler) {
    handler = new RunnerLaunchHandler({
      db,
      send: (message) => {
        const send = (): boolean => runners.get(hostId)!.send(message);
        if (answering) return send();
        held.push(send);
        return true;
      },
      spawn,
    });
    handlers.set(hostId, handler);
  }
  const current = await server.connect(hostId, (message, runner) => {
    runners.set(hostId, runner);
    if (message.type === 'launch_request') void handler.handleLaunchRequest(message);
  });
  runners.set(hostId, current);
  return current;
}

function startService(options: RemoteLaunchClientOptions = {}): void {
  server = new RunnerTestServer(db, {
    ...options,
    onSessionSync: () => service.handleSessionSync(),
    onUnclaimedResult: (hostId, requestId, result) =>
      service.applyRemoteResult(hostId, requestId, result),
  });
  createService();
}

function createService(): void {
  service = new ManagedLaunchService(
    {
      db,
      config: config(),
      hub: server.hub,
      client: server.client,
      manager: server.manager,
      tickIntervalMs: 60 * 60_000,
      exitCheckDelayMs: 50,
      preparation: {
        prepare: async ({ machine }) => {
          await adapter.createMachine(machine.id);
          server.addHost(machine.resource_name);
          linkManagedMachineHost(db, machine.id, machine.resource_name);
          setProjectHostLocation(db, {
            projectId: machine.project_id!,
            hostId: machine.resource_name,
            path: process.cwd(),
            state: 'ready',
          });
          await connectRunner(machine.resource_name);
        },
      },
    },
    adapter,
    'server'
  );
  service.start();
}

const start = (request: Partial<LaunchChatRequest> = {}) =>
  launchChat(
    { provider: 'sprites', projectId, executor: 'claude', ...request },
    {
      db,
      config: config(),
      hub: server.hub,
      remoteLaunchClient: server.client,
      managedLaunches: service,
    }
  );

const status = (chatId: string): ManagedChatStatus => getManagedChatStatus(db, chatId)!;
const hostOf = (chatId: string): string =>
  getManagedMachine(db, getManagedLaunch(db, chatId)!.machine_id!)!.host_id!;
const waitForState = (chatId: string, state: string): Promise<void> =>
  waitUntil(() => status(chatId).state === state, 10_000);

/** Opens the session of a chat, as the runner of a host relays it. */
function openSession(hostId: string, chatId: string): void {
  const runner = runners.get(hostId)!;
  runner.send({ type: 'session_open', sessionId: 'session-1' });
  runner.send({
    type: 'session_frame',
    sessionId: 'session-1',
    frame: {
      type: 'session_info',
      command: 'chat',
      interactive: true,
      sessionId: 'session-1',
      projectChatId: chatId,
    },
  });
}

async function killProcesses(): Promise<void> {
  for (const child of processes) {
    child.kill('SIGKILL');
    await child.exited;
  }
}

describe.skipIf(process.platform !== 'linux')('managed launch service', { timeout: 60_000 }, () => {
  beforeEach(() => {
    db = openDatabase(':memory:');
    const remote = (name: string): number =>
      getOrCreateProject(db, `example.test__o__${name}`, {
        origin: 'created',
        remoteUrl: `git@example.test:o/${name}.git`,
      }).id;
    projectId = remote('a');
    otherProjectId = remote('b');
    sprites = new FakeSprites();
    adapter = new SpritesAdapter({
      db,
      ownerId: 'server',
      organization: FAKE_ORGANIZATION,
      client: new SpritesClient({ token: FAKE_TOKEN, baseUrl: sprites.url }),
    });
    runners = new Map();
    handlers.clear();
    launches = [];
    processes = [];
    held = [];
    answering = true;
  });

  afterEach(async () => {
    service.stop();
    server.stop();
    await killProcesses();
    await sprites.stop();
    db.close(false);
  });

  test('sends one trunk chat spec with its identity to the runner', async () => {
    startService();
    const parentChatId = crypto.randomUUID();
    const chatId = crypto.randomUUID();
    await start({
      chatId,
      initialPrompt: 'Hello',
      title: 'Title',
      model: 'opus',
      executor: 'codex',
      origin: { parentChatId, sessionAccess: 'children' },
    });
    await waitForState(chatId, 'running');

    expect(launches).toHaveLength(1);
    expect(launches[0].args).toEqual([
      'chat',
      expect.stringContaining('The first request:\n\nHello'),
      '--executor',
      'codex',
      '--trunk',
      '--project-chat-id',
      chatId,
      '--model',
      'opus',
      '--title',
      'Title',
      '--session-tools',
      'manager',
      '--no-terminal-input',
    ]);
    expect(launches[0].envOverrides).toEqual({
      TIM_LAUNCH_REQUEST_ID: chatId,
      TIM_PROJECT_REPOSITORY_ID: 'example.test__o__a',
    });
    expect(getLaunchedChat(db, chatId)).toMatchObject({
      host_id: hostOf(chatId),
      parent_chat_id: parentChatId,
      session_access: 'children',
      title: 'Title',
    });
  });

  test('a lost connection before the answer starts the chat once', async () => {
    startService();
    answering = false;
    const { chatId } = await start();
    await waitUntil(() => launches.length === 1);
    const hostId = hostOf(chatId);
    await runners.get(hostId)!.close();
    expect(status(chatId).state).toBe('unknown');

    // The reservation also holds while the outcome is uncertain.
    const other = launchChat(
      { projectId: otherProjectId, hostId, executor: 'claude' },
      { db, hub: server.hub, remoteLaunchClient: server.client }
    );
    await expect(other).rejects.toThrow('is a managed machine');

    answering = true;
    await connectRunner(hostId);
    await waitForState(chatId, 'running');
    expect(launches).toHaveLength(1);
    expect(getManagedLaunch(db, chatId)!.project_id).toBe(projectId);
  });

  test('a late result after the timeout makes the launch running', async () => {
    startService({ launchTimeoutMs: 100 });
    answering = false;
    const { chatId } = await start({ origin: { sessionAccess: 'children' } });
    await waitUntil(() => status(chatId).lastError !== null, 10_000);
    expect(status(chatId).state).toBe('unknown');
    expect(getLaunchedChat(db, chatId)).not.toBeNull();

    answering = true;
    held.forEach((send) => send());
    await waitForState(chatId, 'running');
    expect(status(chatId).lastError).toBeNull();
  });

  test('a late failure ends only an uncertain launch, and only from its host', async () => {
    startService({ launchTimeoutMs: 100 });
    answering = false;
    const { chatId } = await start({ origin: { sessionAccess: 'children' } });
    await waitUntil(() => status(chatId).lastError !== null, 10_000);
    const failure = { ok: false as const, error: 'No tim timh_secret_value' };

    service.applyRemoteResult('other-host', chatId, failure);
    expect(status(chatId).state).toBe('unknown');

    service.applyRemoteResult(hostOf(chatId), chatId, failure);
    expect(status(chatId)).toMatchObject({
      state: 'failed',
      lastError: 'No tim [redacted]',
      // The launch was dispatched, so the machine stays.
      machinePhase: 'needs_attention',
    });
    expect(getLaunchedChat(db, chatId)).toBeNull();
  });

  test('after a restart, a late failure does not show the text of the host', async () => {
    startService({ launchTimeoutMs: 100 });
    answering = false;
    const { chatId } = await start();
    await waitUntil(() => status(chatId).lastError !== null, 10_000);
    service.stop();
    await killProcesses();
    createService();

    service.applyRemoteResult(hostOf(chatId), chatId, { ok: false, error: 'npm-secret-value' });
    expect(status(chatId).state).toBe('failed');
    expect(status(chatId).lastError).toContain('The host could not start the chat');
    expect(status(chatId).lastError).not.toContain('npm-secret-value');
  });

  test('a late failure does not change a running launch', async () => {
    startService();
    const { chatId } = await start();
    await waitForState(chatId, 'running');
    service.applyRemoteResult(hostOf(chatId), chatId, { ok: false, error: 'Old' });
    expect(status(chatId)).toMatchObject({ state: 'running', lastError: null });
  });

  test('after a restart, an uncertain launch is inspected and never sent again', async () => {
    startService({ launchTimeoutMs: 100 });
    answering = false;
    const { chatId } = await start();
    await waitUntil(() => status(chatId).lastError !== null, 10_000);

    service.stop();
    createService();
    await waitForState(chatId, 'running');
    expect(launches).toHaveLength(1);
  });

  test('a session of the chat on its host is evidence of the start', async () => {
    startService();
    answering = false;
    const { chatId } = await start();
    await waitUntil(() => launches.length === 1);
    openSession(hostOf(chatId), chatId);

    await waitForState(chatId, 'running');
    await waitUntil(() => status(chatId).sessionId === `${hostOf(chatId)}:session-1`);
  });

  test('completes when the session ended and no process exists', async () => {
    startService();
    const { chatId } = await start();
    await waitForState(chatId, 'running');
    const hostId = hostOf(chatId);
    openSession(hostId, chatId);
    await waitUntil(() => status(chatId).sessionId !== null);

    // A disconnect, and a sync without the session, are not an exit while the process runs.
    runners.get(hostId)!.send({ type: 'session_sync', sessionIds: [] });
    await waitUntil(() =>
      [...server.manager.getStoredSessions()].every((session) => session.status === 'offline')
    );
    await Bun.sleep(150);
    await service.tick();
    expect(status(chatId).state).toBe('running');

    await killProcesses();
    await service.tick();
    expect(status(chatId)).toMatchObject({
      state: 'completed',
      deliveryStatus: 'pending',
      machinePhase: 'finishing',
    });
  });

  test('a failed process check is not an exit', async () => {
    startService();
    const { chatId } = await start();
    await waitForState(chatId, 'running');
    await killProcesses();
    sprites.answerNext = { kind: 'GET /exec', status: 500, body: '' };
    sprites.sprites.clear();
    await service.tick();
    expect(status(chatId).state).toBe('running');
  });

  test('completes when all jobs of the launch ended', async () => {
    startService();
    const { chatId } = await start();
    await waitForState(chatId, 'running');
    const jobId = recordJobStart(db, { jobType: 'agent', projectId, launchRequestId: chatId });
    await service.tick();
    expect(status(chatId).state).toBe('running');

    db.prepare("UPDATE job SET status = 'completed' WHERE id = ?").run(jobId);
    await service.tick();
    expect(status(chatId).state).toBe('completed');
  });

  test('wakes a sleeping machine of an active launch', async () => {
    startService();
    const { chatId } = await start();
    await waitForState(chatId, 'running');
    const machine = getManagedMachine(db, getManagedLaunch(db, chatId)!.machine_id!)!;
    await adapter.sleepMachine(machine.id);

    await service.tick();
    expect(sprites.sprites.get(machine.resource_name)!.status).toBe('running');
    expect(sprites.leases.has(machine.resource_name)).toBe(true);
    expect(status(chatId).state).toBe('running');
  });

  test('refuses a plan launch before it creates a machine', async () => {
    startService();
    service.stop();
    service = new ManagedLaunchService(
      { db, config: config(), hub: server.hub, client: server.client, manager: server.manager },
      adapter,
      'server'
    );
    service.start();
    const planUuid = crypto.randomUUID();
    nonSyncedUpsertPlan(db, projectId, { uuid: planUuid, planId: 1, title: 'Plan' });
    const requestId = crypto.randomUUID();
    service.enqueueChat({
      requestId,
      projectId,
      target: { kind: 'plan', planUuid, action: 'agent' },
      request: {},
    });

    await waitUntil(() => getManagedLaunch(db, requestId)!.state === 'failed');
    expect(getManagedLaunch(db, requestId)!.last_error).toContain('not supported yet');
    expect(sprites.writes).toEqual([]);
  });

  test('refuses a chat ID that was used for other content', async () => {
    startService();
    const { chatId } = await start({ initialPrompt: 'One' });
    await expect(start({ chatId, initialPrompt: 'Two' })).rejects.toBeInstanceOf(ChatLaunchError);
  });
});
