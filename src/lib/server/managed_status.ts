/**
 * The status of managed launches and machines for the web interface, with the actions that the
 * user can do. The commands use the same rules again.
 */
import type { Database } from 'bun:sqlite';

import { DEFAULT_MANAGED_MACHINE_MAX_ACTIVE, type TimConfig } from '$tim/configSchema.js';
import { getHost } from '$tim/db/host.js';
import { listJobsForLaunch, type JobStatus } from '$tim/db/job.js';
import {
  countActiveManagedMachines,
  getManagedLaunch,
  getManagedLaunchQueuePosition,
  getManagedMachine,
  hasBlockingLaunch,
  listFailedManagedLaunches,
  listManagedLaunchesForMachine,
  listManagedMachines,
  listQueuedManagedLaunches,
  type ManagedLaunch,
  type ManagedMachine,
} from '$tim/db/managed_machine.js';
import { getPlanByUuid } from '$tim/db/plan.js';
import { getProjectById } from '$tim/db/project.js';

import type {
  ManagedLaunchView,
  ManagedMachineSituation,
  ManagedMachineView,
  ManagedOverview,
} from '../types/managed.js';
import type { ManagedLaunchService } from './ephemeral/managed_launch_service.js';

/** Failed launches stay visible for this time, at most `FAILURE_LIMIT` of them. */
const FAILURE_PERIOD_MS = 7 * 24 * 60 * 60_000;
const FAILURE_LIMIT = 20;

export interface ManagedStatusDeps {
  db: Database;
  config: TimConfig;
  /** Null when the service does not run. */
  service: Pick<ManagedLaunchService, 'isCheckingDelivery'> | null;
  isOnline: (hostId: string) => boolean;
}

function getProjectName(db: Database, projectId: number | null): string | null {
  const project = projectId === null ? null : getProjectById(db, projectId);
  return project ? (project.name ?? project.repository_id) : null;
}

function getJobStatus(db: Database, requestId: string): JobStatus | null {
  const statuses = listJobsForLaunch(db, requestId).map((job) => job.status);
  if (statuses.includes('running')) return 'running';
  if (statuses.includes('failed')) return 'failed';
  return statuses[0] ?? null;
}

const isUndelivered = (launch: ManagedLaunch): boolean =>
  launch.delivery_status === 'pending' || launch.delivery_status === 'failed';

function canRetryDelivery(deps: ManagedStatusDeps, launch: ManagedLaunch): boolean {
  if (!deps.service || launch.state !== 'completed' || !isUndelivered(launch)) return false;
  const machine = launch.machine_id ? getManagedMachine(deps.db, launch.machine_id) : null;
  if (!machine || machine.phase === 'destroying' || machine.phase === 'destroyed') return false;
  return !(machine.host_id && getHost(deps.db, machine.host_id)?.revoked_at);
}

const isDispatched = (launch: ManagedLaunch): boolean =>
  launch.last_step === 'launch_sent' || launch.last_step === 'session_started';

/** What the user can do after a launch failed or its work was lost. */
function getLaunchAdvice(launch: ManagedLaunch, machine: ManagedMachine | null): string | null {
  const gone = machine?.phase === 'destroyed';
  if (gone && isDispatched(launch) && isUndelivered(launch)) {
    return 'The machine is gone, and the work that was not delivered is lost. Start the work again.';
  }
  if (launch.state !== 'failed') return null;
  return isDispatched(launch)
    ? 'The launch failed after tim sent it to the machine. Examine the error and what was delivered, then start the work again.'
    : 'Correct the cause that the error names, then start the work again.';
}

function toLaunchView(deps: ManagedStatusDeps, launch: ManagedLaunch): ManagedLaunchView {
  const { db, service } = deps;
  const { target } = launch;
  const plan = target.kind === 'plan' ? getPlanByUuid(db, target.planUuid) : null;
  const machine = launch.machine_id ? getManagedMachine(db, launch.machine_id) : null;
  return {
    requestId: launch.request_id,
    kind: target.kind === 'plan' ? 'plan' : 'chat',
    projectId: launch.project_id,
    projectName: getProjectName(db, launch.project_id),
    planUuid: target.kind === 'plan' ? target.planUuid : null,
    planNumber: plan?.plan_id ?? null,
    planTitle: plan?.title ?? null,
    action: target.kind === 'plan' ? target.action : null,
    chatTitle: launch.request.title ?? null,
    prNumber: target.kind === 'project_chat' ? (target.pullRequest?.number ?? null) : null,
    state: launch.state,
    position: getManagedLaunchQueuePosition(db, launch.request_id),
    lastStep: launch.last_step,
    error: launch.last_error,
    jobStatus: getJobStatus(db, launch.request_id),
    delivery: {
      status: launch.delivery_status,
      publication: { status: launch.publication_status, error: launch.publication_error },
      results: { status: launch.results_status, error: launch.results_error },
      reportedAt: launch.delivery_reported_at,
    },
    machinePhase: machine?.phase ?? null,
    sessionId: launch.session_id,
    createdAt: launch.created_at,
    finishedAt: launch.finished_at,
    canCancel: launch.state === 'queued',
    canRetryDelivery: canRetryDelivery(deps, launch),
    checkingDelivery: service?.isCheckingDelivery(launch.request_id) ?? false,
    advice: getLaunchAdvice(launch, machine),
  };
}

/** The status of a managed launch, or null for an unknown request ID. */
export function getManagedLaunchView(
  deps: ManagedStatusDeps,
  requestId: string
): ManagedLaunchView | null {
  const launch = getManagedLaunch(deps.db, requestId);
  return launch ? toLaunchView(deps, launch) : null;
}

const SITUATIONS: Record<
  ManagedMachineSituation,
  { severity: ManagedMachineView['severity']; text: string }
> = {
  setting_up: { severity: 'normal', text: 'Setup in progress' },
  working: { severity: 'normal', text: 'Working' },
  idle: { severity: 'normal', text: 'Idle, ready for more work' },
  asleep: { severity: 'normal', text: 'Asleep. All work is delivered.' },
  asleep_undelivered: { severity: 'warning', text: 'Asleep with work that is not delivered' },
  connection_lost: { severity: 'warning', text: 'Connection lost' },
  setup_failed: { severity: 'error', text: 'Setup failed' },
  delivery_pending: { severity: 'normal', text: 'Delivery pending' },
  delivery_failed: { severity: 'error', text: 'Delivery failed' },
  cleanup_pending: { severity: 'warning', text: 'Cleanup pending' },
  needs_attention: { severity: 'error', text: 'Needs attention' },
};

/** A launch that failed before tim sent it to the machine. */
function failedInSetup(launch: ManagedLaunch): boolean {
  return launch.state === 'failed' && !isDispatched(launch);
}

function getSituation(
  machine: ManagedMachine,
  launches: ManagedLaunch[],
  connected: boolean
): ManagedMachineSituation {
  const { phase } = machine;
  if (phase === 'destroying') return 'cleanup_pending';
  // A sleeping machine with a new launch wakes now.
  if (phase === 'hibernated' && launches.some(({ state }) => state === 'assigned')) {
    return 'setting_up';
  }
  const latest = launches.at(-1);
  const active = launches.some(({ state }) => ['assigned', 'running', 'unknown'].includes(state));
  const undelivered = active
    ? []
    : launches.filter((launch) => launch.state === 'completed' && isUndelivered(launch));
  const broken = machine.last_error !== null && latest !== undefined && failedInSetup(latest);

  if (phase === 'hibernated') {
    if (undelivered.length > 0) return 'asleep_undelivered';
    if (broken) return 'setup_failed';
    return machine.last_error === null ? 'asleep' : 'needs_attention';
  }
  if (undelivered.some(({ delivery_status }) => delivery_status === 'failed')) {
    return 'delivery_failed';
  }
  if (phase === 'needs_attention') return broken ? 'setup_failed' : 'needs_attention';
  if (phase === 'creating' || phase === 'setup') return 'setting_up';
  if (!connected) return 'connection_lost';
  if (undelivered.length > 0) return 'delivery_pending';
  return phase === 'idle' && !active ? 'idle' : 'working';
}

function getAdvice(
  situation: ManagedMachineSituation,
  { revoked, canRetryDelivery }: { revoked: boolean; canRetryDelivery: boolean }
): string | null {
  if (revoked && situation !== 'cleanup_pending') {
    return 'The host is revoked, so tim cannot get work from this machine. Start the work again.';
  }
  switch (situation) {
    case 'setup_failed':
      return 'Correct the setup script or the configuration, and start the work again.';
    case 'delivery_failed':
    case 'asleep_undelivered':
      return canRetryDelivery
        ? null
        : 'tim cannot check this delivery. If the work is necessary, get it from the machine.';
    case 'needs_attention':
      return 'Examine the error, correct the cause, and start the work again.';
    case 'connection_lost':
      return 'tim tries to start the runner again when the machine has work.';
    default:
      return null;
  }
}

function toMachineView(deps: ManagedStatusDeps, machine: ManagedMachine): ManagedMachineView {
  const { db, service, isOnline } = deps;
  const launches = listManagedLaunchesForMachine(db, machine.id);
  const latest = launches.at(-1);
  const host = machine.host_id ? getHost(db, machine.host_id) : null;
  const connected = host !== null && isOnline(host.host_id);
  const revoked = Boolean(host?.revoked_at);
  const situation = getSituation(machine, launches, connected);
  const latestLaunch = latest ? toLaunchView(deps, latest) : null;
  const asleep = situation === 'asleep' || situation === 'asleep_undelivered';
  const hasUndeliveredWork = hasBlockingLaunch(db, machine.id);
  const canRetryCleanup = service !== null && machine.phase === 'destroying' && !hasUndeliveredWork;

  let deadline: ManagedMachineView['deadline'] = null;
  if (machine.phase === 'idle' && machine.idle_deadline_at) {
    deadline = { kind: 'idle', at: machine.idle_deadline_at };
  } else if (
    machine.phase === 'hibernated' &&
    situation !== 'setting_up' &&
    machine.deletion_deadline_at
  ) {
    deadline = { kind: 'deletion', at: machine.deletion_deadline_at };
  }

  let connectionText: string;
  if (revoked) connectionText = 'Revoked';
  else if (!host) connectionText = 'No runner yet';
  else if (connected) connectionText = 'Connected';
  else if (asleep || machine.phase === 'hibernated') {
    connectionText = 'Not connected (normal while the machine sleeps)';
  } else connectionText = 'Not connected';

  const advice = canRetryCleanup
    ? null
    : getAdvice(situation, { revoked, canRetryDelivery: latestLaunch?.canRetryDelivery ?? false });

  return {
    machineId: machine.id,
    hostId: host?.host_id ?? null,
    hostName: host?.name ?? null,
    projectId: machine.project_id,
    projectName: getProjectName(db, machine.project_id),
    phase: machine.phase,
    situation,
    severity: SITUATIONS[situation].severity,
    stateText: SITUATIONS[situation].text,
    connected,
    revoked,
    connectionText,
    // The machine shows one advice: its own, or that of its latest launch.
    latestLaunch: latestLaunch && advice ? { ...latestLaunch, advice: null } : latestLaunch,
    deadline,
    error: machine.last_error,
    advice,
    canRetryCleanup,
    canRevoke: host !== null && !revoked,
    hasUndeliveredWork,
  };
}

/** The queue, the machines that are not destroyed, and the recent failures. */
export function getManagedOverview(
  deps: ManagedStatusDeps,
  now: number = Date.now()
): ManagedOverview {
  const { db, config } = deps;
  const machines = listManagedMachines(db)
    .filter((machine) => machine.phase !== 'destroyed')
    .map((machine) => toMachineView(deps, machine));
  const shown = new Set(machines.map((machine) => machine.latestLaunch?.requestId));
  const since = new Date(now - FAILURE_PERIOD_MS).toISOString();
  return {
    serviceRunning: deps.service !== null,
    activeMachines: countActiveManagedMachines(db, 'sprites'),
    maxActiveMachines:
      config.managedMachines?.providers?.sprites?.maxActiveMachines ??
      DEFAULT_MANAGED_MACHINE_MAX_ACTIVE,
    queue: listQueuedManagedLaunches(db, 'sprites').map((launch) => toLaunchView(deps, launch)),
    machines,
    failures: listFailedManagedLaunches(db, since, FAILURE_LIMIT)
      .filter((launch) => !shown.has(launch.request_id))
      .map((launch) => toLaunchView(deps, launch)),
  };
}
