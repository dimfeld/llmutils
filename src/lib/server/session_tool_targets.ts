import type { Database } from 'bun:sqlite';

import type { AgentScope } from '$tim/db/agent_scope.js';

import {
  getProject,
  getProjectById,
  getProjectByName,
  getProjectByUuid,
  listProjects,
  type Project,
} from '$tim/db/project.js';
import { getProjectAgentSettings } from '$tim/project_agent/load.js';
import type { HostPolicyState } from '$tim/projects/host_policy.js';
import { MANAGED_PROVIDER_LABELS } from '$tim/projects/provider_labels.js';

import { listLaunchHosts, type ManagedLaunchAvailability } from './chat_launch_hosts.js';

/** The hosts and projects on which `StartTimSession` can start a session. */

const MAX_LISTED_NAMES = 50;

/** The projects that the user added. The database also has projects that a command only found. */
export function listAvailableProjects(db: Database): Project[] {
  return listProjects(db).filter(
    (project) => project.origin !== 'discovered' && !project.archived_at
  );
}

export function projectLabel(project: Project): string {
  return project.name ?? project.repository_id;
}

/** Finds a project by its UUID, then its ID, then its name, then its repository ID. */
export function findProjectReference(db: Database, reference: string): Project | null {
  return (
    getProjectByUuid(db, reference) ??
    (/^\d+$/.test(reference) ? getProjectById(db, Number(reference)) : null) ??
    getProjectByName(db, reference) ??
    getProject(db, reference)
  );
}

/** As `findProjectReference()`. The error for an unknown project lists the possible projects. */
export function resolveProjectReference(db: Database, reference: string): Project {
  const project = findProjectReference(db, reference);
  if (project) return project;

  const names = listAvailableProjects(db).map(projectLabel);
  const shown = names.slice(0, MAX_LISTED_NAMES);
  const cut =
    shown.length < names.length ? ` (${shown.length} of ${names.length} projects shown)` : '';
  throw new Error(
    `Project "${reference}" not found. Possible projects${cut}: ${shown.join(', ') || 'none'}.`
  );
}

/**
 * The project that an agent named, within its scope. A project agent has only its own project,
 * also without a name. The overseer must name one.
 */
export function resolveScopedProject(
  db: Database,
  scope: AgentScope,
  reference: string | undefined
): Project {
  if (scope.kind === 'all') {
    if (!reference) throw new Error('Give `project`.');
    return resolveProjectReference(db, reference);
  }
  const own = getProjectById(db, scope.projectId)!;
  // The error does not name other projects.
  if (reference && findProjectReference(db, reference)?.id !== own.id) {
    throw new Error(`This session can only use its own project: ${projectLabel(own)}.`);
  }
  return own;
}

export function formatSessionTargets(
  db: Database,
  isOnline: (hostId: string) => boolean,
  managed: ManagedLaunchAvailability | null = null,
  /** Show only this project, for a caller that cannot use other projects or directories. */
  onlyProjectId?: number,
  /** Show the UUID of each project and whether its agent is enabled, for the overseer. */
  showProjectAgents = false
): string {
  const hosts = listLaunchHosts(db, isOnline).hosts;
  const hostNames = new Map(hosts.map((host) => [host.hostId, host.name]));
  const describePolicy = (policy: HostPolicyState | null): string => {
    if (!policy || policy.mode === 'any') return 'any host';
    if (policy.mode === 'invalid') return 'not valid; the user must set it again';
    if ('provider' in policy) {
      return `${policy.mode} ${MANAGED_PROVIDER_LABELS[policy.provider]} (a session without a host is queued for a managed machine)`;
    }
    return `${policy.mode} ${hostNames.get(policy.hostId) ?? policy.hostId}`;
  };

  const hostLines = hosts.map((host) => {
    const id = host.hostId ? `ID: ${host.hostId}, ` : '';
    const state = host.available ? 'online' : (host.unavailableReason ?? 'not available');
    return `- ${host.name} (${id}${host.kind}): ${state}`;
  });

  const projects =
    onlyProjectId === undefined
      ? listAvailableProjects(db)
      : [getProjectById(db, onlyProjectId)].filter((project) => project !== null);
  const projectLines = projects.map((project) => {
    const options = listLaunchHosts(db, isOnline, project.id, managed);
    // Without a host, a session goes to the provider of the policy.
    const policyProviders = options.providers
      .filter(
        (choice) =>
          options.preselected?.kind === 'provider' &&
          choice.provider === options.preselected.provider
      )
      .map((choice) => ({
        name: choice.label,
        projectAvailable: choice.projectAvailable,
        projectUnavailableReason: choice.unavailableReason,
      }));
    const targets = [...options.hosts, ...policyProviders];
    const available = targets.filter((target) => target.projectAvailable);
    const unavailable = targets.filter((target) => !target.projectAvailable);
    return [
      `- ${projectLabel(project)} (ID: ${project.id}, repository ID: ${project.repository_id})`,
      ...(showProjectAgents
        ? [
            `  UUID: ${project.uuid}`,
            `  Project agent: ${getProjectAgentSettings(db, project.id).enabled ? 'enabled' : 'disabled'}`,
          ]
        : []),
      `  Host policy: ${describePolicy(options.policy)}`,
      `  Can run on: ${available.map((host) => host.name).join(', ') || 'no host'}`,
      ...(unavailable.length > 0
        ? [
            `  Cannot run on: ${unavailable
              .map((host) => `${host.name} (${host.projectUnavailableReason ?? 'not available'})`)
              .join(', ')}`,
          ]
        : []),
    ].join('\n');
  });

  return [
    'Hosts:',
    ...hostLines,
    '',
    'Projects:',
    ...(projectLines.length > 0 ? projectLines : ['none']),
    ...(onlyProjectId === undefined
      ? ['', 'A session without a project can start in each directory on an online host.']
      : []),
  ].join('\n');
}
