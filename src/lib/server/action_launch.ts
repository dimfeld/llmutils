// The one path that starts a plan or pull request action from the web interface, on the server or on
// a runner host. The callers load the plan or PR and give the checks and the action.

import { error } from '@sveltejs/kit';
import type { Database } from 'bun:sqlite';

import { getProjectById } from '$tim/db/project.js';
import type { ActionConfig } from '$tim/launch/action_config.js';
import type { ActionLaunchSpec } from '$tim/launch/action_spec.js';
import { assertProjectSupportsGit } from '$tim/projects/git_support.js';

import { loadHostActionConfig } from './action_config.js';
import { LaunchHostError, selectLaunchHost, type SelectedLaunchHost } from './launch_host.js';
import {
  alreadyRunning,
  getLaunchConflict,
  refreshLaunchLocks,
  releaseLaunch,
  reserveLaunch,
  type LaunchTargets,
} from './launch_lock.js';
import { getRemoteLaunchClient, getRunnerHub } from './session_context.js';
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

export type ActionLaunchResult = LaunchStarted | LaunchUnknown | LaunchAlreadyRunning;

export type ActionSpecIdentity = Pick<ActionLaunchSpec, 'requestId' | 'repositoryId' | 'target'>;

export interface ActionLaunchInput {
  db: Database;
  /** For logs and reservation messages, for example `agent` or `pr create`. */
  commandName: string;
  projectId: number;
  /** Omit for the host that the project policy selects. */
  hostId?: string | null;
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
}

/** A busy target reports that it runs, except when the project policy forbids the requested host. */
function selectHost(input: ActionLaunchInput): SelectedLaunchHost | LaunchAlreadyRunning {
  try {
    return selectLaunchHost(input.db, getRunnerHub(), {
      projectId: input.projectId,
      requestedHostId: input.hostId,
    });
  } catch (err) {
    if (!(err instanceof LaunchHostError)) throw err;
    if (err.code !== 'required_host_mismatch') {
      const blocked = findBlock(input);
      if (blocked) return blocked;
    }
    error(400, err.message);
  }
}

function findBlock(input: ActionLaunchInput): LaunchAlreadyRunning | null {
  const busy = input.busy?.();
  if (busy) return busy;
  const conflict = getLaunchConflict(input.db, input.targets());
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
 * Select the host, check, reserve the targets, and start the action. Throws a SvelteKit `HttpError`
 * with the reason when it cannot start.
 */
export async function launchAction(input: ActionLaunchInput): Promise<ActionLaunchResult> {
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
