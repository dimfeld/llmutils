import { HOST_POLICY_SETTING_KEY } from '$tim/projects/host_policy.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import { createRunnerHost } from '$tim/db/host.js';
/**
 * The dispatch, sessions, and exit of managed launches. The preparation is a stub. The launch goes
 * to the real `RunnerLaunchHandler`, which starts a waiting process in place of `tim`.
 */
import { $, type Subprocess } from 'bun';
import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { RunnerTestServer, waitUntil, type TestRunner } from '#lib/test-utils/runner_connection.js';
import type { TimConfig } from '$tim/configSchema.js';
import { openDatabase } from '$tim/db/database.js';
import { listJobsForLaunch, recordJobStart } from '$tim/db/job.js';
import { getLaunchedChat } from '$tim/db/launched_chat.js';
import {
  getManagedLaunch,
  getManagedMachine,
  linkManagedMachineHost,
  listManagedMachines,
  setManagedMachinePhase,
  type ManagedPlanAction,
  updateManagedLaunch,
} from '$tim/db/managed_machine.js';
import { getPlanByUuid, nonSyncedUpsertPlan, type PlanRow } from '$tim/db/plan.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { setProjectHostLocation } from '$tim/db/project_host_location.js';
import type {
  SpawnDetachedTimProcess,
  SpawnDetachedTimProcessOptions,
} from '$tim/launch/spawn_process.js';
import { RunnerLaunchHandler } from '$tim/runner/launch_handler.js';
import {
  LAUNCH_STATUS_CAPABILITY,
  RUNNER_CAPABILITIES,
  type LaunchStatus,
} from '$tim/runner/protocol.js';

import { launchStandardAction } from '../plan_launch.js';
import { reserveLaunch, resetLaunchLockState } from '../launch_lock.js';
import { setManagedLaunchService } from '../session_context.js';
import { ChatLaunchError, launchChat, type LaunchChatRequest } from '../chat_launch.js';
import type { RemoteLaunchClientOptions } from '../remote_launch.js';
import { FAKE_ORGANIZATION, FAKE_TOKEN, FakeSprites } from './fake_sprites.test-helpers.js';
import {
  getManagedChatStatus,
  getManagedPlanLaunchStatus,
  ManagedLaunchService,
  type ManagedChatStatus,
} from './managed_launch_service.js';
import { retireRunner } from './runner_enrollment.js';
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
/** The project directory of the machines. */
let checkout: string;
let maxActiveMachines: number;
/** What the runners answer about a launch. Null is a runner of an older version. */
let runnerStatus: LaunchStatus | null;
/** The machines whose runner a recovery started again. */
let restored: string[];
/** The parent chats that got a child that did not start. */
let childEnded: string[];
/** Runs while a machine is in preparation. */
let duringPreparation: () => void | Promise<void>;
/** The notices to the web clients. */
let changes: number;

vi.mock('../init.js', () => ({ getServerContext: async () => ({ db, config: config() }) }));

const config = (): TimConfig =>
  ({
    managedMachines: {
      provider: 'sprites',
      runnerUrl: server.url,
      providers: { sprites: { maxActiveMachines } },
    },
  }) as TimConfig;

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
  const current = await server.connect(
    hostId,
    (message, runner) => {
      runners.set(hostId, runner);
      if (message.type === 'launch_request') void handler.handleLaunchRequest(message);
      if (message.type === 'get_action_config') void handler.handleGetActionConfig(message);
      if (message.type === 'launch_status_request') {
        const { requestId } = message;
        runner.send({ type: 'launch_status', requestId, status: runnerStatus! });
      }
    },
    RUNNER_CAPABILITIES.filter(
      (capability) => runnerStatus !== null || capability !== LAUNCH_STATUS_CAPABILITY
    )
  );
  runners.set(hostId, current);
  return current;
}

function startService(options: RemoteLaunchClientOptions = {}): void {
  server = new RunnerTestServer(db, {
    ...options,
    onSessionSync: () => service.handleSessionSync(),
    onDeliveryReport: (hostId, report) => service.applyDeliveryReport(hostId, report),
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
      onChildNotStarted: (parentChatId) => childEnded.push(parentChatId),
      onChanged: () => changes++,
      changeDelayMs: 20,
      preparation: {
        restoreRunner: async (machineId) => {
          restored.push(machineId);
          await connectRunner(getManagedMachine(db, machineId)!.host_id!);
        },
        prepare: async ({ machine }) => {
          await adapter.createMachine(machine.id);
          if (!machine.host_id) {
            server.addHost(machine.resource_name);
            linkManagedMachineHost(db, machine.id, machine.resource_name);
          }
          setProjectHostLocation(db, {
            projectId: machine.project_id!,
            hostId: machine.resource_name,
            path: checkout,
            state: 'ready',
          });
          await connectRunner(machine.resource_name);
          await duringPreparation();
        },
      },
    },
    adapter,
    'server'
  );
  setManagedLaunchService(service);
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
    checkout = process.cwd();
    maxActiveMachines = 5;
    runnerStatus = null;
    restored = [];
    duringPreparation = () => {};
    childEnded = [];
    changes = 0;
    resetLaunchLockState();
  });

  afterEach(async () => {
    service.stop();
    setManagedLaunchService(null);
    resetLaunchLockState();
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

  test('a chat without an origin gets the record of its project, without tools', async () => {
    startService();
    const { chatId } = await start();
    await waitForState(chatId, 'running');

    expect(launches[0].args).not.toContain('--session-tools');
    expect(getLaunchedChat(db, chatId)).toMatchObject({
      project_id: projectId,
      parent_chat_id: null,
      session_access: null,
    });
  });

  test('a policy change refuses a waiting child chat, and records its end', async () => {
    maxActiveMachines = 0;
    startService();
    const parentChatId = crypto.randomUUID();
    const { chatId } = await start({ origin: { parentChatId } });
    expect(status(chatId).state).toBe('queued');

    createRunnerHost(db, { hostId: 'fixed', name: 'Fixed' });
    setProjectSetting(db, projectId, HOST_POLICY_SETTING_KEY, {
      mode: 'required',
      hostId: 'fixed',
    });
    // The first call can give the tick of the start, which ran before the change.
    await service.tick();
    await service.tick();

    await waitForState(chatId, 'failed');
    expect(status(chatId).lastError).toContain('requires a specific host');
    expect(listManagedMachines(db)).toEqual([]);
    expect(launches).toEqual([]);
    expect(getLaunchedChat(db, chatId)).toMatchObject({
      parent_chat_id: parentChatId,
      host_id: null,
      ended_at: expect.any(String),
    });
    expect(childEnded).toEqual([parentChatId]);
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
    expect(status(chatId).lastError).toContain('The host could not start the launch');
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
    sprites.answerNext = { kind: 'POST /exec', status: 500, body: '' };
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

  test('refuses a chat ID that was used for other content', async () => {
    startService();
    const { chatId } = await start({ initialPrompt: 'One' });
    await expect(start({ chatId, initialPrompt: 'Two' })).rejects.toBeInstanceOf(ChatLaunchError);
  });

  test('close changes give one notice, also for a cancel and a new position', async () => {
    maxActiveMachines = 0;
    startService();
    await Bun.sleep(60);
    changes = 0;
    const first = await start();
    await start();
    await start();
    expect(changes).toBe(0);
    await waitUntil(() => changes === 1);

    service.cancelLaunch(first.chatId);
    await waitUntil(() => changes === 2);
    await Bun.sleep(60);
    expect(changes).toBe(2);
  });

  test('a repeated preparation starts its steps again', async () => {
    const releases: Array<() => void> = [];
    duringPreparation = () => new Promise<void>((resolve) => releases.push(resolve));
    startService();
    const { chatId } = await start();
    await waitUntil(() => releases.length === 1);
    updateManagedLaunch(db, chatId, { lastStep: 'runner_connected' });
    service.stop();

    createService();
    await waitUntil(() => releases.length === 2);
    expect(getManagedLaunch(db, chatId)!.last_step).toBeNull();
    releases[1]();
    await waitForState(chatId, 'running');
    expect(getManagedLaunch(db, chatId)!.last_step).toBe('session_started');
  });

  describe('delivery', () => {
    /** The delivery requests that the runners got. */
    const requests = (chatId: string): number =>
      [...runners.values()]
        .flatMap((runner) => runner.messages)
        .filter(
          (message) => message.type === 'launch_delivery_request' && message.requestId === chatId
        ).length;

    async function completeChat(request: Partial<LaunchChatRequest> = {}): Promise<string> {
      const { chatId } = await start(request);
      await waitForState(chatId, 'running');
      await killProcesses();
      await service.tick();
      await waitForState(chatId, 'completed');
      return chatId;
    }

    function report(chatId: string, publication: 'delivered' | 'failed', hostId = hostOf(chatId)) {
      runners.get(hostId)!.send({
        type: 'launch_delivery_report',
        requestId: chatId,
        publication:
          publication === 'failed'
            ? { status: 'failed', error: 'push rejected' }
            : { status: 'delivered' },
        results: { status: 'delivered' },
      });
    }

    test('asks the host after the exit, and records its report', async () => {
      maxActiveMachines = 1;
      startService();
      const chatId = await completeChat();
      await waitUntil(() => requests(chatId) > 0);

      report(chatId, 'failed');
      await waitUntil(() => status(chatId).deliveryStatus === 'failed');
      expect(status(chatId)).toMatchObject({
        publication: { status: 'failed', error: 'push rejected' },
        results: { status: 'delivered', error: null },
        machinePhase: 'needs_attention',
      });
      // A failed delivery is checked again, keeps the machine awake, and blocks the next launch.
      const machine = getManagedMachine(db, getManagedLaunch(db, chatId)!.machine_id!)!;
      await adapter.sleepMachine(machine.id);
      const sent = requests(chatId);
      await service.tick();
      await waitUntil(() => requests(chatId) > sent);
      expect(sprites.sprites.get(machine.resource_name)!.status).toBe('running');
      const next = await start();
      expect(status(next.chatId)).toMatchObject({ state: 'queued', position: 1 });
      await expect(adapter.deleteMachine(machine.id)).rejects.toThrow('undelivered work');
      expect(() => retireRunner({ db, hub: server.hub, machineId: machine.id })).toThrow(
        'undelivered work'
      );

      report(chatId, 'delivered');
      await waitUntil(() => status(chatId).deliveryStatus === 'delivered');
      // A late older report and a duplicate change nothing.
      report(chatId, 'failed');
      report(chatId, 'delivered');
      await Bun.sleep(100);
      expect(status(chatId).publication).toEqual({ status: 'delivered', error: null });
      // The confirmed delivery releases the machine, and the next launch gets it.
      await waitForState(next.chatId, 'running');
      expect(getManagedLaunch(db, next.chatId)!.machine_id).toBe(machine.id);
    });

    test('a cancelled launch in the middle of the queue never gets a machine', async () => {
      maxActiveMachines = 1;
      startService();
      const running = await start();
      await waitForState(running.chatId, 'running');
      const queued = [await start(), await start(), await start()].map(({ chatId }) => chatId);
      expect(queued.map((chatId) => status(chatId).position)).toEqual([1, 2, 3]);

      service.cancelLaunch(queued[1]);
      expect(queued.map((chatId) => status(chatId).position)).toEqual([1, null, 2]);
      expect(() => service.cancelLaunch(running.chatId)).toThrow('Only a queued launch');

      const finish = async (chatId: string): Promise<void> => {
        await killProcesses();
        await service.tick();
        await waitForState(chatId, 'completed');
        await waitUntil(() => requests(chatId) > 0);
        report(chatId, 'delivered');
      };
      await finish(running.chatId);
      await waitForState(queued[0], 'running');
      expect(status(queued[2])).toMatchObject({ state: 'queued', position: 1 });
      await finish(queued[0]);
      await waitForState(queued[2], 'running');

      expect(status(queued[1]).state).toBe('cancelled');
      expect(getManagedLaunch(db, queued[1])!.machine_id).toBeNull();
    });

    test('ignores a report of a different host', async () => {
      startService();
      const chatId = await completeChat();
      server.addHost('stranger');
      await connectRunner('stranger');
      report(chatId, 'delivered', 'stranger');
      await Bun.sleep(100);
      expect(status(chatId).deliveryStatus).toBe('pending');
    });

    test('asks again after a lost connection and after a server restart', async () => {
      startService();
      const chatId = await completeChat();
      const hostId = hostOf(chatId);
      await waitUntil(() => requests(chatId) > 0);
      await runners.get(hostId)!.close();
      await service.tick();
      expect(status(chatId)).toMatchObject({ state: 'completed', deliveryStatus: 'pending' });
      // A user check starts the stopped runner again.
      service.retryDelivery(chatId);
      await waitUntil(() => restored.length === 1 && server.hub.isOnline(hostId));

      let runner = await connectRunner(hostId);
      runner.send({ type: 'session_sync', sessionIds: [] });
      await waitUntil(() => requests(chatId) > 0);

      service.stop();
      createService();
      const before = requests(chatId);
      await service.tick();
      await waitUntil(() => requests(chatId) > before);
      runner = runners.get(hostId)!;
      report(chatId, 'delivered');
      await waitUntil(() => status(chatId).deliveryStatus === 'delivered');
      expect(launches).toHaveLength(1);
    });

    test('a user retry sends the request and starts nothing', async () => {
      startService();
      expect(() => service.retryDelivery(crypto.randomUUID())).toThrow('not found');
      const { chatId } = await start();
      await waitForState(chatId, 'running');
      expect(() => service.retryDelivery(chatId)).toThrow('Only a completed launch');
      await killProcesses();
      await service.tick();
      await waitUntil(() => requests(chatId) > 0);

      const before = requests(chatId);
      service.retryDelivery(chatId);
      await waitUntil(() => requests(chatId) === before + 1);
      expect(launches).toHaveLength(1);
      expect(listManagedMachines(db)).toHaveLength(1);
    });
  });

  describe('plan actions', () => {
    let planUuid: string;
    /** The plan after the last change of the test. The launches must not change it. */
    let planAfterSet: PlanRow | null;
    const planStatus = (requestId: string) => getManagedPlanLaunchStatus(db, requestId)!;
    const waitForPlan = (requestId: string, state: string): Promise<void> =>
      waitUntil(() => planStatus(requestId).state === state, 10_000);

    function setPlan(status: 'pending' | 'needs_review' | 'cancelled'): void {
      nonSyncedUpsertPlan(db, projectId, {
        uuid: planUuid,
        planId: 12,
        title: 'Plan',
        status,
        simple: true,
      });
      planAfterSet = getPlanByUuid(db, planUuid);
    }

    async function startPlan(action: ManagedPlanAction, requestId?: string): Promise<string> {
      const result = await launchStandardAction(action, planUuid, {
        managed: { provider: 'sprites', requestId },
      });
      if (result.status !== 'queued') throw new Error(JSON.stringify(result));
      expect(result).toMatchObject({ hostId: null, planId: 12 });
      return result.requestId;
    }

    /** Waits for the refusal, and checks that it started and changed nothing. */
    async function expectRefusal(requestId: string, text: string): Promise<void> {
      await waitForPlan(requestId, 'failed');
      expect(planStatus(requestId).lastError).toContain(text);
      expect(launches.filter(({ args }) => args[0] !== 'chat')).toEqual([]);
      expect(listJobsForLaunch(db, requestId)).toEqual([]);
      expect(getPlanByUuid(db, planUuid)).toEqual(planAfterSet);
    }

    beforeEach(async () => {
      planUuid = crypto.randomUUID();
      setPlan('pending');
      checkout = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tim-plan-launch-')));
      await $`git init -q && git remote add origin git@example.test:o/a.git`.cwd(checkout).quiet();
      await fs.mkdir(path.join(checkout, '.tim/config'), { recursive: true });
      await fs.writeFile(
        path.join(checkout, '.tim/config/tim.yml'),
        'proofGeneration:\n  instructions: Check it.\n'
      );
    });

    afterEach(async () => {
      await fs.rm(checkout, { recursive: true, force: true });
    });

    test.each<[ManagedPlanAction, 'pending' | 'needs_review', string[]]>([
      ['generate', 'pending', ['generate', '12', '--auto-workspace', '--no-terminal-input']],
      ['agent', 'pending', ['agent', '12', '--auto-workspace', '--no-terminal-input']],
      [
        'review',
        'needs_review',
        ['review', '12', '--auto-workspace', '--save-issues', '--no-autofix'],
      ],
      ['proof', 'needs_review', ['proof', '12', '--auto-workspace', '--no-terminal-input']],
    ])('%s runs with its identity, and its session and job', async (action, state, args) => {
      setPlan(state);
      startService();
      const requestId = await startPlan(action);
      await waitForPlan(requestId, 'running');
      expect(launches).toHaveLength(1);
      expect(launches[0]).toMatchObject({ args, cwd: checkout, planId: 12 });
      expect(launches[0].envOverrides).toMatchObject({ TIM_LAUNCH_REQUEST_ID: requestId });
      expect(getLaunchedChat(db, requestId)).toBeNull();

      const hostId = hostOf(requestId);
      const runner = runners.get(hostId)!;
      const open = (sessionId: string, launchRequestId: string): void => {
        runner.send({ type: 'session_open', sessionId });
        runner.send({
          type: 'session_frame',
          sessionId,
          frame: {
            type: 'session_info',
            command: action,
            interactive: true,
            sessionId,
            launchRequestId,
            planId: 12,
            planUuid,
          },
        });
      };
      open('other', crypto.randomUUID());
      open('own', requestId);
      await waitUntil(() => planStatus(requestId).sessionId === `${hostId}:own`);

      const jobId = recordJobStart(db, { jobType: action, projectId, launchRequestId: requestId });
      const [{ uuid }] = listJobsForLaunch(db, requestId);
      await service.tick();
      expect(getManagedLaunch(db, requestId)).toMatchObject({ job_uuid: uuid, state: 'running' });
      // The work is busy for each other launch.
      expect(await launchStandardAction(action, planUuid)).toMatchObject({
        status: 'already_running',
        connectionId: `${hostId}:own`,
      });

      db.prepare("UPDATE job SET status = 'completed' WHERE id = ?").run(jobId);
      await service.tick();
      expect(planStatus(requestId)).toEqual({
        requestId,
        planUuid,
        action,
        jobUuid: uuid,
        sessionId: `${hostId}:own`,
        state: 'completed',
        position: null,
        lastError: null,
        deliveryStatus: 'pending',
        publication: { status: 'pending', error: null },
        results: { status: 'pending', error: null },
        machinePhase: 'finishing',
      });
    });

    test('results of an agent run are not delivered before the server has its job', async () => {
      startService();
      const requestId = await startPlan('agent');
      await waitForPlan(requestId, 'running');
      await killProcesses();
      await service.tick();
      expect(planStatus(requestId).state).toBe('completed');
      const done = { status: 'delivered' } as const;
      const report = (): void =>
        service.applyDeliveryReport(hostOf(requestId), {
          type: 'launch_delivery_report',
          requestId,
          publication: { status: 'not_required' },
          results: done,
        });

      report();
      expect(planStatus(requestId)).toMatchObject({
        deliveryStatus: 'pending',
        publication: { status: 'not_required' },
        results: { status: 'pending', error: 'The server does not have the final job record yet' },
      });

      const jobId = recordJobStart(db, { jobType: 'agent', projectId, launchRequestId: requestId });
      report();
      expect(planStatus(requestId).results.status).toBe('pending');
      db.prepare("UPDATE job SET status = 'failed' WHERE id = ?").run(jobId);
      report();
      expect(planStatus(requestId)).toMatchObject({
        deliveryStatus: 'delivered',
        results: { status: 'delivered', error: null },
      });
    });

    test('a plan that is cancelled in the queue starts nothing', async () => {
      maxActiveMachines = 1;
      startService();
      const { chatId } = await start({ projectId: otherProjectId });
      await waitForState(chatId, 'running');
      const requestId = await startPlan('agent');
      expect(planStatus(requestId)).toMatchObject({ state: 'queued', position: 1 });

      setPlan('cancelled');
      setManagedMachinePhase(db, getManagedLaunch(db, chatId)!.machine_id!, 'destroyed');
      await service.tick();
      await expectRefusal(requestId, 'The plan is cancelled');
      expect(getManagedLaunch(db, requestId)!.machine_id).toBeNull();
      expect(listManagedMachines(db)).toHaveLength(1);
    });

    test('a plan that changes during the preparation is not dispatched', async () => {
      duringPreparation = () => setPlan('needs_review');
      startService();
      const requestId = await startPlan('agent');
      await expectRefusal(requestId, 'not eligible for agent');
      await waitUntil(() => planStatus(requestId).machinePhase === 'destroyed', 10_000);
    });

    test('other work that takes the plan during the preparation stops the launch', async () => {
      // `reserveLaunch` refuses this normally. A reservation of the linked work shows the check.
      duringPreparation = () => {
        db.prepare("UPDATE managed_launch SET state = 'cancelled'").run();
        const reserved = reserveLaunch(db, { command: 'rebase', planUuids: [planUuid] });
        db.prepare("UPDATE managed_launch SET state = 'assigned'").run();
        expect(reserved.ok).toBe(true);
      };
      startService();
      await expectRefusal(await startPlan('agent'), 'A "rebase" launch is starting');
    });

    test('proof needs the configuration of the machine', async () => {
      setPlan('needs_review');
      await fs.rm(path.join(checkout, '.tim'), { recursive: true });
      startService();
      await expectRefusal(await startPlan('proof'), 'Proof generation is not configured');
    });

    test('a refusal of the runner fails the launch', async () => {
      await $`git remote set-url origin git@example.test:o/other.git`.cwd(checkout).quiet();
      startService();
      await expectRefusal(await startPlan('agent'), 'is not a checkout of project');
    });

    test('a lost connection before the answer starts one process', async () => {
      startService();
      answering = false;
      const requestId = await startPlan('agent');
      await waitUntil(() => launches.length === 1, 10_000);
      expect(planStatus(requestId).state).toBe('unknown');
      // The uncertain launch keeps the plan.
      expect(await launchStandardAction('agent', planUuid)).toMatchObject({
        status: 'already_running',
        message: expect.stringContaining('is not known yet'),
      });
      const hostId = hostOf(requestId);
      await runners.get(hostId)!.close();
      answering = true;
      await connectRunner(hostId);
      await waitForPlan(requestId, 'running');

      // A repeated request also starts nothing.
      expect(await startPlan('agent', requestId)).toBe(requestId);
      await service.tick();
      expect(launches).toHaveLength(1);
    });
  });
});
