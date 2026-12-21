import type { Database } from 'bun:sqlite';
import * as path from 'node:path';

import { deriveRepositoryName, parseGitRemoteUrl } from '$common/git_url_parser.js';
import type { TimConfig } from '$tim/configSchema.js';
import { getHost, type HostRow } from '$tim/db/host.js';
import { listLocationsForHost, setProjectHostLocation } from '$tim/db/project_host_location.js';
import { getProject, getProjectById, type Project, type ProjectKind } from '$tim/db/project.js';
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

import { LaunchHostError, resolveLaunchHostRow } from './launch_host.js';
import type { ProjectHostSetupDeps } from './project_host_setup.js';
import type { RemoteDirectoryInfo, RemoteLaunchClient } from './remote_launch.js';

export interface DetectProjectOnHostInput {
  hostId: string;
  source: ProjectSourceInput;
}

export interface CreateProjectOnHostInput extends DetectProjectOnHostInput {
  name?: string;
  description?: string;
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

interface HostContext {
  host: HostRow;
  client: RemoteLaunchClient;
}

/** What the host and the request say about a source. The server database is not used for this. */
interface SourceFacts extends Pick<
  ProjectDetection,
  | 'kind'
  | 'repositoryId'
  | 'remoteUrl'
  | 'gitRoot'
  | 'targetDirectory'
  | 'pathExists'
  | 'insideGitRepository'
> {
  problems: string[];
}

function requireRunnerHost(db: Database, deps: ProjectHostSetupDeps, hostId: string): HostContext {
  const resolved = resolveLaunchHostRow(db, deps.hub, hostId);
  if (resolved.kind === 'server') {
    throw new ProjectCreateRefusedError(`Host ${hostId || 'server'} is not a runner host.`);
  }
  if (!deps.client) {
    throw new LaunchHostError(`Host ${resolved.host.name} is offline.`, 'host_offline');
  }
  return { host: resolved.host, client: deps.client };
}

async function inspectDirectory(
  { host, client }: HostContext,
  request: { path: string; create?: boolean }
): Promise<RemoteDirectoryInfo> {
  const result = await client.requestDirectoryInfo(host.host_id, request);
  if (!result.ok) throw new ProjectCreateRefusedError(`Host ${host.name}: ${result.error}`);
  return result.info;
}

function directoryFacts(info: RemoteDirectoryInfo, kind: ProjectKind): SourceFacts {
  return {
    kind,
    repositoryId: null,
    remoteUrl: null,
    gitRoot: null,
    targetDirectory: info.path,
    pathExists: info.exists,
    insideGitRepository: false,
    problems: [],
  };
}

/** The facts for the repository that contains an inspected path, or null when there is none. */
function repositoryFacts(info: RemoteDirectoryInfo): SourceFacts | null {
  if (!info.isGitRepository || !info.gitRoot) return null;
  return {
    kind: 'repository',
    // Without an origin remote there is no ID here. The server assigns a `local__` ID.
    repositoryId: info.repositoryId ?? null,
    remoteUrl: info.repositoryId ? (info.remoteUrl ?? null) : null,
    gitRoot: info.gitRoot,
    targetDirectory: info.gitRoot,
    pathExists: true,
    insideGitRepository: false,
    problems: [],
  };
}

async function readGitUrlFacts(
  context: HostContext,
  source: Extract<ProjectSourceInput, { source: 'git-url' }>
): Promise<SourceFacts> {
  const url = source.url.trim();
  const directory = source.directory?.trim();
  const parsed = parseGitRemoteUrl(url);
  const facts: SourceFacts = {
    kind: 'repository',
    repositoryId: null,
    remoteUrl: url,
    gitRoot: directory || null,
    // Empty: the host chooses the directory when it clones.
    targetDirectory: directory ?? '',
    pathExists: false,
    insideGitRepository: false,
    problems: [],
  };
  if (!parsed?.repository) {
    facts.problems.push(`Cannot parse the Git URL: ${source.url}`);
    return facts;
  }
  facts.repositoryId = deriveRepositoryName(parsed);
  if (directory) {
    const info = await inspectDirectory(context, { path: directory });
    facts.gitRoot = info.path;
    facts.targetDirectory = info.path;
    facts.pathExists = info.exists;
    // The host refuses other directories that are not empty when it clones.
    if (info.exists && info.gitRoot === info.path) {
      facts.problems.push(`The clone target exists and is not an empty directory: ${info.path}`);
    }
  }
  return facts;
}

/** Asks the host about a source. This changes nothing on the host. */
async function readSourceFacts(
  context: HostContext,
  source: ProjectSourceInput
): Promise<SourceFacts> {
  if (source.source === 'git-url') return readGitUrlFacts(context, source);

  const info = await inspectDirectory(context, { path: source.path });
  const missing = `Path does not exist: ${info.path}`;
  if (source.source === 'local') {
    const facts = (info.exists && repositoryFacts(info)) || directoryFacts(info, 'repository');
    if (!info.exists) {
      facts.problems.push(missing);
    } else if (!facts.gitRoot) {
      facts.problems.push(`${info.path} is not inside a Git or jj repository.`);
    }
    return facts;
  }

  // A path inside a repository uses the repository project, also when the path does not exist.
  const repository = repositoryFacts(info);
  const facts = repository
    ? { ...repository, insideGitRepository: true }
    : directoryFacts(info, 'directory');
  if (!info.exists && !source.create) facts.problems.push(missing);
  return facts;
}

/** Applies the rules of the server database to the facts. */
function evaluateFacts(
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
  const context = requireRunnerHost(db, deps, hostId);
  const facts = await readSourceFacts(context, source);
  return evaluateFacts(db, context.host, source.source, facts);
}

/** Clones the repository or creates the directory, if necessary. Returns the final facts. */
async function prepareOnHost(
  context: HostContext,
  source: ProjectSourceInput,
  facts: SourceFacts
): Promise<SourceFacts> {
  const { host, client } = context;
  if (source.source === 'git-url') {
    const result = await client.requestClone(host.host_id, {
      url: source.url.trim(),
      targetPath: facts.targetDirectory || undefined,
    });
    if (!result.ok) throw new ProjectCreateRefusedError(`Host ${host.name}: ${result.error}`);
    const cloned = repositoryFacts(await inspectDirectory(context, { path: result.path }));
    if (cloned?.repositoryId !== facts.repositoryId) {
      throw new ProjectCreateRefusedError(
        `The clone at ${result.path} has the identity ${cloned?.repositoryId ?? 'unknown'}, not ${facts.repositoryId}.`
      );
    }
    return { ...cloned!, remoteUrl: facts.remoteUrl };
  }

  // Only a `directory` source with `create` gets here with a missing path.
  if (!facts.pathExists) {
    const info = await inspectDirectory(context, { path: facts.targetDirectory, create: true });
    if (info.isGitRepository) {
      throw new ProjectCreateRefusedError(
        `The directory ${info.path} on host ${host.name} is now in the repository ${info.gitRoot}. Check the source again.`
      );
    }
    return directoryFacts(info, 'directory');
  }
  return facts;
}

function refuseProblems(detection: ProjectDetection): void {
  if (detection.action === 'refuse') {
    throw new ProjectCreateRefusedError(
      `Cannot create the project:\n- ${detection.problems.join('\n- ')}`
    );
  }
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
  const { hostId, source, hostPolicy } = input;
  const context = requireRunnerHost(db, deps, hostId);
  const { host } = context;
  if (hostPolicy.mode !== 'any' && hostPolicy.hostId !== hostId) {
    throw new ProjectCreateRefusedError(`The host policy must name host ${host.name}.`);
  }

  const facts = await readSourceFacts(context, source);
  const detection = evaluateFacts(db, host, source.source, facts);
  refuseProblems(detection);
  validateProjectName(db, input.name, detection);

  const finalFacts = await prepareOnHost(context, source, facts);

  const currentHost = getHost(db, hostId);
  if (!currentHost || currentHost.revoked_at) {
    throw new ProjectCreateRefusedError(
      `Host ${host.name} was removed or its token was revoked during the create.`
    );
  }
  const final = evaluateFacts(db, currentHost, source.source, finalFacts);
  refuseProblems(final);
  const name = validateProjectName(db, input.name, final);

  const project = await writeCreatedProjectRecord(db, config, {
    existingProjectId: final.existingProject?.id,
    repositoryId: final.repositoryId,
    remoteUrl: final.remoteUrl,
    kind: final.kind,
    name,
    description: input.description,
  });
  setProjectHostLocation(db, {
    projectId: project.id,
    hostId,
    path: final.targetDirectory,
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
    action: final.existingProject ? 'adopt' : 'create',
    hostId,
    path: final.targetDirectory,
  };
}
