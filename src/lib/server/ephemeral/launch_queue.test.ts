import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import type { TimConfig } from '$tim/configSchema.js';
import { openDatabase } from '$tim/db/database.js';
import { createRunnerHost } from '$tim/db/host.js';
import {
  createManagedMachine,
  getManagedLaunch,
  getManagedMachine,
  listManagedMachines,
  setManagedMachinePhase,
  updateManagedLaunch,
  type ManagedLaunchTarget,
  type ManagedMachine,
  type ManagedMachinePhase,
} from '$tim/db/managed_machine.js';
import { nonSyncedUpsertPlan } from '$tim/db/plan.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import { HOST_POLICY_SETTING_KEY } from '$tim/projects/host_policy.js';
import {
  ManagedLaunchQueue,
  type ManagedDispatchResult,
  type ManagedLaunchContext,
  type ManagedLaunchStatus,
  type ManagedLaunchWorker,
} from './launch_queue.js';

const OWNER = 'server-node';
const PLAN_UUID = '11111111-1111-4111-8111-111111111111';
const CONFIG = { managedMachines: { provider: 'sprites' } } as TimConfig;

interface Call<T> {
  requestId: string;
  machineId: string;
  launchState: string;
  machinePhase: ManagedMachinePhase;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
}

/** Records each call, and lets the test decide when and how it ends. */
class FakeWorker implements ManagedLaunchWorker {
  readonly prepares: Call<void>[] = [];
  readonly dispatches: Call<ManagedDispatchResult>[] = [];
  readonly inspects: Call<ManagedDispatchResult>[] = [];

  prepare(context: ManagedLaunchContext): Promise<void> {
    return this.record(this.prepares, context);
  }

  dispatch(context: ManagedLaunchContext): Promise<ManagedDispatchResult> {
    return this.record(this.dispatches, context);
  }

  inspect(context: ManagedLaunchContext): Promise<ManagedDispatchResult> {
    return this.record(this.inspects, context);
  }

  private record<T>(calls: Call<T>[], { launch, machine }: ManagedLaunchContext): Promise<T> {
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    calls.push({
      requestId: launch.request_id,
      machineId: machine.id,
      launchState: launch.state,
      machinePhase: machine.phase,
      resolve,
      reject,
    });
    return promise;
  }
}

let directory: string;
let db: Database;
let worker: FakeWorker;
let queue: ManagedLaunchQueue;
let projects: Record<'a' | 'b' | 'c' | 'd' | 'e', number>;

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function addProject(name: string, remoteUrl: string = `git@example.test:o/${name}.git`): number {
  return getOrCreateProject(db, `example.test__o__${name}`, {
    origin: 'created',
    remoteUrl,
  }).id;
}

function addMachine(projectId: number): ManagedMachine {
  return createManagedMachine(db, {
    provider: 'sprites',
    resourceName: `tim-${listManagedMachines(db).length}`,
    ownerId: OWNER,
    projectId,
  });
}

function makeQueue(
  config: TimConfig = CONFIG,
  removeMachine?: (machineId: string) => void
): ManagedLaunchQueue {
  worker = new FakeWorker();
  queue = new ManagedLaunchQueue({
    db,
    config,
    provider: 'sprites',
    ownerId: OWNER,
    registerMachine: addMachine,
    worker,
    removeMachine,
  });
  queue.start();
  return queue;
}

/** Closes the database file and opens it again, with a new dispatcher. */
async function restart(config: TimConfig = CONFIG): Promise<void> {
  queue.stop();
  db.close(false);
  db = openDatabase(path.join(directory, 'tim.db'));
  makeQueue(config);
  await settle();
}

function enqueue(
  requestId: string,
  projectId: number,
  target: ManagedLaunchTarget = { kind: 'project_chat' }
): ManagedLaunchStatus {
  return queue.enqueue({ requestId, projectId, target, request: {} });
}

const status = (requestId: string): ManagedLaunchStatus => queue.getStatus(requestId)!;
const machineOf = (requestId: string): ManagedMachine =>
  getManagedMachine(db, status(requestId).machineId!)!;
const prepared = (): string[] => worker.prepares.map((call) => call.requestId);
const call = <T>(calls: Call<T>[], requestId: string): Call<T> =>
  calls.findLast((entry) => entry.requestId === requestId)!;

/** Completes the preparation and the dispatch of an assigned launch. */
async function run(requestId: string): Promise<void> {
  await settle();
  call(worker.prepares, requestId).resolve();
  await settle();
  call(worker.dispatches, requestId).resolve({ status: 'started' });
  await settle();
}

/** Ends a running launch with all results delivered. */
function complete(requestId: string): string {
  updateManagedLaunch(db, requestId, { state: 'completed', deliveryStatus: 'delivered' });
  return status(requestId).machineId!;
}

const release = (machineId: string): void => {
  queue.setMachinePhase(machineId, 'idle', { idleDeadlineAt: '2030-01-01T00:00:00.000Z' });
};

/** Three running launches of the projects a, b, and c, which use all default slots. */
async function fillSlots(): Promise<void> {
  for (const name of ['a', 'b', 'c'] as const) {
    enqueue(`busy-${name}`, projects[name]);
    await run(`busy-${name}`);
  }
}

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-launch-queue-'));
  db = openDatabase(path.join(directory, 'tim.db'));
  projects = {
    a: addProject('a'),
    b: addProject('b'),
    c: addProject('c'),
    d: addProject('d'),
    e: addProject('e'),
  };
  makeQueue();
});

afterEach(async () => {
  queue.stop();
  db.close(false);
  await fs.rm(directory, { recursive: true, force: true });
});

describe('queue and capacity', () => {
  test('enqueue answers at once, and a repeated request ID starts nothing twice', async () => {
    expect(enqueue('one', projects.a)).toMatchObject({
      requestId: 'one',
      state: 'assigned',
      position: null,
      machineId: expect.any(String),
      deliveryStatus: 'pending',
      lastError: null,
    });
    expect(enqueue('one', projects.a).state).toBe('assigned');
    queue.reconcile();
    await settle();
    expect(prepared()).toEqual(['one']);
    expect(listManagedMachines(db)).toHaveLength(1);
    expect(queue.getStatus('missing')).toBeNull();

    await run('one');
    expect(enqueue('one', projects.a).state).toBe('running');
    expect(worker.dispatches).toHaveLength(1);
  });

  test('does not claim before start', () => {
    queue.stop();
    queue = new ManagedLaunchQueue({
      db,
      config: CONFIG,
      provider: 'sprites',
      ownerId: OWNER,
      registerMachine: addMachine,
      worker,
    });
    expect(enqueue('one', projects.a)).toMatchObject({ state: 'queued', position: 1 });
    queue.start();
    expect(status('one').state).toBe('assigned');
  });

  test('gives parallel requests of separate projects separate machines', async () => {
    await fillSlots();
    const ids = ['a', 'b', 'c'].map((name) => status(`busy-${name}`).machineId);
    expect(new Set(ids).size).toBe(3);
  });

  test('AS-1: the fourth request waits, survives a restart, and starts once', async () => {
    await fillSlots();
    expect(enqueue('fourth', projects.d)).toMatchObject({ state: 'queued', position: 1 });

    await restart();
    expect(status('fourth')).toMatchObject({ state: 'queued', position: 1 });
    expect(worker.prepares).toEqual([]);
    expect(worker.inspects).toEqual([]);

    queue.setMachinePhase(complete('busy-a'), 'destroyed');
    queue.reconcile();
    await run('fourth');
    queue.reconcile();
    await settle();
    expect(status('fourth').state).toBe('running');
    expect(prepared()).toEqual(['fourth']);
    expect(worker.dispatches).toHaveLength(1);
  });

  test('AS-2: a cancellation moves the later requests, and the cancelled one never starts', async () => {
    await fillSlots();
    enqueue('first', projects.d);
    enqueue('second', projects.e);
    expect(enqueue('third', projects.d).position).toBe(3);

    expect(queue.cancel('second')).toMatchObject({ state: 'cancelled', position: null });
    expect(status('third').position).toBe(2);

    for (const name of ['a', 'b'] as const) {
      queue.setMachinePhase(complete(`busy-${name}`), 'destroyed');
    }
    await settle();
    expect(prepared().slice(3)).toEqual(['first', 'third']);
    expect(() => queue.cancel('first')).toThrow('Only a queued');
    expect(status('second').state).toBe('cancelled');
  });

  test('AS-3: a sleeping machine uses no slot, and the same one wakes when a slot opens', async () => {
    const sleeping = addMachine(projects.d);
    setManagedMachinePhase(db, sleeping.id, 'hibernated');
    await fillSlots();

    expect(enqueue('wake', projects.d)).toMatchObject({ state: 'queued', position: 1 });
    queue.setMachinePhase(complete('busy-a'), 'hibernated');
    await settle();

    expect(status('wake')).toMatchObject({ state: 'assigned', machineId: sleeping.id });
    expect(call(worker.prepares, 'wake').machinePhase).toBe('hibernated');
    expect(listManagedMachines(db)).toHaveLength(4);
    // The reserved sleeping machine uses the slot.
    expect(enqueue('next', projects.e).state).toBe('queued');
  });

  test('reuses an idle machine at the full limit', async () => {
    await fillSlots();
    const machineId = complete('busy-a');
    release(machineId);

    expect(enqueue('again', projects.a)).toMatchObject({ state: 'assigned', machineId });
    expect(listManagedMachines(db)).toHaveLength(3);
  });

  test('a waiting head blocks a later request that could reuse an idle machine', async () => {
    await fillSlots();
    const machineId = complete('busy-a');
    release(machineId);
    enqueue('head', projects.d);
    expect(enqueue('later', projects.a)).toMatchObject({ state: 'queued', position: 2 });

    queue.cancel('head');
    expect(status('later')).toMatchObject({ state: 'assigned', machineId });
  });

  test('prefers an idle machine, then a sleeping one, then a new one', () => {
    const sleeping = addMachine(projects.a);
    setManagedMachinePhase(db, sleeping.id, 'hibernated');
    const idle = addMachine(projects.a);
    release(idle.id);
    const foreign = addMachine(projects.b);
    release(foreign.id);

    expect(enqueue('1', projects.a).machineId).toBe(idle.id);
    expect(enqueue('2', projects.a).machineId).toBe(sleeping.id);
    // Three slots are in use: idle, sleeping with a launch, and the machine of the other project.
    expect(enqueue('3', projects.a).state).toBe('queued');

    queue.setMachinePhase(foreign.id, 'destroyed');
    expect(status('3').state).toBe('assigned');
    expect([idle.id, sleeping.id, foreign.id]).not.toContain(status('3').machineId);
  });

  test('does not reuse a machine with undelivered work', async () => {
    enqueue('first', projects.a);
    await run('first');
    updateManagedLaunch(db, 'first', { state: 'completed' });
    const machineId = status('first').machineId!;
    queue.setMachinePhase(machineId, 'hibernated');

    expect(enqueue('second', projects.a).machineId).not.toBe(machineId);
  });

  test('uses the configured limit', () => {
    queue.stop();
    makeQueue({
      managedMachines: {
        provider: 'sprites',
        providers: { sprites: { maxActiveMachines: 1 } },
      },
    } as TimConfig);
    expect(enqueue('1', projects.a).state).toBe('assigned');
    expect(enqueue('2', projects.b).state).toBe('queued');
  });

  test.each(['idle', 'hibernated', 'destroyed'] as const)(
    'runs the queue again after a machine becomes %s',
    async (phase) => {
      await fillSlots();
      // A request of project a can use each result: an idle, a sleeping, or a new machine.
      enqueue('next', projects.a);
      const machineId = complete('busy-a');
      expect(status('next').state).toBe('queued');

      queue.setMachinePhase(machineId, phase, { idleDeadlineAt: '2030-01-01T00:00:00.000Z' });

      expect(status('next').state).toBe('assigned');
      expect(status('next').machineId === machineId).toBe(phase !== 'destroyed');
    }
  );
});

describe('eligibility at the start', () => {
  const planTarget: ManagedLaunchTarget = { kind: 'plan', planUuid: PLAN_UUID, action: 'agent' };

  function addPlan(projectId: number, status: 'pending' | 'cancelled' | 'needs_review'): void {
    // A simple plan can start without tasks.
    const plan = { uuid: PLAN_UUID, planId: 1, title: 'Plan', status, simple: true };
    nonSyncedUpsertPlan(db, projectId, plan);
  }

  const cases: Array<
    [name: string, reason: string, change: () => void | Promise<void>, ManagedLaunchTarget?]
  > = [
    [
      'a required host policy',
      'requires a specific host',
      () => {
        createRunnerHost(db, { name: 'Fixed', hostId: 'fixed' });
        setProjectSetting(db, projects.d, HOST_POLICY_SETTING_KEY, {
          mode: 'required',
          hostId: 'fixed',
        });
      },
    ],
    [
      'a removed project',
      'project was removed',
      () => {
        db.prepare('DELETE FROM project WHERE id = ?').run(projects.d);
      },
    ],
    [
      'a remote that is a server path',
      'path on the server',
      () => {
        db.prepare("UPDATE project SET remote_url = '/srv/repo' WHERE id = ?").run(projects.d);
      },
    ],
    ['a cancelled plan', 'plan is cancelled', () => addPlan(projects.d, 'cancelled'), planTarget],
    [
      'a plan that moved to another project',
      'does not exist',
      () => {
        db.prepare('UPDATE plan SET project_id = ? WHERE uuid = ?').run(projects.e, PLAN_UUID);
      },
      planTarget,
    ],
  ];

  test.each(cases)('refuses %s', async (_name, reason, change, target) => {
    await fillSlots();
    // The plan is pending when the request arrives.
    if (target) addPlan(projects.d, 'pending');
    enqueue('stale', projects.d, target);
    enqueue('next', projects.e);
    await change();
    const calls = worker.prepares.length;

    queue.setMachinePhase(complete('busy-a'), 'destroyed');
    await settle();

    expect(status('stale')).toMatchObject({
      state: 'failed',
      machineId: null,
      position: null,
      deliveryStatus: 'not_required',
      lastError: expect.stringContaining(reason),
    });
    expect(prepared().slice(calls)).toEqual(['next']);
    expect(listManagedMachines(db)).toHaveLength(4);
  });

  test('refuses when the provider is disabled, also without capacity', async () => {
    await fillSlots();
    enqueue('stale', projects.d);
    await restart({ managedMachines: {} } as TimConfig);

    expect(status('stale')).toMatchObject({
      state: 'failed',
      lastError: expect.stringContaining('not enabled'),
    });
    expect(worker.prepares).toEqual([]);
  });

  test('accepts the review of a finished plan and a default host policy', () => {
    addPlan(projects.a, 'needs_review');
    createRunnerHost(db, { name: 'Usual', hostId: 'usual' });
    setProjectSetting(db, projects.a, HOST_POLICY_SETTING_KEY, {
      mode: 'default',
      hostId: 'usual',
    });
    const target: ManagedLaunchTarget = { kind: 'plan', planUuid: PLAN_UUID, action: 'review' };
    expect(enqueue('review', projects.a, target).state).toBe('assigned');
  });
});

describe('dispatch and recovery', () => {
  test('stores unknown before the dispatch, and then the job and session', async () => {
    enqueue('one', projects.a);
    await settle();
    call(worker.prepares, 'one').resolve();
    await settle();
    expect(call(worker.dispatches, 'one')).toMatchObject({
      launchState: 'unknown',
      machinePhase: 'online',
    });
    queue.reconcile();
    await settle();
    expect(worker.inspects).toEqual([]);

    call(worker.dispatches, 'one').resolve({
      status: 'started',
      jobUuid: 'job',
      sessionId: 'session',
    });
    await settle();
    expect(getManagedLaunch(db, 'one')).toMatchObject({
      state: 'running',
      job_uuid: 'job',
      session_id: 'session',
    });

    await restart();
    expect(worker.prepares).toEqual([]);
    expect(worker.inspects).toEqual([]);
  });

  test('keeps the finished state of a launch that ends before the answer arrives', async () => {
    enqueue('one', projects.a);
    await settle();
    call(worker.prepares, 'one').resolve();
    await settle();
    updateManagedLaunch(db, 'one', { state: 'completed' });

    call(worker.dispatches, 'one').resolve({ status: 'started', jobUuid: 'job' });
    await settle();
    expect(getManagedLaunch(db, 'one')).toMatchObject({ state: 'completed', job_uuid: 'job' });
  });

  test.each(['prepare', 'dispatch'] as const)(
    'fails the launch and keeps the slot after a certain failure of %s',
    async (step) => {
      await fillSlots();
      const busy = complete('busy-a');
      release(busy);
      queue.setMachinePhase(busy, 'destroyed');
      enqueue('bad', projects.d);
      enqueue('next', projects.e);
      await settle();
      if (step === 'prepare') {
        call(worker.prepares, 'bad').reject(new Error('Setup failed'));
      } else {
        call(worker.prepares, 'bad').resolve();
        await settle();
        call(worker.dispatches, 'bad').resolve({ status: 'not_started', error: 'Setup failed' });
      }
      await settle();

      expect(status('bad')).toMatchObject({
        state: 'failed',
        deliveryStatus: 'not_required',
        lastError: 'Setup failed',
      });
      expect(machineOf('bad')).toMatchObject({
        phase: 'needs_attention',
        last_error: 'Setup failed',
      });
      expect(status('next').state).toBe('queued');

      queue.setMachinePhase(status('bad').machineId!, 'destroyed');
      expect(status('next').state).toBe('assigned');
    }
  );

  test.each(['result', 'rejection'] as const)(
    'keeps the machine after an uncertain dispatch (%s)',
    async (kind) => {
      enqueue('one', projects.a);
      await settle();
      call(worker.prepares, 'one').resolve();
      await settle();
      const dispatch = call(worker.dispatches, 'one');
      if (kind === 'result') dispatch.resolve({ status: 'unknown', error: 'No answer' });
      else dispatch.reject(new Error('No answer'));
      await settle();

      expect(status('one')).toMatchObject({ state: 'unknown', lastError: 'No answer' });
      expect(machineOf('one').phase).toBe('online');
    }
  );

  test('repeats the preparation after a restart, and dispatches once', async () => {
    enqueue('one', projects.a);
    await settle();
    const oldWorker = worker;

    await restart();
    oldWorker.prepares[0].resolve();
    await settle();
    expect(oldWorker.dispatches).toEqual([]);
    expect(prepared()).toEqual(['one']);

    await run('one');
    expect(worker.dispatches).toHaveLength(1);
    expect(status('one').state).toBe('running');
  });

  test('a preparation that ends after stop does not dispatch', async () => {
    enqueue('one', projects.a);
    await settle();
    queue.stop();
    call(worker.prepares, 'one').resolve();
    await settle();
    expect(worker.dispatches).toEqual([]);
    expect(status('one').state).toBe('assigned');
    expect(enqueue('two', projects.b).state).toBe('queued');
  });

  test('refuses an assigned launch that is not eligible after a restart', async () => {
    enqueue('one', projects.a);
    await settle();
    await restart({ managedMachines: {} } as TimConfig);

    expect(status('one').state).toBe('failed');
    expect(machineOf('one').phase).toBe('needs_attention');
    expect(worker.prepares).toEqual([]);
  });

  const outcomes: Array<[ManagedDispatchResult | 'rejection', state: string]> = [
    [{ status: 'started', jobUuid: 'job' }, 'running'],
    [{ status: 'not_started', error: 'Nothing runs' }, 'failed'],
    [{ status: 'unknown', error: 'Still not known' }, 'unknown'],
    ['rejection', 'unknown'],
  ];

  test.each(outcomes)(
    'only inspects a sent launch after a restart: %o',
    async (outcome, expected) => {
      enqueue('one', projects.a);
      await settle();
      call(worker.prepares, 'one').resolve();
      await settle();

      await restart();
      queue.reconcile();
      await settle();
      expect(worker.inspects).toHaveLength(1);
      if (outcome === 'rejection') worker.inspects[0].reject(new Error('Lost'));
      else worker.inspects[0].resolve(outcome);
      await settle();

      expect(status('one').state).toBe(expected);
      expect(worker.prepares).toEqual([]);
      expect(worker.dispatches).toEqual([]);
      expect(machineOf('one').phase).toBe(expected === 'failed' ? 'needs_attention' : 'online');
    }
  );
});

describe('removal of a new machine and the exit', () => {
  let removed: string[];

  beforeEach(() => {
    removed = [];
    queue.stop();
    makeQueue(CONFIG, (machineId) => removed.push(machineId));
  });

  test('removes a machine without a dispatched launch after a failed preparation', async () => {
    enqueue('one', projects.a);
    await settle();
    call(worker.prepares, 'one').reject(new Error('No setup'));
    await settle();

    expect(status('one')).toMatchObject({ state: 'failed', lastError: 'No setup' });
    expect(machineOf('one').phase).toBe('destroying');
    expect(removed).toEqual([status('one').machineId]);
  });

  test('keeps the machine after a failed dispatch, and a reused machine', async () => {
    enqueue('one', projects.a);
    await settle();
    call(worker.prepares, 'one').resolve();
    await settle();
    call(worker.dispatches, 'one').resolve({ status: 'not_started', error: 'No tim' });
    await settle();
    expect(machineOf('one').phase).toBe('needs_attention');

    enqueue('two', projects.b);
    await run('two');
    release(complete('two'));
    enqueue('three', projects.b);
    await settle();
    call(worker.prepares, 'three').reject(new Error('No setup'));
    await settle();
    expect(machineOf('three').phase).toBe('needs_attention');
    expect(removed).toEqual([]);
  });

  test('a launch that already exited is completed, and its delivery is pending', async () => {
    enqueue('one', projects.a);
    await settle();
    call(worker.prepares, 'one').resolve();
    await settle();
    call(worker.dispatches, 'one').resolve({ status: 'started', ended: true });
    await settle();

    expect(status('one')).toMatchObject({ state: 'completed', deliveryStatus: 'pending' });
    expect(machineOf('one').phase).toBe('finishing');
    // A repeated exit changes nothing.
    queue.complete('one');
    expect(status('one').state).toBe('completed');
  });
});
