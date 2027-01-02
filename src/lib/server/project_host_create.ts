import type { Database } from 'bun:sqlite';
import * as path from 'node:path';

import type { TimConfig } from '$tim/configSchema.js';
import { getHost, type HostRow } from '$tim/db/host.js';
import { listLocationsForHost, setProjectHostLocation } from '$tim/db/project_host_location.js';
import { getProject, getProjectById, type Project } from '$tim/db/project.js';
import { getProjectSetting } from '$tim/db/project_settings.js';
import {
  describeProjectForMessage,
  existingProjectProblem,
  ProjectCreateRefusedError,
  suggestProjectName,
  summarizeProject,
  validateProjectName,
  writeCreatedProjectRecord,
  type ProjectDetection,
  type ProjectSourceInput,
} from '$tim/projects/create_project.js';
import {
  HOST_POLICY_SETTING_KEY,
  setProjectHostPolicy,
  type HostPolicy,
} from '$tim/projects/host_policy.js';
import {
  prepareSource,
  readSourceFacts,
  type SourceFacts,
  type SourceHost,
} from '$tim/projects/source_facts.js';

import { LaunchHostError, requireUnmanagedHost, resolveLaunchHostRow } from './launch_host.js';
import type { ProjectHostSetupDeps } from './project_host_setup.js';

export interface DetectProjectOnHostInput {
  hostId: string;
  source: ProjectSourceInput;
}

export interface CreateProjectOnHostInput extends DetectProjectOnHostInput {
  name?: string;
  description?: string;
  /** False disables the agent of a new or adopted project. */
  projectAgent?: boolean;
  /** `default` and `required` must name the host of the project. */
  hostPolicy: HostPolicy;
}

export interface CreatedProjectOnHost {
  project: Project;
  action: 'create' | 'adopt';
  hostId: string;
  /** The location of the project on the host. */
  path: string;
}

function requireRunnerHost(db: Database, deps: ProjectHostSetupDeps, hostId: string): HostRow {
  const resolved = resolveLaunchHostRow(db, deps.hub, hostId);
  if (resolved.kind === 'server') {
    throw new ProjectCreateRefusedError(`Host ${hostId || 'server'} is not a runner host.`);
  }
  requireUnmanagedHost(db, hostId);
  return resolved.host;
}

/** Sends the checks and the work for a source to a connected runner host. */
function remoteSourceHost(deps: ProjectHostSetupDeps, host: HostRow): SourceHost {
  const { client } = deps;
  if (!client) {
    throw new LaunchHostError(`Host ${host.name} is offline.`, 'host_offline');
  }
  return {
    name: host.name,
    inspect: async (request) => {
      const result = await client.requestDirectoryInfo(host.host_id, request);
      if (!result.ok) throw new ProjectCreateRefusedError(`Host ${host.name}: ${result.error}`);
      return result.info;
    },
    clone: async (request) => {
      const result = await client.requestClone(host.host_id, request);
      if (!result.ok) throw new ProjectCreateRefusedError(`Host ${host.name}: ${result.error}`);
      return result.path;
    },
  };
}

/** Applies the rules of the server database to the facts. */
export function evaluateFacts(
  db: Database,
  host: HostRow,
  source: ProjectSourceInput['source'],
  facts: SourceFacts
): ProjectDetection {
  const problems = [...facts.problems];
  const existing = facts.repositoryId ? getProject(db, facts.repositoryId) : null;
  const existingProblem = existing ? existingProjectProblem(existing) : null;
  if (existingProblem) problems.push(existingProblem);

  for (const location of listLocationsForHost(db, host.host_id)) {
    if (location.project_id === existing?.id) {
      problems.push(
        `Project ${describeProjectForMessage(existing)} already has a location on host ${host.name}. To change it, use the setup on this host in the Hosts section of the project settings.`
      );
    } else if (facts.targetDirectory && location.path === facts.targetDirectory) {
      const owner = getProjectById(db, location.project_id)!;
      problems.push(
        `${facts.targetDirectory} is already the location of project ${describeProjectForMessage(owner)} on host ${host.name}.`
      );
    }
  }

  return {
    ...facts,
    source,
    kind: existing?.kind ?? facts.kind,
    suggestedName: suggestProjectName(db, {
      existing,
      repositoryId: facts.repositoryId,
      baseName: path.posix.basename(facts.targetDirectory),
    }),
    existingProject: existing ? summarizeProject(existing) : null,
    action: problems.length > 0 ? 'refuse' : existing ? 'adopt' : 'create',
    conflictingProject: null,
    problems,
  };
}

/**
 * Finds what a create on a runner host would do. This writes nothing on the server and creates
 * nothing on the host. It throws when the host cannot be used or cannot check the source.
 */
export async function detectProjectOnHost(
  db: Database,
  deps: ProjectHostSetupDeps,
  { hostId, source }: DetectProjectOnHostInput
): Promise<ProjectDetection> {
  const host = requireRunnerHost(db, deps, hostId);
  const facts = await readSourceFacts(remoteSourceHost(deps, host), source);
  return evaluateFacts(db, host, source.source, facts);
}

function refuseProblems(facts: SourceFacts, detection: ProjectDetection): void {
  if (detection.action === 'refuse') {
    throw new ProjectCreateRefusedError(
      `Cannot create the project:\n- ${detection.problems.join('\n- ')}`,
      // `evaluateFacts()` adds only problems about other projects and locations.
      { conflict: facts.problems.length === 0 }
    );
  }
}

export interface WriteProjectOnHostInput extends Omit<
  CreateProjectOnHostInput,
  'hostId' | 'source'
> {
  host: HostRow;
  source: ProjectSourceInput['source'];
  /** The facts after the clone or the create of the directory. */
  facts: SourceFacts;
}

/**
 * The last part of a create: applies the server rules to the final facts, and writes the project,
 * its location, and its policy. This does not contact the host. A refusal writes nothing.
 */
export async function writeProjectOnHost(
  db: Database,
  config: TimConfig,
  deps: Pick<ProjectHostSetupDeps, 'onLocationsChanged'>,
  input: WriteProjectOnHostInput
): Promise<CreatedProjectOnHost> {
  const { facts, hostPolicy } = input;
  const hostId = input.host.host_id;
  const host = getHost(db, hostId);
  if (!host || host.revoked_at) {
    throw new ProjectCreateRefusedError(
      `Host ${input.host.name} was removed or its token was revoked during the create.`
    );
  }
  const detection = evaluateFacts(db, host, input.source, facts);
  refuseProblems(facts, detection);
  const name = validateProjectName(db, input.name, detection);

  const project = await writeCreatedProjectRecord(db, config, {
    existingProjectId: detection.existingProject?.id,
    repositoryId: detection.repositoryId,
    remoteUrl: detection.remoteUrl,
    kind: detection.kind,
    name,
    description: input.description,
    projectAgent: input.projectAgent,
  });
  setProjectHostLocation(db, {
    projectId: project.id,
    hostId,
    path: detection.targetDirectory,
    state: 'ready',
  });
  // An adopted project can have a policy from before. `any` must remove it.
  if (
    hostPolicy.mode !== 'any' ||
    getProjectSetting(db, project.id, HOST_POLICY_SETTING_KEY) !== null
  ) {
    await setProjectHostPolicy(db, config, project.id, hostPolicy);
  }
  deps.onLocationsChanged?.(hostId);

  return {
    project,
    action: detection.existingProject ? 'adopt' : 'create',
    hostId,
    path: detection.targetDirectory,
  };
}

/**
 * Creates or adopts a project whose location is on a runner host. The server gets no workspace and
 * no `last_git_root`. All checks run before the work on the host, and again before the writes,
 * because a clone can take minutes.
 */
export async function createProjectOnHost(
  db: Database,
  config: TimConfig,
  deps: ProjectHostSetupDeps,
  input: CreateProjectOnHostInput
): Promise<CreatedProjectOnHost> {
  const { hostId, source, name, description, projectAgent, hostPolicy } = input;
  const host = requireRunnerHost(db, deps, hostId);
  const sourceHost = remoteSourceHost(deps, host);
  if (hostPolicy.mode !== 'any' && (!('hostId' in hostPolicy) || hostPolicy.hostId !== hostId)) {
    throw new ProjectCreateRefusedError(`The host policy must name host ${host.name}.`);
  }

  const facts = await readSourceFacts(sourceHost, source);
  const detection = evaluateFacts(db, host, source.source, facts);
  refuseProblems(facts, detection);
  validateProjectName(db, name, detection);

  const finalFacts = await prepareSource(sourceHost, source, facts);
  return writeProjectOnHost(db, config, deps, {
    host,
    source: source.source,
    facts: finalFacts,
    name,
    description,
    projectAgent,
    hostPolicy,
  });
}
