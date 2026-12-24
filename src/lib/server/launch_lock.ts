/**
 * The launch reservations of the web server. A reservation keeps a plan or a PR for one launch,
 * from the request until the session of the run protects the target itself.
 *
 * States of a reservation:
 *
 * - `starting`: the launch request is open, or the host confirmed the start and no session
 *   registered yet. There is no expiry while the request is open. After a confirmed start, a
 *   reservation without any evidence of the run ends after `LAUNCH_HANDOFF_MS`.
 * - `unknown`: the host did not answer, or it was removed, so the process may have started. It
 *   never expires. A late result, a session or a job of the launch resolves it, or the user
 *   clears it.
 *
 * A reservation is released when the start failed, when the process already ended with success,
 * when a session with its launch request ID names one of its targets, when that session ends, or
 * when all jobs of that ID ended. A session that does not name a target yet is *attached*: the
 * reservation stays and is shown as `running` with that session.
 *
 * A group launch (`holdUntilSessionEnds`) stays until its session disconnects, because the child
 * runs that did not start yet have no other protection. While its session runs, it does not own
 * the plans that agent-multi does not start again (finished or deferred).
 *
 * Keys and links: a reservation *owns* `plan:<uuid>` for its plans, `pr:<url>` for its PRs, and
 * `pr:<url>` for each PR that is linked to one of its plans. A new launch *checks* its own keys,
 * plus `plan:<uuid>` for each plan that is linked to one of those PRs. It is refused when the two
 * sets share a key. So a plan and its linked PR block each other in both directions, two PRs of
 * one plan do not, and two plans that share no PR do not. The same checked keys apply to running
 * sessions and to valid workspace locks.
 *
 * The plan launches on managed machines are not in this registry. Their rows in `managed_launch`
 * own the same keys from the request until the exit, and the conflict check reads them.
 *
 * The reservations are in memory. Those of runner hosts are also in the database and come back
 * as `unknown` after a restart.
 */
import type { Database } from 'bun:sqlite';

import { tryCanonicalizePrUrl } from '$common/github/identifiers.js';
import { deleteAutoRunLaunch } from '$tim/db/auto_run_launch.js';
import { listJobStatusesForLaunch } from '$tim/db/job.js';
import {
  deleteLaunchReservation,
  insertLaunchReservation,
  listLaunchReservations,
} from '$tim/db/launch_reservation.js';
import {
  getManagedMachine,
  listOpenManagedPlanLaunches,
  type ManagedLaunchState,
} from '$tim/db/managed_machine.js';
import { getHost } from '$tim/db/host.js';
import { getPlanByUuid } from '$tim/db/plan.js';
import { getLinkedPlansByPrUrl, getPrStatusForPlan } from '$tim/db/pr_status.js';
import { getActiveWorkspacesForPlan } from '$tim/db/workspace_lock.js';
import { isWorkCompleteStatus } from '$tim/plans/plan_state_utils.js';

import { listRemotePlanWorkspaces, refreshHostLocks } from './host_locks.js';
import type { RunnerHub } from './runner_hub.js';
import { getRunnerHub, getSessionManager } from './session_context.js';
import type { SessionData, SessionManager } from './session_manager.js';

/** How long a confirmed start without evidence of the run stays reserved. */
export const LAUNCH_HANDOFF_MS = 2 * 60 * 1000;

export type ReservationState = 'starting' | 'unknown';

export interface LaunchReservationHost {
  hostId: string;
  name: string | null;
  kind: 'server' | 'runner';
}

export interface LaunchReservation {
  requestId: string;
  /** Null only for the server when it has no host row. */
  hostId: string | null;
  hostName: string | null;
  command: string;
  planUuids: string[];
  prUrls: string[];
  state: ReservationState;
  createdAt: string;
}

export interface LaunchTargets {
  planUuids?: readonly string[];
  prUrls?: readonly string[];
}

export interface ReserveLaunchInput extends LaunchTargets {
  command: string;
  /** Omit for the server host. */
  host?: LaunchReservationHost;
  requestId?: string;
  /** For a group launch: keep the reservation until the session of the launch ends. */
  holdUntilSessionEnds?: boolean;
  /** Replaces the session manager of the web server. */
  sessionManager?: ReservationSessionManager | null;
}

/** What blocks a launch. */
export interface LaunchConflict {
  /**
   * `managed_waiting` (in the queue or in preparation) and `managed_unknown` are launches on managed
   * machines. The user cannot clear them.
   */
  state: ReservationState | 'running' | 'workspace_locked' | 'managed_waiting' | 'managed_unknown';
  hostId: string | null;
  hostName: string | null;
  command: string | null;
  /** Set for a reservation. An `unknown` reservation can be cleared with it. */
  requestId?: string;
  /** A launch on a managed machine. `requestId` identifies it. */
  managed?: true;
  connectionId?: string;
  workspacePath?: string;
  since?: string;
  hostOffline?: boolean;
  /** The time of the host report that shows the lock. */
  reportedAt?: string;
  message: string;
}

export type ReserveLaunchResult =
  | { ok: true; reservation: LaunchReservation }
  | { ok: false; conflict: LaunchConflict };

/** A background service can give a manager that has only some of these queries. */
export type ReservationSessionManager = Partial<
  Pick<SessionManager, 'hasActiveSessionForPlan' | 'hasActiveSessionForPr' | 'getStoredSession'>
>;

interface ReservationEntry {
  reservation: LaunchReservation;
  ownedKeys: Set<string>;
  /** Null for a reservation that was made without a database. */
  db: Database | null;
  persisted: boolean;
  holdUntilSessionEnds: boolean;
  /** When the start was confirmed. Null while the launch request is open. */
  confirmedAt: number | null;
  /** The running session of the launch that does not protect the targets itself. */
  session: { connectionId: string; hostId: string | null; hostName: string | null } | null;
}

interface ReservationRegistry {
  entries: Map<string, ReservationEntry>;
  loadedDbs: WeakSet<Database>;
  listeningTo: SessionManager | null;
  unsubscribe: Array<() => void>;
}

const registryKey = Symbol.for('tim.web.launchReservations');

function getRegistry(): ReservationRegistry {
  const globalState = globalThis as typeof globalThis & {
    [registryKey]?: ReservationRegistry;
  };
  globalState[registryKey] ??= {
    entries: new Map(),
    loadedDbs: new WeakSet(),
    listeningTo: null,
    unsubscribe: [],
  };
  return globalState[registryKey];
}

export function planTargetKey(planUuid: string): string {
  return `plan:${planUuid}`;
}

export function prTargetKey(canonicalPrUrl: string): string {
  return `pr:${canonicalPrUrl}`;
}

function currentSessionManager(): SessionManager | null {
  try {
    return getSessionManager();
  } catch {
    return null;
  }
}

function currentRunnerHub(): RunnerHub | null {
  try {
    return getRunnerHub();
  } catch {
    return null;
  }
}

/** Release or hold reservations when the session of their launch changes. */
export function watchLaunchSessions(manager: SessionManager): void {
  const registry = getRegistry();
  if (registry.listeningTo === manager || typeof manager.subscribe !== 'function') return;
  for (const unsubscribe of registry.unsubscribe) unsubscribe();
  registry.listeningTo = manager;
  const registered = ({ session }: { session: SessionData }): void => {
    onLaunchSession(session, false);
  };
  registry.unsubscribe = [
    manager.subscribe('session:new', registered),
    manager.subscribe('session:update', registered),
    manager.subscribe('session:disconnect', ({ session }) => onLaunchSession(session, true)),
  ];
}

function onLaunchSession(session: SessionData, ended: boolean): void {
  const requestId = session.sessionInfo.launchRequestId;
  const entry = requestId ? getRegistry().entries.get(requestId) : undefined;
  if (!requestId || !entry) return;
  if (ended || (!entry.holdUntilSessionEnds && coversTargets(session, entry.reservation))) {
    releaseLaunch(requestId);
    return;
  }
  entry.session = {
    connectionId: session.connectionId,
    hostId: session.hostId ?? null,
    hostName: session.hostName ?? null,
  };
  entry.reservation.state = 'starting';
}

/** True when the conflict check finds the session for the targets of the reservation. */
function coversTargets(session: SessionData, reservation: LaunchReservation): boolean {
  const { planUuid, linkedPrUrl } = session.sessionInfo;
  return (
    (planUuid != null && reservation.planUuids.includes(planUuid)) ||
    (linkedPrUrl != null && reservation.prUrls.includes(canonicalPrUrl(linkedPrUrl)))
  );
}

/**
 * Load the stored reservations and follow the current session manager. Call it at server start,
 * before runner hosts connect. Each function that gets a database also does this.
 */
export function loadLaunchReservations(db: Database | null): void {
  const manager = currentSessionManager();
  if (manager) watchLaunchSessions(manager);
  const registry = getRegistry();
  if (!db || registry.loadedDbs.has(db)) return;
  registry.loadedDbs.add(db);
  for (const stored of listLaunchReservations(db)) {
    if (registry.entries.has(stored.requestId)) continue;
    const reservation: LaunchReservation = {
      requestId: stored.requestId,
      hostId: stored.hostId,
      hostName: stored.hostName,
      command: stored.command,
      planUuids: stored.planUuids,
      prUrls: stored.prUrls,
      state: 'unknown',
      createdAt: stored.createdAt,
    };
    registry.entries.set(stored.requestId, {
      reservation,
      ownedKeys: expandTargets(db, reservation).ownedKeys,
      db,
      persisted: true,
      holdUntilSessionEnds: stored.holdUntilSessionEnds,
      confirmedAt: null,
      session: null,
    });
  }
}

interface ExpandedTargets {
  /** The keys that a reservation of these targets owns. */
  ownedKeys: Set<string>;
  /** The plans whose work conflicts with these targets. */
  planUuids: Set<string>;
  /** The PRs whose work conflicts with these targets. */
  prUrls: Set<string>;
}

function canonicalPrUrl(prUrl: string): string {
  return tryCanonicalizePrUrl(prUrl) ?? prUrl;
}

/** Add the direct links of the targets. Links are followed one time only. */
function expandTargets(db: Database | null, targets: LaunchTargets): ExpandedTargets {
  const ownPlans = targets.planUuids ?? [];
  const prUrls = new Set((targets.prUrls ?? []).map(canonicalPrUrl));
  if (db) {
    for (const planUuid of ownPlans) {
      for (const detail of getPrStatusForPlan(db, planUuid)) {
        prUrls.add(canonicalPrUrl(detail.status.pr_url));
      }
    }
  }
  const planUuids = new Set(ownPlans);
  if (db) {
    for (const plans of getLinkedPlansByPrUrl(db, [...prUrls]).values()) {
      for (const plan of plans) planUuids.add(plan.planUuid);
    }
  }
  return {
    ownedKeys: new Set([...ownPlans.map(planTargetKey), ...[...prUrls].map(prTargetKey)]),
    planUuids,
    prUrls,
  };
}

/** The keys that a reservation owns now. */
function currentOwnedKeys(entry: ReservationEntry): Set<string> {
  const { db, reservation } = entry;
  if (!entry.holdUntilSessionEnds || !entry.session || !db) return entry.ownedKeys;
  const planUuids = reservation.planUuids.filter((planUuid) => {
    const status = getPlanByUuid(db, planUuid)?.status;
    return !isWorkCompleteStatus(status) && status !== 'deferred';
  });
  return expandTargets(db, { planUuids, prUrls: reservation.prUrls }).ownedKeys;
}

/** The keys that must be free for these targets. */
function checkedKeys(targets: ExpandedTargets): string[] {
  return [...[...targets.planUuids].map(planTargetKey), ...[...targets.prUrls].map(prTargetKey)];
}

function findReservationConflict(targets: ExpandedTargets): LaunchConflict | null {
  const checked = checkedKeys(targets);
  for (const entry of getRegistry().entries.values()) {
    const ownedKeys = currentOwnedKeys(entry);
    if (!checked.some((key) => ownedKeys.has(key))) continue;
    const { reservation, session } = entry;
    if (session) {
      return {
        state: 'running',
        hostId: session.hostId ?? reservation.hostId,
        hostName: session.hostName ?? reservation.hostName,
        command: reservation.command,
        requestId: reservation.requestId,
        connectionId: session.connectionId,
        since: reservation.createdAt,
        message: 'A session is already running for this work.',
      };
    }
    const onHost = reservation.hostName ? ` on host ${reservation.hostName}` : '';
    return {
      state: reservation.state,
      hostId: reservation.hostId,
      hostName: reservation.hostName,
      command: reservation.command,
      requestId: reservation.requestId,
      since: reservation.createdAt,
      message:
        reservation.state === 'unknown'
          ? `The state of an earlier "${reservation.command}" launch${onHost} is unknown. Check the host, then clear the launch.`
          : `A "${reservation.command}" launch${onHost} is starting.`,
    };
  }
  return null;
}

function findSessionConflict(
  manager: ReservationSessionManager | null,
  targets: ExpandedTargets
): LaunchConflict | null {
  if (!manager) return null;
  const matches = [
    ...[...targets.planUuids].map((uuid) => () => manager.hasActiveSessionForPlan?.(uuid)),
    ...[...targets.prUrls].map((url) => () => manager.hasActiveSessionForPr?.(url)),
  ];
  for (const match of matches) {
    const found = match();
    if (!found?.active) continue;
    const session = found.connectionId
      ? (manager.getStoredSession?.(found.connectionId) ?? null)
      : null;
    return {
      state: 'running',
      hostId: session?.hostId ?? null,
      hostName: session?.hostName ?? null,
      command: session?.sessionInfo.command ?? null,
      connectionId: found.connectionId,
      message: 'A session is already running for this work.',
    };
  }
  return null;
}

function describeManagedLaunch(
  command: string,
  state: ManagedLaunchState
): Pick<LaunchConflict, 'state' | 'message'> {
  if (state === 'running') {
    return { state: 'running', message: 'A session is already running for this work.' };
  }
  if (state === 'unknown') {
    return {
      state: 'managed_unknown',
      message: `The state of a "${command}" launch on a managed machine is not known yet. The server continues to check it.`,
    };
  }
  return {
    state: 'managed_waiting',
    message:
      state === 'queued'
        ? `A "${command}" launch waits for a managed machine.`
        : `A managed machine is in preparation for a "${command}" launch.`,
  };
}

/** The first plan launch on a managed machine that owns one of the keys. */
function findManagedConflict(
  db: Database,
  checked: readonly string[],
  excludeRequestId?: string
): LaunchConflict | null {
  for (const launch of listOpenManagedPlanLaunches(db)) {
    if (launch.request_id === excludeRequestId) continue;
    const { planUuid, action } = launch.target;
    const { ownedKeys } = expandTargets(db, { planUuids: [planUuid] });
    if (!checked.some((key) => ownedKeys.has(key))) continue;
    const hostId = launch.machine_id
      ? (getManagedMachine(db, launch.machine_id)?.host_id ?? null)
      : null;
    return {
      ...describeManagedLaunch(action, launch.state),
      hostId,
      hostName: hostId ? (getHost(db, hostId)?.name ?? null) : null,
      command: action,
      requestId: launch.request_id,
      managed: true,
      ...(launch.session_id ? { connectionId: launch.session_id } : {}),
      since: launch.created_at,
    };
  }
  return null;
}

function findLockConflict(db: Database, targets: ExpandedTargets): LaunchConflict | null {
  for (const planUuid of targets.planUuids) {
    const plan = getPlanByUuid(db, planUuid);
    if (!plan) continue;
    const [workspace] = getActiveWorkspacesForPlan(db, plan.project_id, plan.plan_id);
    if (!workspace) continue;
    return {
      state: 'workspace_locked',
      hostId: currentRunnerHub()?.getServerHostId() ?? null,
      hostName: workspace.hostname,
      command: null,
      workspacePath: workspace.workspacePath,
      since: workspace.startedAt,
      message: `Plan ${plan.plan_id} is active in workspace ${workspace.workspacePath}.`,
    };
  }

  const [remote] = listRemotePlanWorkspaces(db, currentRunnerHub(), targets.planUuids);
  if (!remote) return null;
  const offline = remote.hostOffline
    ? ` The host is offline; this is from its report of ${remote.reportedAt}.`
    : '';
  return {
    state: 'workspace_locked',
    hostId: remote.hostId,
    hostName: remote.hostName,
    command: remote.command,
    workspacePath: remote.workspacePath,
    since: remote.since,
    hostOffline: remote.hostOffline,
    ...(remote.reportedAt ? { reportedAt: remote.reportedAt } : {}),
    message: `Plan ${remote.planId} is active in workspace ${remote.workspacePath} on host ${remote.hostName}.${offline}`,
  };
}

function findConflict(
  db: Database,
  targets: ExpandedTargets,
  sessionManager: ReservationSessionManager | null,
  excludeRequestId?: string
): LaunchConflict | null {
  return (
    findReservationConflict(targets) ??
    findSessionConflict(sessionManager, targets) ??
    findManagedConflict(db, checkedKeys(targets), excludeRequestId) ??
    findLockConflict(db, targets)
  );
}

/**
 * Check the targets and reserve them. This is synchronous, so two requests cannot both pass. On a
 * conflict nothing is reserved. Call `refreshLaunchLocks()` first when a remote host can have an
 * old report.
 */
export function reserveLaunch(db: Database, input: ReserveLaunchInput): ReserveLaunchResult {
  loadLaunchReservations(db);
  sweepReservations();
  const targets = expandTargets(db, input);
  const sessionManager =
    input.sessionManager === undefined ? currentSessionManager() : input.sessionManager;
  const conflict = findConflict(db, targets, sessionManager);
  if (conflict) return { ok: false, conflict };

  const serverHostId = input.host ? null : (currentRunnerHub()?.getServerHostId() ?? null);
  const reservation: LaunchReservation = {
    requestId: input.requestId ?? crypto.randomUUID(),
    hostId: input.host?.hostId ?? serverHostId,
    hostName: input.host?.name ?? null,
    command: input.command,
    planUuids: [...(input.planUuids ?? [])],
    prUrls: (input.prUrls ?? []).map(canonicalPrUrl),
    state: 'starting',
    createdAt: new Date().toISOString(),
  };
  const persisted = input.host?.kind === 'runner';
  const holdUntilSessionEnds = input.holdUntilSessionEnds ?? false;
  if (persisted) {
    insertLaunchReservation(db, {
      ...reservation,
      hostId: input.host!.hostId,
      holdUntilSessionEnds,
    });
  }
  getRegistry().entries.set(reservation.requestId, {
    reservation,
    ownedKeys: targets.ownedKeys,
    db,
    persisted,
    holdUntilSessionEnds,
    confirmedAt: null,
    session: null,
  });
  return { ok: true, reservation: { ...reservation } };
}

/** Get new reports from online hosts that show a lock for the targets. */
export async function refreshLaunchLocks(db: Database, targets: LaunchTargets): Promise<void> {
  await refreshHostLocks(db, currentRunnerHub(), expandTargets(db, targets).planUuids);
}

export interface LaunchConflictOptions {
  /** A managed launch that does not block itself. */
  excludeRequestId?: string;
  /** Replaces the session manager of the web server. */
  sessionManager?: ReservationSessionManager | null;
}

/** What blocks a launch of these targets now, or null. */
export function getLaunchConflict(
  db: Database,
  targets: LaunchTargets,
  { excludeRequestId, sessionManager = currentSessionManager() }: LaunchConflictOptions = {}
): LaunchConflict | null {
  loadLaunchReservations(db);
  sweepReservations();
  return findConflict(db, expandTargets(db, targets), sessionManager, excludeRequestId);
}

/** All reservations that block these targets, for example to show and clear `unknown` ones. */
export function listLaunchReservationsFor(
  db: Database,
  targets: LaunchTargets
): LaunchReservation[] {
  loadLaunchReservations(db);
  sweepReservations();
  const expanded = expandTargets(db, targets);
  const checked = checkedKeys(expanded);
  return [...getRegistry().entries.values()]
    .filter((entry) => {
      const ownedKeys = currentOwnedKeys(entry);
      return checked.some((key) => ownedKeys.has(key));
    })
    .map((entry) => ({ ...entry.reservation }));
}

/** The launch did not start, or its process already ended with success. */
export function releaseLaunch(requestId: string): void {
  const registry = getRegistry();
  const entry = registry.entries.get(requestId);
  if (!entry) return;
  registry.entries.delete(requestId);
  if (entry.persisted && entry.db) {
    try {
      deleteLaunchReservation(entry.db, requestId);
    } catch (err) {
      console.warn(`[launch_reservations] Could not delete the reservation ${requestId}`, err);
    }
  }
}

export interface LaunchOutcome {
  ok: boolean;
  earlyExit?: boolean;
  /** The host did not answer in time. */
  timedOut?: boolean;
  /** The host was removed before it answered. */
  hostRemoved?: boolean;
}

/**
 * Apply the result of a launch, also a late one. A result for a released or cleared request ID
 * does nothing. With `hostId`, a result from another host does nothing.
 */
export function settleLaunch(requestId: string, outcome: LaunchOutcome, hostId?: string): void {
  const entry = getRegistry().entries.get(requestId);
  if (!entry || (hostId !== undefined && entry.reservation.hostId !== hostId)) return;
  if (!outcome.ok && (outcome.timedOut || outcome.hostRemoved)) {
    if (!entry.session) entry.reservation.state = 'unknown';
    return;
  }
  if (!outcome.ok || outcome.earlyExit) {
    releaseLaunch(requestId);
    return;
  }
  entry.reservation.state = 'starting';
  entry.confirmedAt ??= Date.now();
}

/** The answer of a web launch action when something blocks the launch. */
export function alreadyRunning(conflict: LaunchConflict): {
  status: 'already_running';
  connectionId?: string;
  message?: string;
} {
  // A running or starting launch needs no text. The user cannot see the reason of the other states.
  const needsText = conflict.state !== 'running' && conflict.state !== 'starting';
  return {
    status: 'already_running',
    ...(conflict.connectionId ? { connectionId: conflict.connectionId } : {}),
    ...(needsText ? { message: conflict.message } : {}),
  };
}

/** Start a process for a reservation and apply its result. */
export async function runReservedLaunch<T extends { success: boolean; earlyExit?: boolean }>(
  requestId: string,
  start: () => Promise<T>
): Promise<T> {
  let result: T;
  try {
    result = await start();
  } catch (err) {
    releaseLaunch(requestId);
    throw err;
  }
  settleLaunch(requestId, { ok: result.success, earlyExit: result.earlyExit });
  return result;
}

/** Free an `unknown` launch after the user checked the host. Returns false for any other state. */
export function clearUncertainLaunch(db: Database, requestId: string): boolean {
  loadLaunchReservations(db);
  sweepReservations();
  if (getRegistry().entries.get(requestId)?.reservation.state !== 'unknown') return false;
  releaseLaunch(requestId);
  // The user says that the run does not exist, so an automatic run gives up its slot.
  deleteAutoRunLaunch(db, requestId);
  return true;
}

/** True when a reservation of this launch still exists. */
export function hasLaunchReservation(db: Database, requestId: string): boolean {
  loadLaunchReservations(db);
  sweepReservations();
  return getRegistry().entries.has(requestId);
}

/** The plans that a reservation or an open managed launch of this command keeps. */
export function listReservedPlanUuids(db: Database, command: string): string[] {
  loadLaunchReservations(db);
  sweepReservations();
  const reserved = [...getRegistry().entries.values()]
    .filter((entry) => entry.reservation.command === command)
    .flatMap((entry) => entry.reservation.planUuids);
  const managed = listOpenManagedPlanLaunches(db)
    .filter(({ target }) => target.action === command)
    .map(({ target }) => target.planUuid);
  return [...new Set([...reserved, ...managed])];
}

/** Apply job results and the end of the handoff time. Runs before each read of the registry. */
function sweepReservations(): void {
  const now = Date.now();
  for (const [requestId, entry] of getRegistry().entries) {
    const jobs = entry.db ? listJobStatusesForLaunch(entry.db, requestId) : [];
    if (jobs.includes('running')) {
      entry.reservation.state = 'starting';
      entry.confirmedAt ??= now;
    } else if (entry.session) {
      continue;
    } else if (jobs.length > 0) {
      releaseLaunch(requestId);
    } else if (
      entry.reservation.state === 'starting' &&
      entry.confirmedAt !== null &&
      now - entry.confirmedAt >= LAUNCH_HANDOFF_MS &&
      !(entry.db && findLockConflict(entry.db, expandTargets(entry.db, entry.reservation)))
    ) {
      releaseLaunch(requestId);
    }
  }
}

function hasReservationFor(key: string, db?: Database): boolean {
  sweepReservations();
  return (
    [...getRegistry().entries.values()].some((entry) => currentOwnedKeys(entry).has(key)) ||
    (db !== undefined && findManagedConflict(db, [key]) !== null)
  );
}

/** True when a reservation owns the plan. With a database, also when a managed launch owns it. */
export function isPlanLaunching(planUuid: string, db?: Database): boolean {
  return hasReservationFor(planTargetKey(planUuid), db);
}

/** Like {@link isPlanLaunching}, for a PR, also through a linked plan. */
export function isPrLaunching(prUrl: string, db?: Database): boolean {
  return hasReservationFor(prTargetKey(prUrl), db);
}

/** Reserve targets without a check and without links. Only for tests that need a busy target. */
function presetReservation(targets: LaunchTargets): string {
  const manager = currentSessionManager();
  if (manager) watchLaunchSessions(manager);
  const requestId = crypto.randomUUID();
  getRegistry().entries.set(requestId, {
    reservation: {
      requestId,
      hostId: null,
      hostName: null,
      command: 'test',
      planUuids: [...(targets.planUuids ?? [])],
      prUrls: [...(targets.prUrls ?? [])],
      state: 'starting',
      createdAt: new Date().toISOString(),
    },
    ownedKeys: expandTargets(null, targets).ownedKeys,
    db: null,
    persisted: false,
    holdUntilSessionEnds: false,
    confirmedAt: null,
    session: null,
  });
  return requestId;
}

/** For tests. Returns the request ID. */
export function setLaunchLock(planUuid: string): string {
  return presetReservation({ planUuids: [planUuid] });
}

/** For tests. Returns the request ID. */
export function setPrLaunchLock(prUrl: string): string {
  return presetReservation({ prUrls: [prUrl] });
}

function releaseOwners(key: string): void {
  for (const [requestId, entry] of getRegistry().entries) {
    if (currentOwnedKeys(entry).has(key)) releaseLaunch(requestId);
  }
}

export function clearPrLaunchLock(prUrl: string): void {
  releaseOwners(prTargetKey(prUrl));
}

/** Forget all reservations in memory, as a restart does. */
export function resetLaunchLockState(): void {
  const registry = getRegistry();
  for (const unsubscribe of registry.unsubscribe) unsubscribe();
  registry.unsubscribe = [];
  registry.listeningTo = null;
  registry.entries.clear();
  registry.loadedDbs = new WeakSet();
}
