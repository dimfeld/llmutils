import { error } from '@sveltejs/kit';
import type { Database } from 'bun:sqlite';

import { getHost, listHosts, type HostRow } from '$tim/db/host.js';
import { getManagedMachineByHostId } from '$tim/db/managed_machine.js';
import { getProjectHostLocation } from '$tim/db/project_host_location.js';
import { getProjectById, type Project, type ProjectKind } from '$tim/db/project.js';
import { getPrimaryWorkspacePath } from '$tim/db/workspace.js';
import { getProjectHostPolicy, invalidHostPolicyMessage } from '$tim/projects/host_policy.js';
import { MANAGED_PROVIDER_LABELS } from '$tim/projects/provider_labels.js';

import type { RunnerHub } from './runner_hub.js';

export type LaunchHostErrorCode =
  | 'required_host_mismatch'
  | 'required_provider_mismatch'
  | 'provider_unsupported'
  | 'invalid_policy'
  | 'host_not_found'
  | 'host_revoked'
  | 'host_offline'
  | 'project_not_on_host'
  | 'server_only'
  | 'host_managed';

export class LaunchHostError extends Error {
  constructor(
    message: string,
    readonly code: LaunchHostErrorCode,
    readonly setupAvailable?: boolean
  ) {
    super(message);
    this.name = 'LaunchHostError';
  }
}

export type ResolvedLaunchHost =
  | { kind: 'server'; host: HostRow | null }
  | { kind: 'runner'; host: HostRow };

function findServerHost(db: Database, hub: RunnerHub | null): HostRow | null {
  const serverHostId = hub?.getServerHostId();
  return serverHostId
    ? getHost(db, serverHostId)
    : (listHosts(db).find((host) => host.kind === 'server') ?? null);
}

/** Resolve a requested host and enforce its registration, revoke, and online state. */
export function resolveLaunchHostRow(
  db: Database,
  hub: RunnerHub | null,
  hostId: string | null | undefined
): ResolvedLaunchHost {
  const serverHost = findServerHost(db, hub);
  if (!hostId || hostId === serverHost?.host_id || hostId === hub?.getServerHostId()) {
    return { kind: 'server', host: serverHost };
  }

  const host = getHost(db, hostId);
  if (!host) throw new LaunchHostError(`Host ${hostId} does not exist.`, 'host_not_found');
  if (host.kind === 'server') return { kind: 'server', host };
  if (host.revoked_at) {
    throw new LaunchHostError(`The token of host ${host.name} was revoked.`, 'host_revoked');
  }
  if (!hub?.isOnline(hostId)) {
    throw new LaunchHostError(`Host ${host.name} is offline.`, 'host_offline');
  }
  return { kind: 'runner', host };
}

/** Why the user cannot use the host of a managed machine, or null for another host. */
export function getManagedHostRefusal(db: Database, hostId: string): string | null {
  if (!getManagedMachineByHostId(db, hostId)) return null;
  const name = getHost(db, hostId)?.name ?? hostId;
  return `Host ${name} is a managed machine. It is reserved for its managed launches.`;
}

/** Throws `LaunchHostError` for the host of a managed machine that is not destroyed. */
export function requireUnmanagedHost(db: Database, hostId: string): void {
  const refusal = getManagedHostRefusal(db, hostId);
  if (refusal) throw new LaunchHostError(refusal, 'host_managed');
}

function projectDisplayName(project: Project): string {
  return project.name || project.repository_id;
}

function notOnServerError(project: Project): LaunchHostError {
  return new LaunchHostError(
    `Project ${projectDisplayName(project)} is not on the server.`,
    'project_not_on_host',
    false
  );
}

function hostDisplayName(host: HostRow | null, hostId: string): string {
  return host?.name ?? hostId;
}

/** The path of the project on a runner host. Throws when the project is not ready there. */
export function requireRunnerLocationPath(db: Database, project: Project, host: HostRow): string {
  const location = getProjectHostLocation(db, project.id, host.host_id);
  if (location?.state !== 'ready') {
    throw new LaunchHostError(
      `Project ${projectDisplayName(project)} is not on host ${host.name}.`,
      'project_not_on_host',
      true
    );
  }
  return location.path;
}

export interface SelectLaunchHostOptions {
  projectId: number;
  requestedHostId?: string | null;
  serverOnly?: boolean;
  /** True when the user can choose a host for this operation. It only changes a message. */
  acceptsHost?: boolean;
}

export interface SelectedLaunchHost {
  host: HostRow | null;
  kind: 'server' | 'runner';
  path: string;
  projectKind: ProjectKind;
}

/** Select the policy or requested host, and return its project path. This function never falls back. */
export function selectLaunchHost(
  db: Database,
  hub: RunnerHub | null,
  options: SelectLaunchHostOptions
): SelectedLaunchHost {
  const project = getProjectById(db, options.projectId);
  if (!project) {
    throw new LaunchHostError(`Project ${options.projectId} does not exist.`, 'host_not_found');
  }

  const policy = getProjectHostPolicy(db, project.id);
  if (policy.mode === 'invalid') {
    throw new LaunchHostError(
      invalidHostPolicyMessage(projectDisplayName(project)),
      'invalid_policy'
    );
  }
  const requestedHostId = options.requestedHostId || undefined;
  let policyHostId: string | undefined;
  if (policy.mode !== 'any' && 'provider' in policy) {
    const label = MANAGED_PROVIDER_LABELS[policy.provider];
    if (policy.mode === 'required' && requestedHostId) {
      throw new LaunchHostError(
        `Project ${projectDisplayName(project)} must run on a managed machine of ${label}.`,
        'required_provider_mismatch'
      );
    }
    // A managed launch does not come here. All other operations need a host.
    if (!requestedHostId) {
      const choose = policy.mode === 'default' && options.acceptsHost ? ' Choose a host.' : '';
      throw new LaunchHostError(
        `Project ${projectDisplayName(project)} runs on managed machines of ${label}. This operation cannot run on a managed machine.${choose}`,
        'provider_unsupported'
      );
    }
  } else if (policy.mode !== 'any') {
    policyHostId = policy.hostId;
  }
  const policyHost = policyHostId ? getHost(db, policyHostId) : null;

  if (policy.mode === 'required' && policyHostId) {
    if (requestedHostId && requestedHostId !== policyHostId) {
      throw new LaunchHostError(
        `Project ${projectDisplayName(project)} must run on host ${hostDisplayName(policyHost, policyHostId)}.`,
        'required_host_mismatch'
      );
    }
    if (!policyHost) {
      throw new LaunchHostError(`Required host ${policyHostId} does not exist.`, 'host_not_found');
    }
  }

  const effectiveHostId = requestedHostId ?? policyHostId;
  const hostBeforeStateCheck = effectiveHostId
    ? getHost(db, effectiveHostId)
    : findServerHost(db, hub);
  if (effectiveHostId && !hostBeforeStateCheck) {
    const prefix = policy.mode === 'required' && !requestedHostId ? 'Required host' : 'Host';
    throw new LaunchHostError(`${prefix} ${effectiveHostId} does not exist.`, 'host_not_found');
  }
  if (options.serverOnly && hostBeforeStateCheck?.kind === 'runner') {
    // A change of the policy does not help when the server does not have the project.
    if (!getPrimaryWorkspacePath(db, project.id)) throw notOnServerError(project);
    throw new LaunchHostError(
      `Project ${projectDisplayName(project)} runs on host ${hostBeforeStateCheck.name}. This action can only run on the server.`,
      'server_only'
    );
  }

  if (effectiveHostId) requireUnmanagedHost(db, effectiveHostId);
  const resolved = resolveLaunchHostRow(db, hub, effectiveHostId);
  const projectKind = project.kind ?? 'repository';
  if (resolved.kind === 'server') {
    const workspacePath = getPrimaryWorkspacePath(db, project.id);
    if (!workspacePath) throw notOnServerError(project);
    return { host: resolved.host, kind: 'server', path: workspacePath, projectKind };
  }

  const locationPath = requireRunnerLocationPath(db, project, resolved.host);
  return { host: resolved.host, kind: 'runner', path: locationPath, projectKind };
}

export type ServerLaunchCwdResult = { ok: true; cwd: string } | { ok: false; reason: string };

/** Return the server workspace path, or a reason why a server-only launch cannot run. */
export function resolveServerLaunchCwd(db: Database, projectId: number): ServerLaunchCwdResult {
  try {
    const selected = selectLaunchHost(db, null, { projectId, serverOnly: true });
    return selected.kind === 'server'
      ? { ok: true, cwd: selected.path }
      : { ok: false, reason: 'The action can only run on the server.' };
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
}

/** Like {@link resolveServerLaunchCwd}, for services that report an `Error` to their caller. */
export function serverLaunchCwdOrThrow(db: Database, projectId: number): string {
  const result = resolveServerLaunchCwd(db, projectId);
  if (!result.ok) throw new Error(result.reason);
  return result.cwd;
}

/** Like {@link resolveServerLaunchCwd}, for remote functions. The UI shows the reason. */
export function requireServerLaunchCwd(db: Database, projectId: number): string {
  const result = resolveServerLaunchCwd(db, projectId);
  if (!result.ok) error(400, result.reason);
  return result.cwd;
}

export interface ServerLaunchSkipLogger {
  /** Return the server workspace path, or null when the project must be skipped. */
  check(projectId: number): string | null;
}

export interface SkipLogger {
  /** Log a skipped project, only once for each reason. */
  skip(projectId: number, reason: string): void;
  /** The project can launch again, so a later skip is logged again. */
  clear(projectId: number): void;
}

/** For background runners, which check the same projects on each tick. */
export function createSkipLogger(prefix: string): SkipLogger {
  const loggedReasons = new Map<number, string>();
  return {
    skip(projectId: number, reason: string): void {
      if (loggedReasons.get(projectId) === reason) return;
      loggedReasons.set(projectId, reason);
      console.info(`${prefix} Skipping project ${projectId}: ${reason}`);
    },
    clear(projectId: number): void {
      loggedReasons.delete(projectId);
    },
  };
}

export interface ServerLaunchSkipLogger {
  /** Return the server workspace path, or null when the project must be skipped. */
  check(projectId: number): string | null;
}

/** {@link createSkipLogger} for the runners that only run on the server. */
export function createServerLaunchSkipLogger(db: Database, prefix: string): ServerLaunchSkipLogger {
  const logger = createSkipLogger(prefix);
  return {
    check(projectId: number): string | null {
      const result = resolveServerLaunchCwd(db, projectId);
      if (result.ok) {
        logger.clear(projectId);
        return result.cwd;
      }
      logger.skip(projectId, result.reason);
      return null;
    },
  };
}
