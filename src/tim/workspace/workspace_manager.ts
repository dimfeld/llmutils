import * as fs from 'node:fs/promises';
import { constants as fsConstants, type Dirent, type Stats } from 'node:fs';
import * as path from 'node:path';
import PQueue from 'p-queue';
import { debugLog, log, warn } from '../../logging.js';
import { spawnAndLogOutput } from '../../common/process.js';
import {
  getTrunkBranch,
  getWorkingCopyStatus,
  remoteBranchExists as remoteBranchExistsOnOrigin,
  stashUncommittedGitChanges,
} from '../../common/git.js';
import { executePostApplyCommand } from '../actions.js';
import type { PostApplyCommand, TimConfig } from '../configSchema.js';
import {
  buildTimEnvironmentTemplateContext,
  type TimEnvironmentTemplateContext,
} from '../environment.js';
import { WorkspaceLock } from './workspace_lock.js';
import { getDatabase } from '../db/database.js';
import { getOrCreateProject, getOrCreateProjectForIdentity } from '../db/project.js';
import { recordWorkspace, setWorkspaceIssues, type WorkspaceType } from '../db/workspace.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { resolveProjectRepositoryIdForCurrentProcess } from '../session_environment.js';
import { assertLocationSupportsGit } from '../projects/git_support.js';
import { buildDescriptionFromPlan } from '../display_utils.js';
import { readPlanFile } from '../plans.js';
import { findPrimaryWorkspaceForRepository } from './workspace_info.js';
import type { PlanSchema } from '../planSchema.js';
import { getDefaultWorkspaceCloneLocation } from './workspace_paths.js';

interface WorkspaceCommandEnvironmentContextInput {
  repoPath: string;
  workspaceId: string;
  workspaceName?: string | null;
  workspacePath: string;
  planFilePath?: string;
  branch?: string;
  planData?: PlanSchema;
}

interface JjSwitchResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const JJ_ADDED_PATHS_COMMAND = [
  'jj',
  'diff',
  '--config',
  'snapshot.auto-track="all()"',
  '--config',
  'snapshot.max-new-file-size=0',
  '--template',
  'if(status == "added", path ++ "\\0")',
];

async function removeFilesAddedByJjSwitch(
  workspacePath: string,
  addedPaths: string[]
): Promise<void> {
  if (addedPaths.length === 0) {
    return;
  }

  log(`Removing ${addedPaths.length} file(s) carried over from the previous jj branch...`);

  for (const addedPath of addedPaths) {
    if (path.isAbsolute(addedPath)) {
      throw new Error(`Refusing to remove absolute path reported by jj diff: ${addedPath}`);
    }

    const absolutePath = path.resolve(workspacePath, addedPath);
    const relativePath = path.relative(workspacePath, absolutePath);
    if (relativePath === '' || relativePath === '..' || relativePath.startsWith(`..${path.sep}`)) {
      throw new Error(`Refusing to remove path outside the workspace: ${addedPath}`);
    }

    const parentPath = path.dirname(relativePath);
    if (parentPath !== '.') {
      let currentPath = workspacePath;
      for (const segment of parentPath.split(path.sep)) {
        currentPath = path.join(currentPath, segment);
        const stats = await fs.lstat(currentPath);
        if (stats.isSymbolicLink()) {
          throw new Error(`Refusing to remove path through a symlink: ${addedPath}`);
        }
      }
    }

    await fs.rm(absolutePath, { force: true });
  }
}

async function switchJjRevision(
  workspacePath: string,
  revision: string,
  // Keep jj's working-copy summary out of parent command output. Callers already log
  // the workspace operation, and agents can mistake this summary for review output.
  quiet = true
): Promise<JjSwitchResult> {
  const newResult = await spawnAndLogOutput(['jj', 'new', revision], {
    cwd: workspacePath,
    ...(quiet ? { quiet: true } : {}),
  });
  if (newResult.exitCode !== 0) {
    return newResult;
  }

  // Find newly exposed files even when the normal snapshot rules would skip them.
  const diffResult = await spawnAndLogOutput(JJ_ADDED_PATHS_COMMAND, {
    cwd: workspacePath,
    quiet: true,
  });
  if (diffResult.exitCode !== 0) {
    return {
      exitCode: diffResult.exitCode,
      stdout: diffResult.stdout,
      stderr: `jj new succeeded, but jj diff failed: ${diffResult.stderr}`,
    };
  }

  try {
    await removeFilesAddedByJjSwitch(workspacePath, diffResult.stdout.split('\0').filter(Boolean));
  } catch (error) {
    return {
      exitCode: 1,
      stdout: diffResult.stdout,
      stderr: `jj new succeeded, but cleanup failed: ${String(error)}`,
    };
  }

  return newResult;
}

async function switchJjBaseBranch(workspacePath: string, branch: string): Promise<JjSwitchResult> {
  const result = await switchJjRevision(workspacePath, branch);
  if (result.exitCode === 0 || !result.stderr.includes('is conflicted')) {
    return result;
  }

  if (!(await remoteBranchExists(workspacePath, branch, true))) {
    return result;
  }

  log(`Base bookmark "${branch}" is conflicted; using its origin revision.`);
  return switchJjRevision(workspacePath, `${branch}@origin`);
}

/**
 * Interface representing a created workspace
 */
export interface Workspace {
  /** Absolute path to the workspace */
  path: string;
  /** Absolute path to the original plan file, if workspace is associated with a plan */
  originalPlanFilePath?: string;
  /** Expected plan file path within the workspace */
  planFilePathInWorkspace?: string;
  /** Unique identifier for the workspace */
  taskId: string;
  /** Whether setup checked out an existing remote branch instead of creating a new local branch */
  checkedOutRemoteBranch?: boolean;
}

/**
 * Runs configured workspace update commands for an existing workspace.
 */
export async function runWorkspaceUpdateCommands(
  workspacePath: string,
  config: TimConfig,
  taskId: string,
  planFilePath?: string,
  environmentContext?: {
    repoPath?: string;
    workspaceName?: string | null;
    branch?: string;
    planData?: PlanSchema;
  }
): Promise<boolean> {
  const updateCommands = config.workspaceCreation?.workspaceUpdateCommands;
  if (!updateCommands?.length) {
    return true;
  }

  log('Running workspace update commands');

  for (const commandConfig of updateCommands) {
    const envVars: Record<string, string> = {
      ...commandConfig.env,
      LLMUTILS_TASK_ID: taskId,
    };
    if (planFilePath) {
      envVars.LLMUTILS_PLAN_FILE_PATH = planFilePath;
    }

    const commandWithEnv: PostApplyCommand = {
      ...commandConfig,
      env: envVars,
    };

    log(`Running workspace update command: "${commandConfig.title || commandConfig.command}"`);
    const success = await executePostApplyCommand(commandWithEnv, workspacePath, false, {
      timEnvironment: {
        environment: config.environment,
        context: buildWorkspaceCommandEnvironmentContext({
          repoPath: environmentContext?.repoPath ?? workspacePath,
          workspaceId: taskId,
          workspaceName: environmentContext?.workspaceName ?? taskId,
          workspacePath,
          planFilePath,
          branch: environmentContext?.branch,
          planData: environmentContext?.planData,
        }),
      },
    });
    if (!success && !commandConfig.allowFailure) {
      return false;
    }
  }

  return true;
}

function buildWorkspaceCommandEnvironmentContext({
  repoPath,
  workspaceId,
  workspaceName,
  workspacePath,
  planFilePath,
  branch,
  planData,
}: WorkspaceCommandEnvironmentContextInput): TimEnvironmentTemplateContext {
  return buildTimEnvironmentTemplateContext({
    repoPath,
    workspace: {
      workspaceId,
      workspaceName: workspaceName ?? workspaceId,
      workspacePath,
    },
    plan: {
      planId: planData?.id,
      planUuid: planData?.uuid,
      planFilePath,
      branch,
    },
  });
}

const COPY_FILE_CLONE_FLAG = fsConstants?.COPYFILE_FICLONE;

function shouldRetryWithoutClone(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }

  const err = error as NodeJS.ErrnoException;
  if (!err.code) {
    return false;
  }

  return (
    err.code === 'ENOTSUP' ||
    err.code === 'EXDEV' ||
    err.code === 'EINVAL' ||
    err.code === 'ERR_FS_COPYFILE'
  );
}

async function copyFilePreservingMode(
  sourcePath: string,
  destinationPath: string,
  mode: number,
  useCloneFlag: boolean
) {
  if (useCloneFlag && COPY_FILE_CLONE_FLAG !== undefined) {
    try {
      await fs.copyFile(sourcePath, destinationPath, COPY_FILE_CLONE_FLAG);
    } catch (error) {
      if (shouldRetryWithoutClone(error)) {
        debugLog('Falling back to standard copy for', sourcePath, '->', destinationPath);
        await fs.copyFile(sourcePath, destinationPath);
      } else {
        throw error;
      }
    }
  } else {
    await fs.copyFile(sourcePath, destinationPath);
  }

  await fs.chmod(destinationPath, mode);
}

async function collectFilesToCopy(
  sourceDir: string,
  extraGlobs: string[] | undefined
): Promise<string[] | null> {
  const files = new Set<string>();

  const trackedResult = await spawnAndLogOutput(['git', 'ls-files', '-z', '--full-name'], {
    cwd: sourceDir,
    quiet: true,
  });

  if (trackedResult.exitCode !== 0) {
    log(`Failed to list tracked files for workspace copy: ${trackedResult.stderr}`);
    return null;
  }

  for (const entry of trackedResult.stdout.split('\0')) {
    if (entry) {
      files.add(entry);
    }
  }

  if (extraGlobs?.length) {
    const extraResult = await spawnAndLogOutput(
      [
        'git',
        'ls-files',
        '-z',
        '--full-name',
        '--others',
        '--ignored',
        '--exclude-standard',
        '--',
        ...extraGlobs,
      ],
      {
        cwd: sourceDir,
        quiet: true,
      }
    );

    if (extraResult.exitCode !== 0) {
      log(`Failed to resolve copyAdditionalGlobs: ${extraResult.stderr}`);
      return null;
    }

    for (const entry of extraResult.stdout.split('\0')) {
      if (entry) {
        files.add(entry);
      }
    }
  }

  await includeDirectoryTreeIfExists(files, sourceDir, '.git');
  await includeDirectoryTreeIfExists(files, sourceDir, '.jj');

  return Array.from(files).toSorted();
}

async function copyFilesToTarget(
  sourceDir: string,
  targetPath: string,
  files: string[],
  useCloneFlag: boolean
): Promise<boolean> {
  try {
    await fs.mkdir(targetPath, { recursive: true });
  } catch (error) {
    log(`Failed to create target workspace directory: ${String(error)}`);
    return false;
  }

  const queue = new PQueue({ concurrency: 64 });
  const errors: string[] = [];

  for (const relativePath of files) {
    void queue.add(async () => {
      const sourcePath = path.join(sourceDir, relativePath);
      const destinationPath = path.join(targetPath, relativePath);
      const destinationDir = path.dirname(destinationPath);

      try {
        await fs.mkdir(destinationDir, { recursive: true });
      } catch (error) {
        errors.push(`Failed to create directory ${destinationDir}: ${String(error)}`);
        return;
      }

      let stats;
      try {
        stats = await fs.lstat(sourcePath);
      } catch (error) {
        errors.push(`Failed to stat source file ${relativePath}: ${String(error)}`);
        return;
      }

      try {
        if (stats.isSymbolicLink()) {
          const linkTarget = await fs.readlink(sourcePath);
          await fs.symlink(linkTarget, destinationPath);
        } else if (stats.isDirectory()) {
          await fs.mkdir(destinationPath, { recursive: true });
        } else {
          await copyFilePreservingMode(sourcePath, destinationPath, stats.mode, useCloneFlag);
        }
      } catch (error) {
        errors.push(`Failed to copy ${relativePath}: ${String(error)}`);
      }
    });
  }

  await queue.onIdle();

  if (errors.length > 0) {
    for (const error of errors) {
      log(error);
    }
    return false;
  }

  return true;
}

/**
 * Local config files that should be symlinked instead of copied
 */
const LOCAL_CONFIG_FILES = [
  '.tim/config/tim.local.yml',
  '.tim/config/rmplan.local.yml',
  '.rmfilter/config/tim.local.yml',
  '.rmfilter/config/rmplan.local.yml',
  '.claude/settings.local.json',
];

/**
 * Create symlinks for local config files from source to target directory.
 * Only creates symlinks for files that exist in the source directory.
 */
export async function symlinkLocalConfigs(sourceDir: string, targetDir: string): Promise<void> {
  for (const relativePath of LOCAL_CONFIG_FILES) {
    const sourcePath = path.join(sourceDir, relativePath);
    const targetPath = path.join(targetDir, relativePath);

    try {
      await fs.lstat(sourcePath);
    } catch {
      // Source file doesn't exist, skip silently
      continue;
    }

    // Ensure parent directory exists in target
    const targetParentDir = path.dirname(targetPath);
    try {
      await fs.mkdir(targetParentDir, { recursive: true });
    } catch (error) {
      log(`Failed to create directory for symlink ${relativePath}: ${String(error)}`);
      continue;
    }

    try {
      const existingTarget = await fs.lstat(targetPath);
      if (!existingTarget.isSymbolicLink()) {
        continue;
      }

      const currentTarget = await fs.readlink(targetPath);
      if (currentTarget === sourcePath) {
        continue;
      }

      await fs.rm(targetPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        log(`Failed to inspect existing local config ${relativePath}: ${String(error)}`);
        continue;
      }
    }

    // Create symlink pointing to absolute source path
    try {
      await fs.symlink(sourcePath, targetPath);
    } catch (error) {
      log(`Failed to create symlink for ${relativePath}: ${String(error)}`);
    }
  }
}

const DOTENV_ASSIGNMENT_PATTERN = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;

function serializeDotEnvValue(value: string): string {
  if (!value.includes('\n') && !value.includes('\r')) {
    return `'${value}'`;
  }
  if (/\\[nr]/.test(value)) {
    throw new Error(
      'A multiline lifecycle.env value cannot also contain a literal \\n or \\r sequence'
    );
  }

  return `"${value.replaceAll('\r', '\\r').replaceAll('\n', '\\n')}"`;
}

/**
 * Merge configured lifecycle values into a workspace-local .env file.
 * Existing unrelated lines, comments, and line endings are preserved.
 */
export async function mergeWorkspaceDotEnv(
  workspacePath: string,
  configuredEnv: Record<string, string | null> | undefined
): Promise<void> {
  if (!configuredEnv || Object.keys(configuredEnv).length === 0) {
    return;
  }

  const envPath = path.join(workspacePath, '.env');
  let originalContent: string | undefined;
  let isSymlink = false;

  try {
    const stats = await fs.lstat(envPath);
    isSymlink = stats.isSymbolicLink();
    originalContent = await fs.readFile(envPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }

  const lineEnding = originalContent?.includes('\r\n') ? '\r\n' : '\n';
  const hadTrailingLineEnding = originalContent?.endsWith('\n') ?? false;
  const lines =
    originalContent === undefined || originalContent === '' ? [] : originalContent.split(/\r?\n/);
  if (hadTrailingLineEnding) {
    lines.pop();
  }

  const mergedLines: string[] = [];
  const writtenKeys = new Set<string>();

  for (const line of lines) {
    const match = DOTENV_ASSIGNMENT_PATTERN.exec(line);
    const key = match?.[1];
    if (key === undefined || !Object.hasOwn(configuredEnv, key)) {
      mergedLines.push(line);
      continue;
    }

    const value = configuredEnv[key];
    if (value !== null && !writtenKeys.has(key)) {
      mergedLines.push(`${key}=${serializeDotEnvValue(value)}`);
      writtenKeys.add(key);
    }
  }

  for (const [key, value] of Object.entries(configuredEnv)) {
    if (value !== null && !writtenKeys.has(key)) {
      mergedLines.push(`${key}=${serializeDotEnvValue(value)}`);
    }
  }

  if (originalContent === undefined && mergedLines.length === 0) {
    return;
  }

  const trailingLineEnding =
    mergedLines.length > 0 && (originalContent === undefined || hadTrailingLineEnding)
      ? lineEnding
      : '';
  const mergedContent = mergedLines.join(lineEnding) + trailingLineEnding;

  if (isSymlink) {
    await fs.rm(envPath);
  }
  if (isSymlink || mergedContent !== originalContent) {
    await fs.writeFile(envPath, mergedContent, 'utf8');
  }
}

async function cloneUsingFileList(
  sourceDir: string,
  targetPath: string,
  options: { extraGlobs?: string[]; useCloneFlag: boolean }
): Promise<boolean> {
  const files = await collectFilesToCopy(sourceDir, options.extraGlobs);
  if (!files) {
    return false;
  }

  return copyFilesToTarget(sourceDir, targetPath, files, options.useCloneFlag);
}

async function includeDirectoryTreeIfExists(
  files: Set<string>,
  sourceDir: string,
  directoryName: string
): Promise<void> {
  const fullPath = path.join(sourceDir, directoryName);

  let stats: Stats;
  try {
    stats = await fs.lstat(fullPath);
  } catch {
    return;
  }

  if (stats.isDirectory()) {
    await addDirectoryEntriesToSet(files, sourceDir, directoryName);
    return;
  }

  files.add(directoryName);
}

async function addDirectoryEntriesToSet(
  files: Set<string>,
  baseDir: string,
  relativeDir: string
): Promise<void> {
  files.add(relativeDir);

  let entries: Dirent[];
  try {
    entries = await fs.readdir(path.join(baseDir, relativeDir), { withFileTypes: true });
  } catch (error) {
    log(`Failed to read directory ${relativeDir}: ${String(error)}`);
    return;
  }

  for (const entry of entries) {
    const entryRelativePath = path.join(relativeDir, entry.name);
    files.add(entryRelativePath);

    if (entry.isDirectory()) {
      await addDirectoryEntriesToSet(files, baseDir, entryRelativePath);
    }
  }
}

/**
 * Clone using git clone command
 */
async function cloneWithGit(
  repositoryUrl: string,
  targetPath: string,
  mainRepoRoot: string
): Promise<boolean> {
  try {
    log(`Cloning repository ${repositoryUrl} to ${targetPath}`);
    const { exitCode, stderr } = await spawnAndLogOutput(
      ['git', 'clone', repositoryUrl, targetPath],
      {
        cwd: mainRepoRoot,
      }
    );

    if (exitCode !== 0) {
      log(`Failed to clone repository: ${stderr}`);
      return false;
    }

    // Create symlinks for local config files from the main repo
    await symlinkLocalConfigs(mainRepoRoot, targetPath);

    return true;
  } catch (error) {
    log(`Error cloning repository: ${String(error)}`);
    return false;
  }
}

/**
 * Clone using cp command (standard file copy)
 */
async function cloneWithCp(
  sourceDir: string,
  targetPath: string,
  extraGlobs?: string[]
): Promise<boolean> {
  log(`Copying directory ${sourceDir} to ${targetPath}`);

  try {
    const copySuccess = await cloneUsingFileList(sourceDir, targetPath, {
      extraGlobs,
      useCloneFlag: false,
    });

    if (!copySuccess) {
      return false;
    }
  } catch (error) {
    log(`Error copying directory: ${String(error)}`);
    return false;
  }

  // Create symlinks for local config files
  await symlinkLocalConfigs(sourceDir, targetPath);

  const { exitCode: gitInitCode, stderr: gitInitStderr } = await spawnAndLogOutput(
    ['git', 'init'],
    {
      cwd: targetPath,
    }
  );

  if (gitInitCode !== 0) {
    log(`Failed to initialize git repository: ${gitInitStderr}`);
    return false;
  }

  return true;
}

/**
 * Clone using filesystem copy-on-write/reflink when available.
 */
async function cloneWithCow(
  sourceDir: string,
  targetPath: string,
  extraGlobs?: string[]
): Promise<boolean> {
  try {
    log(`Creating copy-on-write clone ${sourceDir} to ${targetPath}`);
    const copySuccess = await cloneUsingFileList(sourceDir, targetPath, {
      extraGlobs,
      useCloneFlag: true,
    });

    if (!copySuccess) {
      log('Falling back to regular copy method');
      return await cloneWithCp(sourceDir, targetPath, extraGlobs);
    }
  } catch (error) {
    log(`Error creating copy-on-write clone: ${String(error)}`);
    // Fall back to regular cp method
    log('Falling back to regular copy method');
    return await cloneWithCp(sourceDir, targetPath, extraGlobs);
  }

  // Create symlinks for local config files
  await symlinkLocalConfigs(sourceDir, targetPath);

  const { exitCode: gitInitCode, stderr: gitInitStderr } = await spawnAndLogOutput(
    ['git', 'init'],
    {
      cwd: targetPath,
    }
  );

  if (gitInitCode !== 0) {
    log(`Failed to initialize git repository: ${gitInitStderr}`);
    return false;
  }

  return true;
}

/**
 * Set up git remote for copied repositories (cp and cow methods)
 */
async function setupGitRemote(targetPath: string, repositoryUrl?: string): Promise<void> {
  if (!repositoryUrl) {
    return;
  }

  try {
    // Check if origin remote already exists
    const { exitCode: checkRemoteCode } = await spawnAndLogOutput(
      ['git', 'remote', 'get-url', 'origin'],
      {
        cwd: targetPath,
      }
    );

    if (checkRemoteCode === 0) {
      // Remote already exists, update it
      const { exitCode, stderr } = await spawnAndLogOutput(
        ['git', 'remote', 'set-url', 'origin', repositoryUrl],
        {
          cwd: targetPath,
        }
      );

      if (exitCode !== 0) {
        log(`Warning: Failed to update git remote: ${stderr}`);
      }
    } else {
      // Add new remote
      const { exitCode, stderr } = await spawnAndLogOutput(
        ['git', 'remote', 'add', 'origin', repositoryUrl],
        {
          cwd: targetPath,
        }
      );

      if (exitCode !== 0) {
        log(`Warning: Failed to add git remote: ${stderr}`);
      }
    }
  } catch (error) {
    log(`Warning: Error setting up git remote: ${String(error)}`);
  }
}

export async function ensureJjRevisionHasDescription(
  repoRoot: string,
  revision: string,
  planFilePath: string | undefined,
  branchName: string
): Promise<void> {
  const descriptionResult = await spawnAndLogOutput(
    ['jj', 'log', '-r', revision, '--no-graph', '-T', 'description'],
    {
      cwd: repoRoot,
      quiet: true,
    }
  );
  if (descriptionResult.exitCode !== 0) {
    throw new Error(`Failed to read jj description for ${revision}: ${descriptionResult.stderr}`);
  }

  if (descriptionResult.stdout.trim().length > 0) {
    return;
  }

  const fallbackDescription = await buildJjStartDescription(planFilePath, branchName);
  const describeResult = await spawnAndLogOutput(
    ['jj', 'describe', '-r', revision, '-m', fallbackDescription],
    {
      cwd: repoRoot,
    }
  );
  if (describeResult.exitCode !== 0) {
    throw new Error(
      `Failed to set jj description for ${revision}: ${describeResult.stderr || describeResult.stdout}`
    );
  }
}

async function buildJjStartDescription(
  planFilePath: string | undefined,
  branchName: string
): Promise<string> {
  if (!planFilePath) {
    return `start ${branchName}`;
  }

  try {
    const plan = await readPlanFile(planFilePath);
    const title = plan.title || plan.goal || branchName;
    if (plan.id !== undefined && plan.id !== null && String(plan.id).trim().length > 0) {
      return `start plan ${plan.id}: ${title}`;
    }
    return `start ${title}`;
  } catch {
    return `start ${branchName}`;
  }
}

async function checkoutWorkspaceBranch(
  workspacePath: string,
  branchName: string,
  isJj: boolean
): Promise<{ success: boolean; error?: string }> {
  log(`Checking out branch "${branchName}" in workspace...`);

  if (isJj) {
    const trackResult = await spawnAndLogOutput(['jj', 'bookmark', 'track', branchName], {
      cwd: workspacePath,
      quiet: true,
    });
    if (trackResult.exitCode !== 0) {
      const trackOutput = `${trackResult.stderr}\n${trackResult.stdout}`.trim();
      if (!isMissingJjBookmarkError(trackOutput)) {
        return {
          success: false,
          error: `Failed to track branch "${branchName}" in workspace: ${trackResult.stderr}`,
        };
      }

      log(`Remote bookmark "${branchName}" not found; reusing local bookmark in workspace.`);
    }

    const newResult = await switchJjRevision(workspacePath, branchName);
    if (newResult.exitCode !== 0) {
      return {
        success: false,
        error: `Failed to check out branch "${branchName}" in workspace: ${newResult.stderr}`,
      };
    }

    const bookmarkResult = await spawnAndLogOutput(['jj', 'bookmark', 'set', branchName], {
      cwd: workspacePath,
    });
    if (bookmarkResult.exitCode !== 0) {
      return {
        success: false,
        error: `Failed to set branch "${branchName}" in workspace: ${bookmarkResult.stderr}`,
      };
    }

    return { success: true };
  }

  const checkoutResult = await spawnAndLogOutput(['git', 'checkout', branchName], {
    cwd: workspacePath,
  });
  if (checkoutResult.exitCode !== 0) {
    return {
      success: false,
      error: `Failed to check out branch "${branchName}" in workspace: ${checkoutResult.stderr}`,
    };
  }

  return { success: true };
}

async function fastForwardWorkspaceBranchFromRemote(
  workspacePath: string,
  branchName: string,
  isJj: boolean
): Promise<boolean> {
  const pullResult = isJj
    ? await spawnAndLogOutput(['jj', 'bookmark', 'track', branchName, '--remote', 'origin'], {
        cwd: workspacePath,
        quiet: true,
      })
    : await spawnAndLogOutput(['git', 'pull', '--ff-only', 'origin', branchName], {
        cwd: workspacePath,
        quiet: true,
      });

  if (pullResult.exitCode !== 0) {
    log(`Note: Could not fast-forward "${branchName}" from remote (may not exist remotely yet)`);
    return false;
  }

  return true;
}

async function forceAlignWorkspaceBranchToRemote(
  workspacePath: string,
  branchName: string,
  isJj: boolean
): Promise<{ success: boolean; error?: string }> {
  if (isJj) {
    const trackResult = await spawnAndLogOutput(
      ['jj', 'bookmark', 'track', branchName, '--remote', 'origin'],
      {
        cwd: workspacePath,
        quiet: true,
      }
    );
    if (trackResult.exitCode !== 0) {
      return {
        success: false,
        error: `Failed to align bookmark "${branchName}" with origin: ${trackResult.stderr}`,
      };
    }

    return { success: true };
  }

  const resetResult = await spawnAndLogOutput(['git', 'reset', '--hard', `origin/${branchName}`], {
    cwd: workspacePath,
  });
  if (resetResult.exitCode !== 0) {
    return {
      success: false,
      error: `Failed to reset branch "${branchName}" to origin/${branchName}: ${resetResult.stderr}`,
    };
  }

  return { success: true };
}

async function syncWorkspaceBranchFromRemote(
  workspacePath: string,
  branchName: string,
  isJj: boolean
): Promise<{ success: boolean; error?: string }> {
  const fastForwarded = await fastForwardWorkspaceBranchFromRemote(workspacePath, branchName, isJj);
  if (fastForwarded) {
    return { success: true };
  }

  log(`Forcing "${branchName}" to match origin after fast-forward failed...`);
  return forceAlignWorkspaceBranchToRemote(workspacePath, branchName, isJj);
}

type BaseBranchSource = 'plan' | 'basePlan' | 'parent';

/**
 * Resolves the base branch to use, falling back to trunk when a soft-derived
 * base (parent/basePlan) no longer exists.
 */
async function resolveBaseBranchWithTrunkFallback(
  workspacePath: string,
  baseBranch: string,
  isJj: boolean,
  hasRemote: boolean | null,
  allowOffline: boolean,
  baseBranchSource?: BaseBranchSource
): Promise<{ success: true; baseBranch: string } | { success: false; error: string }> {
  const trunkBranch = await getTrunkBranch(workspacePath);
  if (baseBranch === trunkBranch) {
    return { success: true, baseBranch };
  }

  const localBaseExists = await branchExists(workspacePath, baseBranch, isJj);
  let remoteBaseExists: boolean;
  if ((baseBranchSource === 'basePlan' || baseBranchSource === 'parent') && hasRemote !== false) {
    try {
      remoteBaseExists = await remoteBranchExistsOnOrigin(workspacePath, baseBranch);
    } catch (error) {
      if (!allowOffline && hasRemote !== null) {
        return {
          success: false,
          error: `Failed to verify ${baseBranchSource} branch "${baseBranch}" on origin: ${String(error)}`,
        };
      }
      log(
        `Warning: Failed to verify ${baseBranchSource} branch "${baseBranch}" on origin (continuing in offline mode): ${String(error)}`
      );
      remoteBaseExists = await remoteBranchExists(workspacePath, baseBranch, isJj);
    }
  } else {
    remoteBaseExists = await remoteBranchExists(workspacePath, baseBranch, isJj);
  }

  // Soft-derived bases (parent/basePlan) should collapse to trunk once the
  // remote branch is gone. Copy-based workspaces may still have a stale
  // local branch from the source checkout, so don't let that local ref win
  // when a remote exists and fresh remote refs say the base is missing.
  if (!remoteBaseExists && (hasRemote || !localBaseExists)) {
    log(
      `Base branch "${baseBranch}" does not exist; falling back to trunk branch "${trunkBranch}".`
    );
    return { success: true, baseBranch: trunkBranch };
  }

  return { success: true, baseBranch };
}

async function createLocalWorkspaceBranch(
  workspacePath: string,
  baseBranch: string,
  branchName: string,
  isJj: boolean,
  hasRemote: boolean | null,
  allowOffline: boolean,
  updateBaseFromRemote: boolean,
  fallbackToTrunkOnMissingBase = false,
  baseBranchSource?: BaseBranchSource
): Promise<{ success: boolean; error?: string }> {
  let effectiveBaseBranch = baseBranch;
  if (fallbackToTrunkOnMissingBase) {
    const resolved = await resolveBaseBranchWithTrunkFallback(
      workspacePath,
      baseBranch,
      isJj,
      hasRemote,
      allowOffline,
      baseBranchSource
    );
    if (!resolved.success) {
      return resolved;
    }
    effectiveBaseBranch = resolved.baseBranch;
  }

  const baseResult = await checkoutAndUpdateBaseBranch(
    workspacePath,
    effectiveBaseBranch,
    isJj,
    hasRemote,
    allowOffline,
    updateBaseFromRemote
  );
  if (!baseResult.success) {
    return baseResult;
  }

  log(`Creating new branch "${branchName}"...`);
  const createBranchResult = isJj
    ? await spawnAndLogOutput(['jj', 'bookmark', 'set', branchName], {
        cwd: workspacePath,
      })
    : await spawnAndLogOutput(['git', 'checkout', '-b', branchName], {
        cwd: workspacePath,
      });

  if (createBranchResult.exitCode !== 0) {
    return {
      success: false,
      error: `Failed to create branch "${branchName}": ${createBranchResult.stderr}`,
    };
  }

  return { success: true };
}

/**
 * Creates a new workspace for a task based on the provided configuration
 * @param mainRepoRoot The git root of the main repository
 * @param taskId Unique identifier for the task
 * @param originalPlanFilePath Absolute path to the original plan file (optional)
 * @param config Configuration for tim
 * @param options Additional options for workspace creation
 * @returns A Workspace object if successful, null otherwise
 */
export async function createWorkspace(
  mainRepoRoot: string,
  taskId: string,
  originalPlanFilePath: string | undefined,
  config: TimConfig,
  options?: {
    branchName?: string;
    planData?: PlanSchema;
    fromBranch?: string;
    targetDir?: string;
    /** Suffix for the default clone directory, independent of the workspace task ID. */
    directorySuffix?: string;
    workspaceType?: WorkspaceType;
    createBranch?: boolean;
    fallbackToTrunkOnMissingBase?: boolean;
    baseBranchSource?: 'plan' | 'basePlan' | 'parent';
  }
): Promise<Workspace | null> {
  // A directory project has no Git repository to clone. Check before any directory or DB work.
  await assertLocationSupportsGit(mainRepoRoot, 'workspace creation');

  // Check if workspace creation is enabled in the config
  if (!config.workspaceCreation) {
    log('Workspace creation not enabled in config');
    return null;
  }

  log('Creating workspace...');

  const workspaceConfig = config.workspaceCreation;
  const cloneMethod = workspaceConfig.cloneMethod || 'git';
  const isCopyMethod = cloneMethod === 'cp' || cloneMethod === 'cow' || cloneMethod === 'mac-cow';
  const isCowMethod = cloneMethod === 'cow' || cloneMethod === 'mac-cow';
  const extraCopyGlobs = workspaceConfig.copyAdditionalGlobs;

  // Validate required parameters for each clone method
  let repositoryUrl = workspaceConfig.repositoryUrl;
  let sourceDirectory = workspaceConfig.sourceDirectory;

  if (cloneMethod === 'git') {
    // For git method, infer repository URL if not provided
    if (!repositoryUrl) {
      try {
        const { exitCode, stdout, stderr } = await spawnAndLogOutput(
          ['git', 'remote', 'get-url', 'origin'],
          { cwd: mainRepoRoot }
        );

        if (exitCode !== 0 || !stdout.trim()) {
          const identity = await getRepositoryIdentity({ cwd: mainRepoRoot });
          if (identity.remoteUrl) {
            log(`Failed to infer repository URL from origin remote: ${stderr}`);
            return null;
          }

          repositoryUrl = mainRepoRoot;
          log(`Using local repository as clone source: ${repositoryUrl}`);
        } else {
          repositoryUrl = stdout.trim();
          log(`Inferred repository URL: ${repositoryUrl}`);
        }
      } catch (error) {
        log(`Error getting repository URL: ${String(error)}`);
        return null;
      }
    }
  } else if (isCopyMethod) {
    // For filesystem copy methods, default to primary workspace or mainRepoRoot if source directory not specified
    if (!sourceDirectory) {
      // Check if there's a primary workspace for this repository we can use as the source
      try {
        const identity = await getRepositoryIdentity({ cwd: mainRepoRoot });
        const primaryWorkspace = findPrimaryWorkspaceForRepository(identity.repositoryId);
        if (primaryWorkspace) {
          sourceDirectory = primaryWorkspace.workspacePath;
          log(`Using primary workspace as source directory: ${sourceDirectory}`);
        }
      } catch {
        // Failed to resolve repository identity, fall through to mainRepoRoot
      }

      if (!sourceDirectory) {
        sourceDirectory = mainRepoRoot;
        log(`Using main repository root as source directory: ${sourceDirectory}`);
      }
    } else {
      // Resolve source directory path if one was explicitly provided
      if (!path.isAbsolute(sourceDirectory)) {
        sourceDirectory = path.resolve(mainRepoRoot, sourceDirectory);
      }
    }

    // Check if source directory exists
    try {
      const stats = await fs.stat(sourceDirectory);
      if (!stats.isDirectory()) {
        log(`Source path is not a directory: ${sourceDirectory}`);
        return null;
      }
    } catch {
      log(`Source directory does not exist: ${sourceDirectory}`);
      return null;
    }

    // For copy methods, try to infer repository URL for git remote setup (optional)
    if (!repositoryUrl) {
      try {
        const { exitCode, stdout } = await spawnAndLogOutput(
          ['git', 'remote', 'get-url', 'origin'],
          { cwd: sourceDirectory }
        );

        if (exitCode === 0 && stdout.trim()) {
          repositoryUrl = stdout.trim();
          log(`Inferred repository URL from source directory: ${repositoryUrl}`);
        }
      } catch {
        // It's okay if we can't infer the repository URL for copy methods
        log(`Could not infer repository URL from source directory (this is not an error)`);
      }
    }
  } else {
    log(`Unknown clone method: ${cloneMethod as string}`);
    return null;
  }

  // Step 2: Determine clone location
  const cloneLocation =
    workspaceConfig.cloneLocation ?? getDefaultWorkspaceCloneLocation(mainRepoRoot);

  // If relative, resolve against mainRepoRoot
  const cloneLocationBase = path.isAbsolute(cloneLocation)
    ? cloneLocation
    : path.resolve(mainRepoRoot, cloneLocation);

  // Ensure the base clone directory exists
  try {
    await fs.mkdir(cloneLocationBase, { recursive: true });
  } catch (error) {
    log(`Error creating clone location directory: ${String(error)}`);
    return null;
  }

  // Step 3: Construct the target directory path
  let targetClonePath: string;
  if (options?.targetDir) {
    // If targetDir is provided, use it (absolute or relative to cloneLocationBase)
    targetClonePath = path.isAbsolute(options.targetDir)
      ? options.targetDir
      : path.join(cloneLocationBase, options.targetDir);
  } else {
    // Default: Extract repo name from URL or source directory
    let repoName: string;
    if (cloneMethod === 'git' && repositoryUrl) {
      repoName =
        repositoryUrl
          .split('/')
          .pop()
          ?.replace(/\.git$/, '') || 'repo';
    } else if (sourceDirectory) {
      repoName = path.basename(sourceDirectory);
    } else {
      repoName = 'workspace';
    }
    targetClonePath = path.join(
      cloneLocationBase,
      `${repoName}-${options?.directorySuffix ?? taskId}`
    );
  }

  // Step 4: Clone/copy the repository using the selected method
  let cloneSuccess = false;
  if (cloneMethod === 'git' && repositoryUrl) {
    cloneSuccess = await cloneWithGit(repositoryUrl, targetClonePath, mainRepoRoot);
  } else if (cloneMethod === 'cp' && sourceDirectory) {
    cloneSuccess = await cloneWithCp(sourceDirectory, targetClonePath, extraCopyGlobs);
  } else if (isCowMethod && sourceDirectory) {
    cloneSuccess = await cloneWithCow(sourceDirectory, targetClonePath, extraCopyGlobs);
  }

  if (!cloneSuccess) {
    return null;
  }

  // Step 5: Set up git remote for copy methods
  if (isCopyMethod && repositoryUrl) {
    await setupGitRemote(targetClonePath, repositoryUrl);
  }

  // Detect VCS type by checking for .jj directory in the new workspace.
  const jjPath = path.join(targetClonePath, '.jj');
  let isJj = false;
  try {
    const stats = await fs.stat(jjPath);
    isJj = stats.isDirectory();
  } catch {
    // Not a jj repository
  }

  const allowOffline = process.env.ALLOW_OFFLINE === 'true' || process.env.ALLOW_OFFLINE === '1';
  const hasRemote = await (async (): Promise<boolean> => {
    if (isJj) {
      const remoteList = await spawnAndLogOutput(['jj', 'git', 'remote', 'list'], {
        cwd: targetClonePath,
      });
      return remoteList.exitCode === 0 && remoteList.stdout.trim().length > 0;
    }

    const remoteCheck = await spawnAndLogOutput(['git', 'remote', 'get-url', 'origin'], {
      cwd: targetClonePath,
    });
    return remoteCheck.exitCode === 0;
  })();

  const branchName = options?.branchName ?? taskId;
  const shouldCreateBranch = options?.createBranch ?? workspaceConfig.createBranch ?? true;
  const planFilePathInWorkspace = originalPlanFilePath
    ? path.join(targetClonePath, path.relative(mainRepoRoot, originalPlanFilePath))
    : undefined;

  // Step 6: Check out an existing remote branch in the workspace, or create a new local branch.
  // checkedOutRemoteBranch is true when any existing branch (local or remote) was reused
  // rather than a fresh branch being created. Used by callers to determine branchCreatedDuringSetup.
  let checkedOutRemoteBranch = false;
  try {
    if (shouldCreateBranch) {
      let copiedWorkspaceFetchSucceeded = false;
      if (isCopyMethod) {
        const fetchResult = await fetchInWorkspace(targetClonePath, isJj, hasRemote, allowOffline);
        if (!fetchResult.success) {
          log(fetchResult.error ?? 'Failed to fetch in new workspace');
          await fs.rm(targetClonePath, { recursive: true, force: true }).catch(() => {});
          return null;
        }
        copiedWorkspaceFetchSucceeded = fetchResult.fetchSucceeded ?? false;
      }

      const remoteExists = await remoteBranchExists(targetClonePath, branchName, isJj);
      let localExists = await branchExists(targetClonePath, branchName, isJj);

      // Delete stale local-only branches inherited from the primary workspace copy.
      // Only safe when remote refs are fresh or there is no remote at all.
      // In offline mode with a remote, the branch might legitimately exist only locally.
      const canTrustRemoteRefs = copiedWorkspaceFetchSucceeded || !hasRemote;
      if (localExists && !remoteExists && canTrustRemoteRefs) {
        const deleteResult = await deleteLocalBranch(targetClonePath, branchName, isJj);
        if (!deleteResult.success) {
          log(
            deleteResult.error ??
              `Failed to delete inherited local branch "${branchName}" in new workspace`
          );
          await fs.rm(targetClonePath, { recursive: true, force: true }).catch(() => {});
          return null;
        }
        localExists = false;
      }

      checkedOutRemoteBranch = remoteExists || localExists;
      let branchResult;

      if (remoteExists) {
        if (isJj) {
          // For JJ with remote branches: align bookmark to remote version, then create working copy.
          // Don't use checkoutWorkspaceBranch — it moves the bookmark to @.
          const trackResult = await spawnAndLogOutput(['jj', 'bookmark', 'track', branchName], {
            cwd: targetClonePath,
            quiet: true,
          });
          if (
            trackResult.exitCode !== 0 &&
            !isMissingJjBookmarkError(`${trackResult.stderr}\n${trackResult.stdout}`.trim())
          ) {
            branchResult = {
              success: false,
              error: `Failed to track bookmark "${branchName}": ${trackResult.stderr}`,
            };
          } else {
            const setResult = await spawnAndLogOutput(
              [
                'jj',
                'bookmark',
                'set',
                '--allow-backwards',
                branchName,
                '-r',
                `${branchName}@origin`,
              ],
              { cwd: targetClonePath, quiet: true }
            );
            if (setResult.exitCode !== 0) {
              branchResult = {
                success: false,
                error: `Failed to set bookmark "${branchName}" to remote version: ${setResult.stderr}`,
              };
            } else {
              const newResult = await switchJjRevision(targetClonePath, branchName);
              branchResult =
                newResult.exitCode === 0
                  ? { success: true }
                  : {
                      success: false,
                      error: `Failed to check out existing bookmark "${branchName}": ${newResult.stderr}`,
                    };
            }
          }
        } else {
          branchResult = await checkoutWorkspaceBranch(targetClonePath, branchName, isJj);
        }
        if (branchResult.success) {
          const fastForwarded = await fastForwardWorkspaceBranchFromRemote(
            targetClonePath,
            branchName,
            isJj
          );
          if (!fastForwarded && localExists) {
            log(
              `Preserving inherited local branch "${branchName}" in new workspace after fast-forward failed.`
            );
          }
        }
      } else {
        if (localExists) {
          branchResult = await checkoutWorkspaceBranch(targetClonePath, branchName, isJj);
        } else {
          branchResult = await createLocalWorkspaceBranch(
            targetClonePath,
            options?.fromBranch ?? (await getTrunkBranch(targetClonePath)),
            branchName,
            isJj,
            hasRemote,
            allowOffline,
            Boolean(options?.fromBranch && hasRemote),
            options?.fallbackToTrunkOnMissingBase ?? false,
            options?.baseBranchSource
          );
        }
      }

      if (!branchResult.success) {
        log(branchResult.error ?? `Failed to prepare branch "${branchName}" in new workspace`);
        try {
          await fs.rm(targetClonePath, { recursive: true, force: true });
        } catch {
          // Ignore cleanup errors
        }
        return null;
      }
    } else if (options?.fromBranch) {
      log(`Checking out base branch "${options.fromBranch}"`);
      const checkoutResult = isJj
        ? await switchJjBaseBranch(targetClonePath, options.fromBranch)
        : await spawnAndLogOutput(['git', 'checkout', options.fromBranch], {
            cwd: targetClonePath,
          });

      if (checkoutResult.exitCode !== 0) {
        log(`Failed to checkout base branch "${options.fromBranch}": ${checkoutResult.stderr}`);
        try {
          await fs.rm(targetClonePath, { recursive: true, force: true });
        } catch {
          // Ignore cleanup errors
        }
        return null;
      }
    }
  } catch (error) {
    log(`Error checking out workspace branch: ${String(error)}`);
    await fs.rm(targetClonePath, { recursive: true, force: true }).catch(() => {});
    return null;
  }

  try {
    await mergeWorkspaceDotEnv(targetClonePath, config.lifecycle?.env);
  } catch (error) {
    log(`Failed to update workspace .env file: ${String(error)}`);
    await fs.rm(targetClonePath, { recursive: true, force: true }).catch(() => {});
    return null;
  }

  // Step 7: Run post-clone commands if specified
  if (workspaceConfig.postCloneCommands?.length) {
    log('Running post-clone commands');

    for (const commandConfig of workspaceConfig.postCloneCommands) {
      // Add task-specific environment variables to the command config
      // Note: We don't resolve workingDirectory here, as executePostApplyCommand
      // will resolve it against targetClonePath. This is documented in its implementation.
      const envVars: Record<string, string> = {
        ...commandConfig.env,
        LLMUTILS_TASK_ID: taskId, // This is the workspace ID
      };
      if (planFilePathInWorkspace) {
        // Check the variable holding the copied plan's path
        envVars.LLMUTILS_PLAN_FILE_PATH = planFilePathInWorkspace;
      }

      const commandWithEnv: PostApplyCommand = {
        ...commandConfig,
        env: envVars,
      };

      log(`Running post-clone command: "${commandConfig.title || commandConfig.command}"`);

      // Execute the command using executePostApplyCommand with targetClonePath as the git root
      // Note: workingDirectory will be resolved against targetClonePath by executePostApplyCommand
      const success = await executePostApplyCommand(commandWithEnv, targetClonePath, false, {
        timEnvironment: {
          environment: config.environment,
          context: buildWorkspaceCommandEnvironmentContext({
            repoPath: mainRepoRoot,
            workspaceId: taskId,
            workspaceName: taskId,
            workspacePath: targetClonePath,
            planFilePath: planFilePathInWorkspace,
            branch: shouldCreateBranch ? branchName : undefined,
            planData: options?.planData,
          }),
        },
      });

      if (!success && !commandConfig.allowFailure) {
        log(`Post-clone command failed and failure is not allowed. Cleaning up workspace.`);
        // Clean up the clone
        try {
          await fs.rm(targetClonePath, { recursive: true, force: true });
        } catch (error) {
          // Ignore cleanup errors
          log(`Note: Failed to clean up workspace directory: ${String(error)}`);
        }
        return null;
      }
    }
  }

  debugLog(`Successfully created workspace at ${targetClonePath}`);

  // Create workspace object
  const workspace: Workspace = {
    path: targetClonePath,
    originalPlanFilePath,
    planFilePathInWorkspace,
    taskId,
    checkedOutRemoteBranch,
  };

  // Record the workspace for the project of the source repository. The clone of a repository
  // without an origin remote has no remote (or a filesystem-path remote) of its own, so its
  // identity comes from the source; its workspace row then lets lookups in the clone find the
  // source project.
  const identity = await getRepositoryIdentity({ cwd: mainRepoRoot });

  // Build description from plan data if available
  const description = options?.planData ? buildDescriptionFromPlan(options.planData) : undefined;

  const db = getDatabase();
  const repositoryId = resolveProjectRepositoryIdForCurrentProcess(identity.repositoryId);
  const project =
    repositoryId === identity.repositoryId
      ? getOrCreateProjectForIdentity(db, identity, { origin: 'discovered' })
      : getOrCreateProject(db, repositoryId, {
          origin: 'discovered',
          kind: identity.isGitRepository ? 'repository' : 'directory',
          remoteUrl: identity.remoteUrl,
          lastGitRoot: identity.gitRoot,
        });
  const workspaceRow = recordWorkspace(db, {
    projectId: project.id,
    taskId,
    originalPlanFilePath,
    workspacePath: targetClonePath,
    name: taskId,
    description,
    branch: shouldCreateBranch ? branchName : undefined,
    planId: options?.planData?.id ? String(options.planData.id) : null,
    planTitle: options?.planData?.title || options?.planData?.goal || null,
    workspaceType: options?.workspaceType,
  });
  setWorkspaceIssues(db, workspaceRow.id, options?.planData?.issue ?? []);

  // Acquire lock for the workspace
  try {
    const lockInfo = await WorkspaceLock.acquireLock(
      targetClonePath,
      `tim agent --workspace ${taskId}`
    );
    WorkspaceLock.setupCleanupHandlers(targetClonePath, lockInfo.type);
  } catch (error) {
    log(`Warning: Failed to acquire workspace lock: ${String(error)}`);
    // Continue without lock - this isn't fatal
  }

  // Return the workspace information
  return workspace;
}

/**
 * Checks if a branch/bookmark exists in the repository.
 * Supports both Git and Jujutsu repositories.
 *
 * @param workspacePath - Path to the workspace
 * @param branchName - Name of the branch to check
 * @param isJj - Whether the workspace uses Jujutsu
 * @returns true if the branch exists, false otherwise
 */
async function branchExists(
  workspacePath: string,
  branchName: string,
  isJj: boolean
): Promise<boolean> {
  if (isJj) {
    // For jj, check if the bookmark exists
    const result = await spawnAndLogOutput(['jj', 'bookmark', 'list', branchName], {
      cwd: workspacePath,
      quiet: true,
    });
    if (result.exitCode !== 0) {
      return false;
    }
    // Each line starts with the bookmark name followed by space or colon
    const lines = result.stdout.split('\n');
    for (const line of lines) {
      const name = line.split(/[\s:]/)[0];
      if (name === branchName) {
        return true;
      }
    }
    return false;
  } else {
    // For git, use rev-parse --verify with refs/heads/ to check only local branches
    const result = await spawnAndLogOutput(
      ['git', 'rev-parse', '--verify', `refs/heads/${branchName}`],
      {
        cwd: workspacePath,
        quiet: true,
      }
    );
    return result.exitCode === 0;
  }
}

/**
 * Checks if a branch/bookmark exists on the remote.
 * Supports both Git and Jujutsu repositories.
 *
 * @param workspacePath - Path to the workspace
 * @param branchName - Name of the branch to check
 * @param isJj - Whether the workspace uses Jujutsu
 * @param remoteName - Name of the remote (default: 'origin')
 * @returns true if the branch exists on the remote, false otherwise
 */
async function remoteBranchExists(
  workspacePath: string,
  branchName: string,
  isJj: boolean,
  remoteName = 'origin'
): Promise<boolean> {
  if (isJj) {
    const result = await spawnAndLogOutput(['jj', 'bookmark', 'list', '--all', branchName], {
      cwd: workspacePath,
      quiet: true,
    });
    if (result.exitCode !== 0) {
      return false;
    }
    const lines = result.stdout.split('\n');
    for (const line of lines) {
      // Skip lines indicating the bookmark is not yet on the remote
      if (line.includes('(not created yet)')) {
        continue;
      }
      const name = line.trimStart().split(/[\s:]/)[0];
      if (name === `${branchName}@${remoteName}`) {
        return true;
      }

      if (name === `@${remoteName}`) {
        return true;
      }
    }
    return false;
  } else {
    const result = await spawnAndLogOutput(
      ['git', 'rev-parse', '--verify', `refs/remotes/${remoteName}/${branchName}`],
      {
        cwd: workspacePath,
        quiet: true,
      }
    );
    return result.exitCode === 0;
  }
}

/**
 * Finds a unique branch name by appending suffixes (-2, -3, etc.) if the name already exists.
 * Supports both Git and Jujutsu repositories.
 *
 * @param workspacePath - Path to the workspace
 * @param baseName - Base name for the branch
 * @param isJj - Whether the workspace uses Jujutsu
 * @param options - Optional settings. When checkRemote is true, also checks remote refs for conflicts.
 * @returns A unique branch name (may include suffix)
 */
export async function findUniqueBranchName(
  workspacePath: string,
  baseName: string,
  isJj: boolean,
  options?: { checkRemote?: boolean }
): Promise<string> {
  let candidate = baseName;
  let suffix = 2;

  while (
    (await branchExists(workspacePath, candidate, isJj)) ||
    (options?.checkRemote && (await remoteBranchExists(workspacePath, candidate, isJj)))
  ) {
    candidate = `${baseName}-${suffix}`;
    suffix++;
    // Safety limit to prevent infinite loops
    if (suffix > 100) {
      throw new Error(`Could not find unique branch name after 100 attempts, base: ${baseName}`);
    }
  }

  if (candidate !== baseName) {
    log(`Branch "${baseName}" already exists, using "${candidate}" instead`);
  }

  return candidate;
}

export async function findUniqueRemoteBranchName(
  workspacePath: string,
  baseName: string,
  isJj: boolean
): Promise<string> {
  let candidate = baseName;
  let suffix = 2;

  while (await remoteBranchExists(workspacePath, candidate, isJj)) {
    candidate = `${baseName}-${suffix}`;
    suffix++;
    if (suffix > 100) {
      throw new Error(
        `Could not find unique remote branch name after 100 attempts, base: ${baseName}`
      );
    }
  }

  if (candidate !== baseName) {
    log(`Branch "${baseName}" already exists on remote, using "${candidate}" instead`);
  }

  return candidate;
}

export async function deleteLocalBranch(
  workspacePath: string,
  branchName: string,
  isJj: boolean,
  restoreBranch?: string
): Promise<{ success: boolean; error?: string }> {
  const trunkBranch = restoreBranch ?? (await getTrunkBranch(workspacePath));

  if (branchName === trunkBranch) {
    return {
      success: false,
      error: `Refusing to delete trunk branch "${branchName}"`,
    };
  }

  if (isJj) {
    const restoreRevision = (await remoteBranchExists(workspacePath, trunkBranch, true))
      ? `${trunkBranch}@origin`
      : trunkBranch;
    const restoreResult = await switchJjRevision(workspacePath, restoreRevision);
    if (restoreResult.exitCode !== 0) {
      return {
        success: false,
        error: `Failed to restore jj workspace to "${restoreRevision}": ${restoreResult.stderr}`,
      };
    }

    const deleteResult = await spawnAndLogOutput(['jj', 'bookmark', 'delete', branchName], {
      cwd: workspacePath,
      quiet: true,
    });
    if (deleteResult.exitCode !== 0) {
      return {
        success: false,
        error: deleteResult.stderr || deleteResult.stdout,
      };
    }
  } else {
    const checkoutResult = await spawnAndLogOutput(['git', 'checkout', trunkBranch], {
      cwd: workspacePath,
      quiet: true,
    });
    if (checkoutResult.exitCode !== 0) {
      return {
        success: false,
        error: `Failed to checkout "${trunkBranch}" before deleting branch: ${checkoutResult.stderr}`,
      };
    }

    const deleteResult = await spawnAndLogOutput(['git', 'branch', '-D', branchName], {
      cwd: workspacePath,
      quiet: true,
    });
    if (deleteResult.exitCode !== 0) {
      return {
        success: false,
        error: deleteResult.stderr || deleteResult.stdout,
      };
    }
  }

  return { success: true };
}

function isMissingJjBookmarkError(message: string): boolean {
  return /No such bookmark|Revision .* doesn't exist/i.test(message);
}

/**
 * Options for preparing an existing workspace for reuse.
 */
export interface PrepareWorkspaceOptions {
  /** Branch to checkout before creating new branch (default: auto-detect trunk) */
  baseBranch?: string;
  /** Name of new branch to create */
  branchName: string;
  /** Whether to create a new branch (default: true) */
  createBranch?: boolean;
  /** Whether to log when branch creation is intentionally skipped (default: true) */
  logSkippedBranchCreation?: boolean;
  /** Whether to force the checked-out base branch to the fetched remote tip when available */
  updateBaseFromRemote?: boolean;
  /** Use the trunk branch when `baseBranch` does not exist locally or on the remote */
  fallbackToTrunkOnMissingBase?: boolean;
  /** Where `baseBranch` came from; affects how its existence is checked */
  baseBranchSource?: BaseBranchSource;
  /**
   * After a successful fetch, reset a jj workspace to the remote state before branch
   * preparation: forget all local bookmarks, track again the bookmarks that match
   * `remotes.<name>.auto-track-bookmarks` and the trunk, and abandon all local-only commits.
   * For a Git workspace, move each local branch to its `origin/<branch>` and delete local
   * branches that are not on the remote. Has no effect when the fetch did not succeed.
   */
  resetToRemote?: boolean;
}

/**
 * Result from preparing an existing workspace.
 */
export interface PrepareWorkspaceResult {
  /** Whether the operation succeeded */
  success: boolean;
  /** Error message if operation failed */
  error?: string;
  /** The actual branch name used */
  actualBranchName?: string;
  /** Whether an existing local branch was reused (vs creating a new one) */
  reusedExistingBranch?: boolean;
  /** Whether the requested base branch was missing and the trunk branch was used instead */
  fellBackToTrunk?: boolean;
}

async function detectIsJj(dirPath: string): Promise<boolean> {
  try {
    const stats = await fs.stat(path.join(dirPath, '.jj'));
    return stats.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Fetch latest from remote in a workspace.
 */
async function fetchInWorkspace(
  workspacePath: string,
  isJj: boolean,
  hasRemote: boolean | null,
  allowOffline: boolean
): Promise<{ success: boolean; error?: string; fetchSucceeded?: boolean }> {
  if (hasRemote === false) {
    return { success: true, fetchSucceeded: false };
  }

  log(`Fetching latest changes in workspace...`);
  const fetchResult = isJj
    ? await spawnAndLogOutput(['jj', 'git', 'fetch'], { cwd: workspacePath })
    : await spawnAndLogOutput(['git', 'fetch', 'origin'], { cwd: workspacePath });

  if (fetchResult.exitCode !== 0) {
    if (allowOffline) {
      log(
        `Warning: Failed to fetch in workspace (continuing in offline mode): ${fetchResult.stderr}`
      );
      return { success: true, fetchSucceeded: false };
    } else {
      return {
        success: false,
        error: `Failed to fetch in workspace: ${fetchResult.stderr}`,
      };
    }
  }

  return { success: true, fetchSucceeded: true };
}

/**
 * Checks out a base branch in a workspace and optionally fast-forwards it
 * from the remote. Used by prepareExistingWorkspace in both the
 * "no branch creation" and "create branch locally" paths.
 */
async function checkoutAndUpdateBaseBranch(
  workspacePath: string,
  baseBranch: string,
  isJj: boolean,
  hasRemote: boolean | null,
  allowOffline: boolean,
  updateFromRemote: boolean
): Promise<{ success: boolean; error?: string }> {
  log(`Checking out base branch "${baseBranch}"...`);

  if (isJj) {
    // For JJ: track the remote bookmark first so that a local bookmark exists
    // before `jj new`. Without this, parent-derived base branches that exist
    // only as `baseBranch@origin` would fail to resolve.
    if (updateFromRemote && hasRemote !== false) {
      log(`Updating base branch "${baseBranch}" from remote...`);
      const trackResult = await spawnAndLogOutput(
        ['jj', 'bookmark', 'track', baseBranch, '--remote', 'origin'],
        { cwd: workspacePath, quiet: true }
      );
      const trackOutput = `${trackResult.stderr}\n${trackResult.stdout}`.trim();
      const remoteBookmarkMissing =
        trackResult.exitCode !== 0 && isMissingJjBookmarkError(trackOutput);

      if (trackResult.exitCode !== 0 && !remoteBookmarkMissing) {
        if (allowOffline) {
          log(
            `Warning: Failed to update base branch from remote (continuing in offline mode): ${trackResult.stderr}`
          );
        } else {
          return {
            success: false,
            error: `Failed to update base branch "${baseBranch}" from remote: ${trackResult.stderr}`,
          };
        }
      } else if (remoteBookmarkMissing) {
        log(`Remote bookmark "${baseBranch}" not found; using local base branch.`);
      } else {
        // Align local bookmark to the remote version. This resolves conflicts
        // when the local bookmark has diverged (e.g. after fetch advanced the
        // remote while the local copy was stale).
        const setResult = await spawnAndLogOutput(
          ['jj', 'bookmark', 'set', '--allow-backwards', baseBranch, '-r', `${baseBranch}@origin`],
          { cwd: workspacePath, quiet: true }
        );
        if (setResult.exitCode !== 0) {
          return {
            success: false,
            error: `Failed to align base branch "${baseBranch}" to remote: ${setResult.stderr}`,
          };
        }
      }
    }

    const checkoutResult = await switchJjBaseBranch(workspacePath, baseBranch);
    if (checkoutResult.exitCode !== 0) {
      return {
        success: false,
        error: `Failed to checkout base branch "${baseBranch}": ${checkoutResult.stderr}`,
      };
    }
  } else {
    const checkoutResult = await spawnAndLogOutput(['git', 'checkout', baseBranch], {
      cwd: workspacePath,
    });
    if (checkoutResult.exitCode !== 0) {
      return {
        success: false,
        error: `Failed to checkout base branch "${baseBranch}": ${checkoutResult.stderr}`,
      };
    }

    if (updateFromRemote && hasRemote !== false) {
      log(`Updating base branch "${baseBranch}" from remote...`);
      const updateBaseResult = await spawnAndLogOutput(
        ['git', 'pull', '--ff-only', 'origin', baseBranch],
        { cwd: workspacePath }
      );
      if (updateBaseResult.exitCode !== 0) {
        if (allowOffline) {
          log(
            `Warning: Failed to update base branch from remote (continuing in offline mode): ${updateBaseResult.stderr}`
          );
        } else {
          return {
            success: false,
            error: `Failed to update base branch "${baseBranch}" from remote: ${updateBaseResult.stderr}`,
          };
        }
      }
    }
  }

  return { success: true };
}

/**
 * Revset of the commits that a jj reset to the remote state abandons. It excludes the
 * ancestors of every working copy so that the new working copy and any other jj workspace
 * that shares this repository stay in place.
 */
const JJ_LOCAL_ONLY_COMMITS_REVSET = 'mutable() ~ ::remote_bookmarks() ~ ::working_copies()';

/**
 * Resets a jj workspace to match the fetched remote state.
 *
 * Call this only after a successful fetch. Unpushed local commits are abandoned; the
 * operation ID from before the reset is logged so that `jj op restore` can recover them.
 */
export async function resetJjWorkspaceToRemote(
  workspacePath: string
): Promise<{ success: boolean; error?: string }> {
  // Read the trunk before forgetting bookmarks, because trunk detection reads local bookmarks.
  const trunkBranch = await getTrunkBranch(workspacePath);
  const trunkRemoteRev = `${trunkBranch}@origin`;
  const trunkCheck = await spawnAndLogOutput(
    ['jj', 'log', '-r', trunkRemoteRev, '--no-graph', '-T', 'commit_id'],
    { cwd: workspacePath, quiet: true }
  );
  if (trunkCheck.exitCode !== 0) {
    log(
      `Warning: Remote trunk "${trunkRemoteRev}" not found; skipping reset of workspace to remote state.`
    );
    return { success: true };
  }

  const opResult = await spawnAndLogOutput(
    ['jj', 'op', 'log', '-n', '1', '--no-graph', '-T', 'id.short()'],
    { cwd: workspacePath, quiet: true }
  );
  const opIdBeforeReset = opResult.exitCode === 0 ? opResult.stdout.trim() : undefined;

  log('Resetting workspace to remote state...');

  const forgetCommand = ['jj', 'bookmark', 'forget', 'glob:*'];
  const forgetOptions = { cwd: workspacePath, quiet: true };
  let forgetResult = await spawnAndLogOutput(forgetCommand, forgetOptions);
  // A loose Git ref can disappear between listing and reading it. Rerun the import once.
  if (
    forgetResult.exitCode !== 0 &&
    forgetResult.stderr.includes('Failed to import refs from underlying Git repo') &&
    forgetResult.stderr.includes('Could not read reference') &&
    forgetResult.stderr.includes('No such file or directory')
  ) {
    log('A Git ref disappeared during import. Retrying the workspace bookmark reset.');
    forgetResult = await spawnAndLogOutput(forgetCommand, forgetOptions);
  }
  if (forgetResult.exitCode !== 0) {
    return {
      success: false,
      error: `Failed to forget local bookmarks: ${forgetResult.stderr}`,
    };
  }

  // `jj git fetch` applies auto-track rules only to remote bookmarks it has not seen before,
  // so apply them again here for the bookmarks that were just forgotten.
  const remoteList = await spawnAndLogOutput(['jj', 'git', 'remote', 'list'], {
    cwd: workspacePath,
    quiet: true,
  });
  const remoteNames =
    remoteList.exitCode === 0
      ? remoteList.stdout
          .split('\n')
          .map((line) => line.trim().split(/\s+/)[0])
          .filter((name): name is string => Boolean(name))
      : [];
  for (const remoteName of remoteNames) {
    const configResult = await spawnAndLogOutput(
      ['jj', 'config', 'get', `remotes.${remoteName}.auto-track-bookmarks`],
      { cwd: workspacePath, quiet: true }
    );
    const pattern = configResult.exitCode === 0 ? configResult.stdout.trim() : '';
    if (!pattern) {
      continue;
    }

    const trackResult = await spawnAndLogOutput(
      ['jj', 'bookmark', 'track', pattern, '--remote', `exact:${remoteName}`],
      { cwd: workspacePath, quiet: true }
    );
    if (trackResult.exitCode !== 0) {
      log(
        `Warning: Failed to track bookmarks matching "${pattern}" on remote "${remoteName}": ${trackResult.stderr}`
      );
    }
  }

  const trackTrunkResult = await spawnAndLogOutput(
    ['jj', 'bookmark', 'track', trunkBranch, '--remote', 'origin'],
    { cwd: workspacePath, quiet: true }
  );
  if (trackTrunkResult.exitCode !== 0) {
    return {
      success: false,
      error: `Failed to track trunk bookmark "${trunkRemoteRev}": ${trackTrunkResult.stderr}`,
    };
  }

  // Move the working copy off any leftover work so that the abandon step can remove it.
  const newResult = await switchJjRevision(workspacePath, trunkRemoteRev);
  if (newResult.exitCode !== 0) {
    return {
      success: false,
      error: `Failed to check out "${trunkRemoteRev}": ${newResult.stderr}`,
    };
  }

  const localOnlyResult = await spawnAndLogOutput(
    [
      'jj',
      'log',
      '-r',
      JJ_LOCAL_ONLY_COMMITS_REVSET,
      '--no-graph',
      '--color',
      'never',
      '-T',
      'change_id.short() ++ " " ++ commit_id.short() ++ " " ++ description.first_line() ++ "\\n"',
    ],
    { cwd: workspacePath, quiet: true }
  );
  if (localOnlyResult.exitCode !== 0) {
    return {
      success: false,
      error: `Failed to list local-only commits: ${localOnlyResult.stderr}`,
    };
  }

  const localOnlyCommits = localOnlyResult.stdout.trim();
  if (localOnlyCommits) {
    log(
      `Abandoning local-only commits${opIdBeforeReset ? ` (restore with \`jj op restore ${opIdBeforeReset}\`)` : ''}:\n${localOnlyCommits}`
    );
    const abandonResult = await spawnAndLogOutput(['jj', 'abandon', JJ_LOCAL_ONLY_COMMITS_REVSET], {
      cwd: workspacePath,
      quiet: true,
    });
    if (abandonResult.exitCode !== 0) {
      return {
        success: false,
        error: `Failed to abandon local-only commits: ${abandonResult.stderr}`,
      };
    }
  }

  return { success: true };
}

/**
 * Resets a Git workspace to match the fetched remote state.
 *
 * Call this only after a successful fetch, and after uncommitted changes are stashed.
 * HEAD is detached at the remote trunk. Each local branch that has a matching
 * `origin/<branch>` is moved to it, and each local branch without one is deleted. The old
 * commit of each changed branch is logged so that the work can be recovered.
 */
export async function resetGitWorkspaceToRemote(
  workspacePath: string
): Promise<{ success: boolean; error?: string }> {
  const trunkBranch = await getTrunkBranch(workspacePath);
  const trunkRemoteRef = `refs/remotes/origin/${trunkBranch}`;
  const trunkCheck = await spawnAndLogOutput(
    ['git', 'rev-parse', '--verify', '--quiet', trunkRemoteRef],
    { cwd: workspacePath, quiet: true }
  );
  if (trunkCheck.exitCode !== 0) {
    log(
      `Warning: Remote trunk "origin/${trunkBranch}" not found; skipping reset of workspace to remote state.`
    );
    return { success: true };
  }

  const branchList = await spawnAndLogOutput(
    ['git', 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads'],
    { cwd: workspacePath, quiet: true }
  );
  if (branchList.exitCode !== 0) {
    return {
      success: false,
      error: `Failed to list local branches: ${branchList.stderr}`,
    };
  }

  const remoteList = await spawnAndLogOutput(
    ['git', 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes/origin'],
    { cwd: workspacePath, quiet: true }
  );
  if (remoteList.exitCode !== 0) {
    return {
      success: false,
      error: `Failed to list remote branches: ${remoteList.stderr}`,
    };
  }
  const remoteCommits = new Map<string, string>();
  for (const line of remoteList.stdout.split('\n')) {
    const [ref, commit] = line.trim().split(' ');
    if (ref && commit) {
      remoteCommits.set(ref.slice('refs/remotes/origin/'.length), commit);
    }
  }

  log('Resetting workspace to remote state...');

  // Detach HEAD so that every local branch can be moved or deleted.
  const detachResult = await spawnAndLogOutput(
    ['git', 'checkout', '--detach', `origin/${trunkBranch}`],
    { cwd: workspacePath, quiet: true }
  );
  if (detachResult.exitCode !== 0) {
    return {
      success: false,
      error: `Failed to check out "origin/${trunkBranch}": ${detachResult.stderr}`,
    };
  }

  // The checkout can expose files that the previous branch ignored.
  try {
    const stashMessage = await stashUncommittedGitChanges(
      workspacePath,
      'leftover files exposed by workspace reset'
    );
    if (stashMessage) {
      log(`Stashed leftover files: "${stashMessage}". Use \`git stash list\` to find them.`);
    }
  } catch (error) {
    return { success: false, error: String(error) };
  }

  const changedBranches: string[] = [];
  for (const line of branchList.stdout.split('\n')) {
    const [branch, localCommit] = line.trim().split(' ');
    if (!branch || !localCommit) {
      continue;
    }

    const remoteCommit = remoteCommits.get(branch);
    if (remoteCommit === localCommit) {
      continue;
    }

    const result = remoteCommit
      ? await spawnAndLogOutput(['git', 'branch', '--force', branch, `origin/${branch}`], {
          cwd: workspacePath,
          quiet: true,
        })
      : await spawnAndLogOutput(['git', 'branch', '--delete', '--force', branch], {
          cwd: workspacePath,
          quiet: true,
        });
    if (result.exitCode !== 0) {
      log(`Warning: Failed to reset local branch "${branch}" to remote state: ${result.stderr}`);
      continue;
    }
    changedBranches.push(
      `${branch} ${localCommit.slice(0, 12)} (${remoteCommit ? 'moved to remote' : 'deleted, not on remote'})`
    );
  }

  if (changedBranches.length > 0) {
    log(
      `Reset local branches to remote state. Earlier commits, for recovery:\n${changedBranches.join('\n')}`
    );
  }

  return { success: true };
}

/**
 * Prepares an existing workspace for reuse by fetching, checking out base branch,
 * and creating a new working branch.
 *
 * This function:
 * 1. Detects VCS type (git vs jj)
 * 2. Fetches latest from remote in the execution workspace
 * 3. Determines the base branch
 * 4. Deletes stale local-only branches (local exists, remote missing) when remote refs are fresh
 * 5. Reuses existing remote/local branch when available
 * 6. Creates the branch locally in workspacePath when it doesn't exist
 *
 * @param workspacePath - Absolute path to the workspace
 * @param options - Options including base branch and new branch name
 * @returns Result indicating success/failure and actual branch name used
 */
export async function prepareExistingWorkspace(
  workspacePath: string,
  options: PrepareWorkspaceOptions
): Promise<PrepareWorkspaceResult> {
  const workspaceIsJj = await detectIsJj(workspacePath);
  const allowOffline = process.env.ALLOW_OFFLINE === 'true' || process.env.ALLOW_OFFLINE === '1';

  const logMissingRemote = () => {
    log('Warning: No remote configured; skipping fetch.');
  };

  const isMissingRemoteError = (message: string) => {
    return /no such remote|no remotes configured|unknown remote/i.test(message);
  };

  // Step 1: Fetch latest from remote in the execution workspace
  let hasRemote: boolean | null = null;
  if (workspaceIsJj) {
    const remoteList = await spawnAndLogOutput(['jj', 'git', 'remote', 'list'], {
      cwd: workspacePath,
    });
    if (remoteList.exitCode === 0) {
      hasRemote = remoteList.stdout.trim().length > 0;
    }
  } else {
    const remoteCheck = await spawnAndLogOutput(['git', 'remote', 'get-url', 'origin'], {
      cwd: workspacePath,
    });
    hasRemote = remoteCheck.exitCode === 0;
  }

  // Track whether we have fresh remote data — stale-branch deletion is only safe
  // when remote refs are known to be up-to-date.
  let fetchSucceeded = false;
  if (hasRemote === false) {
    logMissingRemote();
  } else {
    log('Fetching latest changes from remote...');
    const fetchResult = workspaceIsJj
      ? await spawnAndLogOutput(['jj', 'git', 'fetch'], { cwd: workspacePath })
      : await spawnAndLogOutput(['git', 'fetch', 'origin'], { cwd: workspacePath });

    if (fetchResult.exitCode !== 0) {
      const fetchOutput = `${fetchResult.stderr}\n${fetchResult.stdout}`.trim();
      if (hasRemote === null && isMissingRemoteError(fetchOutput)) {
        logMissingRemote();
      } else if (allowOffline) {
        log(
          `Warning: Failed to fetch from remote (continuing in offline mode): ${fetchResult.stderr}`
        );
      } else {
        return {
          success: false,
          error: `Failed to fetch from remote: ${fetchResult.stderr}`,
        };
      }
    } else {
      fetchSucceeded = true;
    }
  }

  // Reset only with fresh remote data. With old data, the reset deletes local work and
  // gives nothing in return.
  if (options.resetToRemote && fetchSucceeded) {
    const resetResult = workspaceIsJj
      ? await resetJjWorkspaceToRemote(workspacePath)
      : await resetGitWorkspaceToRemote(workspacePath);
    if (!resetResult.success) {
      return resetResult;
    }
  }

  const shouldCreateBranch = options.createBranch ?? true;

  // Determine base branch early so stale-branch cleanup can restore to it
  let baseBranch = options.baseBranch || (await getTrunkBranch(workspacePath));
  let fellBackToTrunk = false;
  if (options.baseBranch && options.fallbackToTrunkOnMissingBase) {
    const resolved = await resolveBaseBranchWithTrunkFallback(
      workspacePath,
      options.baseBranch,
      workspaceIsJj,
      hasRemote,
      allowOffline,
      options.baseBranchSource
    );
    if (!resolved.success) {
      return resolved;
    }
    fellBackToTrunk = resolved.baseBranch !== options.baseBranch;
    baseBranch = resolved.baseBranch;
  }

  // Step 3: Log the base branch
  log(`Using base branch: ${baseBranch}`);

  if (!shouldCreateBranch) {
    // When not creating a branch, just checkout the base in the workspace directly
    const baseResult = await checkoutAndUpdateBaseBranch(
      workspacePath,
      baseBranch,
      workspaceIsJj,
      hasRemote,
      allowOffline,
      options.updateBaseFromRemote ?? true
    );
    if (!baseResult.success) {
      return baseResult;
    }

    if (options.logSkippedBranchCreation !== false) {
      log('Skipping branch creation (createBranch=false)');
    }
    return {
      success: true,
      ...(fellBackToTrunk && { fellBackToTrunk }),
      actualBranchName: baseBranch,
    };
  }

  const actualBranchName = options.branchName;
  let localExists = await branchExists(workspacePath, actualBranchName, workspaceIsJj);
  let remoteExists = await remoteBranchExists(workspacePath, actualBranchName, workspaceIsJj);

  if (localExists && !remoteExists && fetchSucceeded) {
    log(
      `Branch "${actualBranchName}" exists locally but not on remote; deleting stale branch and recreating from base`
    );
    const deleteResult = await deleteLocalBranch(
      workspacePath,
      actualBranchName,
      workspaceIsJj,
      baseBranch
    );
    if (!deleteResult.success) {
      return {
        success: false,
        error: `Failed to delete stale branch "${actualBranchName}": ${deleteResult.error ?? 'unknown error'}`,
      };
    }
    localExists = false;
  }

  if (localExists || remoteExists) {
    if (remoteExists && workspaceIsJj) {
      // For JJ with remote branches: align bookmark to remote version, then create working copy.
      // Don't use checkoutWorkspaceBranch here — it moves the bookmark to @ which would
      // create a synthetic empty revision ahead of the remote commit.
      const trackResult = await spawnAndLogOutput(['jj', 'bookmark', 'track', actualBranchName], {
        cwd: workspacePath,
        quiet: true,
      });
      if (
        trackResult.exitCode !== 0 &&
        !isMissingJjBookmarkError(`${trackResult.stderr}\n${trackResult.stdout}`.trim())
      ) {
        return {
          success: false,
          error: `Failed to track bookmark "${actualBranchName}": ${trackResult.stderr}`,
        };
      }
      const setResult = await spawnAndLogOutput(
        [
          'jj',
          'bookmark',
          'set',
          '--allow-backwards',
          actualBranchName,
          '-r',
          `${actualBranchName}@origin`,
        ],
        { cwd: workspacePath, quiet: true }
      );
      if (setResult.exitCode !== 0) {
        return {
          success: false,
          error: `Failed to set bookmark "${actualBranchName}" to remote version: ${setResult.stderr}`,
        };
      }
      const newResult = await switchJjRevision(workspacePath, actualBranchName);
      if (newResult.exitCode !== 0) {
        return {
          success: false,
          error: `Failed to check out existing bookmark "${actualBranchName}": ${newResult.stderr}`,
        };
      }
    } else {
      const branchResult = await checkoutWorkspaceBranch(
        workspacePath,
        actualBranchName,
        workspaceIsJj
      );
      if (!branchResult.success) {
        return branchResult;
      }

      if (remoteExists) {
        const syncResult = await syncWorkspaceBranchFromRemote(
          workspacePath,
          actualBranchName,
          workspaceIsJj
        );
        if (!syncResult.success) {
          return syncResult;
        }
      }
    }

    log(`Successfully prepared workspace with existing branch "${actualBranchName}"`);
    return {
      success: true,
      ...(fellBackToTrunk && { fellBackToTrunk }),
      actualBranchName,
      reusedExistingBranch: true,
    };
  }

  // Create the branch locally in the workspace
  const branchResult = await createLocalWorkspaceBranch(
    workspacePath,
    baseBranch,
    actualBranchName,
    workspaceIsJj,
    hasRemote,
    allowOffline,
    options.updateBaseFromRemote ?? true
  );
  if (!branchResult.success) {
    return branchResult;
  }

  log(`Successfully prepared workspace with branch "${actualBranchName}"`);
  return {
    success: true,
    ...(fellBackToTrunk && { fellBackToTrunk }),
    actualBranchName,
  };
}

/**
 * Reset a reused workspace to the fetched remote state before a new task, in the same way
 * that workspace setup does for a reused "auto" workspace. Leftover uncommitted changes in a
 * Git workspace are stashed first so that they can be recovered; in a jj workspace they are
 * abandoned with the other local-only commits and can be recovered with `jj op restore`.
 *
 * Call this only after the workspace lock is held. HEAD is left at the remote trunk.
 */
export async function resetReusedWorkspaceToRemote(workspacePath: string): Promise<void> {
  const status = await getWorkingCopyStatus(workspacePath);
  if (status.checkFailed) {
    throw new Error(`Failed to check working copy status for workspace at ${workspacePath}.`);
  }

  if (status.hasChanges && !(await detectIsJj(workspacePath))) {
    const stashMessage = await stashUncommittedGitChanges(
      workspacePath,
      'leftover changes before workspace reuse'
    );
    if (stashMessage) {
      warn(
        `Stashed uncommitted changes in workspace at ${workspacePath} before reuse: "${stashMessage}". Use \`git stash list\` to find them.`
      );
    }
  }

  const result = await prepareExistingWorkspace(workspacePath, {
    branchName: '',
    createBranch: false,
    logSkippedBranchCreation: false,
    resetToRemote: true,
  });
  if (!result.success) {
    throw new Error(
      `Failed to reset workspace at ${workspacePath} to the remote state: ${result.error ?? 'unknown error'}`
    );
  }
}
