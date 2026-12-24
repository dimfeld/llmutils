/**
 * Runs the managed launches of the web server: the queue and its worker, the sessions of the
 * launches, their exit, the keep-awake leases, and the removal of machines after a failed setup.
 * See `docs/runner.md`.
 */
import type { Database } from 'bun:sqlite';

import type { TimConfig } from '$tim/configSchema.js';
import { listJobsForLaunch } from '$tim/db/job.js';
import { deleteLaunchedChat } from '$tim/db/launched_chat.js';
import {
  getManagedLaunch,
  getManagedLaunchQueuePosition,
  getManagedMachine,
  listManagedLaunchesByState,
  listManagedMachines,
  setManagedMachineError,
  updateManagedLaunch,
  type EnqueueManagedLaunchInput,
  type ManagedDeliveryStatus,
  type ManagedLaunch,
  type ManagedLaunchState,
  type ManagedMachinePhase,
  type ManagedPlanAction,
} from '$tim/db/managed_machine.js';
import { getLocalNodeId } from '$tim/sync/config.js';

import { getLaunchConflict } from '../launch_lock.js';
import type { ProjectHostSetupDeps } from '../project_host_setup.js';
import type { RemoteLaunchClient, RemoteLaunchResult } from '../remote_launch.js';
import type { RunnerHub } from '../runner_hub.js';
import type { SessionData, SessionManager } from '../session_manager.js';
import { ManagedLaunchQueue, type ManagedLaunchStatus } from './launch_queue.js';
import {
  getSessionLaunchId,
  ManagedMachineWorker,
  type ManagedPreparationOptions,
} from './managed_launch_worker.js';
import { retireRunner } from './runner_enrollment.js';
import { createSpritesAdapter, type SpritesAdapter } from './sprites_adapter.js';
import type { SpritesClientOptions } from './sprites_client.js';
import { requireTailscaleSettings } from './tailscale.js';

const DELETION_PENDING_ERROR = 'The server could not delete the machine yet. It tries again.';
/** Much less than the keep-awake lease of 15 minutes. */
const DEFAULT_TICK_INTERVAL_MS = 60_000;
/** A session can connect again, and its process needs time to end. */
const DEFAULT_EXIT_CHECK_DELAY_MS = 10_000;

export interface ManagedLaunchServiceOptions {
  db: Database;
  config: TimConfig;
  hub: RunnerHub;
  client: RemoteLaunchClient;
  manager: SessionManager;
  /** Called after each change of a location, so that open pages can refresh. */
  onLocationsChanged?: ProjectHostSetupDeps['onLocationsChanged'];
  /** A launch was sent to the host. */
  onDispatched?: (hostId: string) => void;
  /** Only for tests. */
  preparation?: ManagedPreparationOptions;
  /** Only for tests. */
  spritesClient?: Omit<SpritesClientOptions, 'token'>;
  /** Only for tests. */
  tickIntervalMs?: number;
  /** Only for tests. */
  exitCheckDelayMs?: number;
}

interface LaunchProgress {
  state: ManagedLaunchState;
  /** The 1-based place in the queue. Null when the launch is not queued. */
  position: number | null;
  lastError: string | null;
  deliveryStatus: ManagedDeliveryStatus;
  machinePhase: ManagedMachinePhase | null;
  /** The connection ID of the session, when it is known. */
  sessionId: string | null;
}

export interface ManagedChatStatus extends LaunchProgress {
  chatId: string;
}

export interface ManagedPlanLaunchStatus extends LaunchProgress {
  requestId: string;
  planUuid: string;
  action: ManagedPlanAction;
  /** The job on the server, when it is known. */
  jobUuid: string | null;
}

function getLaunchProgress(db: Database, launch: ManagedLaunch): LaunchProgress {
  const machine = launch.machine_id ? getManagedMachine(db, launch.machine_id) : null;
  return {
    state: launch.state,
    position: getManagedLaunchQueuePosition(db, launch.request_id),
    lastError: launch.last_error,
    deliveryStatus: launch.delivery_status,
    machinePhase: machine?.phase ?? null,
    sessionId: launch.session_id,
  };
}

/** The status of a managed project chat, or null for an unknown chat ID. */
export function getManagedChatStatus(db: Database, chatId: string): ManagedChatStatus | null {
  const launch = getManagedLaunch(db, chatId);
  if (launch?.target.kind !== 'project_chat') return null;
  return { chatId, ...getLaunchProgress(db, launch) };
}

/** The status of a managed plan launch, or null for an unknown request ID. */
export function getManagedPlanLaunchStatus(
  db: Database,
  requestId: string
): ManagedPlanLaunchStatus | null {
  const launch = getManagedLaunch(db, requestId);
  if (launch?.target.kind !== 'plan') return null;
  const { planUuid, action } = launch.target;
  return {
    requestId,
    planUuid,
    action,
    // A short process can end before its job arrives.
    jobUuid: launch.job_uuid ?? listJobsForLaunch(db, requestId)[0]?.uuid ?? null,
    ...getLaunchProgress(db, launch),
  };
}

export class ManagedLaunchService {
  private readonly queue: ManagedLaunchQueue;
  private readonly worker: ManagedMachineWorker;
  private readonly exitTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly removals = new Set<string>();
  private unsubscribers: Array<() => void> = [];
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private activeTick: Promise<void> | null = null;
  private stopped = false;

  constructor(
    private readonly options: ManagedLaunchServiceOptions,
    private readonly adapter: SpritesAdapter,
    private readonly ownerId: string
  ) {
    const { db, config, hub, client, manager } = options;
    this.worker = new ManagedMachineWorker({
      db,
      config,
      adapter,
      hub,
      client,
      manager,
      setupDeps: { hub, client, onLocationsChanged: options.onLocationsChanged },
      preparation: options.preparation,
      onLateResult: (hostId, requestId, result) =>
        this.applyRemoteResult(hostId, requestId, result),
      onDispatched: options.onDispatched,
    });
    this.queue = new ManagedLaunchQueue({
      db,
      config,
      provider: 'sprites',
      ownerId,
      registerMachine: (projectId) => adapter.registerMachine(projectId),
      worker: this.worker,
      findOtherWork: ({ request_id, target }) =>
        target.kind === 'plan'
          ? (getLaunchConflict(
              db,
              { planUuids: [target.planUuid] },
              { excludeRequestId: request_id, sessionManager: manager }
            )?.message ?? null)
          : null,
      removeMachine: (machineId) => void this.removeMachine(machineId),
    });
  }

  start(): void {
    const { manager } = this.options;
    this.unsubscribers = [
      manager.subscribe('session:new', ({ session }) => this.handleSession(session)),
      manager.subscribe('session:update', ({ session }) => this.handleSession(session)),
      manager.subscribe('session:disconnect', ({ session }) => this.handleSession(session)),
    ];
    this.queue.start();
    this.tickTimer = setInterval(
      () => void this.tick(),
      this.options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS
    );
    this.tickTimer.unref?.();
    void this.tick();
  }

  stop(): void {
    this.stopped = true;
    this.queue.stop();
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.unsubscribers = [];
    if (this.tickTimer) clearInterval(this.tickTimer);
    for (const timer of this.exitTimers.values()) clearTimeout(timer);
    this.exitTimers.clear();
  }

  /** The caller checks the request before. */
  enqueueLaunch(input: Omit<EnqueueManagedLaunchInput, 'provider'>): ManagedLaunchStatus {
    return this.queue.enqueue(input);
  }

  /** A launch result that no request waits for. Only the host of the machine can give it. */
  applyRemoteResult(hostId: string, requestId: string, result: RemoteLaunchResult): void {
    if (this.stopped) return;
    const { db } = this.options;
    const launch = getManagedLaunch(db, requestId);
    const machine = launch?.machine_id ? getManagedMachine(db, launch.machine_id) : null;
    if (!launch || machine?.host_id !== hostId) return;
    const dispatched = this.worker.toSafeResult(requestId, result);
    if (launch.state === 'unknown' && dispatched.status === 'not_started') {
      deleteLaunchedChat(db, requestId);
    }
    this.queue.applyResult(requestId, dispatched);
  }

  /** A runner reported its sessions, for example after it connected again. */
  handleSessionSync(): void {
    if (this.stopped) return;
    this.queue.reconcile();
    for (const launch of this.listLaunches('running')) this.scheduleExitCheck(launch.request_id);
  }

  /**
   * Keeps the machines of active launches awake, finds exits, and tries pending removals again. A
   * call during a tick waits for that tick.
   */
  tick(): Promise<void> {
    this.activeTick ??= this.runTick()
      .catch((error: unknown) => console.warn('[managed_launch] The periodic check failed', error))
      .finally(() => (this.activeTick = null));
    return this.activeTick;
  }

  private listLaunches(state: ManagedLaunchState): ManagedLaunch[] {
    return listManagedLaunchesByState(this.options.db, 'sprites', state);
  }

  private async runTick(): Promise<void> {
    if (this.stopped) return;
    this.queue.reconcile();
    const active = (['assigned', 'running', 'unknown'] as const).flatMap((state) =>
      this.listLaunches(state)
    );
    await Promise.all(active.map((launch) => this.keepAwake(launch)));
    for (const launch of this.listLaunches('running')) await this.checkExit(launch.request_id);
    const removals = listManagedMachines(this.options.db, { phase: 'destroying' }).filter(
      (machine) => machine.provider === 'sprites' && machine.owner_id === this.ownerId
    );
    await Promise.all(removals.map((machine) => this.removeMachine(machine.id)));
  }

  /** The provider suspends a machine without a lease after a short idle time. */
  private async keepAwake(launch: ManagedLaunch): Promise<void> {
    const machine = getManagedMachine(this.options.db, launch.machine_id!);
    // The preparation creates the resource, and takes the first lease.
    if (this.stopped || !machine?.provider_id) return;
    try {
      const info = await this.adapter.inspectMachine(machine.id);
      if (info.state === 'asleep') await this.adapter.wakeMachine(machine.id);
      // The launch can exit while the provider answers.
      const current = getManagedLaunch(this.options.db, launch.request_id);
      if (this.stopped || current?.state === 'completed' || current?.state === 'failed') return;
      await this.adapter.holdAwake(machine.id);
    } catch (error) {
      console.warn(`[managed_launch] Could not keep machine ${machine.id} awake`, error);
    }
  }

  private handleSession(session: Readonly<SessionData>): void {
    const requestId = getSessionLaunchId(session);
    if (!requestId || !session.hostId || this.stopped) return;
    const { db } = this.options;
    const launch = getManagedLaunch(db, requestId);
    if (!launch?.machine_id) return;
    if (getManagedMachine(db, launch.machine_id)?.host_id !== session.hostId) return;
    if (launch.state === 'completed' && !launch.session_id) {
      // The job of a short process can end before its session arrives.
      updateManagedLaunch(db, requestId, { sessionId: session.connectionId });
    }
    if (launch.state !== 'running' && launch.state !== 'unknown') return;

    if (session.status === 'active') {
      // Each update of a session comes here, so write only a change.
      if (launch.state === 'unknown' || launch.session_id !== session.connectionId) {
        this.queue.applyResult(requestId, {
          status: 'started',
          sessionId: session.connectionId,
          jobUuid: listJobsForLaunch(db, requestId)[0]?.uuid,
        });
      }
    } else if (!this.exitTimers.has(requestId)) {
      // A disconnect is not an exit, but the process can have ended.
      this.scheduleExitCheck(requestId);
    }
  }

  private scheduleExitCheck(requestId: string): void {
    clearTimeout(this.exitTimers.get(requestId));
    const timer = setTimeout(() => {
      this.exitTimers.delete(requestId);
      void this.checkExit(requestId).catch((error: unknown) =>
        console.warn(`[managed_launch] Could not check the exit of launch ${requestId}`, error)
      );
    }, this.options.exitCheckDelayMs ?? DEFAULT_EXIT_CHECK_DELAY_MS);
    timer.unref?.();
    this.exitTimers.set(requestId, timer);
  }

  /**
   * Completes a running launch when its process certainly ended: all its jobs ended, or it has no
   * active session and the machine has no process of it.
   */
  private async checkExit(requestId: string): Promise<void> {
    const { db } = this.options;
    const launch = getManagedLaunch(db, requestId);
    if (this.stopped || launch?.state !== 'running') return;
    const machine = getManagedMachine(db, launch.machine_id!)!;
    const jobs = listJobsForLaunch(db, requestId);
    // The job often arrives after the session.
    updateManagedLaunch(db, requestId, {
      jobUuid: launch.job_uuid ?? jobs[0]?.uuid,
      sessionId: launch.session_id ?? this.worker.findSession(requestId, machine)?.connectionId,
    });
    if (jobs.length === 0 || jobs.some((job) => job.status === 'running')) {
      const hasSession = (): boolean =>
        this.worker.findSession(requestId, machine)?.status === 'active';
      if (hasSession()) return;
      if ((await this.worker.checkProcess(requestId, machine)) !== 'none') return;
      if (this.stopped || hasSession()) return;
    }
    this.queue.complete(requestId);
  }

  /**
   * Removes a machine that never had a dispatched launch. A failure keeps it `destroying`, and the
   * next tick tries again.
   */
  private async removeMachine(machineId: string): Promise<void> {
    if (this.stopped || this.removals.has(machineId)) return;
    this.removals.add(machineId);
    const { db, hub } = this.options;
    try {
      retireRunner({ db, hub, machineId });
      const state = await this.adapter.deleteMachine(machineId);
      if (this.stopped) return;
      if (state === 'absent') {
        this.queue.setMachinePhase(machineId, 'destroyed');
      } else {
        setManagedMachineError(db, machineId, DELETION_PENDING_ERROR);
      }
    } catch (error) {
      console.warn(`[managed_launch] Could not remove machine ${machineId}`, error);
      if (!this.stopped) setManagedMachineError(db, machineId, DELETION_PENDING_ERROR);
    } finally {
      this.removals.delete(machineId);
    }
  }
}

/**
 * Makes the service from the config. It throws when the config cannot run managed launches. Call
 * `start()` on the result.
 */
export async function createManagedLaunchService(
  options: ManagedLaunchServiceOptions
): Promise<ManagedLaunchService> {
  const { db, config } = options;
  if (!config.managedMachines?.runnerUrl) throw new Error('managedMachines.runnerUrl is not set');
  requireTailscaleSettings(config);
  const adapter = await createSpritesAdapter(db, config, options.spritesClient);
  return new ManagedLaunchService(options, adapter, await getLocalNodeId(config));
}
