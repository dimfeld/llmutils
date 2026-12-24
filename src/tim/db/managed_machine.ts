import type { Database, SQLQueryBindings } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as z from 'zod/v4';

import { MANAGED_MACHINE_PROVIDERS, type ManagedMachineProvider } from '../configSchema.js';
import { chatOptions, planIdentitySchema } from '../launch/action_spec.js';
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

// The stored JSON has only these keys, so that environment values and tokens cannot get into it.
export const managedLaunchTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('project_chat') }),
  z.strictObject({
    kind: z.literal('plan'),
    planUuid: planIdentitySchema.shape.planUuid,
    action: z.enum(['generate', 'agent', 'review', 'proof']),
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
  delivery_status: ManagedDeliveryStatus;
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

function hasBlockingLaunch(db: Database, machineId: string): boolean {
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
 * machine with an active launch or undelivered work cannot become idle or get a deletion deadline.
 * `destroyed` is permanent.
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

function listExpired(
  db: Database,
  phase: 'idle' | 'hibernated',
  column: 'idle_deadline_at' | 'deletion_deadline_at',
  now: string
): ManagedMachine[] {
  // An assigned machine keeps its phase until it wakes, and a delivery can fail after the deadline
  // was set. Do not list such machines.
  return db
    .prepare<ManagedMachine, [string, string]>(
      `SELECT * FROM managed_machine
       WHERE phase = ? AND ${column} <= ?
         AND NOT EXISTS (
           SELECT 1 FROM managed_launch
           WHERE managed_launch.machine_id = managed_machine.id AND ${SQL_BLOCKING_LAUNCH}
         )
       ORDER BY ${column}, id`
    )
    .all(phase, toIso(now));
}

/** Idle machines whose idle deadline is at or before `now`. */
export function listIdleExpiredMachines(db: Database, now: string): ManagedMachine[] {
  return listExpired(db, 'idle', 'idle_deadline_at', now);
}

/** Sleeping machines whose deletion deadline is at or before `now`. */
export function listDeletionExpiredMachines(db: Database, now: string): ManagedMachine[] {
  return listExpired(db, 'hibernated', 'deletion_deadline_at', now);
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
          isDeepStrictEqual(existing.request, JSON.parse(requestJson));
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
      return { launch: requireLaunch(db, input.requestId), existed: false };
    })
    .immediate();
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

  return db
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
        ['plan_uuid', update.planUuid],
        ['action', update.action],
        ['job_uuid', update.jobUuid],
        ['session_id', update.sessionId],
        ['workspace_ref', update.workspaceRef],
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
}
