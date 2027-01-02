import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { expandTilde } from '../../common/fs.js';
import { deriveRepositoryName, parseGitRemoteUrl } from '../../common/git_url_parser.js';
import { deriveProjectNameFromRepositoryId } from '../../common/project_display.js';
import {
  getRepositoryIdentity,
  type RepositoryIdentity,
} from '../assignments/workspace_identifier.js';
import { realpathWorkspacePath } from '../assignments/workspace_path.js';
import type { TimConfig } from '../configSchema.js';
import {
  getOrCreateProject,
  getOrCreateProjectForIdentity,
  getProject,
  getProjectById,
  getProjectByName,
  getProjectNameUsername,
  pickUniqueProjectName,
  storeNewProjectAgentSetting,
  updateProject,
  type Project,
  type ProjectKind,
  type ProjectOrigin,
} from '../db/project.js';
import {
  findDirectoryProjectForPath,
  findLocalProjectByWorkspacePath,
  isLocalRepositoryId,
  localRepositoryIdForUuid,
} from '../db/project_location.js';
import { SQL_NOW_ISO_UTC } from '../db/sql_utils.js';
import { getWorkspaceByPath, recordWorkspace, WORKSPACE_TYPE_VALUES } from '../db/workspace.js';
import { writeProjectUpdate, writeProjectUpsert } from '../sync/write_router.js';
import {
  cloneRepository,
  defaultCloneTarget,
  GitCloneError,
  isNonEmptyDirectoryOrFile,
} from './clone_repository.js';

/** Where a new project comes from. */
export type ProjectSourceInput =
  | { source: 'local'; path: string }
  | { source: 'git-url'; url: string; directory?: string }
  | { source: 'directory'; path: string; create?: boolean };

export type ProjectSource = ProjectSourceInput['source'];

/**
 * - `create`: a new project.
 * - `adopt`: a `discovered` project exists for this identity; the create makes it `created`.
 * - `convert`: a `local__` project has a workspace at this Git root, which now has an origin
 *   remote; the create gives that project the remote-based identity.
 * - `refuse`: there are problems; the create is not possible.
 */
export type ProjectCreateAction = 'create' | 'adopt' | 'convert' | 'refuse';

export interface DetectedProjectSummary {
  id: number;
  uuid: string;
  repositoryId: string;
  name: string | null;
  origin: ProjectOrigin | null;
}

/** The result of `detectProjectSource()`. All fields are serializable. */
export interface ProjectDetection {
  source: ProjectSource;
  kind: ProjectKind;
  /** Null when the ID is assigned at create (`local__<uuid>`). */
  repositoryId: string | null;
  remoteUrl: string | null;
  /** The Git root of a repository source (for a Git URL, the clone target). Null for a directory. */
  gitRoot: string | null;
  /** The directory that becomes the primary workspace. */
  targetDirectory: string;
  pathExists: boolean;
  /** True when a `directory` source path is inside a Git/jj repository. */
  insideGitRepository: boolean;
  suggestedName: string;
  /** The project that the create adopts, converts, or refuses. */
  existingProject: DetectedProjectSummary | null;
  action: ProjectCreateAction;
  /** For a refused conversion: the project that already has the remote-based ID. */
  conflictingProject: DetectedProjectSummary | null;
  /** Problems that block the create. */
  problems: string[];
}

export type CreateProjectInput = ProjectSourceInput & {
  name?: string;
  description?: string;
  /** False disables the agent of a new or adopted project. */
  projectAgent?: boolean;
};

export interface CreatedProjectResult {
  project: Project;
  action: Exclude<ProjectCreateAction, 'refuse'>;
  primaryWorkspacePath: string;
}

/**
 * A create that tim refuses because of the input or the current state (problems found by
 * detection, a name in use, a failed clone). The message is meant for the user.
 */
export class ProjectCreateRefusedError extends Error {
  /** True when a project, name, or location that exists already blocks the create. */
  readonly conflict: boolean;

  constructor(message: string, options: { conflict?: boolean } = {}) {
    super(message);
    this.name = 'ProjectCreateRefusedError';
    this.conflict = options.conflict ?? false;
  }
}

export function summarizeProject(project: Project): DetectedProjectSummary {
  return {
    id: project.id,
    uuid: project.uuid,
    repositoryId: project.repository_id,
    name: project.name,
    origin: project.origin,
  };
}

/** A short label for error messages: `"name" (ID 3, github.com__a__b)`. */
export function describeProjectForMessage(project: {
  id: number;
  name: string | null;
  repository_id?: string;
  repositoryId?: string;
}): string {
  const repositoryId = project.repository_id ?? project.repositoryId;
  const name = project.name ? `"${project.name}" ` : '';
  return `${name}(ID ${project.id}, ${repositoryId})`;
}

/**
 * Makes a path absolute (with `~` expanded) and normalizes it like stored workspace paths. For a
 * path that does not exist, the deepest existing ancestor is resolved with realpath.
 */
function resolveInputPath(input: string): string {
  const absolute = path.resolve(expandTilde(input));
  let existing = absolute;
  const missingParts: string[] = [];
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) {
      return absolute;
    }
    missingParts.unshift(path.basename(existing));
    existing = parent;
  }
  return path.join(realpathWorkspacePath(existing), ...missingParts);
}

/** The deepest existing directory at or above `dir`. */
function nearestExistingDirectory(dir: string): string {
  let current = dir;
  while (!fs.existsSync(current) || !fs.statSync(current).isDirectory()) {
    const parent = path.dirname(current);
    if (parent === current) {
      return current;
    }
    current = parent;
  }
  return current;
}

interface DetectionDraft {
  kind: ProjectKind;
  repositoryId: string | null;
  remoteUrl: string | null;
  gitRoot: string | null;
  targetDirectory: string;
  pathExists: boolean;
  insideGitRepository: boolean;
  existing: Project | null;
  converting: boolean;
  conflicting: Project | null;
  problems: string[];
}

function emptyDraft(targetDirectory: string, kind: ProjectKind): DetectionDraft {
  return {
    kind,
    repositoryId: null,
    remoteUrl: null,
    gitRoot: null,
    targetDirectory,
    pathExists: fs.existsSync(targetDirectory),
    insideGitRepository: false,
    existing: null,
    converting: false,
    conflicting: null,
    problems: [],
  };
}

/**
 * Detection for a Git root. Finds the remote-based or `local__` project, and a `local__` project to
 * convert when the repository now has an origin remote.
 */
function detectRepository(db: Database, identity: RepositoryIdentity): DetectionDraft {
  const draft = emptyDraft(identity.gitRoot, 'repository');
  draft.gitRoot = identity.gitRoot;
  draft.remoteUrl = identity.remoteUrl;

  if (identity.source === 'remote') {
    draft.repositoryId = identity.repositoryId;
    draft.existing = getProject(db, identity.repositoryId);
    const localProject = findLocalProjectByWorkspacePath(db, identity.gitRoot);
    if (localProject) {
      if (draft.existing) {
        draft.conflicting = draft.existing;
        draft.existing = localProject;
        draft.problems.push(
          `The repository at ${identity.gitRoot} has a project without a remote ${describeProjectForMessage(localProject)}, and a project for its origin remote already exists ${describeProjectForMessage(draft.conflicting)}. Merging projects is not supported.`
        );
      } else {
        draft.existing = localProject;
        draft.converting = true;
      }
    }
  } else if (identity.source === 'local') {
    draft.repositoryId = identity.repositoryId;
    draft.existing = getProjectById(db, identity.projectId);
  }

  return draft;
}

async function detectLocal(db: Database, inputPath: string): Promise<DetectionDraft> {
  const resolved = resolveInputPath(inputPath);
  if (!fs.existsSync(resolved)) {
    const draft = emptyDraft(resolved, 'repository');
    draft.problems.push(`Path does not exist: ${resolved}`);
    return draft;
  }
  if (!fs.statSync(resolved).isDirectory()) {
    const draft = emptyDraft(resolved, 'repository');
    draft.problems.push(`Path is not a directory: ${resolved}`);
    return draft;
  }

  const identity = await getRepositoryIdentity({ cwd: resolved, db });
  if (!identity.isGitRepository) {
    const draft = emptyDraft(resolved, 'repository');
    draft.problems.push(`${resolved} is not inside a Git or jj repository.`);
    return draft;
  }
  return detectRepository(db, identity);
}

function detectGitUrl(db: Database, url: string, directory: string | undefined): DetectionDraft {
  const parsed = parseGitRemoteUrl(url.trim());
  const targetDirectory = directory
    ? resolveInputPath(directory)
    : parsed?.repository
      ? defaultCloneTarget(parsed.repository)
      : '';
  const draft = emptyDraft(targetDirectory, 'repository');
  draft.remoteUrl = url.trim();
  draft.gitRoot = targetDirectory || null;

  if (!parsed?.repository) {
    draft.problems.push(`Cannot parse the Git URL: ${url}`);
    return draft;
  }

  draft.repositoryId = deriveRepositoryName(parsed);
  draft.existing = getProject(db, draft.repositoryId);

  if (isNonEmptyDirectoryOrFile(targetDirectory)) {
    draft.problems.push(
      `The clone target exists and is not an empty directory: ${targetDirectory}`
    );
  }
  return draft;
}

async function detectDirectory(
  db: Database,
  inputPath: string,
  create: boolean
): Promise<DetectionDraft> {
  const resolved = resolveInputPath(inputPath);
  const exists = fs.existsSync(resolved);
  if (exists && !fs.statSync(resolved).isDirectory()) {
    const draft = emptyDraft(resolved, 'directory');
    draft.problems.push(`Path is not a directory: ${resolved}`);
    return draft;
  }

  // A path inside a Git/jj repository uses the repository project. For a missing path, check the
  // deepest existing ancestor.
  const probe = exists ? resolved : nearestExistingDirectory(resolved);
  const identity = await getRepositoryIdentity({ cwd: probe, db });
  if (identity.isGitRepository) {
    const draft = detectRepository(db, identity);
    draft.insideGitRepository = true;
    if (!exists && !create) {
      draft.problems.push(`Path does not exist: ${resolved}`);
    }
    return draft;
  }

  const draft = emptyDraft(resolved, 'directory');
  if (!exists && !create) {
    draft.problems.push(`Path does not exist: ${resolved}`);
  }
  const match = exists ? findDirectoryProjectForPath(db, resolved) : null;
  if (match && match.workspacePath === resolved) {
    draft.existing = match.project;
    draft.repositoryId = match.project.repository_id;
  }
  return draft;
}

/**
 * Finds what a create from `input` would do: the kind, identity, target directory, existing
 * project, the action, and problems that block the create. This never writes to the database or
 * the filesystem.
 */
export async function detectProjectSource(
  db: Database,
  input: ProjectSourceInput
): Promise<ProjectDetection> {
  let draft: DetectionDraft;
  switch (input.source) {
    case 'local':
      draft = await detectLocal(db, input.path);
      break;
    case 'git-url':
      draft = detectGitUrl(db, input.url, input.directory);
      break;
    case 'directory':
      draft = await detectDirectory(db, input.path, input.create === true);
      break;
    default:
      throw new Error(`Unknown project source: ${String((input as { source: unknown }).source)}`);
  }

  const existing = draft.existing;
  if (existing && !draft.converting && !draft.conflicting) {
    const problem = existingProjectProblem(existing);
    if (problem) draft.problems.push(problem);
  }

  // The target path must not be a workspace of a different project.
  if (draft.targetDirectory && draft.problems.length === 0) {
    const workspace = getWorkspaceByPath(db, draft.targetDirectory);
    if (workspace && workspace.project_id !== existing?.id) {
      const owner = getProjectById(db, workspace.project_id);
      draft.problems.push(
        `${draft.targetDirectory} is already a workspace of project ${owner ? describeProjectForMessage(owner) : workspace.project_id}.`
      );
    }
  }

  let action: ProjectCreateAction;
  if (draft.problems.length > 0) {
    action = 'refuse';
  } else if (draft.converting) {
    action = 'convert';
  } else if (existing) {
    action = 'adopt';
  } else {
    action = 'create';
  }

  return {
    source: input.source,
    kind: existing?.kind ?? draft.kind,
    repositoryId: draft.converting
      ? draft.repositoryId
      : (existing?.repository_id ?? draft.repositoryId),
    remoteUrl: draft.remoteUrl,
    gitRoot: draft.gitRoot,
    targetDirectory: draft.targetDirectory,
    pathExists: draft.pathExists,
    insideGitRepository: draft.insideGitRepository,
    suggestedName: suggestProjectName(db, {
      existing,
      repositoryId: draft.repositoryId,
      baseName: path.basename(draft.targetDirectory),
    }),
    existingProject: existing ? summarizeProject(existing) : null,
    action,
    conflictingProject: draft.conflicting ? summarizeProject(draft.conflicting) : null,
    problems: draft.problems,
  };
}

/**
 * The rule for a project that has the detected identity: a `created` project blocks the create
 * (this returns the problem), and a `discovered` project is adopted (this returns null).
 */
export function existingProjectProblem(existing: Project): string | null {
  return existing.origin === 'created'
    ? `A project already exists for this location: ${describeProjectForMessage(existing)}`
    : null;
}

/**
 * Suggests a free project name. `baseName` is the last part of the target directory. The caller
 * finds it, because the directory can be on a different host.
 */
export function suggestProjectName(
  db: Database,
  input: { existing: Project | null; repositoryId: string | null; baseName: string }
): string {
  if (input.existing?.name) {
    return input.existing.name;
  }
  const baseName =
    input.repositoryId && !isLocalRepositoryId(input.repositoryId)
      ? deriveProjectNameFromRepositoryId(input.repositoryId, getProjectNameUsername())
      : input.baseName || 'project';
  return pickUniqueProjectName(db, baseName, input.existing?.id);
}

/**
 * Gives a `local__` project the remote-based identity of its repository, after an origin remote
 * was added. The UUID, plans, settings, and name stay. Throws, and changes nothing, when another
 * project already has the remote-based ID.
 */
export async function convertLocalProjectToRemote(
  db: Database,
  config: TimConfig,
  project: Project,
  remote: { repositoryId: string; remoteUrl: string }
): Promise<Project> {
  if (!isLocalRepositoryId(project.repository_id)) {
    throw new Error(
      `Project ${describeProjectForMessage(project)} already has a remote-based identity.`
    );
  }
  const other = getProject(db, remote.repositoryId);
  if (other && other.id !== project.id) {
    throw new ProjectCreateRefusedError(
      `Cannot convert project ${describeProjectForMessage(project)} to ${remote.repositoryId}: project ${describeProjectForMessage(other)} already has that identity. Merging projects is not supported.`
    );
  }

  // The upsert finds the row by UUID and changes its repository ID and remote.
  await writeProjectUpsert(db, config, {
    projectUuid: project.uuid,
    repositoryId: remote.repositoryId,
    remoteUrl: remote.remoteUrl,
    remoteLabel: project.remote_label,
    highestPlanId: project.highest_plan_id,
  });
  return getProjectById(db, project.id)!;
}

/** Returns the trimmed name for the create, or throws when it is empty or in use. */
export function validateProjectName(
  db: Database,
  name: string | undefined,
  detection: ProjectDetection
): string {
  const trimmed = (name ?? detection.suggestedName).trim();
  if (!trimmed) {
    throw new ProjectCreateRefusedError('The project name must not be empty.');
  }
  const other = getProjectByName(db, trimmed);
  if (other && other.id !== detection.existingProject?.id) {
    throw new ProjectCreateRefusedError(
      `The project name "${trimmed}" is in use by project ${describeProjectForMessage(other)}.`,
      { conflict: true }
    );
  }
  return trimmed;
}

/**
 * Makes `workspacePath` the only primary workspace of the project. An existing row at the path is
 * changed to primary; other primary rows of the project become standard workspaces.
 */
function setPrimaryWorkspace(db: Database, projectId: number, workspacePath: string): void {
  db.transaction(() => {
    db.prepare(
      `UPDATE workspace SET workspace_type = ?, updated_at = ${SQL_NOW_ISO_UTC}
       WHERE project_id = ? AND workspace_type = ? AND workspace_path != ?`
    ).run(WORKSPACE_TYPE_VALUES.standard, projectId, WORKSPACE_TYPE_VALUES.primary, workspacePath);
    recordWorkspace(db, { projectId, workspacePath, workspaceType: 'primary' });
  }).immediate();
}

export interface CreatedProjectRecordInput {
  /** The project to make `created`. Without it, a new row is written. */
  existingProjectId?: number;
  /** The remote-based ID of a new project. Null gives the project a new `local__<uuid>` ID. */
  repositoryId: string | null;
  remoteUrl: string | null;
  kind: ProjectKind;
  name: string;
  /** Undefined keeps the description of an existing project. */
  description?: string;
  /** False disables the agent. A stored setting of an existing project stays. */
  projectAgent?: boolean;
}

/**
 * Writes the project row of a create from values that are already validated. This is independent of
 * the machine that has the project: it writes no workspace row and does not set `last_git_root`.
 */
export async function writeCreatedProjectRecord(
  db: Database,
  config: TimConfig,
  input: CreatedProjectRecordInput
): Promise<Project> {
  const { kind, name, description } = input;
  let project: Project;
  if (input.existingProjectId !== undefined) {
    project = getProjectById(db, input.existingProjectId)!;
    // Before the update, because the promotion of the update enables an agent with no setting.
    if (input.projectAgent === false && project.origin === 'discovered') {
      storeNewProjectAgentSetting(db, project.id, false);
    }
  } else {
    const uuid = crypto.randomUUID();
    project = getOrCreateProject(db, input.repositoryId ?? localRepositoryIdForUuid(uuid), {
      uuid,
      origin: 'created',
      kind,
      name,
      remoteUrl: input.remoteUrl,
      projectAgent: input.projectAgent,
    });
  }
  await writeProjectUpdate(db, config, project.uuid, {
    name,
    kind,
    origin: 'created',
    ...(description !== undefined ? { description: description.trim() || null } : {}),
  });
  return getProjectById(db, project.id)!;
}

/**
 * Creates a project from a source, or adopts or converts the existing project for it. All
 * validation runs before any clone, `mkdir`, or database write.
 */
export async function createProject(
  db: Database,
  config: TimConfig,
  input: CreateProjectInput
): Promise<CreatedProjectResult> {
  const detection = await detectProjectSource(db, input);
  if (detection.action === 'refuse') {
    throw new ProjectCreateRefusedError(
      `Cannot create the project:\n- ${detection.problems.join('\n- ')}`
    );
  }
  const action = detection.action;
  const name = validateProjectName(db, input.name, detection);

  let target = detection.targetDirectory;
  if (input.source === 'git-url') {
    try {
      await cloneRepository(input.url.trim(), target);
    } catch (err) {
      if (err instanceof GitCloneError) throw new ProjectCreateRefusedError(err.message);
      throw err;
    }
    target = realpathWorkspacePath(target);
    const identity = await getRepositoryIdentity({ cwd: target, db });
    if (identity.repositoryId !== detection.repositoryId) {
      throw new ProjectCreateRefusedError(
        `The clone at ${target} has the identity ${identity.repositoryId}, not ${detection.repositoryId}.`
      );
    }
  } else if (!detection.pathExists) {
    // Only a `directory` source with `create` gets here: detection refuses other missing paths.
    await fs.promises.mkdir(target, { recursive: true });
    target = realpathWorkspacePath(target);
  }

  let existingProjectId = detection.existingProject?.id;
  if (action === 'convert') {
    await convertLocalProjectToRemote(db, config, getProjectById(db, existingProjectId!)!, {
      repositoryId: detection.repositoryId!,
      remoteUrl: detection.remoteUrl!,
    });
  } else if (action === 'create' && !detection.repositoryId) {
    // No remote: a `local__<uuid>` project with its primary workspace, in one transaction.
    const identity = await getRepositoryIdentity({ cwd: target, db });
    if (identity.source !== 'unregistered') {
      throw new ProjectCreateRefusedError(
        `${target} now belongs to project ${identity.repositoryId}.`
      );
    }
    existingProjectId = getOrCreateProjectForIdentity(db, identity, {
      origin: 'created',
      projectAgent: input.projectAgent,
    }).id;
  }

  const project = await writeCreatedProjectRecord(db, config, {
    existingProjectId,
    repositoryId: detection.repositoryId,
    remoteUrl: detection.remoteUrl,
    kind: detection.kind,
    name,
    description: input.description,
    projectAgent: input.projectAgent,
  });
  updateProject(db, project.id, { lastGitRoot: target });
  setPrimaryWorkspace(db, project.id, target);

  return { project: getProjectById(db, project.id)!, action, primaryWorkspacePath: target };
}
