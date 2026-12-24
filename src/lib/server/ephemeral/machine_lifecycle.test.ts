/**
 * Release, sleep, recovery, deletion, and provider comparison of managed machines, with the real
 * launch service, the fake provider, and a fake runner. The preparation is a stub.
 */
import type { Subprocess } from 'bun';
import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { RunnerTestServer, waitUntil, type TestRunner } from '#lib/test-utils/runner_connection.js';
import type { TimConfig } from '$tim/configSchema.js';
import { openDatabase } from '$tim/db/database.js';
import { createRunnerHost, getHost } from '$tim/db/host.js';
import { recordJobStart } from '$tim/db/job.js';
import {
  assignManagedLaunch,
  enqueueManagedLaunch,
  getManagedLaunch,
  getManagedMachine,
  linkManagedMachineHost,
  listManagedMachines,
  setManagedMachinePhase,
  type ManagedMachine,
} from '$tim/db/managed_machine.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { getProjectHostLocation, setProjectHostLocation } from '$tim/db/project_host_location.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import { HOST_POLICY_SETTING_KEY } from '$tim/projects/host_policy.js';
import {
  RUNNER_CAPABILITIES,
  type LaunchStatus,
  type ServerToRunnerMessage,
} from '$tim/runner/protocol.js';

import { FAKE_ORGANIZATION, FAKE_TOKEN, FakeSprites } from './fake_sprites.test-helpers.js';
import { ManagedLaunchService } from './managed_launch_service.js';
import { SpritesAdapter } from './sprites_adapter.js';
import { SpritesClient } from './sprites_client.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

let db: Database;
let sprites: FakeSprites;
let adapter: SpritesAdapter;
let server: RunnerTestServer;
let service: ManagedLaunchService;
let projectId: number;
let otherProjectId: number;
let clockOffset: number;
let settings: { maxActiveMachines: number; idleMinutes?: number; sleepRetentionHours?: number };
let runners: Map<string, TestRunner>;
let tokens: Map<string, string>;
let processes: Map<string, Subprocess>;
let restored: string[];
let restoreFails: boolean;
/** What a runner answers to a launch. `silent` gives no answer. */
let launchAnswer: 'started' | 'silent';
let runnerStatus: LaunchStatus;
let duringPreparation: (machine: ManagedMachine) => void | Promise<void>;

const now = (): number => Date.now() + clockOffset;
const advance = (ms: number): void => void (clockOffset += ms);

const config = (): TimConfig =>
  ({
    managedMachines: {
      provider: 'sprites',
      runnerUrl: server.url,
      providers: { sprites: settings },
    },
  }) as TimConfig;

function answer(hostId: string, message: ServerToRunnerMessage, runner: TestRunner): void {
  runners.set(hostId, runner);
  if (message.type === 'launch_status_request') {
    runner.send({ type: 'launch_status', requestId: message.requestId, status: runnerStatus });
  }
  if (message.type !== 'launch_request') return;
  const { requestId } = message;
  processes.set(
    requestId,
    Bun.spawn(['sleep', '120'], { env: { TIM_LAUNCH_REQUEST_ID: requestId } })
  );
  if (launchAnswer === 'started') runner.send({ type: 'launch_result', requestId, ok: true });
}

async function connectRunner(hostId: string): Promise<void> {
  const runner = await server.connect(
    hostId,
    (message, current) => answer(hostId, message, current),
    RUNNER_CAPABILITIES
  );
  runners.set(hostId, runner);
}

function createService(): void {
  service = new ManagedLaunchService(
    {
      db,
      config: config(),
      hub: server.hub,
      client: server.client,
      manager: server.manager,
      tickIntervalMs: HOUR,
      exitCheckDelayMs: 50,
      now,
      preparation: {
        restoreRunner: async (machineId) => {
          restored.push(machineId);
          if (restoreFails) throw new Error('provider secret text');
          await connectRunner(getManagedMachine(db, machineId)!.host_id!);
        },
        prepare: async ({ machine }) => {
          if (machine.phase === 'idle' || machine.phase === 'hibernated') {
            setManagedMachinePhase(db, machine.id, 'setup');
          }
          const info = await adapter.createMachine(machine.id);
          if (info.state !== 'running') await adapter.wakeMachine(machine.id);
          const hostId = machine.resource_name;
          if (!machine.host_id) {
            tokens.set(hostId, server.addHost(hostId));
            linkManagedMachineHost(db, machine.id, hostId);
          }
          setProjectHostLocation(db, {
            projectId: machine.project_id!,
            hostId,
            path: process.cwd(),
            state: 'ready',
          });
          if (!server.hub.isOnline(hostId)) await connectRunner(hostId);
          await duringPreparation(machine);
        },
      },
    },
    adapter,
    'server'
  );
  service.start();
}

/** Stops the service, and makes a new one on the same database, as a server restart does. */
async function restart(): Promise<void> {
  service.stop();
  createService();
  await service.tick();
}

function enqueue(project: number = projectId): string {
  const requestId = crypto.randomUUID();
  service.enqueueLaunch({
    requestId,
    projectId: project,
    target: { kind: 'project_chat' },
    request: {},
  });
  return requestId;
}

const launch = (requestId: string) => getManagedLaunch(db, requestId)!;
const machineOf = (requestId: string): ManagedMachine =>
  getManagedMachine(db, launch(requestId).machine_id!)!;
const spriteOf = (requestId: string) => sprites.sprites.get(machineOf(requestId).resource_name)!;
const phaseOf = (requestId: string): string => machineOf(requestId).phase;
const waitForState = (requestId: string, state: string): Promise<void> =>
  waitUntil(() => launch(requestId).state === state, 10_000);

async function run(project?: number): Promise<string> {
  const requestId = enqueue(project);
  await waitForState(requestId, 'running');
  return requestId;
}

/** Ends a running launch. Its delivery is then pending. */
async function complete(requestId: string): Promise<void> {
  const jobId = recordJobStart(db, {
    jobType: 'agent',
    projectId: launch(requestId).project_id!,
    launchRequestId: requestId,
  });
  db.prepare("UPDATE job SET status = 'completed' WHERE id = ?").run(jobId);
  processes.get(requestId)?.kill('SIGKILL');
  await service.tick();
  await waitForState(requestId, 'completed');
}

function report(requestId: string, publication: 'delivered' | 'failed'): void {
  service.applyDeliveryReport(machineOf(requestId).host_id!, {
    type: 'launch_delivery_report',
    requestId,
    publication: { status: publication },
    results: { status: 'delivered' },
  });
}

/** Makes the eligibility check refuse the launches of the project. */
function requireFixedHost(): void {
  createRunnerHost(db, { hostId: 'fixed', name: 'Fixed' });
  setProjectSetting(db, projectId, HOST_POLICY_SETTING_KEY, { mode: 'required', hostId: 'fixed' });
}

async function finish(requestId: string): Promise<void> {
  await complete(requestId);
  report(requestId, 'delivered');
}

async function sleepAfterIdle(requestId: string): Promise<void> {
  advance(6 * MINUTE);
  await service.tick();
  expect(phaseOf(requestId)).toBe('hibernated');
}

const deadlineIn = (value: string | null): number => Date.parse(value!) - now();

describe.skipIf(process.platform !== 'linux')(
  'managed machine lifecycle',
  { timeout: 30_000 },
  () => {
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
        pollIntervalMs: 20,
      });
      clockOffset = 0;
      settings = { maxActiveMachines: 5 };
      runners = new Map();
      tokens = new Map();
      processes = new Map();
      restored = [];
      restoreFails = false;
      launchAnswer = 'started';
      runnerStatus = 'running';
      duringPreparation = () => {};
      server = new RunnerTestServer(db, {
        launchTimeoutMs: 200,
        onUnclaimedResult: (hostId, requestId, result) =>
          service.applyRemoteResult(hostId, requestId, result),
      });
      createService();
    });

    afterEach(async () => {
      service.stop();
      server.stop();
      for (const child of processes.values()) child.kill('SIGKILL');
      await sprites.stop();
      db.close(false);
    });

    test('releases a machine only after its delivery, and keeps the deadlines over a restart', async () => {
      const id = await run();
      await complete(id);
      expect(phaseOf(id)).toBe('finishing');

      report(id, 'delivered');
      expect(phaseOf(id)).toBe('idle');
      // The default idle period.
      expect(deadlineIn(machineOf(id).idle_deadline_at)).toBeGreaterThan(4.9 * MINUTE);
      expect(deadlineIn(machineOf(id).idle_deadline_at)).toBeLessThanOrEqual(5 * MINUTE);

      const lease = sprites.leases.get(machineOf(id).resource_name)!;
      await Bun.sleep(10);
      await restart();
      expect(phaseOf(id)).toBe('idle');
      expect(sprites.leases.get(machineOf(id).resource_name)!).toBeGreaterThan(lease);

      await sleepAfterIdle(id);
      expect(spriteOf(id).status).toBe('suspended');
      expect(deadlineIn(machineOf(id).deletion_deadline_at)).toBeGreaterThan(23.9 * HOUR);
      await restart();
      advance(23 * HOUR);
      await service.tick();
      expect(phaseOf(id)).toBe('hibernated');
      advance(2 * HOUR);
      await service.tick();
      expect(phaseOf(id)).toBe('destroyed');
    });

    test('uses the configured periods', async () => {
      settings = { maxActiveMachines: 5, idleMinutes: 30, sleepRetentionHours: 2 };
      await restart();
      const id = await run();
      await finish(id);
      advance(29 * MINUTE);
      await service.tick();
      expect(phaseOf(id)).toBe('idle');
      advance(2 * MINUTE);
      await service.tick();
      expect(phaseOf(id)).toBe('hibernated');
      expect(deadlineIn(machineOf(id).deletion_deadline_at)).toBeLessThanOrEqual(2 * HOUR);
    });

    test('records an idle machine that sleeps already, and does not wake it', async () => {
      const id = await run();
      await finish(id);
      await adapter.sleepMachine(machineOf(id).id);
      await service.tick();
      expect(phaseOf(id)).toBe('hibernated');
      expect(spriteOf(id).status).toBe('suspended');
    });

    test('a failed sleep keeps the slot, and a confirmed one frees it', async () => {
      settings.maxActiveMachines = 1;
      await restart();
      const id = await run();
      await finish(id);
      const waiting = enqueue(otherProjectId);
      sprites.answerNext = { kind: 'POST /suspend', status: 403, body: 'provider secret text' };
      advance(6 * MINUTE);
      await service.tick();
      expect(machineOf(id)).toMatchObject({
        phase: 'idle',
        last_error: expect.stringContaining('could not put the machine to sleep'),
      });
      expect(launch(waiting).state).toBe('queued');

      await service.tick();
      expect(machineOf(id)).toMatchObject({ phase: 'hibernated', last_error: null });
      await waitForState(waiting, 'running');
      expect(launch(waiting).machine_id).not.toBe(launch(id).machine_id);
    });

    test('a second session is not stopped by the old idle deadline', async () => {
      const first = await run();
      await finish(first);
      const second = await run();
      expect(launch(second).machine_id).toBe(launch(first).machine_id);
      expect(machineOf(second).idle_deadline_at).toBeNull();

      advance(10 * MINUTE);
      await service.tick();
      expect(phaseOf(second)).toBe('online');
      expect(spriteOf(second).status).toBe('running');

      await finish(second);
      expect(deadlineIn(machineOf(second).idle_deadline_at)).toBeGreaterThan(4.9 * MINUTE);
    });

    test('a launch during a sleep gets an awake and prepared machine', async () => {
      const first = await run();
      await finish(first);
      sprites.suspendDelay = 20;
      advance(6 * MINUTE);
      const tick = service.tick();
      await waitUntil(() => sprites.requests.some(({ path }) => path.endsWith('/suspend')));
      const second = enqueue();
      expect(launch(second).machine_id).toBe(launch(first).machine_id);

      await tick;
      await waitForState(second, 'running');
      expect(phaseOf(second)).toBe('online');
      expect(spriteOf(second).status).toBe('running');
    });

    test.each(['suspended', 'cold'])(
      'only the same project wakes a %s machine, and its deadline is removed',
      async (sleepState) => {
        sprites.suspendStatus = sleepState;
        const first = await run();
        await finish(first);
        await sleepAfterIdle(first);

        const other = await run(otherProjectId);
        expect(launch(other).machine_id).not.toBe(launch(first).machine_id);
        const second = await run();
        expect(launch(second).machine_id).toBe(launch(first).machine_id);
        expect(machineOf(second)).toMatchObject({ phase: 'online', deletion_deadline_at: null });
        expect(spriteOf(second).status).toBe('running');
      }
    );

    test('a refused launch leaves a reused machine idle', async () => {
      const first = await run();
      await finish(first);
      duringPreparation = () => requireFixedHost();
      const second = enqueue();
      await waitForState(second, 'failed');
      expect(machineOf(second)).toMatchObject({
        id: launch(first).machine_id,
        phase: 'idle',
        last_error: null,
        idle_deadline_at: expect.any(String),
      });
    });

    test('a refusal before the wake leaves the machine asleep with a new deadline', async () => {
      const first = await run();
      await finish(first);
      await sleepAfterIdle(first);
      const deadline = machineOf(first).deletion_deadline_at!;
      service.stop();
      const second = crypto.randomUUID();
      enqueueManagedLaunch(db, {
        requestId: second,
        provider: 'sprites',
        projectId,
        target: { kind: 'project_chat' },
        request: {},
      });
      assignManagedLaunch(db, second, launch(first).machine_id!);
      requireFixedHost();
      advance(HOUR);
      createService();

      await waitForState(second, 'failed');
      expect(phaseOf(second)).toBe('hibernated');
      expect(Date.parse(machineOf(second).deletion_deadline_at!)).toBeGreaterThan(
        Date.parse(deadline)
      );
      expect(spriteOf(second).status).toBe('suspended');
    });

    test('a machine with a failed preparation sleeps with its error, and is not used again', async () => {
      const first = await run();
      await finish(first);
      duringPreparation = () => {
        throw new Error('No setup');
      };
      const second = enqueue();
      await waitForState(second, 'failed');
      expect(phaseOf(second)).toBe('needs_attention');
      await service.tick();
      expect(machineOf(second)).toMatchObject({
        phase: 'hibernated',
        last_error: 'No setup',
        deletion_deadline_at: expect.any(String),
      });

      duringPreparation = () => {};
      const third = await run();
      expect(launch(third).machine_id).not.toBe(launch(first).machine_id);
      advance(2 * DAY);
      await service.tick();
      expect(phaseOf(second)).toBe('destroyed');
    });

    test('removes a setup that never ended', async () => {
      // The first check of the service ends.
      await service.tick();
      const machine = adapter.registerMachine(projectId);
      await adapter.createMachine(machine.id);
      setManagedMachinePhase(db, machine.id, 'setup');
      await service.tick();
      expect(getManagedMachine(db, machine.id)!.phase).toBe('destroyed');
      expect(sprites.sprites.has(machine.resource_name)).toBe(false);
    });

    test.each([
      ['delivered too late', 'failed' as const, 6 * MINUTE],
      ['still pending', null, 61 * MINUTE],
    ])('a machine with work %s sleeps and is never deleted', async (_name, outcome, window) => {
      const id = await run();
      await complete(id);
      if (outcome) report(id, outcome);
      advance(window - 2 * MINUTE);
      await service.tick();
      expect(spriteOf(id).status).toBe('running');

      advance(3 * MINUTE);
      await service.tick();
      expect(machineOf(id)).toMatchObject({ phase: 'hibernated', deletion_deadline_at: null });
      advance(30 * DAY);
      await service.tick();
      expect(machineOf(id).phase).toBe('hibernated');
      expect(spriteOf(id).status).toBe('suspended');
      await runners.get(machineOf(id).host_id!)!.close();
      server.hub.cleanupEphemeralHosts();
      expect(getHost(db, machineOf(id).host_id!)).not.toBeNull();
      // It is not reused.
      const next = await run();
      expect(launch(next).machine_id).not.toBe(launch(id).machine_id);
    });

    test('a late confirmation gives a sleeping machine a deletion deadline', async () => {
      const id = await run();
      await complete(id);
      report(id, 'failed');
      advance(6 * MINUTE);
      await service.tick();
      expect(phaseOf(id)).toBe('hibernated');

      report(id, 'delivered');
      await service.tick();
      expect(machineOf(id)).toMatchObject({
        phase: 'hibernated',
        last_error: null,
        deletion_deadline_at: expect.any(String),
      });
    });

    test('a user check wakes the machine, starts one runner, and releases it', async () => {
      settings.maxActiveMachines = 1;
      await restart();
      const id = await run();
      await complete(id);
      report(id, 'failed');
      advance(6 * MINUTE);
      await service.tick();
      const hostId = machineOf(id).host_id!;
      await runners.get(hostId)!.close();

      const other = await run(otherProjectId);
      expect(() => service.retryDelivery(id)).toThrow('All managed machines are in use');
      expect(phaseOf(id)).toBe('hibernated');
      await finish(other);
      await sleepAfterIdle(other);

      service.retryDelivery(id);
      service.retryDelivery(id);
      expect(phaseOf(id)).toBe('finishing');
      await waitUntil(() => server.hub.isOnline(hostId));
      await waitUntil(() =>
        runners.get(hostId)!.messages.some(({ type }) => type === 'launch_delivery_request')
      );
      expect(restored).toEqual([launch(id).machine_id]);
      expect(spriteOf(id).status).toBe('running');
      report(id, 'delivered');
      await service.tick();
      expect(phaseOf(id)).toBe('idle');
      expect(launch(id).state).toBe('completed');
    });

    test('a failed recovery records a safe error', async () => {
      const id = await run();
      await complete(id);
      report(id, 'failed');
      await runners.get(machineOf(id).host_id!)!.close();
      restoreFails = true;
      service.retryDelivery(id);
      await waitUntil(() => phaseOf(id) === 'needs_attention' && machineOf(id).last_error !== null);
      await waitUntil(() => machineOf(id).last_error!.includes('start its runner again'));
      expect(machineOf(id).last_error).not.toContain('provider secret text');
    });

    test('starts a runner again only after a long loss of the connection or a cold start', async () => {
      const id = await run();
      const hostId = machineOf(id).host_id!;
      await runners.get(hostId)!.close();
      await service.tick();
      advance(MINUTE);
      await service.tick();
      await connectRunner(hostId);
      await service.tick();
      advance(5 * MINUTE);
      await service.tick();
      expect(restored).toEqual([]);

      await runners.get(hostId)!.close();
      await service.tick();
      expect(restored).toEqual([]);
      advance(3 * MINUTE);
      await service.tick();
      await waitUntil(() => server.hub.isOnline(hostId));
      expect(restored).toEqual([launch(id).machine_id]);
      expect(phaseOf(id)).toBe('online');
      expect(launch(id).state).toBe('running');

      sprites.suspendStatus = 'cold';
      await adapter.sleepMachine(machineOf(id).id);
      await service.tick();
      await waitUntil(() => restored.length === 2);
      expect(spriteOf(id).status).toBe('running');
    });

    test.each([
      ['running', 'running', 'online'],
      ['ended', 'completed', 'finishing'],
      ['starting', 'unknown', 'online'],
      // The next check can already have put the broken machine to sleep.
      ['not_recorded', 'failed', 'needs_attention|hibernated'],
    ] as const)(
      'an uncertain launch that the runner reports as %s',
      async (answered, state, phase) => {
        launchAnswer = 'silent';
        const id = enqueue();
        await waitUntil(() => launch(id).last_error !== null, 10_000);
        expect(launch(id).state).toBe('unknown');
        if (answered !== 'running') processes.get(id)!.kill('SIGKILL');
        runnerStatus = answered;

        await restart();
        await waitUntil(() => launch(id).state === state);
        await Bun.sleep(50);
        expect(launch(id).state).toBe(state);
        expect(phaseOf(id)).toMatch(new RegExp(`^(${phase})$`));
        expect(processes.size).toBe(1);
      }
    );

    test('does not complete an ended launch while its process runs, or after a failed check', async () => {
      launchAnswer = 'silent';
      const id = enqueue();
      await waitUntil(() => launch(id).last_error !== null, 10_000);
      runnerStatus = 'ended';
      sprites.answerNext = { kind: 'POST /exec', status: 500, body: '' };

      await restart();
      await waitUntil(() => sprites.answerNext === null);
      await Bun.sleep(100);
      expect(launch(id).state).toBe('unknown');

      await service.tick();
      await waitForState(id, 'running');
      expect(phaseOf(id)).toBe('online');
    });

    test('recovers an interrupted delivery after the server was down for a long time', async () => {
      const id = await run();
      await complete(id);
      const hostId = machineOf(id).host_id!;
      service.stop();
      await runners.get(hostId)!.close();
      sprites.suspendStatus = 'cold';
      await adapter.sleepMachine(machineOf(id).id);
      advance(10 * HOUR);

      await restart();
      await waitUntil(() => server.hub.isOnline(hostId));
      await waitUntil(() =>
        runners.get(hostId)!.messages.some(({ type }) => type === 'launch_delivery_request')
      );
      expect(spriteOf(id).status).toBe('running');
      expect(restored).toEqual([launch(id).machine_id]);
      report(id, 'delivered');
      await service.tick();
      expect(phaseOf(id)).toBe('idle');
    });

    test('puts an undelivered machine to sleep one full period after a restart', async () => {
      const id = await run();
      await complete(id);
      service.stop();
      advance(10 * HOUR);
      await restart();
      advance(59 * MINUTE);
      await service.tick();
      expect(phaseOf(id)).toBe('finishing');
      advance(2 * MINUTE);
      await service.tick();
      expect(machineOf(id)).toMatchObject({ phase: 'hibernated', deletion_deadline_at: null });
    });

    test('deletes a sleeping machine at its deadline, also after a failure and a restart', async () => {
      const id = await run();
      await finish(id);
      await sleepAfterIdle(id);
      const { resource_name, host_id } = machineOf(id);
      const token = tokens.get(host_id!)!;
      expect(server.hub.authenticateToken(token).status).toBe('valid');

      advance(25 * HOUR);
      sprites.answerNext = { kind: 'DELETE /', status: 403, body: 'provider secret text' };
      await service.tick();
      expect(machineOf(id)).toMatchObject({
        phase: 'destroying',
        last_error: expect.stringContaining('could not delete'),
      });
      expect(server.hub.authenticateToken(token).status).toBe('revoked');
      expect(getProjectHostLocation(db, projectId, host_id!)).toBeNull();

      await restart();
      expect(machineOf(id).phase).toBe('destroyed');
      expect(sprites.sprites.has(resource_name)).toBe(false);
      expect(getHost(db, host_id!)).not.toBeNull();
      expect(launch(id)).toMatchObject({ state: 'completed', delivery_status: 'delivered' });
    });

    describe('provider comparison', () => {
      const later = async (): Promise<void> => {
        advance(11 * MINUTE);
        await service.tick();
      };

      test('never changes a Sprite without a machine record', async () => {
        const id = await run();
        const own = spriteOf(id);
        sprites.add({ name: 'unrelated' });
        const unregistered = `${own.name.slice(0, 13)}unregistered`;
        sprites.add({ name: unregistered, labels: [own.labels[0]] });
        await later();
        expect(sprites.sprites.has('unrelated')).toBe(true);
        expect(sprites.sprites.has(unregistered)).toBe(true);
      });

      test('deletes a resource that was created after its machine was removed', async () => {
        const id = await run();
        await finish(id);
        const { id: machineId, resource_name } = machineOf(id);
        setManagedMachinePhase(db, machineId, 'destroyed');
        await later();
        expect(sprites.sprites.has(resource_name)).toBe(false);
      });

      test('puts a sleeping machine that runs again back to sleep', async () => {
        const id = await run();
        await finish(id);
        await sleepAfterIdle(id);
        spriteOf(id).status = 'running';
        await later();
        expect(spriteOf(id).status).toBe('suspended');
        expect(phaseOf(id)).toBe('hibernated');
      });

      test('records the loss of an absent resource and its work', async () => {
        const running = await run();
        const jobId = recordJobStart(db, {
          jobType: 'agent',
          projectId,
          launchRequestId: running,
        });
        db.prepare('UPDATE job SET host_id = ? WHERE id = ?').run(
          machineOf(running).host_id,
          jobId
        );
        const undelivered = await run(otherProjectId);
        await complete(undelivered);
        sprites.sprites.clear();
        await later();

        for (const id of [running, undelivered]) {
          expect(phaseOf(id)).toBe('destroyed');
          expect(launch(id)).toMatchObject({
            delivery_status: 'failed',
            last_error: expect.stringContaining('is lost'),
          });
          const hostId = machineOf(id).host_id!;
          expect(getHost(db, hostId)!.revoked_at).not.toBeNull();
          expect(getProjectHostLocation(db, launch(id).project_id!, hostId)).toBeNull();
        }
        expect(launch(running).state).toBe('failed');
        expect(db.prepare('SELECT status FROM job WHERE id = ?').get(jobId)).toEqual({
          status: 'failed',
        });
        expect(launch(undelivered).state).toBe('completed');
        expect(() => service.retryDelivery(undelivered)).toThrow('was removed');
      });

      test('records the loss of an idle machine without work', async () => {
        const id = await run();
        await finish(id);
        sprites.sprites.clear();
        await service.tick();
        expect(phaseOf(id)).toBe('destroyed');
        expect(launch(id).delivery_status).toBe('delivered');
        expect(listManagedMachines(db)).toHaveLength(1);
      });

      test.each([
        ['a failed list', { kind: 'GET /', status: 500, body: '' }, FAKE_ORGANIZATION],
        ['a token of a different organization', null, 'other-org'],
      ])('changes nothing after %s', async (_name, answerNext, organization) => {
        const id = await run();
        await complete(id);
        const before = machineOf(id);
        sprites.organization = organization;
        sprites.answerNext = answerNext;
        await later();
        expect(machineOf(id)).toMatchObject({ phase: before.phase, host_id: before.host_id });
        expect(launch(id)).toMatchObject({ state: 'completed', delivery_status: 'pending' });
      });
    });
  }
);
