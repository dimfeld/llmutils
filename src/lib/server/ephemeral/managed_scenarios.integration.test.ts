/**
 * The scenarios of managed machines from the choice of the user to the deletion of the machines,
 * with the default limits and periods. It uses the fake provider, one set of files for each fake
 * machine, real preparation steps, `tim runner`, `tim chat`, and session relay, and a controlled
 * clock.
 */
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { waitUntil } from '#lib/test-utils/runner_connection.js';
import {
  countActiveManagedMachines,
  getManagedLaunch,
  getManagedMachine,
  listManagedMachines,
  type ManagedMachine,
} from '$tim/db/managed_machine.js';
import { setProjectHostLocation } from '$tim/db/project_host_location.js';
import { setProjectHostPolicy } from '$tim/projects/host_policy.js';
import { RunnerLaunchHandler } from '$tim/runner/launch_handler.js';

import { launchChat, type LaunchChatRequest, type LaunchChatResult } from '../chat_launch.js';
import { getManagedOverview } from '../managed_status.js';
import { getManagedChatStatus, type ManagedLaunchService } from './managed_launch_service.js';
import {
  createManagedServiceFixture,
  type ManagedServiceFixture,
} from './managed_service_fixture.test-helpers.js';

const CLAUDE_FIXTURE = path.resolve(
  'src/tim/executors/claude_code/test-fixtures/stream-json-claude-fixture.mjs'
);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let fixture: ManagedServiceFixture;
let service: ManagedLaunchService;

const db = () => fixture.guest.db;
const status = (chatId: string) => getManagedChatStatus(db(), chatId)!;
const now = (): number => Date.now() + fixture.clock.offset;

const start = (request: Partial<LaunchChatRequest> = {}): Promise<LaunchChatResult> =>
  launchChat(
    { projectId: fixture.guest.projectId, executor: 'claude', initialPrompt: 'Hello', ...request },
    {
      db: db(),
      config: fixture.config,
      hub: fixture.server.hub,
      remoteLaunchClient: fixture.server.client,
      managedLaunches: service,
    }
  );

/** The machines of the launches. The first machine of the fixture is destroyed from the start. */
const machines = (): ManagedMachine[] =>
  listManagedMachines(db()).filter((machine) => machine.id !== fixture.guest.machineId);

const sessionOf = (chatId: string) =>
  [...fixture.server.manager.getStoredSessions()].find(
    (session) => session.sessionInfo.projectChatId === chatId && session.status === 'active'
  );

/** Waits for a condition of the service, which the test has to tick. */
async function tickUntil(what: string, condition: () => boolean): Promise<void> {
  for (let i = 0; i < 600 && !condition(); i++) {
    await service.tick();
    expect(countActiveManagedMachines(db(), 'sprites')).toBeLessThanOrEqual(3);
    await Bun.sleep(100);
  }
  expect(condition(), what).toBe(true);
}

/** Waits until the chats run, each with its session. */
async function waitForSessions(...chatIds: string[]): Promise<void> {
  await tickUntil(`sessions of ${chatIds.join(', ')}`, () =>
    chatIds.every((id) => status(id).state === 'running' && sessionOf(id) !== undefined)
  );
}

/** Ends the session of a chat, and waits for the confirmed delivery. */
async function finish(chatId: string): Promise<void> {
  expect(fixture.server.manager.endSession(sessionOf(chatId)!.connectionId)).toBe(true);
  await tickUntil(
    `delivery of ${chatId}`,
    () =>
      status(chatId).state === 'completed' &&
      ['delivered', 'not_required'].includes(status(chatId).deliveryStatus)
  );
}

describe.skipIf(process.platform !== 'linux')('managed machine scenarios', () => {
  beforeEach(async () => {
    fixture = await createManagedServiceFixture({
      claude: `bun '${CLAUDE_FIXTURE}'`,
      separateMachines: true,
      defaultLimits: true,
    });
    service = fixture.service;
    await fixture.origin.push({
      '.tim/config/tim.yml': 'managedMachineSetupScript: setup.sh\n',
      'setup.sh': 'true\n',
    });
  });

  afterEach(async () => {
    await fixture.stop();
  });

  test('AS-1, AS-5, AS-6, AS-7: policy, capacity, restart, cancel, and safe release', async () => {
    const { server, guest, config } = fixture;
    await setProjectHostPolicy(db(), config, guest.projectId, {
      mode: 'default',
      provider: 'sprites',
    });

    // AS-1: an explicit persistent host creates no machine.
    const hostStarts: string[] = [];
    server.addHost('laptop');
    const handler = new RunnerLaunchHandler({
      db: db(),
      send: (message) => laptop.send(message),
      spawn: async (options) => {
        hostStarts.push(options.cwd);
        return { success: true };
      },
    });
    const laptop = await server.connect('laptop', (message) => {
      if (message.type === 'launch_request') void handler.handleLaunchRequest(message);
    });
    setProjectHostLocation(db(), {
      projectId: guest.projectId,
      hostId: 'laptop',
      path: guest.directory,
      state: 'ready',
    });
    expect(await start({ hostId: 'laptop' })).toMatchObject({
      status: 'started',
      hostId: 'laptop',
    });
    expect(hostStarts).toHaveLength(1);
    expect(machines()).toEqual([]);

    // AS-1: without a choice, the policy creates one machine.
    const first = await start();
    expect(first).toMatchObject({ status: 'queued', hostId: null });
    await waitForSessions(first.chatId);
    expect(machines()).toHaveLength(1);

    // AS-5: with the default limit of 3, the next two start and the others wait.
    const ids: string[] = [first.chatId];
    for (let i = 0; i < 5; i++) ids.push((await start()).chatId);
    const [a, b, c, d, cancelled, f] = ids;
    await waitForSessions(a, b, c);
    const positions = (): (number | null)[] => [d, cancelled, f].map((id) => status(id).position);
    expect(positions()).toEqual([1, 2, 3]);
    expect(machines()).toHaveLength(3);
    expect(countActiveManagedMachines(db(), 'sprites')).toBe(3);

    // AS-7: the middle request leaves the queue.
    service.cancelLaunch(cancelled);
    expect(positions()).toEqual([1, null, 2]);

    // AS-6: the requests stay over a restart of the service.
    service = fixture.restart();
    await service.tick();
    expect(positions()).toEqual([1, null, 2]);
    expect([d, f].map((id) => status(id).state)).toEqual(['queued', 'queued']);

    // Capacity returns one time for each waiting request, in order.
    await finish(a);
    await waitForSessions(d);
    expect(status(f)).toMatchObject({ state: 'queued', position: 1 });
    await finish(b);
    await waitForSessions(f);
    expect(status(cancelled).state).toBe('cancelled');
    expect(getManagedLaunch(db(), cancelled)!.machine_id).toBeNull();
    expect(sessionOf(cancelled)).toBeUndefined();
    expect(machines()).toHaveLength(3);
    for (const id of [d, f]) {
      const sessions = [...server.manager.getStoredSessions()].filter(
        (session) => session.sessionInfo.projectChatId === id
      );
      expect(sessions, `one start of ${id}`).toHaveLength(1);
    }

    // Safe release: idle after the delivery, then asleep, then deleted, at the default periods.
    for (const id of [c, d, f]) await finish(id);
    await tickUntil('all machines idle', () =>
      machines().every((machine) => machine.phase === 'idle')
    );
    for (const machine of machines()) {
      const remaining = Date.parse(machine.idle_deadline_at!) - now();
      expect(remaining).toBeGreaterThan(3 * MINUTE);
      expect(remaining).toBeLessThanOrEqual(5 * MINUTE);
    }

    fixture.clock.offset += 6 * MINUTE;
    await tickUntil('all machines asleep', () =>
      machines().every((machine) => machine.phase === 'hibernated')
    );
    for (const machine of machines()) {
      const remaining = Date.parse(machine.deletion_deadline_at!) - now();
      expect(remaining).toBeGreaterThan(23.9 * HOUR);
      expect(remaining).toBeLessThanOrEqual(24 * HOUR);
    }
    const overview = getManagedOverview({
      db: db(),
      config,
      service,
      isOnline: (hostId) => server.hub.isOnline(hostId),
    });
    expect(overview).toMatchObject({ activeMachines: 0, maxActiveMachines: 3 });
    expect(overview.machines.map(({ situation, severity }) => [situation, severity])).toEqual(
      Array.from({ length: 3 }, () => ['asleep', 'normal'])
    );

    fixture.clock.offset += 23 * HOUR;
    await service.tick();
    expect(machines().map((machine) => machine.phase)).toEqual(Array(3).fill('hibernated'));
    fixture.clock.offset += 2 * HOUR;
    await tickUntil('all machines deleted', () =>
      machines().every((machine) => machine.phase === 'destroyed')
    );
    for (const machine of machines()) {
      expect(guest.sprites.sprites.has(machine.resource_name)).toBe(false);
      expect(getManagedMachine(db(), machine.id)!.phase).toBe('destroyed');
    }
  }, 600_000);
});
