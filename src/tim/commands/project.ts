import chalk from 'chalk';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { table, type TableUserConfig } from 'table';
import { promptConfirm, promptSelect } from '../../common/input.js';
import { log } from '../../logging.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { getDatabase } from '../db/database.js';
import {
  getProject,
  getProjectById,
  getProjectByName,
  getProjectByUuid,
  listProjects,
  type Project,
} from '../db/project.js';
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
import { getProjectDeleteSummary } from '../sync/project_delete.js';
import { writeProjectDelete } from '../sync/write_router.js';

interface ProjectListOptions {
  format?: 'table' | 'tsv' | 'json';
  header?: boolean;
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

function resolveProject(projectRef: string): Project | null {
  const db = getDatabase();
  const numericId = Number(projectRef);
  if (Number.isInteger(numericId) && String(numericId) === projectRef) {
    return getProjectById(db, numericId);
  }

  return (
    getProjectByUuid(db, projectRef) ??
    getProject(db, projectRef) ??
    getProjectByName(db, projectRef)
  );
}

export async function handleProjectListCommand(options: ProjectListOptions = {}): Promise<void> {
  const projects = listProjects(getDatabase());
  const format = options.format ?? 'table';
  if (format === 'json') {
    log(JSON.stringify(projects, null, 2));
    return;
  }

  const rows = projects.map((project) => [
    String(project.id),
    project.repository_id,
    project.remote_label ?? '',
    project.last_git_root ?? '',
    String(project.highest_plan_id),
    project.updated_at,
  ]);
  const data =
    options.header === false
      ? rows
      : [['ID', 'Repository', 'Remote', 'Path', 'Max Plan', 'Updated'], ...rows];

  if (format === 'tsv') {
    log(data.map((row) => row.join('\t')).join('\n'));
    return;
  }

  const config: TableUserConfig = {
    columns: {
      0: { alignment: 'right' },
      4: { alignment: 'right' },
    },
  };
  log(table(data, config).trimEnd());
}

export async function handleProjectDeleteCommand(
  projectRef: string,
  options: ProjectDeleteOptions = {},
  command: any
): Promise<void> {
  const project = resolveProject(projectRef);
  if (!project) {
    throw new Error(`Project not found: ${projectRef}`);
  }

  const db = getDatabase();
  const summary = getProjectDeleteSummary(db, project);
  log(chalk.yellow(`Project ${project.id}: ${project.repository_id}`));
  log(
    `This will delete ${summary.plans} plans, ${summary.tasks} tasks, ${summary.workspaces} workspaces, ${summary.permissions} permissions, and ${summary.reviews} reviews.`
  );

  const confirmed =
    options.yes === true
      ? true
      : await promptConfirm({
          message: `Delete project ${project.id} (${project.repository_id}) and all related data?`,
          default: false,
        });
  if (!confirmed) {
    log('Cancelled.');
    return;
  }

  const rootCommand = getRootCommand(command);
  const globalOpts = typeof rootCommand?.opts === 'function' ? rootCommand.opts() : {};
  const config = await loadEffectiveConfig(globalOpts.config);
  await writeProjectDelete(db, config, { projectUuid: project.uuid });
  log(chalk.green(`Deleted project ${project.id} (${project.repository_id})`));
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
    project = resolveProject(projectRef);
    if (!project) {
      throw new Error(`Project not found: ${projectRef}`);
    }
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
  yes?: boolean;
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

function logDetection(detection: ProjectDetection): void {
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

  const detection = await detectProjectSource(db, source);
  logDetection(detection);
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

  const rootCommand = getRootCommand(command);
  const globalOpts = typeof rootCommand?.opts === 'function' ? rootCommand.opts() : {};
  const config = await loadEffectiveConfig(globalOpts.config);
  const result = await createProject(db, config, {
    ...source,
    name: options.name,
    description: options.description,
  });

  const verb = { create: 'Created', adopt: 'Adopted', convert: 'Converted' }[result.action];
  log(
    chalk.green(`${verb} project ${result.project.id}: ${getProjectDisplayName(result.project)}`)
  );
  log(`  Repository ID:     ${result.project.repository_id}`);
  log(`  Kind:              ${result.project.kind}`);
  log(`  Primary workspace: ${result.primaryWorkspacePath}`);
}
