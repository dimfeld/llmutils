import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import type { TimConfig } from '$tim/configSchema.js';
import { openDatabase } from '$tim/db/database.js';
import { createRunnerHost, revokeHost } from '$tim/db/host.js';
import {
  assignManagedLaunch,
  createManagedMachine,
  enqueueManagedLaunch,
  linkManagedMachineHost,
  recordLostManagedLaunches,
  recordManagedDelivery,
  setManagedMachineError,
  setManagedMachinePhase,
  updateManagedLaunch,
  type ManagedMachine,
} from '$tim/db/managed_machine.js';
import { getOrCreateProject } from '$tim/db/project.js';

import {
  getManagedLaunchView,
  getManagedOverview,
  type ManagedStatusDeps,
} from './managed_status.js';

let db: Database;
let projectId: number;
let online: Set<string>;
let running: boolean;
let count: number;

const config = {
  managedMachines: { provider: 'sprites', providers: { sprites: { maxActiveMachines: 4 } } },
} as TimConfig;

const deps = (): ManagedStatusDeps => ({
  db,
  config,
  service: running ? { isCheckingDelivery: () => false } : null,
  isOnline: (hostId) => online.has(hostId),
});

beforeEach(() => {
  db = openDatabase(':memory:');
  projectId = getOrCreateProject(db, 'example.test__o__a', {
    origin: 'created',
    remoteUrl: 'git@example.test:o/a.git',
  }).id;
  online = new Set();
  running = true;
  count = 0;
});

afterEach(() => db.close(false));

/** A machine with a host and one assigned launch. */
function addMachine(): { machine: ManagedMachine; requestId: string; hostId: string } {
  const hostId = `host-${++count}`;
  const requestId = crypto.randomUUID();
  createRunnerHost(db, { hostId, name: hostId });
  const machine = createManagedMachine(db, {
    provider: 'sprites',
    resourceName: hostId,
    ownerId: 'server',
    projectId,
  });
  linkManagedMachineHost(db, machine.id, hostId);
  enqueueManagedLaunch(db, {
    requestId,
    provider: 'sprites',
    projectId,
    target: { kind: 'project_chat' },
    request: {},
  });
  assignManagedLaunch(db, requestId, machine.id);
  online.add(hostId);
  return { machine, requestId, hostId };
}

function complete(requestId: string, publication?: 'delivered' | 'failed'): void {
  updateManagedLaunch(db, requestId, { state: 'completed' });
  if (!publication) return;
  recordManagedDelivery(db, requestId, {
    publication: {
      status: publication,
      ...(publication === 'failed' ? { error: 'push rejected' } : {}),
    },
    results: { status: 'delivered' },
  });
}

const only = () => getManagedOverview(deps()).machines[0];

describe('the status of managed machines', () => {
  test('sleep after a confirmed delivery is normal', () => {
    const { machine, requestId, hostId } = addMachine();
    complete(requestId, 'delivered');
    setManagedMachinePhase(db, machine.id, 'hibernated', {
      deletionDeadlineAt: '2030-01-01T00:00:00.000Z',
    });
    online.delete(hostId);

    expect(only()).toMatchObject({
      situation: 'asleep',
      severity: 'normal',
      connectionText: 'Not connected (normal while the machine sleeps)',
      deadline: { kind: 'deletion', at: '2030-01-01T00:00:00.000Z' },
      advice: null,
      hasUndeliveredWork: false,
    });
  });

  test('a sleeping machine with a new launch is in setup', () => {
    const { machine, requestId } = addMachine();
    complete(requestId, 'delivered');
    const next = crypto.randomUUID();
    enqueueManagedLaunch(db, {
      requestId: next,
      provider: 'sprites',
      projectId,
      target: { kind: 'project_chat' },
      request: {},
    });
    setManagedMachinePhase(db, machine.id, 'hibernated', {
      deletionDeadlineAt: '2030-01-01T00:00:00.000Z',
    });
    assignManagedLaunch(db, next, machine.id);

    expect(only()).toMatchObject({
      situation: 'setting_up',
      stateText: 'Setup in progress',
      deadline: null,
    });
  });

  test('each failed launch has advice for the time of its failure', () => {
    const advice = (requestId: string) => getManagedLaunchView(deps(), requestId)!.advice;

    const setup = addMachine();
    updateManagedLaunch(db, setup.requestId, { state: 'failed', lastStep: 'runner_connected' });
    expect(advice(setup.requestId)).toContain('Correct the cause that the error names');

    const dispatched = addMachine();
    updateManagedLaunch(db, dispatched.requestId, { state: 'failed', lastStep: 'launch_sent' });
    expect(advice(dispatched.requestId)).toContain('after tim sent it to the machine');

    const lost = addMachine();
    updateManagedLaunch(db, lost.requestId, { state: 'running', lastStep: 'session_started' });
    recordLostManagedLaunches(db, lost.machine.id, 'The machine no longer exists.');
    setManagedMachinePhase(db, lost.machine.id, 'destroyed');
    expect(advice(lost.requestId)).toContain('the work that was not delivered is lost');
    expect(getManagedOverview(deps()).failures.map((view) => view.advice)).toEqual([
      advice(lost.requestId),
    ]);
  });

  test('sleep with work that is not delivered is a warning, with a delivery retry', () => {
    const { machine, requestId } = addMachine();
    complete(requestId, 'failed');
    setManagedMachinePhase(db, machine.id, 'hibernated');

    expect(only()).toMatchObject({
      situation: 'asleep_undelivered',
      severity: 'warning',
      hasUndeliveredWork: true,
      latestLaunch: {
        canRetryDelivery: true,
        delivery: { publication: { status: 'failed', error: 'push rejected' } },
      },
    });
  });

  test('a failed delivery, and a delivery that waits', () => {
    const { machine, requestId } = addMachine();
    complete(requestId);
    setManagedMachinePhase(db, machine.id, 'finishing');
    expect(only()).toMatchObject({ situation: 'delivery_pending', severity: 'normal' });

    recordManagedDelivery(db, requestId, {
      publication: { status: 'failed', error: 'push rejected' },
      results: { status: 'delivered' },
    });
    expect(only()).toMatchObject({ situation: 'delivery_failed', severity: 'error' });
    expect(only().latestLaunch!.canRetryDelivery).toBe(true);
  });

  test('a delivery retry needs the service, a host that is not revoked, and a machine', () => {
    const { machine, requestId, hostId } = addMachine();
    complete(requestId);
    const view = () => getManagedLaunchView(deps(), requestId)!;
    expect(view().canRetryDelivery).toBe(true);

    running = false;
    expect(view().canRetryDelivery).toBe(false);
    running = true;

    revokeHost(db, hostId);
    expect(view().canRetryDelivery).toBe(false);
    expect(only()).toMatchObject({ revoked: true, canRevoke: false, connectionText: 'Revoked' });
    expect(only().advice).toContain('revoked');

    setManagedMachinePhase(db, machine.id, 'destroyed');
    expect(view().canRetryDelivery).toBe(false);
  });

  test('a lost connection is a warning only while the machine should be connected', () => {
    const { machine, requestId, hostId } = addMachine();
    setManagedMachinePhase(db, machine.id, 'setup');
    online.delete(hostId);
    expect(only()).toMatchObject({ situation: 'setting_up', severity: 'normal' });

    updateManagedLaunch(db, requestId, { state: 'running' });
    setManagedMachinePhase(db, machine.id, 'online');
    expect(only()).toMatchObject({ situation: 'connection_lost', severity: 'warning' });
    online.add(hostId);
    expect(only()).toMatchObject({ situation: 'working', severity: 'normal' });
  });

  test('a failed setup and a failed job are different', () => {
    const { machine, requestId } = addMachine();
    updateManagedLaunch(db, requestId, {
      state: 'failed',
      deliveryStatus: 'not_required',
      lastStep: 'runner_connected',
      lastError: 'The setup script failed',
    });
    setManagedMachineError(db, machine.id, 'The setup script failed');
    setManagedMachinePhase(db, machine.id, 'needs_attention');
    expect(only()).toMatchObject({
      situation: 'setup_failed',
      severity: 'error',
      latestLaunch: { lastStep: 'runner_connected', error: 'The setup script failed' },
    });
    expect(only().advice).toContain('Correct the setup script');

    // A job that fails with a confirmed delivery says nothing about the machine.
    const other = addMachine();
    updateManagedLaunch(db, other.requestId, {
      state: 'completed',
      deliveryStatus: 'delivered',
      lastError: 'The job failed',
    });
    setManagedMachinePhase(db, other.machine.id, 'idle', {
      idleDeadlineAt: '2030-01-01T00:00:00.000Z',
    });
    expect(getManagedOverview(deps()).machines[1]).toMatchObject({
      situation: 'idle',
      severity: 'normal',
    });
  });

  test('a cleanup that failed can be tried again, only with the service', () => {
    const { machine, requestId } = addMachine();
    complete(requestId);
    // The registry does not permit the removal of a machine with undelivered work.
    expect(() => setManagedMachinePhase(db, machine.id, 'destroying')).toThrow('undelivered work');
    expect(only().canRetryCleanup).toBe(false);

    recordManagedDelivery(db, requestId, {
      publication: { status: 'delivered' },
      results: { status: 'delivered' },
    });
    setManagedMachinePhase(db, machine.id, 'destroying');
    setManagedMachineError(db, machine.id, 'The server could not delete the machine yet.');
    expect(only()).toMatchObject({
      situation: 'cleanup_pending',
      canRetryCleanup: true,
      error: 'The server could not delete the machine yet.',
    });
    running = false;
    expect(only().canRetryCleanup).toBe(false);
    expect(getManagedOverview(deps()).serviceRunning).toBe(false);
  });

  test('a lost machine and a failed launch stay in the recent failures', () => {
    const { machine, requestId } = addMachine();
    complete(requestId);
    recordLostManagedLaunches(db, machine.id, 'The machine no longer exists at the provider.');
    setManagedMachinePhase(db, machine.id, 'destroyed');

    const overview = getManagedOverview(deps());
    expect(overview.machines).toEqual([]);
    expect(overview.failures).toMatchObject([
      { requestId, error: 'The machine no longer exists at the provider.' },
    ]);
    // An old failure goes away.
    expect(getManagedOverview(deps(), Date.now() + 8 * 24 * 60 * 60_000).failures).toEqual([]);
  });

  test('the queue has its order, capacity, and cancel permission', () => {
    addMachine();
    const ids = [crypto.randomUUID(), crypto.randomUUID()];
    for (const requestId of ids) {
      enqueueManagedLaunch(db, {
        requestId,
        provider: 'sprites',
        projectId,
        target: { kind: 'project_chat' },
        request: {},
      });
    }
    const overview = getManagedOverview(deps());
    expect(overview).toMatchObject({ activeMachines: 1, maxActiveMachines: 4 });
    expect(overview.queue).toMatchObject([
      { requestId: ids[0], position: 1, canCancel: true },
      { requestId: ids[1], position: 2, canCancel: true },
    ]);
  });
});
