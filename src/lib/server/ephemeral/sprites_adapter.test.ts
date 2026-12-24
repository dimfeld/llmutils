import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import type { TimConfig } from '$tim/configSchema.js';
import { openDatabase } from '$tim/db/database.js';
import {
  createManagedMachine,
  getManagedMachine,
  listManagedMachines,
  setManagedMachinePhase,
  setManagedMachineProviderId,
  type ManagedMachine,
} from '$tim/db/managed_machine.js';
import { getOrCreateProject } from '$tim/db/project.js';
import {
  FAKE_ORGANIZATION,
  FAKE_TOKEN,
  FakeSprites,
  type FakeSprite,
} from './fake_sprites.test-helpers.js';
import { createSpritesAdapter, SpritesAdapter, SpritesOwnershipError } from './sprites_adapter.js';
import { SpritesClient } from './sprites_client.js';

let directory: string;
let db: Database;
let projectId: number;
let sprites: FakeSprites;
let adapter: SpritesAdapter;

interface AdapterOverrides {
  token?: string;
  ownerId?: string;
  operationTimeoutMs?: number;
  confirmTimeoutMs?: number;
}

function makeAdapter({
  token = FAKE_TOKEN,
  ownerId = 'server node/1',
  operationTimeoutMs,
  confirmTimeoutMs,
}: AdapterOverrides = {}): SpritesAdapter {
  return new SpritesAdapter({
    db,
    ownerId,
    organization: FAKE_ORGANIZATION,
    client: new SpritesClient({ token, baseUrl: sprites.url, operationTimeoutMs }),
    confirmTimeoutMs,
    pollIntervalMs: 5,
  });
}

/** Makes the next request of this kind get no response, with a short time limit. */
function loseResponseOf(kind: string): void {
  sprites.loseResponseOf = kind;
  adapter = makeAdapter({ operationTimeoutMs: 200 });
}

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-sprites-adapter-'));
  db = openDatabase(':memory:');
  projectId = getOrCreateProject(db, 'github.com__owner__repo', { origin: 'created' }).id;
  sprites = new FakeSprites();
  adapter = makeAdapter();
});

afterEach(async () => {
  await sprites.stop();
  db.close(false);
  await fs.rm(directory, { recursive: true, force: true });
});

function reload(machine: ManagedMachine): ManagedMachine {
  return getManagedMachine(db, machine.id)!;
}

/** Creates a machine, and then clears the request log. */
async function create(
  status = 'running'
): Promise<{ machine: ManagedMachine; sprite: FakeSprite }> {
  const { id } = adapter.registerMachine(projectId);
  await adapter.createMachine(id);
  const machine = getManagedMachine(db, id)!;
  const sprite = sprites.sprites.get(machine.resource_name)!;
  sprite.status = status;
  sprites.requests.length = 0;
  return { machine, sprite };
}

describe('SpritesAdapter creation', () => {
  test('records the machine first, and creates it with labels and a persistent disk', async () => {
    const machine = adapter.registerMachine(projectId);
    expect(machine.resource_name).toMatch(/^tim-[0-9a-f]{8}-[0-9a-f]{16}$/);
    expect(listManagedMachines(db, { phase: 'creating' })).toEqual([machine]);
    expect(sprites.requests).toEqual([]);

    const info = await adapter.createMachine(machine.id);
    expect(info).toEqual({ state: 'running', providerId: 'sprite-1', providerStatus: 'running' });
    expect(reload(machine).provider_id).toBe('sprite-1');
    expect(sprites.requests.find(({ method }) => method === 'POST')!.body).toEqual({
      name: machine.resource_name,
      labels: [
        expect.stringMatching(/^tim-owner:[0-9a-f]{32}$/) as string,
        `tim-machine:${machine.id}`,
      ],
      config: { auto_idle: 'suspend', ephemeral_disk: false },
      url_settings: { auth: 'sprite' },
    });

    expect(await adapter.createMachine(machine.id)).toEqual(info);
    expect(sprites.writes).toEqual(['POST ']);
  });

  test('finds the resource when the response of the creation is lost', async () => {
    const machine = adapter.registerMachine(projectId);
    loseResponseOf('POST /');
    expect(await adapter.createMachine(machine.id)).toMatchObject({ state: 'running' });
    expect(reload(machine).provider_id).toBe('sprite-1');
    expect(sprites.sprites.size).toBe(1);
  });

  test('a later call finds the resource of an uncertain creation', async () => {
    const machine = adapter.registerMachine(projectId);
    sprites.answerNext = { kind: 'POST /', status: 503, body: '' };
    await expect(adapter.createMachine(machine.id)).rejects.toMatchObject({ kind: 'uncertain' });
    expect(reload(machine).provider_id).toBeNull();

    // The provider completes the creation after our request failed.
    const { labels } = sprites.requests.find(({ method }) => method === 'POST')!.body;
    sprites.add({ name: machine.resource_name, labels: labels as string[] });
    expect(await adapter.createMachine(machine.id)).toMatchObject({ providerId: 'sprite-1' });
    expect(sprites.writes).toEqual(['POST ']);
  });

  test('uses its own resource after already_exists', async () => {
    const machine = adapter.registerMachine(projectId);
    sprites.createdByOtherCall = true;
    expect(await adapter.createMachine(machine.id)).toMatchObject({ providerId: 'sprite-1' });
    expect(sprites.writes).toEqual(['POST ']);
    expect(sprites.sprites.size).toBe(1);
  });

  test('refuses a resource with the same name and different labels', async () => {
    const machine = adapter.registerMachine(projectId);
    sprites.add({ name: machine.resource_name, labels: ['production'] });
    await expect(adapter.createMachine(machine.id)).rejects.toThrow(SpritesOwnershipError);
    expect(reload(machine).provider_id).toBeNull();
    expect(sprites.writes).toEqual([]);
  });

  test('does not replace a machine that is gone or that is destroyed', async () => {
    const { machine } = await create();
    sprites.sprites.clear();
    await expect(adapter.createMachine(machine.id)).rejects.toThrow('no longer exists');
    setManagedMachinePhase(db, machine.id, 'destroying');
    await expect(adapter.createMachine(machine.id)).rejects.toThrow('is destroying');
    expect(sprites.writes).toEqual([]);
  });

  test('refuses Sprites 1, but can delete the machine', async () => {
    sprites.backend = 'sprites_1';
    const machine = adapter.registerMachine(projectId);
    await expect(adapter.createMachine(machine.id)).rejects.toThrow('supports only Sprites 2');
    expect(reload(machine).provider_id).toBe('sprite-1');
    await expect(adapter.sleepMachine(machine.id)).rejects.toThrow('supports only Sprites 2');
    expect(await adapter.inspectMachine(machine.id)).toMatchObject({ state: 'running' });
    expect(await adapter.deleteMachine(machine.id)).toBe('absent');
  });
});

describe('SpritesAdapter states', () => {
  test.each([
    ['running', { state: 'running' }],
    ['suspended', { state: 'asleep', processes: 'suspended' }],
    ['warm', { state: 'asleep', processes: 'stopped' }],
    ['cold', { state: 'asleep', processes: 'stopped' }],
    ['deleting', { state: 'deleting' }],
    ['error', { state: 'error' }],
  ])('maps the status %s', async (status, expected) => {
    const { machine } = await create(status);
    expect(await adapter.inspectMachine(machine.id)).toEqual({
      ...expected,
      providerId: 'sprite-1',
      providerStatus: status,
    });
  });

  test('a new status is an error state, and an absent machine is absent', async () => {
    const { machine } = await create('hibernating');
    expect(await adapter.inspectMachine(machine.id)).toMatchObject({
      state: 'error',
      providerStatus: 'unknown',
    });
    sprites.sprites.clear();
    expect(await adapter.inspectMachine(machine.id)).toEqual({
      state: 'absent',
      providerId: 'sprite-1',
      providerStatus: null,
    });
  });

  test('lists only the resources of this server', async () => {
    const { machine } = await create('cold');
    sprites.add({ name: `${machine.resource_name}-other` });
    const other = makeAdapter({ ownerId: 'other-server' });
    await other.createMachine(other.registerMachine(projectId).id);
    expect(await adapter.listMachines()).toEqual([
      {
        state: 'asleep',
        processes: 'stopped',
        providerId: 'sprite-1',
        providerStatus: 'cold',
        resourceName: machine.resource_name,
        machineId: machine.id,
      },
    ]);
  });

  test('takes, renews, and releases the lease', async () => {
    const { machine } = await create();
    const first = await adapter.holdAwake(machine.id);
    expect(first.getTime()).toBe(sprites.leases.get(machine.resource_name)!);
    const second = await adapter.holdAwake(machine.id, 60 * 60_000);
    expect(second.getTime()).toBeGreaterThan(first.getTime());
    expect(
      sprites.requests.filter(({ method }) => method === 'POST').map(({ body }) => body)
    ).toEqual([{ duration_ms: 900_000 }, { duration_ms: 3_600_000 }]);
    await expect(adapter.holdAwake(machine.id, 3_600_001)).rejects.toThrow('at most 1 hour');

    await adapter.releaseLease(machine.id);
    expect(sprites.leases.size).toBe(0);
  });

  test('does not wake a sleeping machine implicitly', async () => {
    const { machine } = await create('suspended');
    for (const operation of [
      adapter.runCommand(machine.id, { argv: ['true'] }),
      adapter.uploadFile(machine.id, '/tmp/x', new Uint8Array(1)),
      adapter.holdAwake(machine.id),
    ]) {
      await expect(operation).rejects.toThrow('Wake the machine first');
    }
    await adapter.releaseLease(machine.id);
    expect(sprites.writes).toEqual([]);
  });

  test('runs a command and writes a file on a running machine', async () => {
    const { machine } = await create();
    const target = path.join(directory, 'file');
    await adapter.uploadFile(machine.id, target, new TextEncoder().encode('hello'), 0o600);
    const result = await adapter.runCommand(machine.id, { argv: ['cat', target] });
    expect(result).toMatchObject({ exitCode: 0, stdout: 'hello' });
  });
});

describe('SpritesAdapter sleep and wake', () => {
  test('waits until the status shows the sleep', async () => {
    const { machine } = await create();
    await adapter.holdAwake(machine.id);
    sprites.suspendDelay = 2;
    expect(await adapter.sleepMachine(machine.id)).toMatchObject({
      state: 'asleep',
      processes: 'suspended',
    });
    expect(sprites.suspendDelay).toBe(0);
    expect(sprites.leases.size).toBe(0);

    sprites.requests.length = 0;
    expect(await adapter.sleepMachine(machine.id)).toMatchObject({ state: 'asleep' });
    expect(sprites.writes).toEqual([]);
  });

  test('uses the status after a lost reply, and shows stopped processes', async () => {
    const { machine } = await create();
    sprites.suspendStatus = 'warm';
    loseResponseOf('POST /suspend');
    expect(await adapter.sleepMachine(machine.id)).toMatchObject({
      state: 'asleep',
      processes: 'stopped',
    });
  });

  test('fails when the status does not show the sleep', async () => {
    const { machine } = await create();
    sprites.suspendDelay = Infinity;
    adapter = makeAdapter({ confirmTimeoutMs: 50 });
    await expect(adapter.sleepMachine(machine.id)).rejects.toThrow('did not confirm');
  });

  test.each([
    ['suspended', false, 'resumed'],
    ['suspended', true, 'stopped'],
    ['warm', false, 'stopped'],
    ['cold', false, 'stopped'],
    ['running', false, 'already_running'],
  ])('wakes from %s (memory lost: %s) with processes %s', async (status, lost, processes) => {
    const { machine } = await create(status);
    sprites.memoryLost = lost;
    expect(await adapter.wakeMachine(machine.id)).toEqual({
      state: 'running',
      processes,
      providerId: 'sprite-1',
      providerStatus: 'running',
    });
  });

  test('does not guess about the processes after a lost reply or a new event', async () => {
    const { machine, sprite } = await create('suspended');
    loseResponseOf('POST /start');
    expect(await adapter.wakeMachine(machine.id)).toMatchObject({ processes: 'unknown' });

    sprite.status = 'running';
    const body = '{"type":"sprite_resumed","from":"new_status"}\n';
    sprites.answerNext = { kind: 'POST /start', status: 200, body };
    expect(await adapter.wakeMachine(machine.id)).toMatchObject({ processes: 'unknown' });
  });
});

describe('SpritesAdapter deletion', () => {
  test('deletes the resource, and an absent resource is a success', async () => {
    const { machine } = await create('suspended');
    expect(await adapter.deleteMachine(machine.id)).toBe('absent');
    expect(sprites.sprites.size).toBe(0);
    expect(await adapter.deleteMachine(machine.id)).toBe('absent');
    expect(sprites.writes).toEqual(['DELETE /*']);
    expect(reload(machine).phase).toBe('creating');
  });

  test('finds the result when the response is lost', async () => {
    const { machine } = await create();
    loseResponseOf('DELETE /');
    expect(await adapter.deleteMachine(machine.id)).toBe('absent');
  });

  test('fails when the resource stays', async () => {
    const { machine } = await create();
    sprites.answerNext = { kind: 'DELETE /', status: 502, body: '' };
    adapter = makeAdapter({ confirmTimeoutMs: 50 });
    await expect(adapter.deleteMachine(machine.id)).rejects.toThrow('did not confirm');
  });

  test.each<[string, Partial<FakeSprite>]>([
    ['labels', { labels: [] }],
    ['provider ID', { id: 'sprite-replacement' }],
  ])('never deletes a resource with different %s', async (_name, change) => {
    const { machine, sprite } = await create();
    Object.assign(sprite, change);
    await expect(adapter.deleteMachine(machine.id)).rejects.toThrow(SpritesOwnershipError);
    expect(sprites.sprites.size).toBe(1);
    expect(sprites.writes).toEqual([]);
  });

  test('refuses the machine of a different server before a request', async () => {
    const machine = createManagedMachine(db, {
      provider: 'sprites',
      resourceName: 'tim-other',
      ownerId: 'other-server',
      projectId,
    });
    await expect(adapter.deleteMachine(machine.id)).rejects.toThrow('different server');
    expect(sprites.requests).toEqual([]);
  });

  test.each(['other-org', null])(
    'a 404 with the token of organization %s is not an absence',
    async (organization) => {
      const { machine } = await create();
      sprites.organization = organization;
      await expect(adapter.deleteMachine(machine.id)).rejects.toThrow('configured organization');
      await expect(adapter.inspectMachine(machine.id)).rejects.toThrow('configured organization');
      expect(sprites.writes).toEqual([]);
    }
  );

  test('an authentication failure is not an absence', async () => {
    const { machine } = await create();
    sprites.sprites.clear();
    await expect(makeAdapter({ token: 'wrong' }).deleteMachine(machine.id)).rejects.toMatchObject({
      kind: 'authentication',
      status: 401,
    });
    // The provider can also refuse the check after the deletion.
    setManagedMachineProviderId(db, machine.id, 'sprite-1');
    sprites.answerNext = { kind: 'GET /', status: 403, body: '' };
    await expect(adapter.deleteMachine(machine.id)).rejects.toMatchObject({ status: 403 });
  });
});

describe('createSpritesAdapter', () => {
  const VARIABLE = 'TIM_TEST_SPRITES_TOKEN';

  afterEach(() => {
    delete process.env[VARIABLE];
  });

  function config(managedMachines: TimConfig['managedMachines']): TimConfig {
    return { nodeId: 'server-node', managedMachines };
  }

  test('uses the organization, the token, and the node ID of the config', async () => {
    process.env[VARIABLE] = FAKE_TOKEN;
    const made = await createSpritesAdapter(
      db,
      config({
        provider: 'sprites',
        providers: { sprites: { organization: FAKE_ORGANIZATION, token: { env: VARIABLE } } },
      }),
      { baseUrl: sprites.url }
    );
    const machine = made.registerMachine(projectId);
    expect(machine.owner_id).toBe('server-node');
    expect(await made.createMachine(machine.id)).toMatchObject({ state: 'running' });
  });

  test.each<[string, TimConfig['managedMachines']]>([
    ['managedMachines.provider', undefined],
    ['managedMachines.provider', { providers: { sprites: { organization: 'my-org' } } }],
    ['organization is not set', { provider: 'sprites' }],
    [
      'token is not set',
      { provider: 'sprites', providers: { sprites: { organization: 'my-org' } } },
    ],
    [
      `${VARIABLE} is not set`,
      {
        provider: 'sprites',
        providers: { sprites: { organization: 'my-org', token: { env: VARIABLE } } },
      },
    ],
  ])('fails when %s', async (message, managedMachines) => {
    await expect(createSpritesAdapter(db, config(managedMachines))).rejects.toThrow(message);
  });
});
