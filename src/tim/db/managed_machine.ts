import type { Database, SQLQueryBindings } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as z from 'zod/v4';

import { MANAGED_MACHINE_PROVIDERS, type ManagedMachineProvider } from '../configSchema.js';
import { chatOptions, chatPullRequestSchema, planIdentitySchema } from '../launch/action_spec.js';
import { MANAGED_LAUNCH_STEPS, type ManagedLaunchStep } from '../launch/managed_steps.js';
import { getHost } from './host.js';
import { SESSION_ACCESS_LEVELS } from './launched_chat.js';
import { SQL_NOW_ISO_UTC } from './sql_utils.js';

/**
 * The registry of managed machines (provider resources that the server creates) and of the launches
 * that run on them. The server owns these tables, and only this module writes to them.
 *
 * `last_error` of both tables is shown to the user. The caller must give a safe message: text from
 * a provider must not be stored before the caller removes secrets from it.
 */

export const MANAGED_MACHINE_PHASES = [
  'creating',
  'setup',
  'online',
  'finishing',
  'idle',
  'hibernated',
  'needs_attention',
  'destroying',
  'destroyed',
] as const;
export type ManagedMachinePhase = (typeof MANAGED_MACHINE_PHASES)[number];

export const MANAGED_LAUNCH_STATES = [
  'queued',
  'assigned',
  'running',
  'completed',
  'failed',
  'cancelled',
  /** The outcome is uncertain. The launch still holds its machine. */
  'unknown',
] as const;
export type ManagedLaunchState = (typeof MANAGED_LAUNCH_STATES)[number];

const FINISHED_LAUNCH_STATES: readonly ManagedLaunchState[] = ['completed', 'failed', 'cancelled'];

/** Delivery of the code and results. It is separate from the outcome of the launch. */
export const MANAGED_DELIVERY_STATUSES = [
  'pending',
  'delivered',
  'failed',
  'not_required',
] as const;
export type ManagedDeliveryStatus = (typeof MANAGED_DELIVERY_STATUSES)[number];

/** A launch that holds its machine. The partial unique index of the table has the same states. */
const SQL_ACTIVE_LAUNCH = "state IN ('assigned', 'running', 'unknown')";

/** A launch that stops its machine from becoming idle, being reused, or being deleted. */
const SQL_BLOCKING_LAUNCH = `(${SQL_ACTIVE_LAUNCH} OR delivery_status IN ('pending', 'failed'))`;

/** The plan actions that a managed machine can run. */
export const managedPlanActionSchema = z.enum(['generate', 'agent', 'review', 'proof']);
export type ManagedPlanAction = z.infer<typeof managedPlanActionSchema>;

// The stored JSON has only these keys, so that environment values and tokens cannot get into it.
export const managedLaunchTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('project_chat'),
    /** A chat without a pull request runs on trunk. */
    pullRequest: z
      .strictObject({
        ...chatPullRequestSchema.shape,
        /** The issue tracker URLs of the linked plans, for the first message. */
        issueUrls: z.array(z.string()).optional(),
      })
      .optional(),
  }),
  z.strictObject({
    kind: z.literal('plan'),
    planUuid: planIdentitySchema.shape.planUuid,
    action: managedPlanActionSchema,
  }),
]);
export type ManagedLaunchTarget = z.infer<typeof managedLaunchTargetSchema>;

export const managedLaunchRequestSchema = z.strictObject({
  executor: chatOptions.executor.optional(),
  model: chatOptions.model,
  initialPrompt: chatOptions.initialPrompt,
  title: chatOptions.title,
  /** The chat ID of the session whose agent asked for the launch. */
  parentChatId: z.uuid().optional(),
  sessionAccess: z.enum(SESSION_ACCESS_LEVELS).optional(),
});
export type ManagedLaunchRequest = z.infer<typeof managedLaunchRequestSchema>;

export interface ManagedMachine {
  id: string;
  provider: ManagedMachineProvider;
  /** The stable name of the provider resource. It is stored before the provider call. */
  resource_name: string;
  /** The node ID of the server that owns the machine. */
  owner_id: string;
  provider_id: string | null;
  host_id: string | null;
  project_id: number | null;
  phase: ManagedMachinePhase;
  idle_deadline_at: string | null;
  deletion_deadline_at: string | null;
  /** The setup script of the last successful setup run. */
  setup_script_path: string | null;
  setup_script_hash: string | null;
  last_error: string | null;
  last_error_at: string | null;
  phase_changed_at: string;
  created_at: string;
  updated_at: string;
  destroyed_at: string | null;
}

export interface ManagedLaunch {
  /** The order of the queue. */
  id: number;
  request_id: string;
  provider: ManagedMachineProvider;
  project_id: number | null;
  target: ManagedLaunchTarget;
  request: ManagedLaunchRequest;
  state: ManagedLaunchState;
  machine_id: string | null;
  plan_uuid: string | null;
  action: string | null;
  job_uuid: string | null;
  session_id: string | null;
  workspace_ref: string | null;
  /** The last step that succeeded. It stays after a failure and after the machine is gone. */
  last_step: ManagedLaunchStep | null;
  /** Derived from the two outcomes. */
  delivery_status: ManagedDeliveryStatus;
  /** Whether the repository work is on origin. */
  publication_status: ManagedDeliveryStatus;
  publication_error: string | null;
  /** Whether the server has all results. */
  results_status: ManagedDeliveryStatus;
  results_error: string | null;
  delivery_reported_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
  created_at: string;
  updated_at: string;
  assigned_at: string | null;
  finished_at: string | null;
}

interface RawManagedLaunch extends Omit<ManagedLaunch, 'target' | 'request'> {
  target_json: string;
  request_json: string;
}

function assertOneOf<T extends string>(values: readonly T[], value: T, label: string): void {
  if (!values.includes(value)) {
    throw new Error(`Invalid ${label}: ${String(value)}`);
  }
}

function toManagedLaunch(raw: RawManagedLaunch): ManagedLaunch {
  const { target_json, request_json, ...rest } = raw;
  return {
    ...rest,
    target: managedLaunchTargetSchema.parse(JSON.parse(target_json)),
    request: managedLaunchRequestSchema.parse(JSON.parse(request_json)),
  };
}

const changeListeners = new WeakMap<Database, Set<() => void>>();

/**
 * Calls `listener` after each write to the records of managed machines and launches. It can run
 * inside a transaction, so the listener must not read at once. Returns the function that removes it.
 */
export function onManagedRecordsChanged(db: Database, listener: () => void): () => void {
  const listeners = changeListeners.get(db) ?? new Set();
  changeListeners.set(db, listeners.add(listener));
  return () => listeners.delete(listener);
}

function notifyChanged(db: Database): void {
  for (const listener of changeListeners.get(db) ?? []) listener();
}

export function getManagedMachine(db: Database, id: string): ManagedMachine | null {
  return db.prepare<ManagedMachine, [string]>('SELECT * FROM managed_machine WHERE id = ?').get(id);
}

function requireMachine(db: Database, id: string): ManagedMachine {
  const machine = getManagedMachine(db, id);
  if (!machine) {
    throw new Error(`Managed machine not found: ${id}`);
  }
  return machine;
}

/** The machine of a host. A destroyed machine no longer owns its host. */
export function getManagedMachineByHostId(db: Database, hostId: string): ManagedMachine | null {
  return db
    .prepare<ManagedMachine, [string]>(
      "SELECT * FROM managed_machine WHERE host_id = ? AND phase <> 'destroyed'"
    )
    .get(hostId);
}

/** The hosts that belong to a machine that is not destroyed. */
export function listManagedHostIds(db: Database): Set<string> {
  const rows = db
    .prepare<{ host_id: string }, []>(
      "SELECT host_id FROM managed_machine WHERE host_id IS NOT NULL AND phase <> 'destroyed'"
    )
    .all();
  return new Set(rows.map((row) => row.host_id));
}

/** Lists machines, oldest first. Destroyed machines are included. */
export function listManagedMachines(
  db: Database,
  filter: { projectId?: number; phase?: ManagedMachinePhase } = {}
): ManagedMachine[] {
  const conditions: string[] = [];
  const params: SQLQueryBindings[] = [];
  if (filter.projectId !== undefined) {
    conditions.push('project_id = ?');
    params.push(filter.projectId);
  }
  if (filter.phase !== undefined) {
    conditions.push('phase = ?');
    params.push(filter.phase);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  return db
    .prepare<ManagedMachine, SQLQueryBindings[]>(
      `SELECT * FROM managed_machine ${where} ORDER BY created_at, rowid`
    )
    .all(...params);
}

export interface CreateManagedMachineInput {
  provider: ManagedMachineProvider;
  resourceName: string;
  ownerId: string;
  projectId: number | null;
}

/** Records a machine in the `creating` phase. Call this before the provider call. */
export function createManagedMachine(
  db: Database,
  input: CreateManagedMachineInput
): ManagedMachine {
  assertOneOf(MANAGED_MACHINE_PROVIDERS, input.provider, 'provider');
  const id = randomUUID();
  db.prepare(
    `INSERT INTO managed_machine
       (id, provider, resource_name, owner_id, project_id, phase,
        phase_changed_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'creating',
        ${SQL_NOW_ISO_UTC}, ${SQL_NOW_ISO_UTC}, ${SQL_NOW_ISO_UTC})`
  ).run(id, input.provider, input.resourceName, input.ownerId, input.projectId);
  notifyChanged(db);
  return requireMachine(db, id);
}

function updateMachine(
  db: Database,
  id: string,
  assignments: string,
  ...params: SQLQueryBindings[]
): ManagedMachine {
  db.prepare(
    `UPDATE managed_machine SET ${assignments}, updated_at = ${SQL_NOW_ISO_UTC} WHERE id = ?`
  ).run(...params, id);
  notifyChanged(db);
  return requireMachine(db, id);
}

export function setManagedMachineProviderId(
  db: Database,
  id: string,
  providerId: string
): ManagedMachine {
  return updateMachine(db, id, 'provider_id = ?', providerId);
}

export function linkManagedMachineHost(db: Database, id: string, hostId: string): ManagedMachine {
  return db
    .transaction((): ManagedMachine => {
      requireMachine(db, id);
      if (getHost(db, hostId)?.kind !== 'runner') {
        throw new Error(`Runner host not found: ${hostId}`);
      }
      const owner = getManagedMachineByHostId(db, hostId);
      if (owner && owner.id !== id) {
        throw new Error(`Host ${hostId} already belongs to managed machine ${owner.id}`);
      }
      return updateMachine(db, id, 'host_id = ?', hostId);
    })
    .immediate();
}

/** Records the setup script of a successful setup run. */
export function recordManagedMachineSetup(
  db: Database,
  id: string,
  script: { path: string; hash: string }
): ManagedMachine {
  return updateMachine(
    db,
    id,
    'setup_script_path = ?, setup_script_hash = ?',
    script.path,
    script.hash
  );
}

/** Removes the record, so that the next preparation runs the setup script. */
export function clearManagedMachineSetup(db: Database, id: string): ManagedMachine {
  return updateMachine(db, id, 'setup_script_path = NULL, setup_script_hash = NULL');
}

/** Records the last error, or clears it with null. The message must be safe to show. */
export function setManagedMachineError(
  db: Database,
  id: string,
  message: string | null
): ManagedMachine {
  return updateMachine(
    db,
    id,
    `last_error = ?1, last_error_at = CASE WHEN ?1 IS NULL THEN NULL ELSE ${SQL_NOW_ISO_UTC} END`,
    message
  );
}

/** Whether a machine has an active launch or work that is not delivered. */
export function hasBlockingLaunch(db: Database, machineId: string): boolean {
  return (
    db
      .prepare(`SELECT 1 FROM managed_launch WHERE machine_id = ? AND ${SQL_BLOCKING_LAUNCH}`)
      .get(machineId) !== null
  );
}

function toIso(value: string): string {
  return new Date(value).toISOString();
}

export interface ManagedMachineDeadlines {
  /** Necessary for the `idle` phase. Ignored for other phases. */
  idleDeadlineAt?: string;
  /** Used only for the `hibernated` phase. Null or omitted keeps the machine without a limit. */
  deletionDeadlineAt?: string | null;
}

/**
 * Changes the phase and its deadlines. Most changes are permitted, because recovery needs them. A
 * machine with an active launch or undelivered work cannot become idle, get a deletion deadline, or
 * become `destroying`. `destroyed` records that the resource is absent, so it is always permitted,
 * and it is permanent.
 */
export function setManagedMachinePhase(
  db: Database,
  id: string,
  phase: ManagedMachinePhase,
  deadlines: ManagedMachineDeadlines = {}
): ManagedMachine {
  assertOneOf(MANAGED_MACHINE_PHASES, phase, 'machine phase');
  return db
    .transaction((): ManagedMachine => {
      const machine = requireMachine(db, id);
      if (machine.phase === 'destroyed') {
        throw new Error(`Managed machine ${id} is destroyed, so its phase cannot change`);
      }

      let idleDeadline: string | null = null;
      // A deletion that is in progress keeps the deadline that started it.
      let deletionDeadline = phase === 'destroying' ? machine.deletion_deadline_at : null;
      if (phase === 'idle') {
        if (!deadlines.idleDeadlineAt) {
          throw new Error('An idle machine needs an idle deadline');
        }
        idleDeadline = toIso(deadlines.idleDeadlineAt);
        if (hasBlockingLaunch(db, id)) {
          throw new Error(
            `Managed machine ${id} has an active launch or undelivered work, so it cannot be idle`
          );
        }
      } else if (phase === 'destroying' && hasBlockingLaunch(db, id)) {
        throw new Error(
          `Managed machine ${id} has an active launch or undelivered work, so it cannot be destroyed`
        );
      } else if (phase === 'hibernated' && deadlines.deletionDeadlineAt) {
        deletionDeadline = toIso(deadlines.deletionDeadlineAt);
        if (hasBlockingLaunch(db, id)) {
          throw new Error(
            `Managed machine ${id} has an active launch or undelivered work, so it cannot have a deletion deadline`
          );
        }
      }

      return updateMachine(
        db,
        id,
        `phase_changed_at = CASE WHEN phase = ?1 THEN phase_changed_at ELSE ${SQL_NOW_ISO_UTC} END,
         destroyed_at = CASE WHEN ?1 = 'destroyed' THEN ${SQL_NOW_ISO_UTC} END,
         phase = ?1, idle_deadline_at = ?2, deletion_deadline_at = ?3`,
        phase,
        idleDeadline,
        deletionDeadline
      );
    })
    .immediate();
}

export function getManagedLaunch(db: Database, requestId: string): ManagedLaunch | null {
  const raw = db
    .prepare<RawManagedLaunch, [string]>('SELECT * FROM managed_launch WHERE request_id = ?')
    .get(requestId);
  return raw ? toManagedLaunch(raw) : null;
}

function requireLaunch(db: Database, requestId: string): ManagedLaunch {
  const launch = getManagedLaunch(db, requestId);
  if (!launch) {
    throw new Error(`Managed launch not found: ${requestId}`);
  }
  return launch;
}

export interface EnqueueManagedLaunchInput {
  requestId: string;
  provider: ManagedMachineProvider;
  projectId: number;
  target: ManagedLaunchTarget;
  request: ManagedLaunchRequest;
}

export interface EnqueueManagedLaunchResult {
  launch: ManagedLaunch;
  /** True when the request ID was already recorded. The launch did not change. */
  existed: boolean;
}

/** The parent chat of a launch can change, so its ID is not part of the content of a request. */
function withoutParentId({ parentChatId, ...request }: ManagedLaunchRequest): object {
  return { ...request, hasParent: parentChatId !== undefined };
}

/**
 * Adds a launch to the end of the queue. The same request ID with the same content returns the
 * first launch, also when it was cancelled. The same ID with other content throws.
 */
export function enqueueManagedLaunch(
  db: Database,
  input: EnqueueManagedLaunchInput
): EnqueueManagedLaunchResult {
  assertOneOf(MANAGED_MACHINE_PROVIDERS, input.provider, 'provider');
  const targetJson = JSON.stringify(managedLaunchTargetSchema.parse(input.target));
  const requestJson = JSON.stringify(managedLaunchRequestSchema.parse(input.request));
  const target = JSON.parse(targetJson) as ManagedLaunchTarget;

  return db
    .transaction((): EnqueueManagedLaunchResult => {
      const existing = getManagedLaunch(db, input.requestId);
      if (existing) {
        const same =
          existing.provider === input.provider &&
          existing.project_id === input.projectId &&
          isDeepStrictEqual(existing.target, target) &&
          isDeepStrictEqual(
            withoutParentId(existing.request),
            withoutParentId(JSON.parse(requestJson) as ManagedLaunchRequest)
          );
        if (!same) {
          throw new Error(
            `Launch request ${input.requestId} was already used with different content`
          );
        }
        return { launch: existing, existed: true };
      }
      db.prepare(
        `INSERT INTO managed_launch
           (request_id, provider, project_id, target_json, request_json, state, plan_uuid, action,
            delivery_status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, 'pending', ${SQL_NOW_ISO_UTC}, ${SQL_NOW_ISO_UTC})`
      ).run(
        input.requestId,
        input.provider,
        input.projectId,
        targetJson,
        requestJson,
        target.kind === 'plan' ? target.planUuid : null,
        target.kind === 'plan' ? target.action : null
      );
      notifyChanged(db);
      return { launch: requireLaunch(db, input.requestId), existed: false };
    })
    .immediate();
}

/** The launches that a session asked for and that wait for their machine, oldest first. */
export function listWaitingManagedLaunchesOfParent(
  db: Database,
  parentChatId: string
): ManagedLaunch[] {
  return db
    .prepare<RawManagedLaunch, [string]>(
      `SELECT * FROM managed_launch
       WHERE json_extract(request_json, '$.parentChatId') = ? AND state IN ('queued', 'assigned')
       ORDER BY id`
    )
    .all(parentChatId)
    .map(toManagedLaunch);
}

/**
 * Gives the launches of a session that are not started yet to another chat. It includes a launch
 * that is being sent (`unknown`), because a failed one gets its record from this parent.
 */
export function moveManagedLaunchParent(db: Database, fromChatId: string, toChatId: string): void {
  db.prepare(
    `UPDATE managed_launch SET request_json = json_set(request_json, '$.parentChatId', ?)
     WHERE json_extract(request_json, '$.parentChatId') = ?
       AND state IN ('queued', 'assigned', 'unknown')`
  ).run(toChatId, fromChatId);
}

/** The queue of a provider, first in first. */
export function listQueuedManagedLaunches(
  db: Database,
  provider: ManagedMachineProvider
): ManagedLaunch[] {
  return db
    .prepare<RawManagedLaunch, [string]>(
      "SELECT * FROM managed_launch WHERE provider = ? AND state = 'queued' ORDER BY id"
    )
    .all(provider)
    .map(toManagedLaunch);
}

/** The launches of a machine, oldest first. */
export function listManagedLaunchesForMachine(db: Database, machineId: string): ManagedLaunch[] {
  return db
    .prepare<RawManagedLaunch, [string]>(
      'SELECT * FROM managed_launch WHERE machine_id = ? ORDER BY id'
    )
    .all(machineId)
    .map(toManagedLaunch);
}

/** The 1-based place of a launch in the queue of its provider. Null when it is not queued. */
export function getManagedLaunchQueuePosition(db: Database, requestId: string): number | null {
  const { position } = db
    .prepare<{ position: number }, [string]>(
      `SELECT COUNT(*) AS position
       FROM managed_launch AS own
       JOIN managed_launch AS ahead
         ON ahead.provider = own.provider AND ahead.state = 'queued' AND ahead.id <= own.id
       WHERE own.request_id = ? AND own.state = 'queued'`
    )
    .get(requestId)!;
  return position || null;
}

/** The launches of a provider in one state, oldest first. */
export function listManagedLaunchesByState(
  db: Database,
  provider: ManagedMachineProvider,
  state: ManagedLaunchState
): ManagedLaunch[] {
  return db
    .prepare<RawManagedLaunch, [string, string]>(
      'SELECT * FROM managed_launch WHERE provider = ? AND state = ? ORDER BY id'
    )
    .all(provider, state)
    .map(toManagedLaunch);
}

/** The plan launches that wait, run, or possibly run, oldest first. They keep their plans busy. */
export function listOpenManagedPlanLaunches(
  db: Database
): Array<ManagedLaunch & { target: Extract<ManagedLaunchTarget, { kind: 'plan' }> }> {
  return db
    .prepare<RawManagedLaunch, []>(
      `SELECT * FROM managed_launch
       WHERE (state = 'queued' OR ${SQL_ACTIVE_LAUNCH}) AND action IS NOT NULL ORDER BY id`
    )
    .all()
    .map(toManagedLaunch)
    .flatMap((launch) =>
      launch.target.kind === 'plan' ? [{ ...launch, target: launch.target }] : []
    );
}

/**
 * The number of machines that use a slot of the provider limit. These are all machines that are not
 * `hibernated` or `destroyed`, and each sleeping machine that has an active launch (it wakes).
 */
export function countActiveManagedMachines(db: Database, provider: ManagedMachineProvider): number {
  return db
    .prepare<{ count: number }, [string]>(
      `SELECT COUNT(*) AS count FROM managed_machine
       WHERE provider = ?
         AND (
           phase NOT IN ('hibernated', 'destroyed')
           OR (phase = 'hibernated' AND EXISTS (
             SELECT 1 FROM managed_launch
             WHERE managed_launch.machine_id = managed_machine.id AND ${SQL_ACTIVE_LAUNCH}
           ))
         )`
    )
    .get(provider)!.count;
}

/**
 * Removes a queued launch that cannot start. It fails without a machine, which
 * {@link updateManagedLaunch} does not permit. The reason must be safe to show.
 */
export function refuseManagedLaunch(
  db: Database,
  requestId: string,
  reason: string
): ManagedLaunch {
  return db
    .transaction((): ManagedLaunch => {
      const launch = requireLaunch(db, requestId);
      if (launch.state !== 'queued') {
        throw new Error(`Only a queued launch can be refused. ${requestId} is ${launch.state}`);
      }
      db.prepare(
        `UPDATE managed_launch SET state = 'failed', delivery_status = 'not_required',
           publication_status = 'not_required', results_status = 'not_required',
           last_error = ?, last_error_at = ${SQL_NOW_ISO_UTC},
           finished_at = ${SQL_NOW_ISO_UTC}, updated_at = ${SQL_NOW_ISO_UTC}
         WHERE request_id = ?`
      ).run(reason, requestId);
      notifyChanged(db);
      return requireLaunch(db, requestId);
    })
    .immediate();
}

/**
 * The oldest machine of a project in a phase that a new launch can use. A sleeping machine with an
 * error is broken, so no launch gets it.
 */
function findFreeMachine(
  db: Database,
  phase: 'idle' | 'hibernated',
  filter: { provider: ManagedMachineProvider; projectId: number; ownerId: string }
): ManagedMachine | null {
  return db
    .prepare<ManagedMachine, [string, string, number, string]>(
      `SELECT * FROM managed_machine
       WHERE phase = ? AND provider = ? AND project_id = ? AND owner_id = ?
         AND (phase <> 'hibernated' OR last_error IS NULL)
         AND NOT EXISTS (
           SELECT 1 FROM managed_launch
           WHERE managed_launch.machine_id = managed_machine.id AND ${SQL_BLOCKING_LAUNCH}
         )
       ORDER BY created_at, rowid LIMIT 1`
    )
    .get(phase, filter.provider, filter.projectId, filter.ownerId);
}

export interface ClaimManagedLaunchOptions {
  provider: ManagedMachineProvider;
  /** Only machines of this server are reused. */
  ownerId: string;
  maxActiveMachines: number;
  /** A safe reason why the launch cannot start, or null. */
  check: (launch: ManagedLaunch) => string | null;
  /** Records a new machine of the project in the `creating` phase. */
  registerMachine: (projectId: number) => ManagedMachine;
}

export type ClaimManagedLaunchResult =
  | { kind: 'empty' }
  /** The head of the queue needs a slot. */
  | { kind: 'waiting'; launch: ManagedLaunch }
  | { kind: 'refused'; launch: ManagedLaunch }
  | { kind: 'assigned'; launch: ManagedLaunch; machine: ManagedMachine };

/**
 * Takes the oldest queued launch of a provider, and only that one, in one transaction. It refuses
 * the launch, or assigns a machine of the project: an idle one, else (if the limit permits) a
 * sleeping one or a new one. A later launch never passes a launch that waits.
 */
export function claimNextManagedLaunch(
  db: Database,
  options: ClaimManagedLaunchOptions
): ClaimManagedLaunchResult {
  const { provider, ownerId } = options;
  return db
    .transaction((): ClaimManagedLaunchResult => {
      const raw = db
        .prepare<RawManagedLaunch, [string]>(
          "SELECT * FROM managed_launch WHERE provider = ? AND state = 'queued' ORDER BY id LIMIT 1"
        )
        .get(provider);
      if (!raw) return { kind: 'empty' };
      const launch = toManagedLaunch(raw);
      const projectId = launch.project_id;
      const reason = projectId === null ? 'The project was removed' : options.check(launch);
      if (projectId === null || reason !== null) {
        return { kind: 'refused', launch: refuseManagedLaunch(db, launch.request_id, reason!) };
      }

      const filter = { provider, projectId, ownerId };
      // An idle machine already uses a slot.
      let machine = findFreeMachine(db, 'idle', filter);
      if (!machine) {
        if (countActiveManagedMachines(db, provider) >= options.maxActiveMachines) {
          return { kind: 'waiting', launch };
        }
        machine = findFreeMachine(db, 'hibernated', filter) ?? options.registerMachine(projectId);
      }
      const assigned = assignManagedLaunch(db, launch.request_id, machine.id);
      return { kind: 'assigned', launch: assigned, machine: requireMachine(db, machine.id) };
    })
    .immediate();
}

/** Removes a queued launch from the queue permanently. */
export function cancelManagedLaunch(db: Database, requestId: string): ManagedLaunch {
  return db
    .transaction((): ManagedLaunch => {
      const launch = requireLaunch(db, requestId);
      if (launch.state !== 'queued') {
        throw new Error(`Only a queued launch can be cancelled. ${requestId} is ${launch.state}`);
      }
      return updateManagedLaunch(db, requestId, { state: 'cancelled' });
    })
    .immediate();
}

/**
 * Reserves a machine for a queued launch, and clears the deadlines of the machine. The phase of
 * the machine does not change.
 */
export function assignManagedLaunch(
  db: Database,
  requestId: string,
  machineId: string
): ManagedLaunch {
  return db
    .transaction((): ManagedLaunch => {
      const launch = requireLaunch(db, requestId);
      const machine = requireMachine(db, machineId);
      if (launch.state !== 'queued') {
        throw new Error(`Only a queued launch can be assigned. ${requestId} is ${launch.state}`);
      }
      if (launch.provider !== machine.provider) {
        throw new Error(`Launch ${requestId} and machine ${machineId} have different providers`);
      }
      if (launch.project_id === null || launch.project_id !== machine.project_id) {
        throw new Error(`Launch ${requestId} and machine ${machineId} have different projects`);
      }
      if (['destroying', 'destroyed', 'needs_attention'].includes(machine.phase)) {
        throw new Error(`Managed machine ${machineId} is ${machine.phase}`);
      }
      if (hasBlockingLaunch(db, machineId)) {
        throw new Error(
          `Managed machine ${machineId} has an active launch or undelivered work, so it cannot be reused`
        );
      }
      db.prepare(
        `UPDATE managed_launch SET state = 'assigned', machine_id = ?,
           assigned_at = ${SQL_NOW_ISO_UTC}, updated_at = ${SQL_NOW_ISO_UTC}
         WHERE request_id = ?`
      ).run(machineId, requestId);
      updateMachine(db, machineId, 'idle_deadline_at = NULL, deletion_deadline_at = NULL');
      return requireLaunch(db, requestId);
    })
    .immediate();
}

/** An omitted field does not change. Null clears a link or the error. */
export interface ManagedLaunchUpdate {
  state?: ManagedLaunchState;
  deliveryStatus?: ManagedDeliveryStatus;
  planUuid?: string | null;
  action?: string | null;
  jobUuid?: string | null;
  sessionId?: string | null;
  workspaceRef?: string | null;
  /** Null clears it, for a preparation that starts again. */
  lastStep?: ManagedLaunchStep | null;
  /** The message must be safe to show. */
  lastError?: string | null;
}

export function updateManagedLaunch(
  db: Database,
  requestId: string,
  update: ManagedLaunchUpdate
): ManagedLaunch {
  const { state, deliveryStatus, lastError } = update;
  if (state !== undefined) assertOneOf(MANAGED_LAUNCH_STATES, state, 'launch state');
  if (deliveryStatus !== undefined) {
    assertOneOf(MANAGED_DELIVERY_STATUSES, deliveryStatus, 'delivery status');
  }

  if (update.lastStep) assertOneOf(MANAGED_LAUNCH_STEPS, update.lastStep, 'launch step');

  const updated = db
    .transaction((): ManagedLaunch => {
      const launch = requireLaunch(db, requestId);
      if (state !== undefined && state !== launch.state) {
        if (FINISHED_LAUNCH_STATES.includes(launch.state)) {
          throw new Error(`Launch ${requestId} is ${launch.state}, so its state cannot change`);
        }
        if (launch.machine_id === null && state !== 'cancelled') {
          throw new Error(`Launch ${requestId} has no machine, so it cannot be ${state}`);
        }
        if (launch.machine_id !== null && state === 'queued') {
          throw new Error(`Launch ${requestId} has a machine, so it cannot be queued again`);
        }
      }

      const assignments = [`updated_at = ${SQL_NOW_ISO_UTC}`];
      const params: SQLQueryBindings[] = [];
      const columns: Array<[column: string, value: string | null | undefined]> = [
        ['state', state],
        ['delivery_status', deliveryStatus],
        ['publication_status', deliveryStatus],
        ['results_status', deliveryStatus],
        ['plan_uuid', update.planUuid],
        ['action', update.action],
        ['job_uuid', update.jobUuid],
        ['session_id', update.sessionId],
        ['workspace_ref', update.workspaceRef],
        ['last_step', update.lastStep],
        ['last_error', lastError],
      ];
      for (const [column, value] of columns) {
        if (value !== undefined) {
          assignments.push(`${column} = ?`);
          params.push(value);
        }
      }
      if (lastError !== undefined) {
        assignments.push(`last_error_at = ${lastError === null ? 'NULL' : SQL_NOW_ISO_UTC}`);
      }
      if (state !== undefined && FINISHED_LAUNCH_STATES.includes(state)) {
        assignments.push(`finished_at = COALESCE(finished_at, ${SQL_NOW_ISO_UTC})`);
      }
      db.prepare(`UPDATE managed_launch SET ${assignments.join(', ')} WHERE request_id = ?`).run(
        ...params,
        requestId
      );
      return requireLaunch(db, requestId);
    })
    .immediate();
  notifyChanged(db);
  return updated;
}

/**
 * The launches that ended without success since a time, newest first: failed launches, and
 * launches whose work was lost with their machine.
 */
export function listFailedManagedLaunches(
  db: Database,
  since: string,
  limit: number
): ManagedLaunch[] {
  return db
    .prepare<RawManagedLaunch, [string, number]>(
      `SELECT * FROM managed_launch
       WHERE updated_at >= ? AND (state = 'failed' OR (delivery_status = 'failed' AND EXISTS (
           SELECT 1 FROM managed_machine
           WHERE managed_machine.id = managed_launch.machine_id AND phase = 'destroyed'
         )))
       ORDER BY updated_at DESC, id DESC LIMIT ?`
    )
    .all(since, limit)
    .map(toManagedLaunch);
}

/**
 * The completed launches whose delivery is not confirmed, oldest first. Without the launches of
 * destroyed machines: their work cannot arrive.
 */
export function listUndeliveredManagedLaunches(
  db: Database,
  provider: ManagedMachineProvider
): ManagedLaunch[] {
  return db
    .prepare<RawManagedLaunch, [string]>(
      `SELECT * FROM managed_launch
       WHERE provider = ? AND state = 'completed' AND delivery_status IN ('pending', 'failed')
         AND NOT EXISTS (
           SELECT 1 FROM managed_machine
           WHERE managed_machine.id = managed_launch.machine_id AND phase = 'destroyed'
         )
       ORDER BY id`
    )
    .all(provider)
    .map(toManagedLaunch);
}

/**
 * Records that the work of a machine is lost, because its resource no longer exists. A running or
 * uncertain launch fails. Each delivery that is not confirmed fails. An assigned launch does not
 * change: its preparation fails. The message must be safe to show.
 */
export function recordLostManagedLaunches(db: Database, machineId: string, message: string): void {
  db.transaction((): void => {
    db.prepare(
      `UPDATE managed_launch SET state = 'failed', finished_at = ${SQL_NOW_ISO_UTC}
       WHERE machine_id = ? AND state IN ('running', 'unknown')`
    ).run(machineId);
    const lost = (part: 'publication' | 'results'): string =>
      `${part}_error = CASE WHEN ${part}_status IN ('delivered', 'not_required')
         THEN ${part}_error ELSE ?1 END,
       ${part}_status = CASE WHEN ${part}_status IN ('delivered', 'not_required')
         THEN ${part}_status ELSE 'failed' END`;
    db.prepare(
      `UPDATE managed_launch SET ${lost('publication')}, ${lost('results')},
         delivery_status = 'failed', last_error = ?1, last_error_at = ${SQL_NOW_ISO_UTC},
         updated_at = ${SQL_NOW_ISO_UTC}
       WHERE machine_id = ?2 AND state IN ('completed', 'failed')
         AND delivery_status IN ('pending', 'failed')`
    ).run(message, machineId);
  }).immediate();
  notifyChanged(db);
}

export interface ManagedDeliveryOutcome {
  status: ManagedDeliveryStatus;
  /** The message must be safe to show. */
  error?: string;
}

function isConfirmedDelivery(status: ManagedDeliveryStatus): boolean {
  return status === 'delivered' || status === 'not_required';
}

function deliveryStatusOf(
  publication: ManagedDeliveryStatus,
  results: ManagedDeliveryStatus
): ManagedDeliveryStatus {
  if (publication === 'failed' || results === 'failed') return 'failed';
  if (publication === 'pending' || results === 'pending') return 'pending';
  return publication === 'not_required' && results === 'not_required'
    ? 'not_required'
    : 'delivered';
}

/**
 * Records a delivery report of a completed launch. A confirmed outcome stays confirmed, so a
 * duplicate or a late older report cannot take it back. Other launches do not change.
 */
export function recordManagedDelivery(
  db: Database,
  requestId: string,
  report: { publication: ManagedDeliveryOutcome; results: ManagedDeliveryOutcome }
): ManagedLaunch {
  assertOneOf(MANAGED_DELIVERY_STATUSES, report.publication.status, 'publication status');
  assertOneOf(MANAGED_DELIVERY_STATUSES, report.results.status, 'results status');
  return db
    .transaction((): ManagedLaunch => {
      const launch = requireLaunch(db, requestId);
      if (launch.state !== 'completed' || isConfirmedDelivery(launch.delivery_status)) {
        return launch;
      }
      const merge = (
        stored: ManagedDeliveryStatus,
        storedError: string | null,
        reported: ManagedDeliveryOutcome
      ): [ManagedDeliveryStatus, string | null] => {
        if (isConfirmedDelivery(stored)) return [stored, storedError];
        const error = isConfirmedDelivery(reported.status) ? null : (reported.error ?? null);
        return [reported.status, error];
      };
      const [publication, publicationError] = merge(
        launch.publication_status,
        launch.publication_error,
        report.publication
      );
      const [results, resultsError] = merge(
        launch.results_status,
        launch.results_error,
        report.results
      );
      db.prepare(
        `UPDATE managed_launch SET publication_status = ?, publication_error = ?,
           results_status = ?, results_error = ?, delivery_status = ?,
           delivery_reported_at = ${SQL_NOW_ISO_UTC}, updated_at = ${SQL_NOW_ISO_UTC}
         WHERE request_id = ?`
      ).run(
        publication,
        publicationError,
        results,
        resultsError,
        deliveryStatusOf(publication, results),
        requestId
      );
      notifyChanged(db);
      return requireLaunch(db, requestId);
    })
    .immediate();
}
