import chalk from 'chalk';
import * as fs from 'node:fs/promises';
import { promptConfirm } from '../../common/input.js';
import { log } from '../../logging.js';
import { getAssignmentEntry } from '../db/assignment.js';
import { getDatabase } from '../db/database.js';
import { getProject } from '../db/project.js';
import { deleteWorkspace } from '../db/workspace.js';
import { WorkspaceLock, type LockInfo } from './workspace_lock.js';
import { createWorkspace } from './workspace_manager.js';
import {
  cleanupWorkspaces,
  logWorkspaceCleanupResult,
  resolveWorkspaceCleanupSettings,
} from './workspace_cleanup.js';
import { ensureMaterializeDir } from '../plan_materialize.js';
import type { TimConfig } from '../configSchema.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import type { WorkspaceType } from '../db/workspace.js';
import type { PlanSchema } from '../planSchema.js';
import {
  findWorkspaceInfosByRepositoryId,
  getWorkspaceInfoByPath,
  type WorkspaceInfo,
} from './workspace_info.js';
import type { Workspace } from './workspace_manager.js';

export interface AutoSelectOptions {
  /** Whether to run in interactive mode (prompt for stale locks) */
  interactive?: boolean;
  /** Custom stale lock timeout in ms (default: 24 hours) */
  staleLockTimeout?: number;
  /** Whether to prefer creating new workspace over clearing stale locks */
  preferNewWorkspace?: boolean;
  /** Current plan UUID for assignment-aware workspace preference */
  preferredPlanUuid?: string;
  /** Whether a newly created workspace should create its branch */
  createBranch?: boolean;
  /** Base branch/revision to use for newly created workspaces */
  base?: string;
  /** Branch name to use for newly created workspaces */
  branchName?: string;
  /** Plan metadata to record on newly created workspaces */
  planData?: PlanSchema;
  /** Whether a missing inferred base branch should fall back to trunk inside createWorkspace */
  fallbackToTrunkOnMissingBase?: boolean;
  /** Source of the inferred base branch, used to select remote verification behavior */
  baseBranchSource?: 'plan' | 'basePlan' | 'parent';
  /** Workspace paths to skip because a caller already lost a lock race for them */
  excludedWorkspacePaths?: string[];
}

export interface SelectedWorkspace {
  /** The selected workspace info */
  workspace: WorkspaceInfo & Pick<Workspace, 'checkedOutRemoteBranch'>;
  /** Whether this is a newly created workspace */
  isNew: boolean;
  /** Whether a stale lock was cleared */
  clearedStaleLock: boolean;
}

interface WorkspaceWithLockStatus {
  workspace: WorkspaceInfo;
  clearedStaleLock: boolean;
}

interface LockedWorkspaceCandidate {
  workspace: WorkspaceInfo;
  lockInfo: LockInfo;
}

/**
 * Automatically selects or creates a workspace for a task
 */
export class WorkspaceAutoSelector {
  constructor(
    private mainRepoRoot: string,
    private config: TimConfig
  ) {}

  /**
   * Disables and deletes old 'auto' workspaces. Returns the workspaces that still exist.
   * Cleanup errors are logged and do not stop workspace selection.
   */
  private async runCleanup(workspaces: WorkspaceInfo[]): Promise<WorkspaceInfo[]> {
    try {
      const result = await cleanupWorkspaces(
        workspaces,
        resolveWorkspaceCleanupSettings(this.config),
        { protectedPaths: [this.mainRepoRoot] }
      );
      logWorkspaceCleanupResult(result);
      const deleted = new Set(result.deleted);
      return workspaces.filter((workspace) => !deleted.has(workspace.workspacePath));
    } catch (error) {
      log(`Workspace cleanup failed: ${String(error)}`);
      return workspaces;
    }
  }

  /**
   * Automatically choose an available workspace or create a new one
   * @param taskId The task ID for workspace selection
   * @param planFilePath The plan file path
   * @param options Options for workspace selection
   * @returns Selected workspace or null if cancelled/failed
   */
  async selectWorkspace(
    taskId: string,
    planFilePath: string | undefined,
    options: AutoSelectOptions = {}
  ): Promise<SelectedWorkspace | null> {
    const {
      interactive = true,
      preferNewWorkspace = false,
      preferredPlanUuid,
      createBranch,
      base,
      branchName,
      planData,
      fallbackToTrunkOnMissingBase = false,
      baseBranchSource,
      excludedWorkspacePaths = [],
    } = options;
    const excludedWorkspacePathSet = new Set(excludedWorkspacePaths);

    // Get repository ID from current git repo
    let repositoryId: string;
    try {
      const identity = await getRepositoryIdentity({ cwd: this.mainRepoRoot });
      repositoryId = identity.repositoryId;
    } catch (error) {
      log(`Failed to get repository identity: ${String(error)}`);
      return null;
    }

    // Find existing workspaces for this repository (newest first)
    const allWorkspaces = findWorkspaceInfosByRepositoryId(repositoryId).toSorted(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
    const existingWorkspaces = await removeDeletedWorkspaceRecords(allWorkspaces);
    // Check for 'auto' workspaces before cleanup so that deleting the last old 'auto'
    // workspace does not make standard workspaces eligible.
    const requireAutoType =
      (this.config.workspaceCreation?.requireAutoType ?? true) ||
      existingWorkspaces.some((workspace) => workspace.workspaceType === 'auto');
    const remainingWorkspaces = await this.runCleanup(existingWorkspaces);
    const eligibleWorkspaces = remainingWorkspaces.filter(
      (workspace) =>
        !excludedWorkspacePathSet.has(workspace.workspacePath) &&
        !workspace.disabledAt &&
        (requireAutoType
          ? workspace.workspaceType === 'auto'
          : workspace.workspaceType !== 'primary')
    );
    const newWorkspaceType: WorkspaceType | undefined = requireAutoType ? 'auto' : undefined;

    if (preferNewWorkspace) {
      // Try to create new workspace first
      const newWorkspace = await this.createNewWorkspace(taskId, planFilePath, {
        createBranch,
        base,
        branchName,
        planData,
        workspaceType: newWorkspaceType,
        fallbackToTrunkOnMissingBase,
        baseBranchSource,
      });
      if (newWorkspace) {
        return this.finalizeSelection({
          workspace: newWorkspace,
          isNew: true,
          clearedStaleLock: false,
        });
      }
    }

    if (preferredPlanUuid) {
      const preferredWorkspacePath = getPreferredAssignedWorkspacePath(
        repositoryId,
        preferredPlanUuid
      );

      if (preferredWorkspacePath) {
        const preferredWorkspace = eligibleWorkspaces.find(
          (workspace) => workspace.workspacePath === preferredWorkspacePath
        );

        if (preferredWorkspace) {
          const preferredLock = await WorkspaceLock.getLockInfoIncludingStale(
            preferredWorkspace.workspacePath
          );
          if (!preferredLock) {
            log(
              `Selected assigned workspace for plan ${preferredPlanUuid}: ${preferredWorkspace.workspacePath}`
            );
            const { lockedBy: _lockedBy, ...workspaceWithoutLock } = preferredWorkspace;
            return this.finalizeSelection({
              workspace: workspaceWithoutLock,
              isNew: false,
              clearedStaleLock: false,
            });
          }

          log(
            `Assigned workspace for plan ${preferredPlanUuid} is locked, continuing auto-selection: ${preferredWorkspace.workspacePath}`
          );
        }
      }
    }

    const lockedCandidates: LockedWorkspaceCandidate[] = [];
    for (const workspace of eligibleWorkspaces) {
      const lockInfo = await WorkspaceLock.getLockInfoIncludingStale(workspace.workspacePath);
      if (!lockInfo) {
        log(`Selected unlocked workspace: ${workspace.workspacePath}`);
        const { lockedBy: _lockedBy, ...workspaceWithoutLock } = workspace;
        return this.finalizeSelection({
          workspace: workspaceWithoutLock,
          isNew: false,
          clearedStaleLock: false,
        });
      }

      lockedCandidates.push({ workspace, lockInfo });
    }

    for (const candidate of lockedCandidates) {
      if (!(await WorkspaceLock.isLockStale(candidate.lockInfo))) {
        continue;
      }

      const clearedStaleLock = await maybeClearStaleLock(
        candidate.workspace,
        candidate.lockInfo,
        interactive
      );
      if (!clearedStaleLock) {
        continue;
      }

      const { lockedBy: _lockedBy, ...workspaceWithoutLock } = candidate.workspace;
      log(`Selected workspace after clearing stale lock: ${candidate.workspace.workspacePath}`);
      return this.finalizeSelection({
        workspace: workspaceWithoutLock,
        isNew: false,
        clearedStaleLock: true,
      });
    }

    // All workspaces are locked, create a new one
    log('All existing workspaces are locked, creating a new workspace');
    const newWorkspace = await this.createNewWorkspace(taskId, planFilePath, {
      createBranch,
      base,
      branchName,
      planData,
      workspaceType: newWorkspaceType,
      fallbackToTrunkOnMissingBase,
      baseBranchSource,
    });

    if (newWorkspace) {
      return this.finalizeSelection({
        workspace: newWorkspace,
        isNew: true,
        clearedStaleLock: false,
      });
    }

    log('Failed to select or create a workspace');
    return null;
  }

  /**
   * Ensure the selected workspace's `.git/info/exclude` is set up to ignore tim's
   * materialized/local-state directories before handing the workspace back to the caller.
   * This runs for every selection path (new or reused) so callers don't need to remember
   * to call `ensureMaterializeDir` themselves.
   */
  private async finalizeSelection(result: SelectedWorkspace): Promise<SelectedWorkspace> {
    await ensureMaterializeDir(result.workspace.workspacePath);
    return result;
  }

  /**
   * Create a new workspace
   */
  private async createNewWorkspace(
    taskId: string,
    planFilePath: string | undefined,
    options: Pick<
      AutoSelectOptions,
      | 'createBranch'
      | 'base'
      | 'branchName'
      | 'planData'
      | 'fallbackToTrunkOnMissingBase'
      | 'baseBranchSource'
    > & {
      workspaceType?: WorkspaceType;
    } = {}
  ): Promise<(WorkspaceInfo & Pick<Workspace, 'checkedOutRemoteBranch'>) | null> {
    const workspace = await createWorkspace(this.mainRepoRoot, taskId, planFilePath, this.config, {
      // Auto-selected workspaces must not expose plan/task names in their directory paths.
      directorySuffix: `auto-${Date.now()}`,
      ...(options.createBranch !== undefined && { createBranch: options.createBranch }),
      ...(options.base && { fromBranch: options.base }),
      ...(options.branchName && { branchName: options.branchName }),
      ...(options.fallbackToTrunkOnMissingBase && { fallbackToTrunkOnMissingBase: true }),
      ...(options.baseBranchSource && { baseBranchSource: options.baseBranchSource }),
      ...(options.planData && { planData: options.planData }),
      ...(options.workspaceType && { workspaceType: options.workspaceType }),
    });

    if (!workspace) {
      return null;
    }

    const workspaceInfo = getWorkspaceInfoByPath(workspace.path);
    if (!workspaceInfo) {
      return null;
    }

    return {
      ...workspaceInfo,
      checkedOutRemoteBranch: workspace.checkedOutRemoteBranch,
    };
  }

  /**
   * List all workspaces with their lock status
   */
  static async listWorkspacesWithStatus(
    repositoryId: string,
    _trackingFilePath?: string
  ): Promise<void> {
    const workspaces = findWorkspaceInfosByRepositoryId(repositoryId);
    const workspacesWithStatus = await enrichWorkspaceLockStatus(workspaces, false);

    if (workspacesWithStatus.length === 0) {
      console.log('No workspaces found for this repository');
      return;
    }

    console.log('\nWorkspaces:');
    for (const { workspace } of workspacesWithStatus) {
      if (workspace.lockedBy) {
        const statusLabel = `🔒 Locked (${workspace.lockedBy.type})`;
        console.log(`\n${chalk.red(statusLabel)}`);
      } else {
        console.log(`\n${chalk.green('🔓 Available')}`);
      }
      console.log(`  Path: ${workspace.workspacePath}`);
      console.log(`  Task: ${workspace.taskId}`);
      console.log(`  Branch: ${workspace.branch}`);
      console.log(`  Created: ${new Date(workspace.createdAt).toLocaleString()}`);

      if (workspace.lockedBy) {
        if (workspace.lockedBy.pid) {
          const pidLine = workspace.lockedBy.hostname
            ? `  PID: ${workspace.lockedBy.pid} on ${workspace.lockedBy.hostname}`
            : `  PID: ${workspace.lockedBy.pid}`;
          console.log(pidLine);
        } else if (workspace.lockedBy.hostname) {
          console.log(`  Host: ${workspace.lockedBy.hostname}`);
        }

        if (workspace.lockedBy.command) {
          console.log(`  Command: ${workspace.lockedBy.command}`);
        }

        const lockAgeMs = Date.now() - new Date(workspace.lockedBy.startedAt).getTime();
        const duration = formatDuration(lockAgeMs);
        const durationLine = `  Locked for: ${duration}`;
        const highlight = lockAgeMs >= ONE_DAY_MS;
        console.log(highlight ? chalk.yellow(durationLine) : durationLine);
      }
    }
  }
}

function getPreferredAssignedWorkspacePath(
  repositoryId: string,
  planUuid: string
): string | undefined {
  const db = getDatabase();
  const project = getProject(db, repositoryId);
  if (!project) {
    return undefined;
  }

  return getAssignmentEntry(db, project.id, planUuid)?.workspacePaths[0];
}

async function removeDeletedWorkspaceRecords(
  workspaces: WorkspaceInfo[]
): Promise<WorkspaceInfo[]> {
  const db = getDatabase();
  const existingWorkspaces: WorkspaceInfo[] = [];

  for (const workspace of workspaces) {
    if (await workspaceDirectoryExists(workspace.workspacePath)) {
      existingWorkspaces.push(workspace);
      continue;
    }

    if (deleteWorkspace(db, workspace.workspacePath)) {
      log(`Removed deleted workspace record: ${workspace.workspacePath}`);
    }
  }

  return existingWorkspaces;
}

async function workspaceDirectoryExists(workspacePath: string): Promise<boolean> {
  try {
    const stats = await fs.stat(workspacePath);
    return stats.isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }

    log(`Failed to check workspace directory ${workspacePath}: ${String(error)}`);
    return true;
  }
}

async function maybeClearStaleLock(
  workspace: WorkspaceInfo,
  lockInfo: LockInfo,
  interactive: boolean
): Promise<boolean> {
  if (lockInfo.type !== 'pid') {
    return false;
  }

  const lockAge = Date.now() - new Date(lockInfo.startedAt).getTime();
  const lockAgeHours = Math.round(lockAge / (1000 * 60 * 60));

  if (interactive) {
    console.log(chalk.yellow('\nFound a stale lock:'));
    console.log(`  Workspace: ${workspace.workspacePath}`);
    console.log(`  Task ID: ${workspace.taskId}`);
    console.log(`  Locked by PID: ${lockInfo.pid} on ${lockInfo.hostname}`);
    console.log(`  Lock age: ${lockAgeHours} hours`);

    const shouldClear = await promptConfirm({
      message: `Clear this stale lock and use the "${workspace.name ?? workspace.taskId}" workspace?`,
      default: true,
    });

    if (!shouldClear) {
      return false;
    }
  } else {
    log(
      `Auto-clearing stale lock for workspace ${workspace.workspacePath} (${lockAgeHours} hours old)`
    );
  }

  try {
    await WorkspaceLock.clearStaleLock(workspace.workspacePath);
    return true;
  } catch (error) {
    log(`Failed to clear stale lock: ${String(error)}`);
    return false;
  }
}

async function enrichWorkspaceLockStatus(
  workspaces: WorkspaceInfo[],
  interactive: boolean
): Promise<WorkspaceWithLockStatus[]> {
  return Promise.all(
    workspaces.map(async (workspace) => {
      const lockInfo = await WorkspaceLock.getLockInfoIncludingStale(workspace.workspacePath);
      let clearedStaleLock = false;

      if (lockInfo) {
        if (await WorkspaceLock.isLockStale(lockInfo)) {
          clearedStaleLock = await maybeClearStaleLock(workspace, lockInfo, interactive);
          if (!clearedStaleLock) {
            return {
              workspace: {
                ...workspace,
                lockedBy: {
                  type: lockInfo.type,
                  pid: lockInfo.pid,
                  startedAt: lockInfo.startedAt,
                  hostname: lockInfo.hostname,
                  command: lockInfo.command,
                },
              },
              clearedStaleLock,
            };
          }
        } else {
          return {
            workspace: {
              ...workspace,
              lockedBy: {
                type: lockInfo.type,
                pid: lockInfo.pid,
                startedAt: lockInfo.startedAt,
                hostname: lockInfo.hostname,
                command: lockInfo.command,
              },
            },
            clearedStaleLock,
          };
        }
      }

      const { lockedBy: _lockedBy, ...workspaceWithoutLock } = workspace;
      return {
        workspace: workspaceWithoutLock,
        clearedStaleLock,
      };
    })
  );
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function formatDuration(durationMs: number): string {
  if (durationMs <= 0) {
    return 'less than a minute';
  }

  const minutesTotal = Math.floor(durationMs / (60 * 1000));
  const days = Math.floor(minutesTotal / (60 * 24));
  const hours = Math.floor((minutesTotal % (60 * 24)) / 60);
  const minutes = minutesTotal % 60;

  const parts: string[] = [];
  if (days > 0) {
    parts.push(`${days}d`);
  }
  if (hours > 0) {
    parts.push(`${hours}h`);
  }
  if (parts.length === 0 || minutes > 0) {
    parts.push(`${minutes}m`);
  }

  return parts.join(' ');
}
