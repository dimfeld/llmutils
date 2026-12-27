import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { openDatabase } from './database.js';
import { createRunnerHost, deleteHost, getHost, recordHostConnected } from './host.js';
import {
  assignManagedLaunch,
  cancelManagedLaunch,
  claimNextManagedLaunch,
  countActiveManagedMachines,
  createManagedMachine,
  enqueueManagedLaunch,
  getManagedLaunch,
  getManagedLaunchQueuePosition,
  getManagedMachine,
  getManagedMachineByHostId,
  linkManagedMachineHost,
  listManagedLaunchesForMachine,
  listManagedMachines,
  listQueuedManagedLaunches,
  listUndeliveredManagedLaunches,
  recordLostManagedLaunches,
  recordManagedDelivery,
  recordManagedMachineSetup,
  refuseManagedLaunch,
  setManagedMachineError,
  setManagedMachinePhase,
  setManagedMachineProviderId,
  updateManagedLaunch,
  type ClaimManagedLaunchResult,
  type EnqueueManagedLaunchInput,
  type ManagedMachine,
} from './managed_machine.js';
import { getOrCreateProject } from './project.js';

const PLAN_UUID = '11111111-1111-4111-8111-111111111111';

let db: Database;
let projectId: number;

function setup(database: Database): void {
  db = database;
  projectId = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' }).id;
}

function addMachine(name = 'tim-1', project: number = projectId): ManagedMachine {
  return createManagedMachine(db, {
    provider: 'sprites',
    resourceName: name,
    ownerId: 'server-node',
    projectId: project,
  });
}

function input(requestId: string): EnqueueManagedLaunchInput {
  return {
    requestId,
    provider: 'sprites',
    projectId,
    target: { kind: 'project_chat' },
    request: { executor: 'claude', initialPrompt: 'Hello' },
  };
}

function enqueue(requestId: string): void {
  enqueueManagedLaunch(db, input(requestId));
}

const PAST = '2026-01-01T00:00:00.000Z';
const FUTURE = '2026-03-01T00:00:00.000Z';

describe('managed machine registry', () => {
  beforeEach(() => {
    setup(openDatabase(':memory:'));
  });

  afterEach(() => {
    db.close(false);
  });

  test('creates a machine and records its ownership and setup', () => {
    const machine = addMachine();
    expect(machine).toMatchObject({ phase: 'creating', provider_id: null, host_id: null });

    createRunnerHost(db, { name: 'Machine', hostId: 'machine' });
    setManagedMachineProviderId(db, machine.id, 'provider-1');
    linkManagedMachineHost(db, machine.id, 'machine');
    recordManagedMachineSetup(db, machine.id, { path: 'scripts/setup.sh', hash: 'abc' });
    setManagedMachineError(db, machine.id, 'Setup failed');

    expect(getManagedMachineByHostId(db, 'machine')).toMatchObject({
      id: machine.id,
      provider_id: 'provider-1',
      setup_script_path: 'scripts/setup.sh',
      setup_script_hash: 'abc',
      last_error: 'Setup failed',
      last_error_at: expect.any(String),
    });
    expect(setManagedMachineError(db, machine.id, null).last_error_at).toBeNull();
    expect(listManagedMachines(db, { projectId, phase: 'creating' })).toHaveLength(1);
    expect(listManagedMachines(db, { phase: 'idle' })).toEqual([]);

    expect(() => linkManagedMachineHost(db, machine.id, 'missing')).toThrow('not found');
    expect(() => linkManagedMachineHost(db, addMachine('tim-2').id, 'machine')).toThrow(
      'already belongs'
    );
    expect(() => addMachine('tim-1')).toThrow('UNIQUE');
    expect(() => setManagedMachineProviderId(db, 'missing', 'x')).toThrow('not found');
  });

  test('a duplicate request returns the first launch, and other content throws', () => {
    const first = enqueueManagedLaunch(db, input('request-1'));
    expect(first).toMatchObject({ existed: false, launch: { state: 'queued', machine_id: null } });

    const again = enqueueManagedLaunch(db, input('request-1'));
    expect(again).toEqual({ launch: first.launch, existed: true });

    expect(() =>
      enqueueManagedLaunch(db, { ...input('request-1'), request: { executor: 'codex' } })
    ).toThrow('different content');

    cancelManagedLaunch(db, 'request-1');
    expect(enqueueManagedLaunch(db, input('request-1'))).toMatchObject({
      existed: true,
      launch: { state: 'cancelled' },
    });
    expect(listQueuedManagedLaunches(db, 'sprites')).toEqual([]);
  });

  test('rejects unknown keys that could hold secrets', () => {
    expect(() =>
      enqueueManagedLaunch(db, {
        ...input('a'),
        request: { token: 'secret' } as object,
      })
    ).toThrow('token');
    expect(() =>
      enqueueManagedLaunch(db, {
        ...input('b'),
        target: { kind: 'project_chat', env: {} } as EnqueueManagedLaunchInput['target'],
      })
    ).toThrow('env');
    expect(listQueuedManagedLaunches(db, 'sprites')).toEqual([]);
  });

  test('lists the queue in FIFO order, and cancellation is permanent', () => {
    enqueue('z');
    enqueueManagedLaunch(db, {
      ...input('a'),
      target: { kind: 'plan', planUuid: PLAN_UUID, action: 'agent' },
    });
    enqueue('m');
    expect(listQueuedManagedLaunches(db, 'sprites').map((l) => l.request_id)).toEqual([
      'z',
      'a',
      'm',
    ]);
    expect(getManagedLaunch(db, 'a')).toMatchObject({ plan_uuid: PLAN_UUID, action: 'agent' });

    expect(cancelManagedLaunch(db, 'a')).toMatchObject({
      state: 'cancelled',
      finished_at: expect.any(String),
    });
    expect(listQueuedManagedLaunches(db, 'sprites').map((l) => l.request_id)).toEqual(['z', 'm']);
    expect(() => cancelManagedLaunch(db, 'a')).toThrow('Only a queued');
    expect(() => updateManagedLaunch(db, 'a', { state: 'queued' })).toThrow('cannot change');
    expect(() => updateManagedLaunch(db, 'z', { state: 'running' })).toThrow('no machine');
    expect(() => cancelManagedLaunch(db, 'missing')).toThrow('not found');
  });

  test('counts each machine that uses a slot once', () => {
    const count = (): number => countActiveManagedMachines(db, 'sprites');
    const machine = addMachine();
    expect(count()).toBe(1);
    for (const phase of [
      'setup',
      'online',
      'finishing',
      'needs_attention',
      'destroying',
    ] as const) {
      setManagedMachinePhase(db, machine.id, phase);
      expect(count()).toBe(1);
    }
    setManagedMachinePhase(db, machine.id, 'idle', { idleDeadlineAt: FUTURE });
    expect(count()).toBe(1);
    setManagedMachinePhase(db, machine.id, 'hibernated');
    expect(count()).toBe(0);
    enqueue('a');
    assignManagedLaunch(db, 'a', machine.id);
    expect(count()).toBe(1);
    // Undelivered work alone does not keep a sleeping machine active.
    updateManagedLaunch(db, 'a', { state: 'completed' });
    expect(count()).toBe(0);
    setManagedMachinePhase(db, machine.id, 'destroyed');
    expect(count()).toBe(0);
  });

  test('gives each provider its own queue order and limit', () => {
    // Only `sprites` exists, so change the rows directly.
    for (const id of ['s1', 'o1', 's2', 'o2']) {
      enqueue(id);
      if (id.startsWith('o')) {
        db.prepare("UPDATE managed_launch SET provider = 'other' WHERE request_id = ?").run(id);
      }
    }
    expect(['s1', 'o1', 's2', 'o2'].map((id) => getManagedLaunchQueuePosition(db, id))).toEqual([
      1, 1, 2, 2,
    ]);

    const claim = (provider: string): ClaimManagedLaunchResult =>
      claimNextManagedLaunch(db, {
        provider: provider as 'sprites',
        ownerId: 'server-node',
        maxActiveMachines: 1,
        check: () => null,
        registerMachine: () => {
          const machine = addMachine(`tim-${provider}`);
          db.prepare('UPDATE managed_machine SET provider = ? WHERE id = ?').run(
            provider,
            machine.id
          );
          return getManagedMachine(db, machine.id)!;
        },
      });
    expect(claim('sprites')).toMatchObject({ kind: 'assigned', launch: { request_id: 's1' } });
    expect(claim('sprites')).toMatchObject({ kind: 'waiting', launch: { request_id: 's2' } });
    expect(claim('other')).toMatchObject({ kind: 'assigned', launch: { request_id: 'o1' } });
    expect(claim('other')).toMatchObject({ kind: 'waiting', launch: { request_id: 'o2' } });
    expect(claim('none')).toEqual({ kind: 'empty' });
    expect(getManagedLaunchQueuePosition(db, 's1')).toBeNull();
    expect(getManagedLaunchQueuePosition(db, 's2')).toBe(1);
  });

  test('refuses only a queued launch, without a machine', () => {
    enqueue('a');
    expect(refuseManagedLaunch(db, 'a', 'Not possible')).toMatchObject({
      state: 'failed',
      delivery_status: 'not_required',
      machine_id: null,
      last_error: 'Not possible',
      finished_at: expect.any(String),
    });
    expect(() => refuseManagedLaunch(db, 'a', 'Again')).toThrow('Only a queued');
  });

  test('assigns a queued launch only to a suitable free machine', () => {
    const machine = addMachine();
    const otherProject = getOrCreateProject(db, 'github.com__owner__other', { origin: 'created' });
    const other = addMachine('tim-2', otherProject.id);
    enqueue('a');
    enqueue('b');

    expect(() => assignManagedLaunch(db, 'a', other.id)).toThrow('different projects');
    for (const phase of ['needs_attention', 'destroying'] as const) {
      setManagedMachinePhase(db, machine.id, phase);
      expect(() => assignManagedLaunch(db, 'a', machine.id)).toThrow(phase);
    }

    setManagedMachinePhase(db, machine.id, 'hibernated', { deletionDeadlineAt: PAST });
    expect(assignManagedLaunch(db, 'a', machine.id)).toMatchObject({
      state: 'assigned',
      machine_id: machine.id,
      assigned_at: expect.any(String),
    });
    expect(getManagedMachine(db, machine.id)).toMatchObject({
      phase: 'hibernated',
      deletion_deadline_at: null,
    });
    expect(() => assignManagedLaunch(db, 'a', machine.id)).toThrow('Only a queued');
    expect(() => assignManagedLaunch(db, 'b', machine.id)).toThrow('active launch');
    expect(() => cancelManagedLaunch(db, 'a')).toThrow('Only a queued');
    expect(() => updateManagedLaunch(db, 'a', { state: 'queued' })).toThrow('cannot be queued');

    updateManagedLaunch(db, 'a', { state: 'unknown' });
    expect(() => assignManagedLaunch(db, 'b', machine.id)).toThrow('active launch');

    updateManagedLaunch(db, 'a', { state: 'completed' });
    expect(() => assignManagedLaunch(db, 'b', machine.id)).toThrow('undelivered work');
    updateManagedLaunch(db, 'a', { deliveryStatus: 'delivered' });
    expect(assignManagedLaunch(db, 'b', machine.id).machine_id).toBe(machine.id);
  });

  test('keeps delivery separate from the outcome', () => {
    const machine = addMachine();
    enqueue('a');
    assignManagedLaunch(db, 'a', machine.id);
    updateManagedLaunch(db, 'a', {
      state: 'failed',
      jobUuid: 'job-1',
      sessionId: 'session-1',
      workspaceRef: 'branch-1',
      lastError: 'The agent failed',
    });

    const delivered = updateManagedLaunch(db, 'a', { deliveryStatus: 'delivered' });
    expect(delivered).toMatchObject({
      state: 'failed',
      delivery_status: 'delivered',
      job_uuid: 'job-1',
      session_id: 'session-1',
      workspace_ref: 'branch-1',
      last_error: 'The agent failed',
      finished_at: expect.any(String),
    });
    expect(() => updateManagedLaunch(db, 'a', { state: 'completed' })).toThrow('cannot change');
  });

  test('applies the deadline rules', () => {
    const machine = addMachine();
    enqueue('a');
    assignManagedLaunch(db, 'a', machine.id);

    function expectBlocked(): void {
      expect(() =>
        setManagedMachinePhase(db, machine.id, 'idle', { idleDeadlineAt: FUTURE })
      ).toThrow('cannot be idle');
      expect(() =>
        setManagedMachinePhase(db, machine.id, 'hibernated', { deletionDeadlineAt: FUTURE })
      ).toThrow('cannot have a deletion deadline');
    }
    expectBlocked();
    updateManagedLaunch(db, 'a', { state: 'completed' });
    expectBlocked();
    updateManagedLaunch(db, 'a', { deliveryStatus: 'failed' });
    expectBlocked();
    expect(setManagedMachinePhase(db, machine.id, 'hibernated').deletion_deadline_at).toBeNull();

    updateManagedLaunch(db, 'a', { deliveryStatus: 'not_required' });
    expect(() => setManagedMachinePhase(db, machine.id, 'idle')).toThrow('needs an idle deadline');
    expect(
      setManagedMachinePhase(db, machine.id, 'idle', { idleDeadlineAt: FUTURE }).idle_deadline_at
    ).toBe(FUTURE);
    expect(
      setManagedMachinePhase(db, machine.id, 'hibernated', { deletionDeadlineAt: FUTURE })
    ).toMatchObject({ idle_deadline_at: null, deletion_deadline_at: FUTURE });
    expect(setManagedMachinePhase(db, machine.id, 'destroying').deletion_deadline_at).toBe(FUTURE);

    expect(setManagedMachinePhase(db, machine.id, 'destroyed')).toMatchObject({
      destroyed_at: expect.any(String),
      deletion_deadline_at: null,
    });
    expect(() => setManagedMachinePhase(db, machine.id, 'online')).toThrow('destroyed');
  });

  test('derives the delivery from its two outcomes, and keeps confirmed outcomes', () => {
    const machine = addMachine();
    enqueue('a');
    assignManagedLaunch(db, 'a', machine.id);
    const delivered = { status: 'delivered' } as const;
    const failed = { status: 'failed', error: 'push rejected' } as const;

    // Only a completed launch takes a report.
    expect(
      recordManagedDelivery(db, 'a', { publication: delivered, results: delivered })
    ).toMatchObject({ delivery_status: 'pending', publication_status: 'pending' });
    updateManagedLaunch(db, 'a', { state: 'completed' });

    expect(
      recordManagedDelivery(db, 'a', {
        publication: failed,
        results: { status: 'pending', error: 'busy' },
      })
    ).toMatchObject({
      delivery_status: 'failed',
      publication_status: 'failed',
      publication_error: 'push rejected',
      results_status: 'pending',
      results_error: 'busy',
    });
    // A failed delivery blocks reuse, idle, and deletion.
    for (const phase of ['idle', 'destroying'] as const) {
      expect(() =>
        setManagedMachinePhase(db, machine.id, phase, { idleDeadlineAt: FUTURE })
      ).toThrow('undelivered work');
    }

    expect(
      recordManagedDelivery(db, 'a', { publication: failed, results: delivered })
    ).toMatchObject({ delivery_status: 'failed', results_status: 'delivered' });
    // A confirmed outcome stays, also when a later report cannot confirm it.
    expect(
      recordManagedDelivery(db, 'a', {
        publication: { status: 'not_required' },
        results: failed,
      })
    ).toMatchObject({
      delivery_status: 'delivered',
      publication_status: 'not_required',
      publication_error: null,
      results_status: 'delivered',
      results_error: null,
    });
    const final = getManagedLaunch(db, 'a');
    expect(recordManagedDelivery(db, 'a', { publication: failed, results: failed })).toEqual(final);
    expect(setManagedMachinePhase(db, machine.id, 'destroying').phase).toBe('destroying');
  });

  test('a launch without new work and without results needs no delivery', () => {
    const machine = addMachine();
    enqueue('a');
    assignManagedLaunch(db, 'a', machine.id);
    updateManagedLaunch(db, 'a', { state: 'completed' });
    const nothing = { status: 'not_required' } as const;
    expect(
      recordManagedDelivery(db, 'a', { publication: nothing, results: nothing }).delivery_status
    ).toBe('not_required');
  });

  test('records that a resource with undelivered work is absent', () => {
    const machine = addMachine();
    enqueue('a');
    assignManagedLaunch(db, 'a', machine.id);
    updateManagedLaunch(db, 'a', { state: 'completed' });
    expect(setManagedMachinePhase(db, machine.id, 'destroyed').phase).toBe('destroyed');
  });

  test('keeps history after the machine is destroyed and its host and project are removed', () => {
    const machine = addMachine();
    createRunnerHost(db, { name: 'Machine', hostId: 'machine' });
    linkManagedMachineHost(db, machine.id, 'machine');
    enqueue('a');
    assignManagedLaunch(db, 'a', machine.id);
    updateManagedLaunch(db, 'a', { state: 'completed', deliveryStatus: 'delivered' });
    setManagedMachinePhase(db, machine.id, 'destroyed');

    expect(getManagedMachineByHostId(db, 'machine')).toBeNull();
    expect(deleteHost(db, 'machine')).toBe(true);
    db.run('DELETE FROM project WHERE id = ?', [projectId]);

    expect(getManagedMachine(db, machine.id)).toMatchObject({
      host_id: 'machine',
      project_id: null,
      phase: 'destroyed',
    });
    expect(listManagedLaunchesForMachine(db, machine.id)).toMatchObject([
      { request_id: 'a', project_id: null, state: 'completed' },
    ]);
  });
});

describe('lost and broken machines', () => {
  beforeEach(() => setup(openDatabase(':memory:')));
  afterEach(() => db.close(false));

  test('does not give a launch a sleeping machine that has an error', () => {
    const machine = addMachine();
    setManagedMachinePhase(db, machine.id, 'hibernated');
    setManagedMachineError(db, machine.id, 'No setup');
    enqueue('a');
    const claim = claimNextManagedLaunch(db, {
      provider: 'sprites',
      ownerId: 'server-node',
      maxActiveMachines: 1,
      check: () => null,
      registerMachine: () => addMachine('tim-2'),
    });
    expect(claim).toMatchObject({ kind: 'assigned', machine: { resource_name: 'tim-2' } });
  });

  test('fails the unconfirmed work of a lost machine, and keeps confirmed parts', () => {
    const machine = addMachine();
    enqueue('a');
    assignManagedLaunch(db, 'a', machine.id);
    updateManagedLaunch(db, 'a', { state: 'completed' });
    recordManagedDelivery(db, 'a', {
      publication: { status: 'delivered' },
      results: { status: 'pending' },
    });
    expect(listUndeliveredManagedLaunches(db, 'sprites')).toHaveLength(1);

    recordLostManagedLaunches(db, machine.id, 'Lost');
    setManagedMachinePhase(db, machine.id, 'destroyed');
    expect(getManagedLaunch(db, 'a')).toMatchObject({
      state: 'completed',
      delivery_status: 'failed',
      publication_status: 'delivered',
      publication_error: null,
      results_status: 'failed',
      results_error: 'Lost',
      last_error: 'Lost',
    });
    expect(listUndeliveredManagedLaunches(db, 'sprites')).toEqual([]);
  });

  test('fails a running launch of a lost machine', () => {
    const machine = addMachine();
    enqueue('a');
    assignManagedLaunch(db, 'a', machine.id);
    updateManagedLaunch(db, 'a', { state: 'running' });
    recordLostManagedLaunches(db, machine.id, 'Lost');
    expect(getManagedLaunch(db, 'a')).toMatchObject({
      state: 'failed',
      delivery_status: 'failed',
      finished_at: expect.any(String),
    });
  });
});

describe('managed machine registry in a database file', () => {
  let tempDir: string;
  let dbPath: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-managed-'));
    dbPath = path.join(tempDir, 'tim.db');
    setup(openDatabase(dbPath));
  });

  afterEach(async () => {
    db.close(false);
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function reopen(): void {
    db.close(false);
    db = openDatabase(dbPath);
  }

  test('migrates a version 109 database and keeps its hosts', () => {
    createRunnerHost(db, { name: 'Laptop', hostId: 'laptop', ephemeral: true });
    recordHostConnected(db, 'laptop', { platform: 'linux', version: 'v1', protocolVersion: 1 });
    const before = getHost(db, 'laptop');
    // Migration 110 only adds tables, so this is the version 109 shape.
    db.run('DROP TABLE agent_launch');
    db.run('DROP TABLE agent_approval');
    db.run('DROP TABLE agent_message');
    db.run('DROP TABLE agent_conversation');
    db.run('DROP TABLE agent_identity');
    db.run('DROP TABLE managed_launch');
    db.run('DROP TABLE managed_machine');
    db.run('DROP TABLE agent_request');
    db.run('ALTER TABLE launched_chat DROP COLUMN agent_id');
    db.run('DROP INDEX launched_chat_parent_conversation');
    db.run('ALTER TABLE launched_chat DROP COLUMN parent_conversation_id');
    db.run('ALTER TABLE launched_chat DROP COLUMN prompt');
    db.run('DROP TABLE project_event');
    db.run('DROP TABLE agent_event_delivery');
    db.run('UPDATE schema_version SET version = 109');

    reopen();

    expect(db.query('SELECT version FROM schema_version').get()).toEqual({ version: 127 });
    expect(getHost(db, 'laptop')).toEqual(before);
    expect(addMachine().phase).toBe('creating');
  });

  test('history and the queue survive a restart', () => {
    const machine = addMachine();
    for (const [requestId, state] of [
      ['first', 'completed'],
      ['second', 'failed'],
    ] as const) {
      enqueue(requestId);
      assignManagedLaunch(db, requestId, machine.id);
      updateManagedLaunch(db, requestId, {
        state,
        deliveryStatus: 'delivered',
        sessionId: `session-${requestId}`,
      });
    }
    enqueue('waiting');

    reopen();

    expect(listManagedLaunchesForMachine(db, machine.id)).toMatchObject([
      { request_id: 'first', state: 'completed', session_id: 'session-first' },
      { request_id: 'second', state: 'failed', session_id: 'session-second' },
    ]);
    expect(listQueuedManagedLaunches(db, 'sprites')).toMatchObject([
      { request_id: 'waiting', machine_id: null, assigned_at: null },
    ]);
  });
});
