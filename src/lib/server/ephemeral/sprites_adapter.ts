import type { Database } from 'bun:sqlite';
import { createHash, randomBytes } from 'node:crypto';

import type { TimConfig } from '$tim/configSchema.js';
import {
  createManagedMachine,
  getManagedMachine,
  hasBlockingLaunch,
  setManagedMachineProviderId,
  type ManagedMachine,
} from '$tim/db/managed_machine.js';
import { getLocalNodeId } from '$tim/sync/config.js';
import { readCredential } from './credentials.js';
import {
  SpritesApiError,
  SpritesClient,
  type Sprite,
  type SpriteCommand,
  type SpriteCommandResult,
  type SpritesClientOptions,
  type SpriteStartResult,
} from './sprites_client.js';

const DEFAULT_LEASE_MS = 15 * 60_000;
const MAX_LEASE_MS = 60 * 60_000;
const DEFAULT_CONFIRM_TIMEOUT_MS = 2 * 60_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;

const MACHINE_LABEL_PREFIX = 'tim-machine:';

/** The provider resource is not the resource of the registered machine. */
export class SpritesOwnershipError extends Error {
  constructor(resourceName: string, mismatch: string) {
    super(
      `The Sprite ${resourceName} does not belong to this managed machine: its ${mismatch} is different`
    );
    this.name = 'SpritesOwnershipError';
  }
}

export type SpritesMachineState = 'running' | 'asleep' | 'absent' | 'deleting' | 'error';

export interface SpritesMachineInfo {
  state: SpritesMachineState;
  /** Set only for `asleep`. The files stay in the two cases. */
  processes?: 'suspended' | 'stopped';
  providerId: string | null;
  /** Null for an absent machine. `unknown` is a status that this version does not know. */
  providerStatus: Sprite['status'] | null;
}

export interface SpritesListedMachine extends SpritesMachineInfo {
  resourceName: string;
  /** The registry ID from the label. The registry can have no such row. */
  machineId: string | null;
}

export interface SpritesWakeResult extends Omit<SpritesMachineInfo, 'processes'> {
  state: 'running';
  /**
   * What happened to the processes. For `unknown`, the caller must inspect the runner before it
   * uses or replaces it.
   */
  processes: 'resumed' | 'stopped' | 'already_running' | 'unknown';
}

export interface SpritesAdapterOptions {
  db: Database;
  /** The node ID of this server. */
  ownerId: string;
  /** The slug of the organization that the token must belong to. */
  organization: string;
  client: SpritesClient;
  /** The time to wait until the status shows a sleep, a wake, or a deletion. */
  confirmTimeoutMs?: number;
  pollIntervalMs?: number;
}

function isUncertain(error: unknown): boolean {
  return error instanceof SpritesApiError && error.kind === 'uncertain';
}

function describeSprite(sprite: Sprite): SpritesMachineInfo {
  const base = { providerId: sprite.id, providerStatus: sprite.status };
  switch (sprite.status) {
    case 'running':
    case 'deleting':
      return { ...base, state: sprite.status };
    case 'suspended':
      return { ...base, state: 'asleep', processes: 'suspended' };
    case 'warm':
    case 'cold':
      return { ...base, state: 'asleep', processes: 'stopped' };
    default:
      return { ...base, state: 'error' };
  }
}

function processesAfterStart({
  type,
  from = '',
}: SpriteStartResult): SpritesWakeResult['processes'] {
  if (from === 'running') return 'already_running';
  if (type === 'sprite_resumed' && ['suspended', 'paused'].includes(from)) return 'resumed';
  if (type === 'sprite_resumed' && from === 'warm_stopped') return 'stopped';
  if (type === 'vm' && ['suspended', 'warm_stopped', 'stopped'].includes(from)) return 'stopped';
  return 'unknown';
}

/**
 * Operates the Sprites 2 resources of the managed machine registry. Each operation takes the
 * registry ID, and first checks on the provider that the resource belongs to that machine. The
 * adapter records the provider ID, but it never changes the phase of a machine.
 */
export class SpritesAdapter {
  private readonly db: Database;
  private readonly ownerId: string;
  private readonly organization: string;
  private readonly client: SpritesClient;
  private readonly confirmTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly namePrefix: string;
  private readonly ownerLabel: string;

  constructor(options: SpritesAdapterOptions) {
    this.db = options.db;
    this.ownerId = options.ownerId;
    this.organization = options.organization;
    this.client = options.client;
    this.confirmTimeoutMs = options.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    // A node ID can have characters that a name or a label cannot have, so use its hash.
    const ownerHash = createHash('sha256').update(options.ownerId).digest('hex');
    this.namePrefix = `tim-${ownerHash.slice(0, 8)}-`;
    this.ownerLabel = `tim-owner:${ownerHash.slice(0, 32)}`;
  }

  /** Records a new machine. Then call {@link createMachine}, which can be repeated. */
  registerMachine(projectId: number): ManagedMachine {
    return createManagedMachine(this.db, {
      provider: 'sprites',
      resourceName: `${this.namePrefix}${randomBytes(8).toString('hex')}`,
      ownerId: this.ownerId,
      projectId,
    });
  }

  /**
   * Creates the resource of a registered machine, or finds the one that an earlier call created.
   * After an uncertain error, call it again: it does not make a second resource.
   */
  async createMachine(id: string): Promise<SpritesMachineInfo> {
    const machine = this.requireOwnedRow(id);
    if (machine.phase === 'destroying' || machine.phase === 'destroyed') {
      throw new Error(`Managed machine ${id} is ${machine.phase}, so it cannot be created`);
    }
    const existing = await this.resolve(machine);
    if (existing) {
      return this.adopt(machine, existing);
    }
    if (machine.provider_id) {
      // An empty replacement would hide the loss of the files.
      throw new Error(`The Sprite of managed machine ${id} no longer exists`);
    }

    let sprite: Sprite;
    try {
      sprite = await this.client.create({
        name: machine.resource_name,
        labels: [this.ownerLabel, `${MACHINE_LABEL_PREFIX}${id}`],
        config: { auto_idle: 'suspend', ephemeral_disk: false },
        url_settings: { auth: 'sprite' },
      });
    } catch (error) {
      const canExist =
        isUncertain(error) || (error instanceof SpritesApiError && error.code === 'already_exists');
      const found = canExist
        ? await this.client.get(machine.resource_name).catch(() => null)
        : null;
      if (!found) throw error;
      sprite = found;
    }
    return this.adopt(machine, sprite);
  }

  async inspectMachine(id: string): Promise<SpritesMachineInfo> {
    return this.inspect(this.requireOwnedRow(id));
  }

  /** Lists the resources that this server owns, also those that the registry does not have. */
  async listMachines(): Promise<SpritesListedMachine[]> {
    const sprites = await this.listOrganization(this.namePrefix);
    return sprites
      .filter((sprite) => sprite.labels.includes(this.ownerLabel))
      .map((sprite) => ({
        ...describeSprite(sprite),
        resourceName: sprite.name,
        machineId:
          sprite.labels
            .find((label) => label.startsWith(MACHINE_LABEL_PREFIX))
            ?.slice(MACHINE_LABEL_PREFIX.length) ?? null,
      }));
  }

  /** Runs a command on a running machine. Put secrets in `env`. */
  async runCommand(id: string, command: SpriteCommand): Promise<SpriteCommandResult> {
    const machine = await this.requireRunning(id);
    return this.client.exec(machine.resource_name, command);
  }

  /** Writes a file on a running machine. The target is either complete or not changed. */
  async uploadFile(
    id: string,
    remotePath: string,
    content: Uint8Array<ArrayBuffer> | Blob,
    mode?: number
  ): Promise<void> {
    const machine = await this.requireRunning(id);
    await this.client.upload(machine.resource_name, remotePath, content, mode);
  }

  /** Takes or renews the lease that keeps a running machine awake. Returns the end of the lease. */
  async holdAwake(id: string, durationMs = DEFAULT_LEASE_MS): Promise<Date> {
    if (durationMs <= 0 || durationMs > MAX_LEASE_MS) {
      throw new Error('The duration of a lease must be more than 0 and at most 1 hour');
    }
    const machine = await this.requireRunning(id);
    return new Date(await this.client.keepAwake(machine.resource_name, durationMs));
  }

  /** Releases the lease. The machine then sleeps after the idle timeout of the provider. */
  async releaseLease(id: string): Promise<void> {
    const { machine, info } = await this.requireExisting(id);
    // A sleeping machine has no lease.
    if (info.state === 'running') {
      await this.client.releaseKeepAwake(machine.resource_name);
    }
  }

  /**
   * Puts a machine to sleep and waits until its status shows this. The provider tries to keep the
   * processes. Examine `processes` in the result.
   */
  async sleepMachine(id: string): Promise<SpritesMachineInfo> {
    const { machine, info } = await this.requireExisting(id);
    if (info.state === 'asleep') return info;
    if (info.state !== 'running') {
      throw new Error(`Managed machine ${id} is not running (state: ${info.state})`);
    }
    await this.client.releaseKeepAwake(machine.resource_name);
    try {
      await this.client.suspend(machine.resource_name);
    } catch (error) {
      if (!isUncertain(error)) throw error;
    }
    return this.waitForState(machine, ['asleep']);
  }

  /**
   * Wakes a machine and waits until its status shows this. An idle machine sleeps again after a
   * short time, so call {@link holdAwake} next.
   */
  async wakeMachine(id: string): Promise<SpritesWakeResult> {
    const { machine, info } = await this.requireExisting(id);
    if (info.state !== 'running' && info.state !== 'asleep') {
      throw new Error(`Managed machine ${id} cannot wake (state: ${info.state})`);
    }
    let processes: SpritesWakeResult['processes'] = 'unknown';
    try {
      processes = processesAfterStart(await this.client.start(machine.resource_name));
    } catch (error) {
      if (!isUncertain(error)) throw error;
    }
    const confirmed = await this.waitForState(machine, ['running']);
    return { ...confirmed, processes };
  }

  /**
   * Deletes the resource and its files. An absent resource is a success. It refuses a machine with
   * an active launch or undelivered work. The caller must change the phase.
   */
  async deleteMachine(id: string): Promise<'absent' | 'deleting'> {
    const machine = this.requireOwnedRow(id);
    const sprite = await this.resolve(machine);
    if (!sprite) return 'absent';
    if (sprite.status === 'deleting') return 'deleting';
    if (hasBlockingLaunch(this.db, id)) {
      throw new Error(
        `Managed machine ${id} has an active launch or undelivered work, so it cannot be deleted`
      );
    }
    try {
      await this.client.delete(machine.resource_name);
    } catch (error) {
      const canBeDeleted =
        isUncertain(error) || (error instanceof SpritesApiError && error.status === 404);
      if (!canBeDeleted) throw error;
    }
    const { state } = await this.waitForState(machine, ['absent', 'deleting']);
    return state;
  }

  private requireOwnedRow(id: string): ManagedMachine {
    const machine = getManagedMachine(this.db, id);
    if (!machine) {
      throw new Error(`Managed machine not found: ${id}`);
    }
    if (machine.provider !== 'sprites') {
      throw new Error(`Managed machine ${id} is not a Sprites machine`);
    }
    if (machine.owner_id !== this.ownerId) {
      throw new Error(`Managed machine ${id} belongs to a different server`);
    }
    return machine;
  }

  private assertOwned(machine: ManagedMachine, sprite: Sprite): void {
    const checks: Array<[mismatch: string, matches: boolean]> = [
      ['name', sprite.name === machine.resource_name],
      ['organization', sprite.organization === this.organization],
      ['owner label', sprite.labels.includes(this.ownerLabel)],
      ['machine label', sprite.labels.includes(`${MACHINE_LABEL_PREFIX}${machine.id}`)],
      ['provider ID', machine.provider_id === null || sprite.id === machine.provider_id],
    ];
    const failed = checks.find(([, matches]) => !matches);
    if (failed) {
      throw new SpritesOwnershipError(machine.resource_name, failed[0]);
    }
  }

  private assertSprites2(id: string, sprite: Sprite): void {
    if (sprite.backend !== 'sprites_2') {
      throw new Error(
        `Managed machine ${id} is not a Sprites 2 machine. tim supports only Sprites 2, so the organization must create Sprites 2 machines.`
      );
    }
  }

  /** Lists by name prefix, and checks that the token belongs to the configured organization. */
  private async listOrganization(prefix: string): Promise<Sprite[]> {
    const { organization, sprites } = await this.client.list(prefix);
    if (organization !== this.organization) {
      throw new Error(
        `The Sprites token does not show the configured organization ${this.organization}. Check managedMachines.providers.sprites.`
      );
    }
    return sprites;
  }

  /** Gets the resource and checks that it is ours. Null means that its absence is confirmed. */
  private async resolve(machine: ManagedMachine): Promise<Sprite | null> {
    const sprite = await this.client.get(machine.resource_name);
    if (sprite) {
      this.assertOwned(machine, sprite);
      return sprite;
    }
    // A token of a different organization also gets a 404, so the 404 alone proves nothing.
    const sprites = await this.listOrganization(machine.resource_name);
    if (sprites.some(({ name }) => name === machine.resource_name)) {
      throw new Error(
        `Sprites gave contradictory answers about ${machine.resource_name}. Try again.`
      );
    }
    return null;
  }

  private async inspect(machine: ManagedMachine): Promise<SpritesMachineInfo> {
    const sprite = await this.resolve(machine);
    return sprite
      ? describeSprite(sprite)
      : { state: 'absent', providerId: machine.provider_id, providerStatus: null };
  }

  private adopt(machine: ManagedMachine, sprite: Sprite): SpritesMachineInfo {
    this.assertOwned(machine, sprite);
    if (machine.provider_id === null) {
      setManagedMachineProviderId(this.db, machine.id, sprite.id);
    }
    // The ID is recorded first, so that the machine can be deleted.
    this.assertSprites2(machine.id, sprite);
    return describeSprite(sprite);
  }

  private async requireExisting(
    id: string
  ): Promise<{ machine: ManagedMachine; info: SpritesMachineInfo }> {
    const machine = this.requireOwnedRow(id);
    const sprite = await this.resolve(machine);
    if (!sprite) {
      throw new Error(`The Sprite of managed machine ${id} does not exist`);
    }
    this.assertSprites2(id, sprite);
    return { machine, info: describeSprite(sprite) };
  }

  /**
   * The provider starts a sleeping machine for a command, an upload, or a lease. That would hide
   * whether the processes survived, so the caller must wake the machine first.
   */
  private async requireRunning(id: string): Promise<ManagedMachine> {
    const { machine, info } = await this.requireExisting(id);
    if (info.state !== 'running') {
      throw new Error(
        `Managed machine ${id} is not running (state: ${info.state}). Wake the machine first.`
      );
    }
    return machine;
  }

  private async waitForState<S extends SpritesMachineState>(
    machine: ManagedMachine,
    wanted: S[]
  ): Promise<SpritesMachineInfo & { state: S }> {
    const deadline = Date.now() + this.confirmTimeoutMs;
    while (true) {
      const info = await this.inspect(machine);
      const state = wanted.find((candidate) => candidate === info.state);
      if (state) return { ...info, state };
      if (Date.now() >= deadline) {
        throw new Error(
          `Sprites did not confirm that managed machine ${machine.id} is ${wanted.join(' or ')} (state: ${info.state})`
        );
      }
      await Bun.sleep(this.pollIntervalMs);
    }
  }
}

/** Makes the adapter from the `managedMachines` section of the config. */
export async function createSpritesAdapter(
  db: Database,
  config: TimConfig,
  clientOptions: Omit<SpritesClientOptions, 'token'> = {}
): Promise<SpritesAdapter> {
  if (config.managedMachines?.provider !== 'sprites') {
    throw new Error('managedMachines.provider is not "sprites"');
  }
  const { organization, token } = config.managedMachines.providers?.sprites ?? {};
  if (!organization) {
    throw new Error('managedMachines.providers.sprites.organization is not set');
  }
  if (!token) {
    throw new Error('managedMachines.providers.sprites.token is not set');
  }
  const client = new SpritesClient({ ...clientOptions, token: await readCredential(token) });
  return new SpritesAdapter({ db, ownerId: await getLocalNodeId(config), organization, client });
}
