// The one path that starts a plan or pull request action from the web interface, on the server or on
// a runner host. The callers load the plan or PR and give the checks and the action.

import { randomUUID } from 'node:crypto';

import { error } from '@sveltejs/kit';
import type { Database } from 'bun:sqlite';

import type { ManagedMachineProvider, TimConfig } from '$tim/configSchema.js';
import {
  getManagedLaunch,
  managedPlanActionSchema,
  type ManagedLaunchTarget,
} from '$tim/db/managed_machine.js';
import { getProjectById } from '$tim/db/project.js';
import { getPrimaryWorkspacePath } from '$tim/db/workspace.js';
import type { ActionConfig } from '$tim/launch/action_config.js';
import type { ActionLaunchSpec, PlanAction } from '$tim/launch/action_spec.js';
import { assertProjectSupportsGit } from '$tim/projects/git_support.js';
import { getProjectHostPolicy } from '$tim/projects/host_policy.js';

import { loadHostActionConfig } from './action_config.js';
import { getManagedLaunchRefusal } from './ephemeral/launch_eligibility.js';
import { LaunchHostError, selectLaunchHost, type SelectedLaunchHost } from './launch_host.js';
import {
  alreadyRunning,
  getLaunchConflict,
  refreshLaunchLocks,
  releaseLaunch,
  reserveLaunch,
  type LaunchTargets,
} from './launch_lock.js';
import { getManagedLaunchService, getRemoteLaunchClient, getRunnerHub } from './session_context.js';
import { startReservedLaunch } from './start_launch.js';

export interface LaunchedOn {
  /** Null when the server has no host row. */
  hostId: string | null;
  hostName: string;
  requestId: string;
}

export interface LaunchStarted extends LaunchedOn {
  status: 'started';
  /** The process exited successfully during startup, so there is no session to wait for. */
  earlyExit?: boolean;
}

/** The host did not answer, so the process may run there. The target stays reserved. */
export interface LaunchUnknown extends LaunchedOn {
  status: 'unknown';
  message: string;
}

export interface LaunchAlreadyRunning {
  status: 'already_running';
  connectionId?: string;
  message?: string;
}

/** The launch waits for a managed machine. The request ID gives its status. */
export interface LaunchQueued {
  status: 'queued';
  requestId: string;
  hostId: null;
}

export type ActionLaunchResult = LaunchStarted | LaunchUnknown | LaunchAlreadyRunning;

export type ActionSpecIdentity = Pick<ActionLaunchSpec, 'requestId' | 'repositoryId' | 'target'>;

/** The user wants a managed machine. */
export interface ManagedLaunchChoice {
  provider: ManagedMachineProvider;
  /** A repeated request with the same ID and content does not start a second launch. */
  requestId?: string;
}

/** The plan action of a launch, for a launch that can go to a managed machine. */
export interface ManagedPlanInput {
  serverConfig: TimConfig;
  planUuid: string;
  /** Actions that managed machines do not support are refused. */
  action: PlanAction['type'];
}

export interface ActionLaunchInput {
  db: Database;
  /** For logs and reservation messages, for example `agent` or `pr create`. */
  commandName: string;
  projectId: number;
  /** Omit for the host that the project policy selects. */
  hostId?: string | null;
  /** Put the launch in the queue of the managed machines, and select no host. */
  managed?: ManagedLaunchChoice;
  /**
   * Set for plan actions. Without it, the launch cannot go to a managed machine. With it, and
   * without a host, a provider policy puts a supported action in the queue.
   */
  plan?: ManagedPlanInput;
  /** Read again before the reservation, because a PR stack can change. */
  targets: () => LaunchTargets;
  holdUntilSessionEnds?: boolean;
  /**
   * True when `checkEligibility` needs the config of the selected host. The check then runs after
   * the host selection.
   */
  needsConfig?: boolean;
  /**
   * Throws an `HttpError` when the action is not possible. It runs again immediately before the
   * reservation, because the plan or PR can change during the other steps.
   */
  checkEligibility?: (config: ActionConfig | undefined) => void | Promise<void>;
  /** Activity that reservations and locks do not show. */
  busy?: () => LaunchAlreadyRunning | null;
  beforeSpawn?: () => void | Promise<void>;
  buildSpec: (identity: ActionSpecIdentity) => ActionLaunchSpec;
  decideItemIds?: readonly number[];
  /** For a caller that must know the ID before the launch ends. Omit for a new ID. */
  requestId?: string;
}

/** A busy target reports that it runs, except when the project policy forbids the requested host. */
function selectHost(input: ActionLaunchInput): SelectedLaunchHost | LaunchAlreadyRunning {
  try {
    return selectLaunchHost(input.db, getRunnerHub(), {
      projectId: input.projectId,
      requestedHostId: input.hostId,
      acceptsHost: true,
    });
  } catch (err) {
    if (!(err instanceof LaunchHostError)) throw err;
    if (err.code !== 'required_host_mismatch' && err.code !== 'required_provider_mismatch') {
      const blocked = findBlock(input);
      if (blocked) return blocked;
    }
    error(400, err.message);
  }
}

function findBlock(
  input: ActionLaunchInput,
  excludeRequestId?: string
): LaunchAlreadyRunning | null {
  const busy = input.busy?.();
  if (busy) return busy;
  const conflict = getLaunchConflict(input.db, input.targets(), { excludeRequestId });
  if (!conflict) return null;
  console.info(`[web-ui] Not starting tim ${input.commandName}: ${conflict.message}`);
  return alreadyRunning(conflict);
}

function assertGitProject(input: ActionLaunchInput): void {
  try {
    // Each plan and PR action uses a Git workspace or a Git diff.
    assertProjectSupportsGit(
      getProjectById(input.db, input.projectId),
      `\`tim ${input.commandName}\``
    );
  } catch (err) {
    error(400, (err as Error).message);
  }
}

async function start(
  input: ActionLaunchInput,
  host: SelectedLaunchHost,
  spec: ActionLaunchSpec,
  launched: LaunchedOn
): Promise<LaunchStarted | LaunchUnknown> {
  const result = await startReservedLaunch(input.db, host, spec, {
    beforeSpawn: input.beforeSpawn,
    decideItemIds: input.decideItemIds,
  });
  if (result.ok) {
    return { status: 'started', ...launched, ...(result.earlyExit ? { earlyExit: true } : {}) };
  }
  const message =
    host.kind === 'runner' ? `Host ${launched.hostName}: ${result.error}` : result.error;
  if (result.timedOut || result.hostRemoved) {
    return { status: 'unknown', ...launched, message };
  }
  console.error(`[web-ui] tim ${input.commandName} failed to start. ${message}`);
  error(500, message);
}

/**
 * Check a plan action for a managed machine and put it in the queue. All checks run before the queue
 * gets the request, so a refusal creates nothing. The queue row itself keeps the plan reserved.
 */
async function queueManagedLaunch(
  input: ActionLaunchInput,
  { provider, requestId = input.requestId ?? randomUUID() }: ManagedLaunchChoice
): Promise<LaunchQueued | LaunchAlreadyRunning> {
  const { db, projectId, checkEligibility } = input;
  if (input.hostId) error(400, 'Choose either a host or a managed machine provider.');
  const action = managedPlanActionSchema.safeParse(input.plan?.action);
  if (!input.plan || !action.success) {
    error(400, `\`tim ${input.commandName}\` cannot run on a managed machine.`);
  }
  const { planUuid, serverConfig } = input.plan;
  const target: ManagedLaunchTarget = { kind: 'plan', planUuid, action: action.data };
  const refuse = (): void => {
    const refusal = getManagedLaunchRefusal(db, serverConfig, {
      provider,
      project_id: projectId,
      target,
    });
    if (refusal !== null) error(400, refusal);
  };
  // A repeated request gets the stored launch, also when the plan changed after the first request.
  const repeated = getManagedLaunch(db, requestId) !== null;
  // Before the service check, so that the message names the missing prerequisite. Without an
  // enabled provider there is no service.
  if (!repeated) refuse();
  const service = getManagedLaunchService();
  if (!service) {
    error(400, 'Managed launches are not available on this server. See the server log.');
  }

  const enqueue = (): LaunchQueued => {
    try {
      service.enqueueLaunch({ requestId, projectId, target, request: {} });
    } catch (err) {
      // The stored content is different.
      error(400, (err as Error).message);
    }
    return { status: 'queued', requestId, hostId: null };
  };
  if (repeated) return enqueue();
  // The machine has the config that decides. A checkout on the server only gives an early answer.
  const path = input.needsConfig ? getPrimaryWorkspacePath(db, projectId) : null;
  let config: ActionConfig | undefined;
  if (path) {
    try {
      config = await loadHostActionConfig(db, null, projectId, {
        kind: 'server',
        host: null,
        path,
        projectKind: 'repository',
      });
    } catch (err) {
      error(500, (err as Error).message);
    }
  }
  await refreshLaunchLocks(db, input.targets());
  await checkEligibility?.(config);

  // No await between these checks and the queue.
  refuse();
  return findBlock(input, requestId) ?? enqueue();
}

/**
 * The managed launch that the project policy gives to a supported plan action without a host
 * choice. All other launches need a host, so `selectLaunchHost` refuses a provider policy for them.
 */
function getPolicyManagedChoice(input: ActionLaunchInput): ManagedLaunchChoice | undefined {
  if (input.hostId || !managedPlanActionSchema.safeParse(input.plan?.action).success) return;
  const policy = getProjectHostPolicy(input.db, input.projectId);
  return 'provider' in policy ? { provider: policy.provider } : undefined;
}

/**
 * Select the host, check, reserve the targets, and start the action. Throws a SvelteKit `HttpError`
 * with the reason when it cannot start.
 */
export function launchAction(
  input: ActionLaunchInput & { managed?: undefined; plan?: undefined }
): Promise<ActionLaunchResult>;
export function launchAction(input: ActionLaunchInput): Promise<ActionLaunchResult | LaunchQueued>;
export async function launchAction(
  input: ActionLaunchInput
): Promise<ActionLaunchResult | LaunchQueued> {
  const managed = input.managed ?? getPolicyManagedChoice(input);
  if (managed) return queueManagedLaunch(input, managed);
  const { db, needsConfig, checkEligibility } = input;
  if (!needsConfig) await checkEligibility?.(undefined);

  const host = selectHost(input);
  if ('status' in host) return host;
  assertGitProject(input);
  // A stored report of a runner host can show a lock that is gone.
  await refreshLaunchLocks(db, input.targets());
  const blocked = findBlock(input);
  if (blocked) return blocked;

  let config: ActionConfig | undefined;
  if (needsConfig) {
    try {
      config = await loadHostActionConfig(db, getRemoteLaunchClient(), input.projectId, host);
    } catch (err) {
      const where = host.kind === 'runner' ? `Host ${host.host!.name}: ` : '';
      error(500, `${where}${(err as Error).message}`);
    }
    await checkEligibility?.(config);
  }

  await checkEligibility?.(config);

  // No await between these checks and the reservation.
  const current = selectHost(input);
  if ('status' in current) return current;
  if (current.kind !== host.kind || current.path !== host.path) {
    error(409, 'The host of the project changed. Try again.');
  }
  if (current.kind === 'runner' && current.host!.host_id !== host.host!.host_id) {
    error(409, 'The host of the project changed. Try again.');
  }
  const busy = input.busy?.();
  if (busy) return busy;
  const reservation = reserveLaunch(db, {
    command: input.commandName,
    requestId: input.requestId,
    ...input.targets(),
    holdUntilSessionEnds: input.holdUntilSessionEnds,
    ...(current.kind === 'runner'
      ? { host: { hostId: current.host!.host_id, name: current.host!.name, kind: 'runner' } }
      : {}),
  });
  if (!reservation.ok) {
    console.info(`[web-ui] Not starting tim ${input.commandName}: ${reservation.conflict.message}`);
    return alreadyRunning(reservation.conflict);
  }

  const { requestId } = reservation.reservation;
  let spec: ActionLaunchSpec;
  try {
    spec = input.buildSpec({
      requestId,
      repositoryId: getProjectById(db, input.projectId)!.repository_id,
      target: { path: current.path, projectKind: current.projectKind },
    });
  } catch (err) {
    releaseLaunch(requestId);
    throw err;
  }

  const hostName = current.host?.name ?? 'server';
  console.info(`[web-ui] Starting tim ${input.commandName} on ${hostName} in ${current.path}`);
  return start(input, current, spec, {
    hostId: current.host?.host_id ?? null,
    hostName,
    requestId,
  });
}
