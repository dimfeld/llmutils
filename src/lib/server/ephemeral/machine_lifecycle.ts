/**
 * The life of a managed machine after its launches: release, sleep, recovery, deletion, and the
 * comparison with the provider. All deadlines are in the database, and the periodic check of the
 * launch service applies them. See "Reuse, sleep, and recovery" in `docs/runner.md`.
 *
 * A machine with uncertain or undelivered work is never deleted.
 */
import type { Database } from 'bun:sqlite';

import type { TimConfig } from '$tim/configSchema.js';
import { getHost } from '$tim/db/host.js';
import { failRunningJobsOfHost } from '$tim/db/job.js';
import {
  getManagedMachine,
  hasBlockingLaunch,
  listManagedLaunchesForMachine,
  listManagedMachines,
  recordLostManagedLaunches,
  setManagedMachineError,
  setManagedMachinePhase,
  type ManagedLaunch,
  type ManagedMachine,
} from '$tim/db/managed_machine.js';
import { deleteProjectHostLocation, listLocationsForHost } from '$tim/db/project_host_location.js';

import type { RunnerHub } from '../runner_hub.js';
import type { ManagedLaunchQueue } from './launch_queue.js';
import { getDeletionDeadline, getIdleDeadline, getIdlePeriodMs } from './machine_deadlines.js';
import { retireRunner } from './runner_enrollment.js';
import type { SpritesAdapter, SpritesListedMachine } from './sprites_adapter.js';

/** How long the delivery of a completed launch can stay `pending` while the machine is awake. */
const PENDING_DELIVERY_WINDOW_MS = 60 * 60_000;
/** A shorter loss of the connection does not start a runner again. */
const OFFLINE_RESTORE_MS = 2 * 60_000;
const PROVIDER_CHECK_INTERVAL_MS = 10 * 60_000;

const DELETION_PENDING_ERROR = 'The server could not delete the machine yet. It tries again.';
const SLEEP_PENDING_ERROR = 'The server could not put the machine to sleep yet. It tries again.';
const UNDELIVERED_ERROR =
  'The work of this machine is not delivered. Examine the delivery errors of its launch.';
const RECOVERY_ERROR = 'The server could not wake the machine and start its runner again.';
const ABANDONED_SETUP_ERROR = 'The setup of the machine did not end.';
const LOST_ERROR =
  'The machine no longer exists at the provider. Work on it that was not delivered is lost.';

/** The errors that do not show a broken machine. A confirmed delivery removes them. */
const RECOVERABLE_ERRORS: ReadonlySet<string> = new Set([
  SLEEP_PENDING_ERROR,
  UNDELIVERED_ERROR,
  RECOVERY_ERROR,
]);

const isActive = ({ state }: ManagedLaunch): boolean =>
  state === 'assigned' || state === 'running' || state === 'unknown';

const isUndelivered = (launch: ManagedLaunch): boolean =>
  !isActive(launch) &&
  (launch.delivery_status === 'pending' || launch.delivery_status === 'failed');

export interface MachineLifecycleOptions {
  db: Database;
  config: TimConfig;
  adapter: SpritesAdapter;
  hub: RunnerHub;
  queue: ManagedLaunchQueue;
  /** The node ID of this server. */
  ownerId: string;
  now: () => number;
  /** Installs and enrolls the runner of an awake machine. */
  restoreRunner: (machineId: string) => Promise<void>;
  /** Asks the host for a delivery check. Returns why the request was not sent, or null. */
  requestDelivery: (launch: ManagedLaunch) => string | null;
  onLocationsChanged?: (hostId: string) => void;
  /** A sleep, recovery, or deletion ended. It can change nothing in the database. */
  onTransitionEnd?: () => void;
}

export class MachineLifecycle {
  /**
   * The sleep, recovery, or deletion that runs for a machine. A machine has at most one. The
   * promises never reject.
   */
  private readonly transitions = new Map<string, Promise<void>>();
  /** The machines whose transition is a recovery. */
  private readonly restoring = new Set<string>();
  /** When the check first saw that the host of an awake machine was not connected. */
  private readonly offlineSince = new Map<string, number>();
  private providerCheckedAt: number | null = null;
  private stopped = false;
  private readonly startedAt: number;

  constructor(private readonly options: MachineLifecycleOptions) {
    this.startedAt = options.now();
  }

  stop(): void {
    this.stopped = true;
  }

  /** Resolves when the machine has no sleep, recovery, or deletion in progress. */
  async waitForTransition(machineId: string): Promise<void> {
    await this.transitions.get(machineId);
  }

  /** Whether a recovery runs for the machine, for the delivery check of a user. */
  isRestoring(machineId: string): boolean {
    return this.restoring.has(machineId);
  }

  /** The periodic check of all machines of this server. A failure of one does not stop the others. */
  async tick(): Promise<void> {
    const { now } = this.options;
    if (
      this.providerCheckedAt === null ||
      now() - this.providerCheckedAt >= PROVIDER_CHECK_INTERVAL_MS
    ) {
      this.providerCheckedAt = now();
      await this.checkProvider().catch((error: unknown) =>
        console.warn('[managed_launch] Could not compare the machines with the provider', error)
      );
    }
    await Promise.all(
      this.listMachines().map(({ id }) =>
        this.tickMachine(id).catch((error: unknown) =>
          console.warn(`[managed_launch] Could not check machine ${id}`, error)
        )
      )
    );
  }

  /**
   * Moves a machine without an active launch to the phase that its delivery needs. It calls no
   * provider. Call it after a delivery report.
   */
  settle(machineId: string): void {
    const { db, config, queue, now } = this.options;
    const machine = getManagedMachine(db, machineId);
    // A recovery lets the delivery arrive, but a sleep or a deletion decides the phase itself.
    const busy = this.transitions.has(machineId) && !this.restoring.has(machineId);
    if (this.stopped || !machine || busy) return;
    const launches = listManagedLaunchesForMachine(db, machineId);
    if (launches.some(isActive)) return;
    const undelivered = launches.filter(isUndelivered);
    const { phase, last_error: error } = machine;

    if (undelivered.length === 0) {
      const released =
        phase === 'finishing' ||
        phase === 'online' ||
        (phase === 'needs_attention' && (error === null || RECOVERABLE_ERRORS.has(error)));
      if (!released) return;
      setManagedMachineError(db, machineId, null);
      queue.setMachinePhase(machineId, 'idle', { idleDeadlineAt: getIdleDeadline(config, now()) });
    } else if (
      phase === 'finishing' &&
      undelivered.some(({ delivery_status }) => delivery_status === 'failed')
    ) {
      setManagedMachineError(db, machineId, UNDELIVERED_ERROR);
      queue.setMachinePhase(machineId, 'needs_attention');
    }
  }

  /** Removes a machine that is `destroying`. A failure keeps it so, and the next check tries again. */
  remove(machineId: string): Promise<void> {
    return this.transition(machineId, async () => {
      const { db, hub, adapter, queue } = this.options;
      try {
        retireRunner({ db, hub, machineId });
        this.removeLocations(machineId);
        const state = await adapter.deleteMachine(machineId);
        if (this.stopped) return;
        if (state === 'absent') {
          queue.setMachinePhase(machineId, 'destroyed');
        } else {
          setManagedMachineError(db, machineId, DELETION_PENDING_ERROR);
        }
      } catch (error) {
        console.warn(`[managed_launch] Could not remove machine ${machineId}`, error);
        if (!this.stopped) setManagedMachineError(db, machineId, DELETION_PENDING_ERROR);
      }
    });
  }

  /**
   * Checks the delivery of a completed launch for a user. It wakes a sleeping machine and starts a
   * stopped runner again. It never starts the job again. It throws when it cannot try.
   */
  retryDelivery(launch: ManagedLaunch): void {
    const { db, hub, queue, requestDelivery } = this.options;
    const machine = launch.machine_id ? getManagedMachine(db, launch.machine_id) : null;
    if (!machine || machine.phase === 'destroying' || machine.phase === 'destroyed') {
      throw new Error(
        `The machine of launch ${launch.request_id} was removed, so tim cannot check its delivery`
      );
    }
    if (machine.host_id && getHost(db, machine.host_id)?.revoked_at) {
      throw new Error('The host of the machine is revoked, so tim cannot check the delivery');
    }

    const send = (): void => {
      const problem = requestDelivery(launch);
      if (problem) throw new Error(problem);
    };
    if (!isUndelivered(launch)) return send();
    if (this.restoring.has(machine.id)) return;
    if (this.transitions.has(machine.id)) {
      throw new Error('The machine is going to sleep now. Try again in a short time.');
    }

    if (machine.phase === 'hibernated') {
      queue.reactivateMachine(machine.id);
    } else {
      // A new phase starts a new recovery period.
      if (machine.phase === 'needs_attention') queue.setMachinePhase(machine.id, 'finishing');
      if (machine.host_id && hub.isOnline(machine.host_id)) return send();
    }
    void this.restore(machine.id, { userRetry: true });
  }

  private listMachines(): ManagedMachine[] {
    const { db, ownerId } = this.options;
    return listManagedMachines(db).filter(
      (machine) => machine.provider === 'sprites' && machine.owner_id === ownerId
    );
  }

  private async tickMachine(machineId: string): Promise<void> {
    const { db, config, queue, now, requestDelivery } = this.options;
    if (this.stopped || this.transitions.has(machineId)) return;
    this.settle(machineId);
    const machine = getManagedMachine(db, machineId)!;
    const { phase } = machine;
    if (phase === 'destroyed') return;
    if (phase === 'destroying') return this.remove(machineId);

    const launches = listManagedLaunchesForMachine(db, machineId);
    if (launches.some(isActive)) {
      // Before the preparation changes the phase, it wakes the machine itself.
      const waking =
        (phase === 'idle' || phase === 'hibernated') &&
        launches.some(({ state }) => state === 'assigned');
      if (!waking) await this.keepAwake(machineId);
      return;
    }

    const undelivered = launches.filter(isUndelivered);
    // There is no resource, so there is no work on it.
    if (!machine.provider_id) {
      if (undelivered.length === 0) await this.destroy(machineId);
      return;
    }

    if (phase === 'hibernated') {
      if (undelivered.length > 0) return;
      if (machine.deletion_deadline_at === null) {
        // Its delivery was confirmed while it slept.
        if (machine.last_error && RECOVERABLE_ERRORS.has(machine.last_error)) {
          setManagedMachineError(db, machineId, null);
        }
        queue.setMachinePhase(machineId, 'hibernated', {
          deletionDeadlineAt: getDeletionDeadline(config, now()),
        });
      } else if (Date.parse(machine.deletion_deadline_at) <= now()) {
        await this.destroy(machineId);
      }
      return;
    }

    if (undelivered.length > 0) {
      const window = undelivered.some(({ delivery_status }) => delivery_status === 'failed')
        ? getIdlePeriodMs(config)
        : PENDING_DELIVERY_WINDOW_MS;
      // A server that was down could not check the delivery, so the period starts again.
      if (now() - Math.max(Date.parse(machine.phase_changed_at), this.startedAt) >= window) {
        await this.sleep(machineId);
      } else {
        await this.keepAwake(machineId);
        if (this.stopped) return;
        for (const launch of undelivered) requestDelivery(launch);
      }
      return;
    }

    if (phase === 'idle') {
      if (Date.parse(machine.idle_deadline_at!) <= now()) await this.sleep(machineId);
      else await this.keepAwake(machineId);
      return;
    }

    if (phase === 'creating' || phase === 'setup') {
      // No launch got to its start, so the machine has no work.
      if (!launches.some(({ state }) => state === 'completed')) return this.destroy(machineId);
      setManagedMachineError(db, machineId, ABANDONED_SETUP_ERROR);
    }
    // A broken machine sleeps with its error, so that it uses no slot and no launch gets it.
    await this.sleep(machineId);
  }

  private destroy(machineId: string): Promise<void> {
    this.options.queue.setMachinePhase(machineId, 'destroying');
    return this.remove(machineId);
  }

  private transition(machineId: string, work: () => Promise<void>): Promise<void> {
    const running = this.transitions.get(machineId);
    if (this.stopped || running) return running ?? Promise.resolve();
    const started = work()
      .catch((error: unknown) =>
        console.warn(`[managed_launch] Work on machine ${machineId} failed`, error)
      )
      .finally(() => {
        this.transitions.delete(machineId);
        this.options.onTransitionEnd?.();
      });
    this.transitions.set(machineId, started);
    return started;
  }

  /** Records an error, but keeps the error that shows why a machine is broken. */
  private recordError(machineId: string, message: string): void {
    const { db } = this.options;
    const current = getManagedMachine(db, machineId)!.last_error;
    if (current === null || RECOVERABLE_ERRORS.has(current)) {
      setManagedMachineError(db, machineId, message);
    }
  }

  /**
   * Puts a machine to sleep. Only a confirmed sleep changes the phase. A machine with undelivered
   * work gets no deletion deadline.
   */
  private sleep(machineId: string): Promise<void> {
    const { db, config, adapter, queue, now } = this.options;
    const startPhase = getManagedMachine(db, machineId)!.phase;
    return this.transition(machineId, async () => {
      try {
        await adapter.sleepMachine(machineId);
      } catch (error) {
        console.warn(`[managed_launch] Could not put machine ${machineId} to sleep`, error);
        const absent = await this.isAbsent(machineId);
        if (this.stopped) return;
        if (absent) this.markLost(machineId);
        else this.recordError(machineId, SLEEP_PENDING_ERROR);
        return;
      }
      if (this.stopped) return;
      const current = getManagedMachine(db, machineId)!;
      // A launch can get the machine while the provider answers. Its preparation wakes it.
      if (current.phase !== startPhase) return;
      if (listManagedLaunchesForMachine(db, machineId).some(isActive)) return;
      // A delivery can be confirmed while the provider answers.
      const blocking = hasBlockingLaunch(db, machineId);
      const error = current.last_error;
      if (error === SLEEP_PENDING_ERROR || (!blocking && error && RECOVERABLE_ERRORS.has(error))) {
        setManagedMachineError(db, machineId, null);
      }
      queue.setMachinePhase(machineId, 'hibernated', {
        deletionDeadlineAt: blocking ? null : getDeletionDeadline(config, now()),
      });
    });
  }

  /**
   * Keeps a machine awake. It wakes a sleeping one, but not an idle one. It also starts the runner
   * again when a launch or a delivery needs it.
   */
  private async keepAwake(machineId: string): Promise<void> {
    const { db, config, adapter, hub, queue, now } = this.options;
    try {
      // The preparation creates the resource, and takes the first lease.
      if (!getManagedMachine(db, machineId)!.provider_id) return;
      const info = await adapter.inspectMachine(machineId);
      if (this.stopped || this.transitions.has(machineId)) return;
      if (info.state === 'absent') return this.markLost(machineId);

      const machine = getManagedMachine(db, machineId)!;
      const launches = listManagedLaunchesForMachine(db, machineId);
      const idle = machine.phase === 'idle' && !launches.some(isActive);
      if (!idle && !hasBlockingLaunch(db, machineId)) return;
      // The lease ended, for example while the server was down.
      if (idle && info.state === 'asleep') {
        queue.setMachinePhase(machineId, 'hibernated', {
          deletionDeadlineAt: getDeletionDeadline(config, now()),
        });
        return;
      }
      const woken = info.state === 'asleep' ? await adapter.wakeMachine(machineId) : null;
      await adapter.holdAwake(machineId);
      if (this.stopped || idle) return;

      // The preparation of an assigned launch starts the runner itself.
      if (!machine.host_id || launches.some(({ state }) => state === 'assigned')) return;
      const stopped = woken && !['resumed', 'already_running'].includes(woken.processes);
      // A connection can look open for a short time after its process stopped.
      if (!stopped && hub.isOnline(machine.host_id)) {
        this.offlineSince.delete(machineId);
        return;
      }
      const since = this.offlineSince.get(machineId) ?? now();
      this.offlineSince.set(machineId, since);
      if (stopped || now() - since >= OFFLINE_RESTORE_MS) {
        // It can take minutes, so the check does not wait for it.
        void this.restore(machineId);
      }
    } catch (error) {
      console.warn(`[managed_launch] Could not keep machine ${machineId} awake`, error);
    }
  }

  /** Wakes a machine and starts its runner again. It starts no job. */
  private restore(machineId: string, { userRetry = false } = {}): Promise<void> {
    if (this.stopped || this.transitions.has(machineId)) return Promise.resolve();
    this.restoring.add(machineId);
    return this.transition(machineId, async () => {
      const { db, adapter, queue, now, restoreRunner, requestDelivery } = this.options;
      try {
        const info = await adapter.inspectMachine(machineId);
        if (this.stopped) return;
        if (info.state === 'absent') return this.markLost(machineId);
        if (info.state === 'asleep') await adapter.wakeMachine(machineId);
        await adapter.holdAwake(machineId);
        await restoreRunner(machineId);
        if (this.stopped) return;
        this.offlineSince.delete(machineId);
        for (const launch of listManagedLaunchesForMachine(db, machineId).filter(isUndelivered)) {
          requestDelivery(launch);
        }
      } catch (error) {
        console.warn(`[managed_launch] Could not recover machine ${machineId}`, error);
        if (this.stopped) return;
        this.offlineSince.set(machineId, now());
        // The error of the runner steps can have text of the provider or the machine.
        setManagedMachineError(db, machineId, RECOVERY_ERROR);
        const launches = listManagedLaunchesForMachine(db, machineId);
        if (userRetry && !launches.some(isActive) && launches.some(isUndelivered)) {
          queue.setMachinePhase(machineId, 'needs_attention');
        }
      }
    }).finally(() => {
      this.restoring.delete(machineId);
      this.options.onTransitionEnd?.();
    });
  }

  /** Whether the provider confirms that the resource does not exist. A failed check is `false`. */
  private async isAbsent(machineId: string): Promise<boolean> {
    try {
      return (await this.options.adapter.inspectMachine(machineId)).state === 'absent';
    } catch {
      return false;
    }
  }

  /** Records that the resource of a machine is gone, with all work on it. */
  private markLost(machineId: string): void {
    const { db, hub, queue } = this.options;
    if (getManagedMachine(db, machineId)!.phase === 'destroyed') return;
    console.warn(`[managed_launch] The resource of machine ${machineId} no longer exists`);
    db.transaction((): void => {
      recordLostManagedLaunches(db, machineId, LOST_ERROR);
      setManagedMachineError(db, machineId, LOST_ERROR);
      setManagedMachinePhase(db, machineId, 'destroyed');
      // No process can report these jobs now.
      const hostId = getManagedMachine(db, machineId)!.host_id;
      if (hostId) failRunningJobsOfHost(db, hostId);
    }).immediate();
    retireRunner({ db, hub, machineId });
    this.removeLocations(machineId);
    queue.reconcile();
  }

  private removeLocations(machineId: string): void {
    const { db, onLocationsChanged } = this.options;
    const hostId = getManagedMachine(db, machineId)!.host_id;
    if (!hostId) return;
    const locations = listLocationsForHost(db, hostId);
    for (const location of locations) {
      deleteProjectHostLocation(db, location.project_id, hostId);
    }
    if (locations.length > 0) onLocationsChanged?.(hostId);
  }

  /** Compares the registry with the resources of the provider. A failed answer changes nothing. */
  private async checkProvider(): Promise<void> {
    const listed = await this.options.adapter.listMachines();
    if (this.stopped) return;
    const machines = this.listMachines();
    const names = new Set(machines.map((machine) => machine.resource_name));
    for (const resource of listed) {
      // Never deleted: the database can be restored from a backup, and the work is not certain.
      if (!names.has(resource.resourceName)) {
        console.warn(
          `[managed_launch] The Sprite ${resource.resourceName} has no machine record. tim does not change it.`
        );
      }
    }
    const byName = new Map(listed.map((resource) => [resource.resourceName, resource]));
    await Promise.all(
      machines.map(({ id, resource_name }) =>
        this.checkResource(id, byName.get(resource_name)).catch((error: unknown) =>
          console.warn(`[managed_launch] Could not compare machine ${id}`, error)
        )
      )
    );
  }

  private async checkResource(
    machineId: string,
    resource: SpritesListedMachine | undefined
  ): Promise<void> {
    const { db, adapter } = this.options;
    const machine = getManagedMachine(db, machineId)!;
    if (this.stopped || this.transitions.has(machineId)) return;
    if (machine.phase === 'destroyed') {
      // A creation with a lost answer can finish after the machine was removed.
      if (resource && !hasBlockingLaunch(db, machineId)) {
        await this.transition(machineId, async () => void (await adapter.deleteMachine(machineId)));
      }
    } else if (!resource) {
      if (!machine.provider_id || !(await this.isAbsent(machineId))) return;
      if (!this.stopped && !this.transitions.has(machineId)) this.markLost(machineId);
    } else if (
      machine.phase === 'hibernated' &&
      resource.state === 'running' &&
      !listManagedLaunchesForMachine(db, machineId).some(isActive)
    ) {
      await this.transition(machineId, async () => void (await adapter.sleepMachine(machineId)));
    }
  }
}
