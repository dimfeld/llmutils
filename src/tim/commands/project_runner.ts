// `tim project` commands for a runner machine. They change projects on the tim server of the runner
// config, through its HTTP API. They read the local database to find a repository identity. If it is
// a copy of the server data, they also refresh the copy after the change.

import chalk from 'chalk';
import * as path from 'node:path';

import { parseGitRemoteUrl } from '../../common/git_url_parser.js';
import { promptConfirm, promptSelect } from '../../common/input.js';
import { getProjectDisplayName } from '../../common/project_display.js';
import { log, warn } from '../../logging.js';
import { getDatabase } from '../db/database.js';
import { expandLeadingTilde } from '../launch/paths.js';
import { getPlanServer } from '../plan_server/mode.js';
import { refreshPlanData } from '../plan_server/refresh.js';
import { defaultCloneTarget, isNonEmptyDirectoryOrFile } from '../projects/clone_repository.js';
import type { ProjectSourceInput } from '../projects/create_project.js';
import {
  cloneOnThisMachine,
  inspectHostDirectory,
  type HostDirectoryInfo,
} from '../projects/host_directory.js';
import {
  prepareSource,
  readSourceFacts,
  type SourceFacts,
  type SourceHost,
} from '../projects/source_facts.js';
import { createRunnerServerApi } from '../runner/server_api.js';
import {
  runnerHostPolicyModeSchema,
  type ListedServerProject,
  type ProjectCreateRequest,
  type RunnerHostPolicyMode,
  type ServerProject,
} from '../runner/server_api_schema.js';
import {
  ACTION_DESCRIPTIONS,
  logDetection,
  logRows,
  type ProjectCreateOptions,
} from './project_create_shared.js';
import { loadRunnerConfig } from './runner.js';

function resolveLocalPath(input: string): string {
  return path.resolve(expandLeadingTilde(input));
}

function projectLabel(project: ServerProject): string {
  const name = getProjectDisplayName({ name: project.name, repository_id: project.repositoryId });
  return `${name} (${project.repositoryId})`;
}

/**
 * Gets a changed project from the server, so that the next command finds it. This never attaches a
 * plan server: without one, plan writes go to the local database, and a refresh would replace them.
 */
async function refreshCopyOfProject(projectUuid: string): Promise<void> {
  const db = getDatabase();
  if (!getPlanServer(db)) return;
  try {
    await refreshPlanData(db, { projects: [{ projectUuid }] });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    warn(
      `The server saved the change, but the refresh of the local copy failed: ${reason.replace(/\.$/, '')}. The next command tries again.`
    );
  }
}

/** The same order as `resolveProjectReference()` on the server. */
function findListedProject(
  projects: ListedServerProject[],
  ref: string
): ListedServerProject | undefined {
  const trimmed = ref.trim();
  return (
    projects.find((project) => String(project.id) === trimmed) ??
    projects.find((project) => project.uuid === trimmed) ??
    projects.find((project) => project.repositoryId === trimmed) ??
    projects.find((project) => project.name?.toLowerCase() === trimmed.toLowerCase())
  );
}

async function chooseProject(
  projects: ListedServerProject[],
  directory: HostDirectoryInfo,
  yes: boolean
): Promise<ListedServerProject> {
  const match = directory.repositoryId
    ? projects.find((project) => project.repositoryId === directory.repositoryId)
    : undefined;
  if (yes) {
    if (!match) {
      throw new Error(
        `Name the project. No server project has the repository of ${directory.path}.`
      );
    }
    return match;
  }
  if (projects.length === 0) {
    throw new Error('The server has no projects. Use `tim project create --server` to create one.');
  }
  const uuid = await promptSelect({
    message: `Which project is at ${directory.path}?`,
    choices: projects.map((project) => ({
      name: projectLabel(project),
      value: project.uuid,
      ...(project.location?.path
        ? { description: `Location on this host: ${project.location.path}` }
        : {}),
    })),
    ...(match ? { default: match.uuid } : {}),
  });
  return projects.find((project) => project.uuid === uuid)!;
}

/** Records a directory of this machine as the location of a server project. */
export async function handleProjectLocationAddCommand(
  projectRef: string | undefined,
  pathArg: string | undefined,
  options: { yes?: boolean },
  command: any
): Promise<void> {
  const runner = await loadRunnerConfig(command);
  const api = createRunnerServerApi(runner);
  const directory = await inspectHostDirectory(getDatabase(), {
    path: resolveLocalPath(pathArg ?? process.cwd()),
  });
  if (!directory.exists) {
    throw new Error(`Directory does not exist: ${directory.path}`);
  }

  const projects = await api.listProjects();
  // A project that is not in the list can still exist, for example an archived project. Then the
  // server finds it, or refuses the request.
  const project = projectRef
    ? findListedProject(projects, projectRef)
    : await chooseProject(projects, directory, options.yes === true);
  const usesGitRoot = project?.kind !== 'directory';

  logRows([
    ['Server', runner.serverUrl],
    ['Project', project ? projectLabel(project) : projectRef!],
    ['Host', runner.hostId],
    ['Path', (usesGitRoot && directory.gitRoot) || directory.path],
    ['Repository ID', directory.repositoryId ?? '(none)'],
  ]);
  const confirmed =
    options.yes === true ||
    (await promptConfirm({ message: 'Record this location on the server?', default: true }));
  if (!confirmed) {
    log('Cancelled.');
    return;
  }

  const result = await api.addProjectLocation({
    project: project?.uuid ?? projectRef!,
    path: directory.path,
    gitRoot: directory.gitRoot,
    repositoryId: directory.repositoryId,
    remoteUrl: directory.remoteUrl,
  });
  log(
    chalk.green(
      `Project ${projectLabel(result.project)} is at ${result.path} on host ${runner.hostId}.`
    )
  );
  if (result.previousPath && result.previousPath !== result.path) {
    log(`This replaced the location ${result.previousPath}.`);
  }
  if (result.note) log(result.note);
  await refreshCopyOfProject(result.project.uuid);
}

function hostPolicyModeFromOptions(options: ProjectCreateOptions): RunnerHostPolicyMode {
  if (options.host !== undefined) {
    throw new Error('Do not use --host with --server. The host is always this runner host.');
  }
  if (options.provider !== undefined) {
    throw new Error(
      'Do not use --provider with --server. Set the provider on the tim server with `tim project host-policy`.'
    );
  }
  const mode = runnerHostPolicyModeSchema.safeParse(options.hostPolicy ?? 'required');
  if (!mode.success) {
    throw new Error(`Unknown host policy "${options.hostPolicy}". Use any, default, or required.`);
  }
  return mode.data;
}

/** Makes the paths of a source absolute, and selects the clone target of a Git URL. */
function resolveSourcePaths(source: ProjectSourceInput): ProjectSourceInput {
  if (source.source !== 'git-url') return { ...source, path: resolveLocalPath(source.path) };

  const repository = parseGitRemoteUrl(source.url.trim())?.repository;
  if (!repository) throw new Error(`Cannot parse the Git URL: ${source.url}`);
  const directory = source.directory
    ? resolveLocalPath(source.directory)
    : defaultCloneTarget(repository);
  if (isNonEmptyDirectoryOrFile(directory)) {
    throw new Error(`The clone target exists and is not an empty directory: ${directory}`);
  }
  return { ...source, directory };
}

function createRequest(
  source: ProjectSourceInput['source'],
  facts: SourceFacts,
  mode: RunnerHostPolicyMode,
  options: Pick<ProjectCreateOptions, 'name' | 'description' | 'projectAgent'>
): Omit<ProjectCreateRequest, 'check'> {
  return {
    source,
    kind: facts.kind,
    repositoryId: facts.repositoryId ?? undefined,
    remoteUrl: facts.remoteUrl ?? undefined,
    gitRoot: facts.gitRoot ?? undefined,
    path: facts.targetDirectory,
    name: options.name,
    description: options.description,
    projectAgent: options.projectAgent,
    hostPolicy: { mode },
  };
}

/**
 * Creates a project on the tim server, with its location on this machine. The server checks the
 * create before this machine clones a repository or makes a directory.
 */
export async function handleRunnerProjectCreate(
  sourceInput: ProjectSourceInput,
  options: ProjectCreateOptions,
  command: any
): Promise<void> {
  const mode = hostPolicyModeFromOptions(options);
  const runner = await loadRunnerConfig(command);
  const api = createRunnerServerApi(runner);
  const db = getDatabase();
  const source = resolveSourcePaths(sourceInput);

  // Tells what stays on disk when a later step fails.
  let leftover: string | null = null;
  const thisHost: SourceHost = {
    name: runner.name ?? runner.hostId,
    inspect: async (request) => {
      const info = await inspectHostDirectory(db, request);
      if (info.created) leftover = `The new directory stays at ${info.path}.`;
      return info;
    },
    clone: async (request) => {
      const clonePath = await cloneOnThisMachine(request);
      leftover = `The clone stays at ${clonePath}.`;
      return clonePath;
    },
  };

  const facts = await readSourceFacts(thisHost, source);
  if (facts.problems.length > 0) {
    throw new Error(`Cannot create the project:\n- ${facts.problems.join('\n- ')}`);
  }
  const hostPolicyText = mode === 'any' ? mode : `${mode}: ${runner.hostId}`;
  const check = await api.checkProjectCreate(createRequest(source.source, facts, mode, options));
  logDetection(
    {
      ...facts,
      source: source.source,
      suggestedName: check.name,
      existingProject: check.existingProject,
      action: check.action,
      conflictingProject: null,
      problems: check.problems,
    },
    hostPolicyText,
    { url: runner.serverUrl, hostId: runner.hostId }
  );
  if (check.action === 'refuse') {
    throw new Error(`Cannot create the project:\n- ${check.problems.join('\n- ')}`);
  }

  const confirmed =
    options.yes === true ||
    (await promptConfirm({
      message: `Create the project "${check.name}" on the server (${ACTION_DESCRIPTIONS[check.action]})?`,
      default: true,
    }));
  if (!confirmed) {
    log('Cancelled.');
    return;
  }

  let createdProject: ServerProject;
  try {
    const finalFacts = await prepareSource(thisHost, source, facts);
    // Send the name that the user confirmed, so that the server does not select a different one.
    const {
      project,
      action,
      path: location,
    } = await api.createProject(
      createRequest(source.source, finalFacts, mode, { ...options, name: check.name })
    );
    createdProject = project;
    const verb = action === 'adopt' ? 'Adopted' : 'Created';
    log(chalk.green(`${verb} project ${project.id} on the server: ${project.name}`));
    log(`  Repository ID: ${project.repositoryId}`);
    log(`  Kind:          ${project.kind}`);
    log(`  Host policy:   ${hostPolicyText}`);
    log(`  Location:      ${location} (host ${runner.hostId})`);
  } catch (err) {
    if (leftover) log(chalk.yellow(leftover));
    throw err;
  }
  await refreshCopyOfProject(createdProject.uuid);
}
