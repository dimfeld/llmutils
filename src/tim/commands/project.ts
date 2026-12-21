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

  const result = await relocateProject(db, project, targetPath);
  log(
    chalk.green(
      `Moved project ${describeProject(result.project)} from ${result.oldPath ?? '(no location)'} to ${result.newPath}`
    )
  );
}
