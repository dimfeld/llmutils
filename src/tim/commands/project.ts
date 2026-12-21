import type { Database } from 'bun:sqlite';
import chalk from 'chalk';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { table, type TableUserConfig } from 'table';
import { promptConfirm, promptSelect } from '../../common/input.js';
import { log } from '../../logging.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { getDatabase } from '../db/database.js';
import { getHost, listHosts } from '../db/host.js';
import {
  listProjectHostLocations,
  type ProjectHostLocationState,
} from '../db/project_host_location.js';
import { getProject, getProjectById, listProjects, type Project } from '../db/project.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { getProjectDisplayName } from '../../common/project_display.js';
import {
  listProjectsWithMissingPrimaryWorkspace,
  relocateProject,
} from '../projects/relocate_project.js';
import {
  createProject,
  detectProjectSource,
  type ProjectDetection,
  type ProjectSourceInput,
  validateProjectName,
} from '../projects/create_project.js';
import {
  formatHostPolicy,
  getProjectHostPolicy,
  resolveHostPolicyInput,
  setProjectHostPolicy,
  type HostPolicy,
} from '../projects/host_policy.js';
import {
  adoptProject,
  deleteProject,
  resolveProjectReference,
  setProjectArchived,
  updateProjectMetadata,
  validateNewProjectName,
} from '../projects/project_management.js';
import { formatProjectDeleteSummary, getProjectDeleteSummary } from '../sync/project_delete.js';
import type { TimConfig } from '../configSchema.js';
import { getPrimaryWorkspacePath } from '../db/workspace.js';

interface ProjectListOptions {
  format?: 'table' | 'tsv' | 'json';
  header?: boolean;
  all?: boolean;
}

interface ProjectDeleteOptions {
  yes?: boolean;
}

function getRootCommand(command: any): any {
  let cursor = command;
  while (cursor?.parent) {
    cursor = cursor.parent;
  }
  return cursor;
}

/** Loads the config only to pass it to the write router. This does not create a project. */
async function loadConfigForCommand(command: any): Promise<TimConfig> {
  const rootCommand = getRootCommand(command);
  const globalOpts = typeof rootCommand?.opts === 'function' ? rootCommand.opts() : {};
  return loadEffectiveConfig(globalOpts.config);
}

function requireProject(projectRef: string): Project {
  const project = resolveProjectReference(getDatabase(), projectRef);
  if (!project) {
    throw new Error(`Project not found: ${projectRef}`);
  }
  return project;
}

export async function handleProjectListCommand(options: ProjectListOptions = {}): Promise<void> {
  const db = getDatabase();
  const projects = listProjects(db)
    .filter(
      (project) => options.all === true || (project.origin !== 'discovered' && !project.archived_at)
    )
    .map((project) => ({ project, displayName: getProjectDisplayName(project) }))
    .sort(
      (a, b) =>
        a.displayName.localeCompare(b.displayName, undefined, { sensitivity: 'base' }) ||
        a.project.id - b.project.id
    );
  const format = options.format ?? 'table';
  if (format === 'json') {
    log(
      JSON.stringify(
        projects.map(({ project, displayName }) => ({
          ...project,
          displayName,
          archivedAt: project.archived_at,
        })),
        null,
        2
      )
    );
    return;
  }

  const rows = projects.map(({ project, displayName }) => [
    String(project.id),
    displayName,
    project.kind ?? '',
    project.origin ?? '',
    project.archived_at ?? '',
    project.repository_id,
    getPrimaryWorkspacePath(db, project.id) ?? project.last_git_root ?? '',
    String(project.highest_plan_id),
  ]);
  const data =
    options.header === false
      ? rows
      : [['ID', 'Name', 'Kind', 'Origin', 'Archived', 'Repository', 'Path', 'Max Plan'], ...rows];

  if (format === 'tsv') {
    log(data.map((row) => row.join('\t')).join('\n'));
    return;
  }

  const config: TableUserConfig = {
    columns: {
      0: { alignment: 'right' },
      7: { alignment: 'right' },
    },
  };
  log(table(data, config).trimEnd());
}

export async function handleProjectDeleteCommand(
  projectRef: string,
  options: ProjectDeleteOptions = {},
  command: any
): Promise<void> {
  const project = requireProject(projectRef);
  const db = getDatabase();
  const [heading, ...lines] = formatProjectDeleteSummary(getProjectDeleteSummary(db, project));
  log(chalk.yellow(heading));
  for (const line of lines) {
    log(line);
  }

  const label = describeProject(project);
  const confirmed =
    options.yes === true
      ? true
      : await promptConfirm({
          message: `Delete project ${label} and all of its database records?`,
          default: false,
        });
  if (!confirmed) {
    log('Cancelled.');
    return;
  }

  const config = await loadConfigForCommand(command);
  await deleteProject(db, config, project);
  log(chalk.green(`Deleted project ${label}. Files on disk were kept.`));
}

interface ProjectShowOptions {
  format?: 'table' | 'json';
}

interface ProjectLocation {
  /** Null only for a server that is not in the host table yet. */
  hostId: string | null;
  hostName: string;
  kind: 'server' | 'runner';
  path: string;
  state: ProjectHostLocationState;
  error: string | null;
}

/** The server location (the primary workspace), then the runner locations. */
function getProjectLocations(db: Database, projectId: number): ProjectLocation[] {
  const locations: ProjectLocation[] = [];
  const primaryWorkspacePath = getPrimaryWorkspacePath(db, projectId);
  if (primaryWorkspacePath) {
    const serverHost = listHosts(db).find((host) => host.kind === 'server');
    locations.push({
      hostId: serverHost?.host_id ?? null,
      hostName: serverHost?.name ?? 'Server',
      kind: 'server',
      path: primaryWorkspacePath,
      state: 'ready',
      error: null,
    });
  }
  for (const row of listProjectHostLocations(db, projectId)) {
    locations.push({
      hostId: row.host_id,
      hostName: getHost(db, row.host_id)?.name ?? row.host_id,
      kind: 'runner',
      path: row.path,
      state: row.state,
      error: row.error,
    });
  }
  return locations;
}

function formatProjectLocation(location: ProjectLocation): string {
  const host =
    location.kind === 'server'
      ? `${location.hostName} (server)`
      : `${location.hostName} (${location.hostId})`;
  const error = location.error ? `: ${location.error}` : '';
  return `${host}: ${location.path} [${location.state}${error}]`;
}

/** Prints the details of one project. */
export async function handleProjectShowCommand(
  projectRef: string,
  options: ProjectShowOptions = {}
): Promise<void> {
  const project = requireProject(projectRef);
  const db = getDatabase();
  const hostPolicy = getProjectHostPolicy(db, project.id);
  const details = {
    id: project.id,
    name: getProjectDisplayName(project),
    description: project.description,
    kind: project.kind,
    origin: project.origin,
    archivedAt: project.archived_at,
    repositoryId: project.repository_id,
    uuid: project.uuid,
    remoteUrl: project.remote_url,
    primaryWorkspacePath: getPrimaryWorkspacePath(db, project.id),
    hostPolicy:
      hostPolicy.mode === 'any'
        ? hostPolicy
        : { ...hostPolicy, hostName: getHost(db, hostPolicy.hostId)?.name ?? null },
    locations: getProjectLocations(db, project.id),
    planCount: (
      db.prepare('SELECT COUNT(*) AS count FROM plan WHERE project_id = ?').get(project.id) as {
        count: number;
      }
    ).count,
  };

  if (options.format === 'json') {
    log(JSON.stringify(details, null, 2));
    return;
  }

  const rows: Array<[string, string]> = [
    ['ID', String(details.id)],
    ['Name', details.name],
    ['Description', details.description ?? '(none)'],
    ['Kind', details.kind ?? '(unknown)'],
    ['Origin', details.origin ?? '(unknown)'],
    ['Archived', details.archivedAt ?? 'no'],
    ['Repository ID', details.repositoryId],
    ['UUID', details.uuid],
    ['Remote URL', details.remoteUrl ?? '(none)'],
    ['Primary workspace', details.primaryWorkspacePath ?? '(none)'],
    ['Host policy', formatHostPolicy(db, hostPolicy)],
    ['Plans', String(details.planCount)],
  ];
  const width = Math.max(...rows.map(([label]) => label.length));
  for (const [label, value] of rows) {
    log(`${chalk.bold(`${label}:`.padEnd(width + 1))} ${value}`);
  }
  log(chalk.bold('Locations:'));
  for (const location of details.locations) {
    log(`  ${formatProjectLocation(location)}`);
  }
  if (details.locations.length === 0) {
    log('  (none)');
  }
}

/** Prints the host policy of a project, or sets it when a mode is given. */
export async function handleProjectHostPolicyCommand(
  projectRef: string,
  mode: string | undefined,
  hostRef: string | undefined,
  command: any
): Promise<void> {
  const project = requireProject(projectRef);
  const db = getDatabase();
  if (mode === undefined) {
    log(formatHostPolicy(db, getProjectHostPolicy(db, project.id)));
    return;
  }
  const policy = resolveHostPolicyInput(db, mode, hostRef);
  const config = await loadConfigForCommand(command);
  await setProjectHostPolicy(db, config, project.id, policy);
  log(
    chalk.green(
      `Set the host policy of project ${describeProject(project)} to ${formatHostPolicy(db, policy)}`
    )
  );
}

export interface ProjectEditOptions {
  name?: string;
  description?: string;
  path?: string;
}

/** Changes the name, description, or location of a project. */
export async function handleProjectEditCommand(
  projectRef: string,
  options: ProjectEditOptions,
  command: any
): Promise<void> {
  if (options.name === undefined && options.description === undefined && !options.path) {
    throw new Error('At least one of --name, --description, or --path is required.');
  }
  const db = getDatabase();
  let project = requireProject(projectRef);
  // Check the name before the relocate, so that a name in use changes nothing.
  if (options.name !== undefined) {
    validateNewProjectName(db, project, options.name);
  }

  const config = await loadConfigForCommand(command);
  if (options.path) {
    const result = await relocateProject(db, config, project, path.resolve(options.path));
    project = result.project;
    log(
      chalk.green(
        `Moved project ${describeProject(project)} from ${result.oldPath ?? '(no location)'} to ${result.newPath}`
      )
    );
  }
  if (options.name !== undefined || options.description !== undefined) {
    project = await updateProjectMetadata(db, config, project, {
      name: options.name,
      description: options.description,
    });
  }
  log(chalk.green(`Updated project ${describeProject(project)}`));
}

/** Archives or unarchives a project. */
export async function handleProjectArchiveCommand(
  projectRef: string,
  archived: boolean,
  command: any
): Promise<void> {
  const project = requireProject(projectRef);
  const config = await loadConfigForCommand(command);
  const updated = await setProjectArchived(getDatabase(), config, project, archived);
  log(chalk.green(`${archived ? 'Archived' : 'Unarchived'} project ${describeProject(updated)}`));
}

export interface ProjectAdoptOptions {
  name?: string;
}

/** Makes a discovered project user-created. */
export async function handleProjectAdoptCommand(
  projectRef: string,
  options: ProjectAdoptOptions,
  command: any
): Promise<void> {
  const project = requireProject(projectRef);
  if (project.origin === 'created') {
    log(`Project ${describeProject(project)} is already a user-created project.`);
    return;
  }
  const config = await loadConfigForCommand(command);
  const adopted = await adoptProject(getDatabase(), config, project, { name: options.name });
  log(chalk.green(`Adopted project ${describeProject(adopted)}`));
}

interface ProjectRelocateOptions {
  path?: string;
}

function describeProject(project: Project): string {
  return `${getProjectDisplayName(project)} (${project.repository_id})`;
}

/**
 * Moves the primary workspace of a project to a new path (default: the current directory). With
 * no project argument, offers the projects whose directory no longer exists. Never creates a
 * project.
 */
export async function handleProjectRelocateCommand(
  projectRef: string | undefined,
  options: ProjectRelocateOptions = {}
): Promise<void> {
  const db = getDatabase();
  const targetPath = path.resolve(options.path ?? process.cwd());

  let project: Project | null;
  if (projectRef) {
    project = requireProject(projectRef);
  } else {
    if (!fs.existsSync(targetPath)) {
      throw new Error(`Directory does not exist: ${targetPath}`);
    }
    const identity = await getRepositoryIdentity({ cwd: targetPath, db });
    const current =
      identity.source === 'unregistered' ? null : getProject(db, identity.repositoryId);
    if (current) {
      log(`${targetPath} already belongs to project ${describeProject(current)}. Nothing to do.`);
      return;
    }

    const candidates = listProjectsWithMissingPrimaryWorkspace(db);
    if (candidates.length === 0) {
      log('No project has a missing directory. Nothing to do.');
      return;
    }

    const projectId = await promptSelect({
      message: `Which project moved to ${targetPath}?`,
      choices: candidates.map((candidate) => ({
        name: describeProject(candidate.project),
        value: candidate.project.id,
        description: `Missing directory: ${candidate.primaryWorkspacePath}`,
      })),
    });
    project = getProjectById(db, projectId);
    if (!project) {
      throw new Error(`Project not found: ${projectId}`);
    }
  }

  const config = await loadEffectiveConfig();
  const result = await relocateProject(db, config, project, targetPath);
  log(
    chalk.green(
      `Moved project ${describeProject(result.project)} from ${result.oldPath ?? '(no location)'} to ${result.newPath}`
    )
  );
  if (result.converted) {
    log(
      chalk.green(
        `The repository has an origin remote, so the project now uses the identity ${result.project.repository_id}.`
      )
    );
  }
}

export interface ProjectCreateOptions {
  url?: string;
  directory?: boolean;
  createDir?: boolean;
  name?: string;
  description?: string;
  hostPolicy?: string;
  host?: string;
  yes?: boolean;
}

/** The policy of `--host-policy` and `--host`, or null when neither is given. */
function hostPolicyFromOptions(db: Database, options: ProjectCreateOptions): HostPolicy | null {
  if (options.hostPolicy === undefined) {
    if (options.host !== undefined) {
      throw new Error('--host needs --host-policy.');
    }
    return null;
  }
  return resolveHostPolicyInput(db, options.hostPolicy, options.host);
}

function projectSourceFromOptions(
  pathArg: string | undefined,
  options: ProjectCreateOptions
): ProjectSourceInput {
  if (options.url && options.directory) {
    throw new Error('Use only one of --url and --directory.');
  }
  if (options.createDir && !options.directory) {
    throw new Error('--create-dir needs --directory.');
  }
  if (options.url) {
    return { source: 'git-url', url: options.url, directory: pathArg };
  }
  const sourcePath = pathArg ?? process.cwd();
  if (options.directory) {
    return { source: 'directory', path: sourcePath, create: options.createDir === true };
  }
  return { source: 'local', path: sourcePath };
}

const ACTION_DESCRIPTIONS: Record<ProjectDetection['action'], string> = {
  create: 'create a new project',
  adopt: 'adopt the discovered project',
  convert: 'convert the project to the remote-based identity',
  refuse: 'refuse',
};

function logDetection(detection: ProjectDetection, hostPolicy: string | null): void {
  const rows: Array<[string, string]> = [
    ['Kind', detection.kind],
    ['Repository ID', detection.repositoryId ?? 'assigned at create'],
    ['Remote URL', detection.remoteUrl ?? '(none)'],
    ['Git root', detection.gitRoot ?? '(none)'],
    [
      'Target directory',
      `${detection.targetDirectory}${detection.pathExists ? '' : ' (does not exist yet)'}`,
    ],
    ['Suggested name', detection.suggestedName],
  ];
  if (detection.insideGitRepository) {
    rows.push(['Note', 'The path is inside a Git repository, so the repository project is used.']);
  }
  if (detection.existingProject) {
    const existing = detection.existingProject;
    rows.push([
      'Existing project',
      `${existing.name ?? existing.repositoryId} (ID ${existing.id}, ${existing.repositoryId}, ${existing.origin ?? 'unknown origin'})`,
    ]);
  }
  if (detection.conflictingProject) {
    const conflict = detection.conflictingProject;
    rows.push([
      'Conflicting project',
      `${conflict.name ?? conflict.repositoryId} (ID ${conflict.id}, ${conflict.repositoryId})`,
    ]);
  }
  if (hostPolicy) {
    rows.push(['Host policy', hostPolicy]);
  }
  rows.push(['Action', ACTION_DESCRIPTIONS[detection.action]]);

  const width = Math.max(...rows.map(([label]) => label.length));
  for (const [label, value] of rows) {
    log(`${chalk.bold(`${label}:`.padEnd(width + 1))} ${value}`);
  }
}

/**
 * Creates a project from a local repository, a Git URL, or a plain directory. Shows the detected
 * values first and asks for confirmation unless `--yes` is given.
 */
export async function handleProjectCreateCommand(
  pathArg: string | undefined,
  options: ProjectCreateOptions,
  command: any
): Promise<void> {
  const source = projectSourceFromOptions(pathArg, options);
  const db = getDatabase();
  // Check the policy before the detection and the clone, so that a bad host creates nothing.
  const hostPolicy = hostPolicyFromOptions(db, options);
  const hostPolicyText = hostPolicy ? formatHostPolicy(db, hostPolicy) : null;

  const detection = await detectProjectSource(db, source);
  logDetection(detection, hostPolicyText);
  if (detection.action === 'refuse') {
    for (const problem of detection.problems) {
      log(chalk.red(`- ${problem}`));
    }
    throw new Error('Cannot create the project.');
  }

  const name = validateProjectName(db, options.name, detection);
  const confirmed =
    options.yes === true
      ? true
      : await promptConfirm({
          message: `Create the project "${name}" (${ACTION_DESCRIPTIONS[detection.action]})?`,
          default: true,
        });
  if (!confirmed) {
    log('Cancelled.');
    return;
  }

  const config = await loadConfigForCommand(command);
  const result = await createProject(db, config, {
    ...source,
    name: options.name,
    description: options.description,
  });
  if (hostPolicy) {
    await setProjectHostPolicy(db, config, result.project.id, hostPolicy);
  }

  const verb = { create: 'Created', adopt: 'Adopted', convert: 'Converted' }[result.action];
  log(
    chalk.green(`${verb} project ${result.project.id}: ${getProjectDisplayName(result.project)}`)
  );
  log(`  Repository ID:     ${result.project.repository_id}`);
  log(`  Kind:              ${result.project.kind}`);
  log(`  Primary workspace: ${result.primaryWorkspacePath}`);
  if (hostPolicyText) {
    log(`  Host policy:       ${hostPolicyText}`);
  }
}
