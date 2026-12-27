/**
 * Runs the managed launches of the web server: the queue and its worker, the sessions of the
 * launches, their exit and delivery, and the periodic check. `MachineLifecycle` does the release,
 * sleep, recovery, and deletion of machines. See `docs/runner.md`.
 */
import type { Database } from 'bun:sqlite';

import type { TimConfig } from '$tim/configSchema.js';
import { listJobsForLaunch } from '$tim/db/job.js';
import {
  deleteLaunchedChat,
  getLaunchedChat,
  insertLaunchedChat,
  markLaunchedChatEnded,
} from '$tim/db/launched_chat.js';
import {
  getManagedLaunch,
  getManagedLaunchQueuePosition,
  getManagedMachine,
  listManagedLaunchesByState,
  listUndeliveredManagedLaunches,
  recordManagedDelivery,
  updateManagedLaunch,
  type EnqueueManagedLaunchInput,
  type ManagedDeliveryOutcome,
  type ManagedDeliveryStatus,
  type ManagedLaunch,
  type ManagedLaunchState,
  type ManagedMachinePhase,
  type ManagedPlanAction,
  hasBlockingLaunch,
  onManagedRecordsChanged,
} from '$tim/db/managed_machine.js';
import {
  LAUNCH_DELIVERY_CAPABILITY,
  type LaunchDeliveryReportMessage,
} from '$tim/runner/protocol.js';
import { getLocalNodeId } from '$tim/sync/config.js';

import { getLaunchConflict } from '../launch_lock.js';
import type { ProjectHostSetupDeps } from '../project_host_setup.js';
import type { RemoteLaunchClient, RemoteLaunchResult } from '../remote_launch.js';
import type { RunnerHub } from '../runner_hub.js';
import type { SessionData, SessionManager } from '../session_manager.js';
import { ManagedLaunchQueue, type ManagedLaunchStatus } from './launch_queue.js';
import { MachineLifecycle } from './machine_lifecycle.js';
import {
  getSessionLaunchId,
  ManagedMachineWorker,
  type ManagedPreparationOptions,
} from './managed_launch_worker.js';
import { createSpritesAdapter, type SpritesAdapter } from './sprites_adapter.js';
import type { SpritesClientOptions } from './sprites_client.js';
import { requireTailscaleSettings } from './tailscale.js';

/** Much less than the keep-awake lease of 15 minutes. */
const DEFAULT_TICK_INTERVAL_MS = 60_000;
/** Changes in this period give one notice to the web clients. */
const DEFAULT_CHANGE_DELAY_MS = 250;
/** After this time without a report, a delivery check of a user is not in progress any more. */
const DELIVERY_CHECK_MS = 2 * 60_000;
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
  /** A chat that a session started ended before it ran. Its parent needs a notice. */
  onChildNotStarted?: (parentChatId: string) => void;
  /** A queued launch that no session started did not start. */
  onUnparentedNotStarted?: (requestId: string) => void;
  /** Managed launches or machines changed. Changes that are close together give one call. */
  onChanged?: () => void;
  /** Only for tests. */
  changeDelayMs?: number;
  /** Only for tests. */
  preparation?: ManagedPreparationOptions;
  /** Only for tests. */
  spritesClient?: Omit<SpritesClientOptions, 'token'>;
  /** Only for tests. */
  tickIntervalMs?: number;
  /** Only for tests. */
  exitCheckDelayMs?: number;
  /** Only for tests. The clock of the deadlines. */
  now?: () => number;
}

interface ManagedDeliveryOutcomeStatus {
  status: ManagedDeliveryStatus;
  error: string | null;
}

interface LaunchProgress {
  state: ManagedLaunchState;
  /** The 1-based place in the queue. Null when the launch is not queued. */
  position: number | null;
  lastError: string | null;
  deliveryStatus: ManagedDeliveryStatus;
  /** Whether the repository work is on origin. */
  publication: ManagedDeliveryOutcomeStatus;
  /** Whether the server has all results. */
  results: ManagedDeliveryOutcomeStatus;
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
    publication: { status: launch.publication_status, error: launch.publication_error },
    results: { status: launch.results_status, error: launch.results_error },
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

/**
 * A chat that a session started gets its record only at the dispatch. Stores an ended record for
 * one that never ran, so that the parent session gets a notice. Returns the chat ID of the parent,
 * or null when no session started the launch.
 */
export function recordChildNotStarted(db: Database, requestId: string): string | null {
  const launch = getManagedLaunch(db, requestId);
  const parentChatId = launch?.request.parentChatId;
  if (!launch || !parentChatId) return null;
  if (!getLaunchedChat(db, requestId)) {
    insertLaunchedChat(db, {
      chatId: requestId,
      hostId: null,
      parentChatId,
      prompt: launch.request.initialPrompt,
      sessionAccess: launch.request.sessionAccess,
      projectId: launch.project_id ?? undefined,
      title: launch.request.title,
    });
  }
  markLaunchedChatEnded(db, requestId);
  return parentChatId;
}

export class ManagedLaunchService {
  private readonly queue: ManagedLaunchQueue;
  private readonly worker: ManagedMachineWorker;
  private readonly lifecycle: MachineLifecycle;
  private readonly exitTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private unsubscribers: Array<() => void> = [];
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private activeTick: Promise<void> | null = null;
  private changeTimer: ReturnType<typeof setTimeout> | null = null;
  /** The launches with a delivery check of a user, with the time of the request. */
  private readonly deliveryChecks = new Map<string, number>();
  private stopped = false;

  constructor(
    private readonly options: ManagedLaunchServiceOptions,
    adapter: SpritesAdapter,
    ownerId: string
  ) {
    const { db, config, hub, client, manager, now = Date.now } = options;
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
      waitForMachine: (machineId) => this.lifecycle.waitForTransition(machineId),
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
      removeMachine: (machineId) => void this.lifecycle.remove(machineId),
      onCompleted: (requestId) => this.requestDelivery(requestId),
      onNotStarted: (requestId) => {
        const parentChatId = recordChildNotStarted(db, requestId);
        if (parentChatId) options.onChildNotStarted?.(parentChatId);
        else options.onUnparentedNotStarted?.(requestId);
      },
      now,
    });
    this.lifecycle = new MachineLifecycle({
      db,
      config,
      adapter,
      hub,
      queue: this.queue,
      ownerId,
      now,
      restoreRunner: (machineId) => this.worker.restoreRunner(machineId),
      requestDelivery: (launch) => this.sendDeliveryRequest(launch),
      onLocationsChanged: options.onLocationsChanged,
      onTransitionEnd: () => this.scheduleChanged(),
    });
  }

  private scheduleChanged(): void {
    if (this.stopped || this.changeTimer || !this.options.onChanged) return;
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      this.options.onChanged?.();
    }, this.options.changeDelayMs ?? DEFAULT_CHANGE_DELAY_MS);
    this.changeTimer.unref?.();
  }

  start(): void {
    const { manager } = this.options;
    this.unsubscribers = [
      onManagedRecordsChanged(this.options.db, () => this.scheduleChanged()),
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
    this.lifecycle.stop();
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.unsubscribers = [];
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.changeTimer) clearTimeout(this.changeTimer);
    for (const timer of this.exitTimers.values()) clearTimeout(timer);
    this.exitTimers.clear();
  }

  /** The caller checks the request before. */
  enqueueLaunch(input: Omit<EnqueueManagedLaunchInput, 'provider'>): ManagedLaunchStatus {
    return this.queue.enqueue(input);
  }

  /** Cancels a queued launch. Other launches throw. */
  cancelLaunch(requestId: string): void {
    this.queue.cancel(requestId);
  }

  /** Tries the deletion of a machine that is `destroying` again. */
  async retryCleanup(machineId: string): Promise<void> {
    const machine = getManagedMachine(this.options.db, machineId);
    if (machine?.phase !== 'destroying' || hasBlockingLaunch(this.options.db, machineId)) {
      throw new Error('tim cannot delete this machine now');
    }
    await this.lifecycle.remove(machineId);
  }

  /** Whether a delivery check that a user asked for is in progress. */
  isCheckingDelivery(requestId: string): boolean {
    const launch = getManagedLaunch(this.options.db, requestId);
    if (launch?.machine_id && this.lifecycle.isRestoring(launch.machine_id)) return true;
    const askedAt = this.deliveryChecks.get(requestId);
    return askedAt !== undefined && (this.options.now ?? Date.now)() - askedAt < DELIVERY_CHECK_MS;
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
    this.requestDeliveries();
  }

  /**
   * Asks the host of a completed launch to check its delivery now, for a user. It wakes a sleeping
   * machine for this. It queues and dispatches nothing. It throws when it cannot try.
   */
  retryDelivery(requestId: string): void {
    const launch = getManagedLaunch(this.options.db, requestId);
    if (!launch) throw new Error(`Managed launch not found: ${requestId}`);
    if (launch.state !== 'completed') {
      throw new Error(
        `Launch ${requestId} is ${launch.state}. Only a completed launch has a delivery.`
      );
    }
    this.lifecycle.retryDelivery(launch);
    this.deliveryChecks.set(requestId, (this.options.now ?? Date.now)());
    this.scheduleChanged();
  }

  /**
   * Records a delivery report. Only the host of the machine of the launch can give it. The server
   * must have the final job of a launch that records one.
   */
  applyDeliveryReport(hostId: string, report: LaunchDeliveryReportMessage): void {
    if (this.stopped) return;
    const { db } = this.options;
    const launch = getManagedLaunch(db, report.requestId);
    const machine = launch?.machine_id ? getManagedMachine(db, launch.machine_id) : null;
    if (launch?.state !== 'completed' || machine?.host_id !== hostId) return;

    let results: ManagedDeliveryOutcome = report.results;
    // `tim review` records no job, and a chat needs none.
    const hasJob = launch.target.kind === 'plan' && launch.target.action !== 'review';
    if (hasJob && results.status === 'delivered') {
      const jobs = listJobsForLaunch(db, report.requestId);
      if (jobs.length === 0 || jobs.some((job) => job.status === 'running')) {
        results = { status: 'pending', error: 'The server does not have the final job record yet' };
      }
    }
    this.deliveryChecks.delete(report.requestId);
    recordManagedDelivery(db, report.requestId, { publication: report.publication, results });
    this.lifecycle.settle(machine.id);
  }

  private requestDeliveries(): void {
    for (const launch of listUndeliveredManagedLaunches(this.options.db, 'sprites')) {
      this.sendDeliveryRequest(launch);
    }
  }

  private requestDelivery(requestId: string): void {
    const launch = getManagedLaunch(this.options.db, requestId);
    if (launch) this.sendDeliveryRequest(launch);
  }

  /** Returns why the request was not sent, or null. A disconnect changes no stored state. */
  private sendDeliveryRequest(launch: ManagedLaunch): string | null {
    if (this.stopped) return 'The managed launch service is stopped';
    const { db, hub } = this.options;
    const hostId = launch.machine_id ? getManagedMachine(db, launch.machine_id)?.host_id : null;
    if (!hostId || !hub.isOnline(hostId)) {
      return 'The host of the machine is not connected. tim tries again when it connects.';
    }
    if (!hub.hasCapability(hostId, LAUNCH_DELIVERY_CAPABILITY)) {
      return 'Update tim on the machine: its runner cannot check a delivery.';
    }
    const sent = hub.sendToHost(hostId, {
      type: 'launch_delivery_request',
      requestId: launch.request_id,
    });
    return sent ? null : 'The request could not be sent to the machine';
  }

  /**
   * Checks all machines (leases, deadlines, delivery, deletion) and finds exits. A call during a
   * tick waits for that tick.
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
    await this.lifecycle.tick();
    for (const launch of this.listLaunches('running')) await this.checkExit(launch.request_id);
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
