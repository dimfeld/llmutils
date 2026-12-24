/**
 * The queue and dispatcher of the launches on managed machines. All state is in the database, so a
 * restart continues where the server stopped. See `docs/runner.md`.
 */
import type { Database } from 'bun:sqlite';

import {
  DEFAULT_MANAGED_MACHINE_MAX_ACTIVE,
  type ManagedMachineProvider,
  type TimConfig,
} from '$tim/configSchema.js';
import {
  cancelManagedLaunch,
  claimNextManagedLaunch,
  countActiveManagedMachines,
  enqueueManagedLaunch,
  getManagedLaunch,
  getManagedLaunchQueuePosition,
  getManagedMachine,
  listManagedLaunchesByState,
  listManagedLaunchesForMachine,
  setManagedMachineError,
  setManagedMachinePhase,
  updateManagedLaunch,
  type ClaimManagedLaunchOptions,
  type EnqueueManagedLaunchInput,
  type ManagedDeliveryStatus,
  type ManagedLaunch,
  type ManagedLaunchState,
  type ManagedMachine,
  type ManagedMachineDeadlines,
  type ManagedMachinePhase,
} from '$tim/db/managed_machine.js';
import { getManagedLaunchRefusal } from './launch_eligibility.js';
import { getDeletionDeadline, getIdleDeadline } from './machine_deadlines.js';

/** An eligibility check of the worker refuses the launch. It says nothing about the machine. */
export class ManagedLaunchRefusal extends Error {}

export interface ManagedLaunchContext {
  launch: ManagedLaunch;
  machine: ManagedMachine;
}

export type ManagedDispatchResult =
  /** With `ended`, the process of the launch already exited. */
  | { status: 'started'; jobUuid?: string; sessionId?: string; ended?: boolean }
  /** It is proved that nothing runs. */
  | { status: 'not_started'; error: string }
  /** Possibly something runs. */
  | { status: 'unknown'; error: string };

/**
 * Does the work on the machine of a launch. Error messages (of results and of rejections) are
 * stored and shown to the user, so they must not contain secrets.
 */
export interface ManagedLaunchWorker {
  /**
   * Creates or wakes the machine, installs and enrolls the runner, and prepares the project. It
   * never starts an agent, and it can be repeated. A rejection means that no work started.
   */
  prepare(context: ManagedLaunchContext): Promise<void>;
  /** Sends the launch. It is called at most once for a launch. A rejection counts as `unknown`. */
  dispatch(context: ManagedLaunchContext): Promise<ManagedDispatchResult>;
  /**
   * Finds the outcome of an earlier uncertain dispatch. It never sends the launch. A rejection
   * counts as `unknown`.
   */
  inspect(context: ManagedLaunchContext): Promise<ManagedDispatchResult>;
}

export interface ManagedLaunchStatus {
  requestId: string;
  state: ManagedLaunchState;
  /** The 1-based place in the queue. Null when the launch is not queued. */
  position: number | null;
  machineId: string | null;
  deliveryStatus: ManagedDeliveryStatus;
  lastError: string | null;
}

export interface ManagedLaunchQueueOptions {
  db: Database;
  config: TimConfig;
  provider: ManagedMachineProvider;
  /** The node ID of this server. */
  ownerId: string;
  registerMachine: ClaimManagedLaunchOptions['registerMachine'];
  worker: ManagedLaunchWorker;
  /**
   * Why other work blocks the launch immediately before the dispatch, or null. The launch itself is
   * not other work. The text is safe to show.
   */
  findOtherWork?: (launch: ManagedLaunch) => string | null;
  /**
   * Removes a machine that never had a dispatched launch, after a failure before the dispatch. The
   * machine is then `destroying`. Without this, the machine becomes `needs_attention`.
   */
  removeMachine?: (machineId: string) => void;
  /** A launch completed, so its delivery can be checked. */
  onCompleted?: (requestId: string) => void;
  /** A launch was refused, failed, or cancelled, so it starts nothing. */
  onNotStarted?: (requestId: string) => void;
  /** Only for tests. */
  now?: () => number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function uncertainOnRejection(
  call: () => Promise<ManagedDispatchResult>
): Promise<ManagedDispatchResult> {
  try {
    return await call();
  } catch (error) {
    return { status: 'unknown', error: errorMessage(error) };
  }
}

export class ManagedLaunchQueue {
  private readonly options: ManagedLaunchQueueOptions;
  /** The request IDs with work in progress. */
  private readonly inProgress = new Set<string>();
  private started = false;
  private stopped = false;

  constructor(options: ManagedLaunchQueueOptions) {
    this.options = options;
  }

  /** Recovers the launches of an earlier run, and then runs the queue. */
  start(): void {
    this.started = true;
    this.reconcile();
  }

  /** After this, nothing is claimed, and a preparation that ends does not dispatch. */
  stop(): void {
    this.stopped = true;
  }

  /**
   * Continues the launches that have no work in progress, and then runs the queue. Call it again
   * when a connection returns, so that an uncertain launch is inspected.
   */
  reconcile(): void {
    if (!this.started || this.stopped) return;
    const { db, provider } = this.options;
    for (const launch of listManagedLaunchesByState(db, provider, 'assigned')) {
      this.startWork(launch.request_id, () => this.runAssigned(launch.request_id));
    }
    for (const launch of listManagedLaunchesByState(db, provider, 'unknown')) {
      this.startWork(launch.request_id, () => this.runInspect(launch.request_id));
    }
    this.runQueue();
  }

  /**
   * Stores a launch and returns at once. It does not wait for the machine. A repeated request ID
   * returns the present status.
   */
  enqueue(input: Omit<EnqueueManagedLaunchInput, 'provider'>): ManagedLaunchStatus {
    enqueueManagedLaunch(this.options.db, { ...input, provider: this.options.provider });
    this.runQueue();
    return this.getStatus(input.requestId)!;
  }

  getStatus(requestId: string): ManagedLaunchStatus | null {
    const launch = getManagedLaunch(this.options.db, requestId);
    if (!launch) return null;
    return {
      requestId,
      state: launch.state,
      position: getManagedLaunchQueuePosition(this.options.db, requestId),
      machineId: launch.machine_id,
      deliveryStatus: launch.delivery_status,
      lastError: launch.last_error,
    };
  }

  /** Cancels a queued launch. Other launches throw. */
  cancel(requestId: string): ManagedLaunchStatus {
    cancelManagedLaunch(this.options.db, requestId);
    this.options.onNotStarted?.(requestId);
    // The new head of the queue can possibly use an idle machine.
    this.runQueue();
    return this.getStatus(requestId)!;
  }

  /** Changes the phase of a machine, for example at release, sleep, or deletion. */
  setMachinePhase(
    machineId: string,
    phase: ManagedMachinePhase,
    deadlines?: ManagedMachineDeadlines
  ): ManagedMachine {
    const machine = setManagedMachinePhase(this.options.db, machineId, phase, deadlines);
    this.runQueue();
    return machine;
  }

  /**
   * Gives a sleeping machine a slot again, for the recovery of its delivery. It becomes
   * `finishing`. It throws when the limit does not permit this.
   */
  reactivateMachine(machineId: string): void {
    const { db, provider } = this.options;
    db.transaction((): void => {
      if (countActiveManagedMachines(db, provider) >= this.maxActiveMachines()) {
        throw new Error(
          'All managed machines are in use. Try again when one is free, or increase maxActiveMachines.'
        );
      }
      setManagedMachinePhase(db, machineId, 'finishing');
    }).immediate();
  }

  /**
   * Applies a result of the launch that arrived outside of `dispatch()` and `inspect()`. A finished
   * launch keeps its state.
   */
  applyResult(requestId: string, result: ManagedDispatchResult): void {
    const { db } = this.options;
    const launch = getManagedLaunch(db, requestId)!;
    // The launch can finish while the answer is in transit. Then it keeps that state.
    const uncertain = launch.state === 'unknown';
    if (result.status === 'started') {
      updateManagedLaunch(db, requestId, {
        jobUuid: result.jobUuid,
        sessionId: result.sessionId,
        lastStep: 'session_started',
        ...(uncertain ? { state: 'running' as const, lastError: null } : {}),
      });
      if (result.ended) this.complete(requestId);
    } else if (uncertain) {
      if (result.status === 'not_started') {
        this.fail(launch, result.error, 'needs_attention');
      } else {
        updateManagedLaunch(db, requestId, { lastError: result.error });
      }
    }
  }

  /**
   * Records the exit of a running launch. The delivery stays `pending`, so the machine is not reused,
   * idle, or deleted before the delivery is confirmed.
   */
  complete(requestId: string): void {
    const { db } = this.options;
    const completed = db
      .transaction((): boolean => {
        const launch = getManagedLaunch(db, requestId)!;
        if (launch.state !== 'running') return false;
        updateManagedLaunch(db, requestId, { state: 'completed' });
        setManagedMachinePhase(db, launch.machine_id!, 'finishing');
        return true;
      })
      .immediate();
    if (completed) this.options.onCompleted?.(requestId);
  }

  private check(launch: ManagedLaunch): string | null {
    return getManagedLaunchRefusal(this.options.db, this.options.config, launch);
  }

  private maxActiveMachines(): number {
    const { config, provider } = this.options;
    return (
      config.managedMachines?.providers?.[provider]?.maxActiveMachines ??
      DEFAULT_MANAGED_MACHINE_MAX_ACTIVE
    );
  }

  private runQueue(): void {
    if (!this.started || this.stopped) return;
    const { db, provider, ownerId, registerMachine } = this.options;
    const maxActiveMachines = this.maxActiveMachines();
    for (;;) {
      const claim = claimNextManagedLaunch(db, {
        provider,
        ownerId,
        maxActiveMachines,
        check: (launch) => this.check(launch),
        registerMachine,
      });
      if (claim.kind === 'empty' || claim.kind === 'waiting') return;
      if (claim.kind === 'refused') this.options.onNotStarted?.(claim.launch.request_id);
      if (claim.kind === 'assigned') {
        const requestId = claim.launch.request_id;
        this.startWork(requestId, () => this.runAssigned(requestId));
      }
    }
  }

  /** Runs background work, unless the launch already has some. */
  private startWork(requestId: string, work: () => Promise<void>): void {
    if (this.inProgress.has(requestId)) return;
    this.inProgress.add(requestId);
    // The work starts later, so that it cannot run inside the loop of the queue.
    void Promise.resolve()
      .then(() => (this.stopped ? undefined : work()))
      .catch((error: unknown) => {
        console.warn(`[launch_queue] Work of launch ${requestId} failed`, error);
      })
      .finally(() => this.inProgress.delete(requestId));
  }

  private context(requestId: string): ManagedLaunchContext {
    const launch = getManagedLaunch(this.options.db, requestId)!;
    return { launch, machine: getManagedMachine(this.options.db, launch.machine_id!)! };
  }

  private async runAssigned(requestId: string): Promise<void> {
    const { db, worker } = this.options;
    const context = this.context(requestId);
    if (context.launch.state !== 'assigned') return;
    const refusal = this.check(context.launch);
    if (refusal !== null) {
      this.failBeforeDispatch(context.launch, refusal, { refused: true });
      return;
    }

    try {
      await worker.prepare(context);
    } catch (error) {
      // After a stop, the launch stays `assigned`, and the next start repeats the preparation.
      if (!this.stopped) {
        this.failBeforeDispatch(context.launch, errorMessage(error), {
          refused: error instanceof ManagedLaunchRefusal,
        });
      }
      return;
    }
    if (this.stopped) return;

    // The preparation takes minutes. No await between these checks and the dispatch.
    const lateRefusal =
      this.check(context.launch) ?? this.options.findOtherWork?.(context.launch) ?? null;
    if (lateRefusal !== null) {
      this.failBeforeDispatch(context.launch, lateRefusal, { refused: true });
      return;
    }

    setManagedMachinePhase(db, context.machine.id, 'online');
    // Store this before the call: `assigned` then proves that nothing was sent.
    updateManagedLaunch(db, requestId, { state: 'unknown', lastError: null });
    const sent = this.context(requestId);
    this.applyResult(requestId, await uncertainOnRejection(() => worker.dispatch(sent)));
  }

  private async runInspect(requestId: string): Promise<void> {
    const context = this.context(requestId);
    if (context.launch.state !== 'unknown') return;
    this.applyResult(
      requestId,
      await uncertainOnRejection(() => this.options.worker.inspect(context))
    );
  }

  private failBeforeDispatch(
    launch: ManagedLaunch,
    error: string,
    { refused }: { refused: boolean }
  ): void {
    const { db, removeMachine } = this.options;
    const machineId = launch.machine_id!;
    const earlier = listManagedLaunchesForMachine(db, machineId).length > 1;
    // A machine with an earlier launch can have work, so it stays.
    const remove = removeMachine && !earlier;
    const phase = remove ? 'destroying' : refused && earlier ? 'reusable' : 'needs_attention';
    this.fail(launch, error, phase);
    if (remove && getManagedMachine(db, machineId)!.phase === 'destroying')
      removeMachine(machineId);
  }

  /**
   * Ends a launch that certainly started nothing. With `reusable`, the failure says nothing about
   * the machine, which becomes idle again, or keeps sleeping.
   */
  private fail(
    launch: ManagedLaunch,
    error: string,
    phase: 'destroying' | 'needs_attention' | 'reusable'
  ): void {
    const { db, config, now = Date.now } = this.options;
    const machineId = launch.machine_id!;
    db.transaction((): void => {
      updateManagedLaunch(db, launch.request_id, {
        state: 'failed',
        deliveryStatus: 'not_required',
        lastError: error,
      });
      const machine = getManagedMachine(db, machineId)!;
      // The provider resource can be gone already.
      if (machine.phase === 'destroyed') return;
      if (phase !== 'reusable') {
        setManagedMachineError(db, machineId, error);
        setManagedMachinePhase(db, machineId, phase);
        return;
      }
      setManagedMachineError(db, machineId, null);
      if (machine.phase === 'hibernated') {
        setManagedMachinePhase(db, machineId, 'hibernated', {
          deletionDeadlineAt: getDeletionDeadline(config, now()),
        });
      } else {
        setManagedMachinePhase(db, machineId, 'idle', {
          idleDeadlineAt: getIdleDeadline(config, now()),
        });
      }
    }).immediate();
    this.options.onNotStarted?.(launch.request_id);
    this.runQueue();
  }
}
