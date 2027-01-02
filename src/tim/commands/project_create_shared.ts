// Options and output that `tim project create` uses for a local create and for a create on the server.

import chalk from 'chalk';

import { log } from '../../logging.js';
import type { ProjectDetection, ProjectSourceInput } from '../projects/create_project.js';

export interface ProjectCreateOptions {
  url?: string;
  directory?: boolean;
  createDir?: boolean;
  name?: string;
  description?: string;
  hostPolicy?: string;
  provider?: string;
  host?: string;
  /** Create the project on the tim server of the runner config. */
  server?: boolean;
  /** False with `--no-project-agent`. */
  projectAgent?: boolean;
  yes?: boolean;
}

export function projectSourceFromOptions(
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

export const ACTION_DESCRIPTIONS: Record<ProjectDetection['action'], string> = {
  create: 'create a new project',
  adopt: 'adopt the discovered project',
  convert: 'convert the project to the remote-based identity',
  refuse: 'refuse',
};

/** Prints aligned `label: value` lines. */
export function logRows(rows: Array<[string, string]>): void {
  const width = Math.max(...rows.map(([label]) => label.length));
  for (const [label, value] of rows) {
    log(`${chalk.bold(`${label}:`.padEnd(width + 1))} ${value}`);
  }
}

/** Prints what a create found. `server` is set for a create on the tim server. */
export function logDetection(
  detection: ProjectDetection,
  hostPolicy: string | null,
  server?: { url: string; hostId: string }
): void {
  const rows: Array<[string, string]> = [
    ['Kind', detection.kind],
    ['Repository ID', detection.repositoryId ?? 'assigned at create'],
    ['Remote URL', detection.remoteUrl ?? '(none)'],
    ['Git root', detection.gitRoot ?? '(none)'],
    [
      'Target directory',
      `${detection.targetDirectory}${detection.pathExists ? '' : ' (does not exist yet)'}`,
    ],
    [server ? 'Name' : 'Suggested name', detection.suggestedName],
  ];
  if (server) {
    rows.unshift(['Server', server.url], ['Host', server.hostId]);
  }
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
  logRows(rows);
}

export function getRootCommand(command: any): any {
  let cursor = command;
  while (cursor?.parent) {
    cursor = cursor.parent;
  }
  return cursor;
}
