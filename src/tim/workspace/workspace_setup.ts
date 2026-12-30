import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  fetchRemoteBranch,
  getGitRoot,
  getJjChangeId,
  getMergeBase,
  getRemoteTrunkBranch,
  getTrunkBranch,
  getUsingJj,
  getWorkingCopyStatus,
  remoteBranchExists,
  stashUncommittedGitChanges,
  trackJjSessionBookmarks,
} from '../../common/git.js';
import { logSpawn } from '../../common/process.js';
import { error, log, sendStructured, warn } from '../../logging.js';
import {
  generateBranchNameFromPlan,
  resolveBranchPrefix,
  resolveParentPlanForBranchName,
} from '../commands/branch.js';
import type { TimConfig } from '../configSchema.js';
import { getDatabase } from '../db/database.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { assertLocationSupportsGit } from '../projects/git_support.js';
import type { PlanBaseTrackingUpdate } from '../db/plan.js';
import { setPlanBaseTracking } from '../db/plan.js';
import { updateHeadlessSessionInfo } from '../headless.js';
import {
  ensureMaterializeDir,
  materializePlan,
  resolveProjectContext,
} from '../plan_materialize.js';
import { readPlanFile, resolvePlanByNumericId } from '../plans.js';
import { buildDescriptionFromPlan, getCombinedTitleFromSummary } from '../display_utils.js';
import {
  resolveBasePlanBranch,
  resolveParentPlanBaseBranch,
} from '../plans/base_plan_resolution.js';
import type { PlanSchema } from '../planSchema.js';
import { WorkspaceAutoSelector } from './workspace_auto_selector.js';
import {
  findWorkspaceInfosByTaskId,
  getWorkspaceInfoByPath,
  patchWorkspaceInfo,
} from './workspace_info.js';
import { WorkspaceAlreadyLocked, WorkspaceLock } from './workspace_lock.js';
import { prepareWorkspaceWithoutRoundTrip } from './workspace_roundtrip.js';
import {
  createWorkspace,
  mergeWorkspaceDotEnv,
  prepareExistingWorkspace,
  runWorkspaceUpdateCommands,
  type Workspace,
} from './workspace_manager.js';

export interface WorkspaceSetupOptions {
  workspace?: string;
  autoWorkspace?: boolean;
  newWorkspace?: boolean;
  nonInteractive?: boolean;
  requireWorkspace?: boolean;
  planId?: number;
  planUuid?: string;
  // Checkout-only branch used to prepare/select workspaces without affecting tracking.
  checkoutBranch?: string;
  // Explicit branch/bookmark name for no-plan workspace preparation.
  branchName?: string;
  createBranch?: boolean;
  allowPrimaryWorkspaceWhenLocked?: boolean;
  /**
   * Does not write the base branch and the base commit to the plan. For a checkout that is not the
   * branch of the plan, such as the branch of a child plan for an epic.
   */
  skipBaseTracking?: boolean;
}

export interface WorkspaceSetupResult {
  baseDir: string;
  planFile: string;
  workspaceTaskId?: string;
  isNewWorkspace?: boolean;
  branchCreatedDuringSetup?: boolean;
}

interface ResolvedWorkspaceBranchContext {
  planData?: PlanSchema;
  branchName?: string;
  baseBranch?: string;
  checkoutBranch?: string;
  baseBranchSource?: 'plan' | 'basePlan' | 'parent';
  fallbackToTrunkOnMissingBase: boolean;
}

function timestamp(): string {
  return new Date().toISOString();
}

async function getParentPlanBranch(
  plan: PlanSchema,
  config: TimConfig,
  currentBaseDir: string
): Promise<string | undefined> {
  const gitRoot = await getGitRoot(currentBaseDir);
  return resolveParentPlanBaseBranch(plan, config, gitRoot);
}

async function getBasePlanBranch(
  plan: PlanSchema,
  config: TimConfig,
  currentBaseDir: string
): Promise<string | undefined> {
  return resolveBasePlanBranch(plan, config, currentBaseDir);
}

async function resolveWorkspaceBranchContext(
  options: Pick<WorkspaceSetupOptions, 'planId' | 'checkoutBranch' | 'branchName'>,
  currentBaseDir: string,
  currentPlanFile: string | undefined,
  config: TimConfig
): Promise<ResolvedWorkspaceBranchContext> {
  let planData: PlanSchema | undefined;
  let branchName: string | undefined;
  let baseBranch: string | undefined;
  let baseBranchSource: ResolvedWorkspaceBranchContext['baseBranchSource'];
  let fallbackToTrunkOnMissingBase = false;

  if (currentPlanFile) {
    try {
      planData = await readPlanFile(currentPlanFile);
    } catch (err) {
      warn(
        `Failed to generate branch name from plan file ${currentPlanFile}. Falling back to workspace task ID: ${err as Error}`
      );
    }
  } else if (typeof options.planId === 'number') {
    planData = (await resolvePlanByNumericId(options.planId, currentBaseDir)).plan;
  }

  if (planData) {
    if (planData.branch) {
      branchName = planData.branch;
    } else {
      const projectContext = await resolveProjectContext(currentBaseDir);
      const branchPrefix = resolveBranchPrefix({
        config,
        db: getDatabase(),
        projectId: projectContext.projectId,
      });
      branchName = generateBranchNameFromPlan(planData, {
        branchPrefix,
        parentPlan: await resolveParentPlanForBranchName(planData, currentBaseDir),
      });
    }

    if (!baseBranch) {
      // When planId is available, prefer DB state for baseBranch over file state.
      // The file may contain stale baseBranch after a trunk-fallback rebase cleared
      // the DB fields but the direct plan file wasn't updated.
      let resolvedBaseBranch = planData.baseBranch;
      if (currentPlanFile && typeof options.planId === 'number') {
        try {
          const dbPlan = (await resolvePlanByNumericId(options.planId, currentBaseDir)).plan;
          resolvedBaseBranch = dbPlan.baseBranch;
        } catch {
          // Fall back to file-based baseBranch if DB lookup fails
        }
      }
      baseBranch = resolvedBaseBranch;
      if (baseBranch) {
        baseBranchSource = 'plan';
      }
    }

    if (!baseBranch) {
      const basePlanBranch = await getBasePlanBranch(planData, config, currentBaseDir);
      if (basePlanBranch) {
        baseBranch = basePlanBranch;
        baseBranchSource = 'basePlan';
        fallbackToTrunkOnMissingBase = true;
      }
    }

    if (!baseBranch) {
      const parentBranch = await getParentPlanBranch(planData, config, currentBaseDir);
      if (parentBranch) {
        baseBranch = parentBranch;
        baseBranchSource = 'parent';
        fallbackToTrunkOnMissingBase = true;
      }
    }
  }

  return {
    planData,
    branchName: options.branchName ?? branchName,
    baseBranch,
    checkoutBranch: options.checkoutBranch,
    baseBranchSource,
    fallbackToTrunkOnMissingBase,
  };
}

async function updateBaseCommitTracking(options: {
  baseDir: string;
  config: TimConfig;
  planId?: number;
  planUuid?: string;
  planBranch?: string;
  baseBranch?: string;
  baseBranchSource?: ResolvedWorkspaceBranchContext['baseBranchSource'];
  trunkBranch: string;
  isJj?: boolean;
}): Promise<void> {
  const { baseDir, planUuid, trunkBranch } = options;
  const baseBranch = options.baseBranch;

  if (!planUuid || !baseBranch || baseBranch === trunkBranch) {
    return;
  }

  // Safety net: if baseBranch resolves to the plan's own branch, skip tracking
  // to avoid storing the branch tip as baseCommit (merge-base of a branch with itself).
  if (options.planBranch && baseBranch === options.planBranch) {
    return;
  }

  try {
    const db = getDatabase();
    const rematerializeBestEffort = async (): Promise<void> => {
      if (typeof options.planId !== 'number') {
        return;
      }

      try {
        await materializePlan(options.planId, baseDir);
      } catch (err) {
        warn(
          `Failed to rematerialize plan ${options.planId} after base tracking update: ${err as Error}`
        );
      }
    };
    await fetchRemoteBranch(baseDir, baseBranch);
    const existsOnRemote = await remoteBranchExists(baseDir, baseBranch);
    if (!existsOnRemote) {
      return;
    }

    // Use the plan branch (not HEAD) as the source ref so tracking is correct
    // even when the plan branch isn't checked out (non-workspace mode).
    const sourceRef = options.planBranch ?? 'HEAD';
    const mergeBase = await getMergeBase(baseDir, baseBranch, sourceRef);
    // Persist baseBranch for parent-derived sources.
    // 'plan' source means baseBranch is already in the plan, no need to re-persist it.
    // 'basePlan' source is intentionally a soft reference and must resolve fresh each run.
    const shouldPersistBaseBranch = options.baseBranchSource === 'parent';

    if (!mergeBase) {
      // Don't overwrite existing tracking with nulls on transient failures
      if (shouldPersistBaseBranch) {
        await setPlanBaseTracking(db, options.config, planUuid, { baseBranch });
        await rematerializeBestEffort();
      }
      return;
    }

    const usingJj = options.isJj ?? (await getUsingJj(baseDir));
    const baseChangeId = usingJj ? await getJjChangeId(baseDir, mergeBase) : undefined;
    const update: PlanBaseTrackingUpdate = {
      baseCommit: mergeBase,
      baseChangeId,
    };
    if (shouldPersistBaseBranch) {
      update.baseBranch = baseBranch;
    }
    await setPlanBaseTracking(db, options.config, planUuid, update);
    await rematerializeBestEffort();
  } catch (err) {
    warn(`Failed to update base commit tracking for plan ${planUuid}: ${err as Error}`);
  }
}

/**
 * Record the plan of this run on the workspace, or remove the plan of an earlier run. A locked
 * workspace counts as activity of its recorded plan, so an old plan there blocks new launches.
 */
function recordWorkspacePlan(workspacePath: string, plan: PlanSchema | undefined): void {
  if (!getWorkspaceInfoByPath(workspacePath)) {
    return;
  }

  const description = plan ? buildDescriptionFromPlan(plan) : '';
  patchWorkspaceInfo(workspacePath, {
    description: plan?.id ? `${plan.id} - ${description}` : description,
    planId: plan?.id ? String(plan.id) : '',
    planTitle: plan ? getCombinedTitleFromSummary(plan) : '',
    issueUrls: plan?.issue ? [...plan.issue] : [],
  });
}

export async function setupWorkspace(
  options: WorkspaceSetupOptions,
  currentBaseDir: string,
  currentPlanFile: string | undefined,
  config: TimConfig,
  commandLabel: string
): Promise<WorkspaceSetupResult> {
  if (options.workspace || options.autoWorkspace) {
    await assertLocationSupportsGit(currentBaseDir, 'a workspace');
  }
  let baseDir = currentBaseDir;
  let planFile = currentPlanFile ?? '';
  let workspaceTaskId: string | undefined;
  let isNewWorkspace: boolean | undefined;
  let branchCreatedDuringSetup: boolean | undefined;
  const copyExistingPlanFile = async (targetPlanFile: string): Promise<string> => {
    if (!currentPlanFile) {
      throw new Error('No source plan file available to copy into workspace.');
    }
    if (planFile === targetPlanFile) {
      log(`Using plan file in workspace: ${planFile}`);
      return planFile;
    }

    log(`Copying plan file to workspace: ${targetPlanFile}`);
    const srcContent = await fs.readFile(currentPlanFile, 'utf8');
    await fs.mkdir(path.dirname(targetPlanFile), { recursive: true });
    await fs.writeFile(targetPlanFile, srcContent, 'utf8');
    planFile = targetPlanFile;
    log(`Using plan file in workspace: ${planFile}`);
    return planFile;
  };
  const resolveMaterializedPlanForWorkspace = async (workspaceRoot: string): Promise<string> => {
    if (typeof options.planId !== 'number') {
      return planFile;
    }

    try {
      planFile = await materializePlan(options.planId, workspaceRoot);
      log(`Using plan file in workspace: ${planFile}`);
    } catch (err) {
      if (!currentPlanFile) {
        throw err;
      }

      const fallbackTarget = path.join(
        workspaceRoot,
        path.relative(currentBaseDir, currentPlanFile)
      );
      warn(
        `Failed to materialize plan ${options.planId} in ${workspaceRoot}; falling back to copying the existing plan file: ${err as Error}`
      );
      await copyExistingPlanFile(fallbackTarget);
    }
    return planFile;
  };

  // When no plan file and no base branch, skip branch creation — use workspace as-is
  const effectiveCreateBranch =
    !currentPlanFile && typeof options.planId !== 'number' && !options.checkoutBranch
      ? false
      : options.createBranch;
  const branchContext = await resolveWorkspaceBranchContext(
    options,
    currentBaseDir,
    currentPlanFile,
    config
  );
  let createWorkspaceBaseBranch = branchContext.checkoutBranch ?? branchContext.baseBranch;

  if (options.workspace || options.autoWorkspace) {
    let workspace: Workspace | null | undefined;
    let selectedWorkspace:
      | Awaited<ReturnType<WorkspaceAutoSelector['selectWorkspace']>>
      | undefined;
    let acquiredWorkspaceLockInfo:
      | Awaited<ReturnType<typeof WorkspaceLock.acquireLock>>
      | undefined;

    if (options.autoWorkspace) {
      log('Auto-selecting workspace...');
      const selector = new WorkspaceAutoSelector(baseDir, config);
      const taskId =
        options.workspace || `${path.parse(baseDir).dir.split(path.sep).pop()}-${Date.now()}`;
      const excludedWorkspacePaths: string[] = [];

      while (true) {
        selectedWorkspace = await selector.selectWorkspace(taskId, currentPlanFile, {
          interactive: !options.nonInteractive,
          preferNewWorkspace: options.newWorkspace,
          createBranch: effectiveCreateBranch,
          base: branchContext.checkoutBranch ?? branchContext.baseBranch,
          branchName: branchContext.branchName,
          planData: branchContext.planData,
          fallbackToTrunkOnMissingBase: branchContext.fallbackToTrunkOnMissingBase,
          baseBranchSource: branchContext.baseBranchSource,
          ...(excludedWorkspacePaths.length > 0 ? { excludedWorkspacePaths } : {}),
        });

        if (!selectedWorkspace) {
          break;
        }

        workspace = {
          path: selectedWorkspace.workspace.workspacePath,
          originalPlanFilePath: selectedWorkspace.workspace.originalPlanFilePath,
          taskId: selectedWorkspace.workspace.taskId,
          checkedOutRemoteBranch: selectedWorkspace.workspace.checkedOutRemoteBranch,
        };

        try {
          acquiredWorkspaceLockInfo = await WorkspaceLock.acquireLock(
            workspace.path,
            `${commandLabel} --workspace ${workspace.taskId}`,
            {
              type: 'pid',
              ...(selectedWorkspace.isNew ? { allowPersistentToPidTransition: true } : {}),
            }
          );
          WorkspaceLock.setupCleanupHandlers(workspace.path, acquiredWorkspaceLockInfo.type);
          break;
        } catch (err) {
          if (err instanceof WorkspaceAlreadyLocked && !selectedWorkspace.isNew) {
            excludedWorkspacePaths.push(workspace.path);
            log(
              `Selected workspace was claimed before it could be locked; trying another workspace: ${workspace.path}`
            );
            workspace = undefined;
            continue;
          }

          throw err;
        }
      }

      if (workspace && selectedWorkspace) {
        if (selectedWorkspace.isNew) {
          log(`Created new workspace for task: ${workspace.taskId}`);
        } else {
          log(`Selected existing workspace for task: ${selectedWorkspace.workspace.taskId}`);
          if (selectedWorkspace.clearedStaleLock) {
            log('(Cleared stale lock)');
          }
        }
      }
    } else if (options.workspace) {
      const existingWorkspaces = findWorkspaceInfosByTaskId(options.workspace);

      if (options.newWorkspace) {
        log(`Creating workspace for task: ${options.workspace}`);
        workspace = await createWorkspace(baseDir, options.workspace, currentPlanFile, config, {
          ...(effectiveCreateBranch !== undefined && { createBranch: effectiveCreateBranch }),
          ...(branchContext.branchName && { branchName: branchContext.branchName }),
          ...(createWorkspaceBaseBranch && { fromBranch: createWorkspaceBaseBranch }),
          ...(branchContext.fallbackToTrunkOnMissingBase && { fallbackToTrunkOnMissingBase: true }),
          ...(branchContext.baseBranchSource && {
            baseBranchSource: branchContext.baseBranchSource,
          }),
          ...(branchContext.planData && { planData: branchContext.planData }),
        });
        isNewWorkspace = true;
      } else if (existingWorkspaces.length > 0) {
        let availableWorkspace = null;
        for (const ws of existingWorkspaces) {
          const lockInfo = await WorkspaceLock.getLockInfo(ws.workspacePath);
          if (!lockInfo) {
            availableWorkspace = ws;
            break;
          }

          if (await WorkspaceLock.isLockStale(lockInfo)) {
            await WorkspaceLock.clearStaleLock(ws.workspacePath);
            availableWorkspace = ws;
            break;
          }
        }

        if (availableWorkspace) {
          log(`Using existing workspace for task: ${options.workspace}`);
          workspace = {
            path: availableWorkspace.workspacePath,
            originalPlanFilePath: availableWorkspace.originalPlanFilePath,
            taskId: availableWorkspace.taskId,
          };
        } else {
          throw new Error(
            `Workspace with task ID '${options.workspace}' exists but is locked, and --new-workspace was not specified. Cannot proceed.`
          );
        }
      } else {
        log(`Creating workspace for task: ${options.workspace}`);
        workspace = await createWorkspace(baseDir, options.workspace, currentPlanFile, config, {
          ...(effectiveCreateBranch !== undefined && { createBranch: effectiveCreateBranch }),
          ...(branchContext.branchName && { branchName: branchContext.branchName }),
          ...(createWorkspaceBaseBranch && { fromBranch: createWorkspaceBaseBranch }),
          ...(branchContext.fallbackToTrunkOnMissingBase && { fallbackToTrunkOnMissingBase: true }),
          ...(branchContext.baseBranchSource && {
            baseBranchSource: branchContext.baseBranchSource,
          }),
          ...(branchContext.planData && { planData: branchContext.planData }),
        });
        isNewWorkspace = true;
      }
    }

    if (!workspace) {
      if (options.requireWorkspace) {
        throw new Error('Workspace creation was required but failed. Exiting.');
      }
      error('Failed to create workspace. Continuing in the current directory.');
    } else {
      workspaceTaskId = workspace.taskId;
      if (selectedWorkspace?.isNew !== undefined) {
        isNewWorkspace = selectedWorkspace.isNew;
      }
      if (isNewWorkspace) {
        branchCreatedDuringSetup = Boolean(
          effectiveCreateBranch && !workspace.checkedOutRemoteBranch
        );
      }

      const relativePlanPath = currentPlanFile
        ? path.relative(currentBaseDir, currentPlanFile)
        : undefined;
      const workspacePlanFile = relativePlanPath
        ? path.join(workspace.path, relativePlanPath)
        : undefined;
      if (!acquiredWorkspaceLockInfo) {
        acquiredWorkspaceLockInfo = await WorkspaceLock.acquireLock(
          workspace.path,
          `${commandLabel} --workspace ${workspace.taskId}`,
          {
            type: 'pid',
            ...(isNewWorkspace ? { allowPersistentToPidTransition: true } : {}),
          }
        );
        WorkspaceLock.setupCleanupHandlers(workspace.path, acquiredWorkspaceLockInfo.type);
      }

      const materializePlanIntoWorkspace = async (): Promise<void> => {
        if (typeof options.planId === 'number') {
          await resolveMaterializedPlanForWorkspace(workspace.path);
          return;
        }

        if (!currentPlanFile || !workspacePlanFile) {
          return;
        }

        await copyExistingPlanFile(workspacePlanFile);
      };

      try {
        recordWorkspacePlan(workspace.path, branchContext.planData);
        await ensureMaterializeDir(workspace.path);

        const status = await getWorkingCopyStatus(workspace.path);
        if (status.checkFailed) {
          throw new Error(
            `Failed to check working copy status for workspace at ${workspace.path}.`
          );
        }

        const workspaceIsJj = await getUsingJj(workspace.path);
        if (status.hasChanges && !workspaceIsJj) {
          // Leftover changes from an earlier session must not block reuse. Stash them so
          // that they can still be recovered.
          const stashMessage = await stashUncommittedGitChanges(
            workspace.path,
            'leftover changes before workspace reuse'
          );
          if (stashMessage) {
            warn(
              `Stashed uncommitted changes in workspace at ${workspace.path} before reuse: "${stashMessage}". Use \`git stash list\` to find them.`
            );
          }
        }

        let branchName = branchContext.branchName ?? workspace.taskId;
        const planData = branchContext.planData;
        let baseBranch = branchContext.baseBranch;
        const effectiveCheckoutBranch = branchContext.checkoutBranch ?? baseBranch;
        const baseBranchSource = branchContext.baseBranchSource;
        const shouldCreateBranch = effectiveCreateBranch ?? true;
        const shouldPrepareWorkspaceBranch = Boolean(
          (currentPlanFile || typeof options.planId === 'number' || effectiveCheckoutBranch) &&
          !(isNewWorkspace && effectiveCreateBranch)
        );

        // A reused workspace of type "auto" can hold leftover work and bookmarks from an
        // earlier task, and its branches can be rebased on the remote since that task. Start
        // it from the remote state. Other workspace types keep their local state.
        const chosenWorkspaceType =
          selectedWorkspace?.workspace.workspaceType ??
          getWorkspaceInfoByPath(workspace.path)?.workspaceType;
        const shouldResetToRemote = !isNewWorkspace && chosenWorkspaceType === 'auto';

        let reusedExistingBranch = false;
        let preparedBranchName = branchName;
        if (shouldPrepareWorkspaceBranch) {
          const prepareResult = await prepareExistingWorkspace(workspace.path, {
            baseBranch: effectiveCheckoutBranch,
            branchName,
            createBranch: shouldCreateBranch,
            ...(shouldResetToRemote && { resetToRemote: true }),
            ...(branchContext.fallbackToTrunkOnMissingBase && {
              fallbackToTrunkOnMissingBase: true,
              baseBranchSource,
            }),
          });

          if (prepareResult.fellBackToTrunk) {
            baseBranch = undefined;
          }

          if (!prepareResult.success) {
            throw new Error(
              `Failed to prepare workspace at ${workspace.path}: ${prepareResult.error ?? 'Unknown error'}`
            );
          }

          reusedExistingBranch = prepareResult.reusedExistingBranch ?? false;
          branchCreatedDuringSetup = shouldCreateBranch && !reusedExistingBranch;
          preparedBranchName = prepareResult.actualBranchName ?? branchName;
        }

        let planFileForUpdateCommands: string | undefined = planFile;
        try {
          await materializePlanIntoWorkspace();
          planFileForUpdateCommands = planFile;
        } catch (err) {
          error(`Failed to materialize plan into workspace: ${err as Error}`);
          error('Continuing without workspace plan file for update commands.');
          planFileForUpdateCommands = undefined;
        }

        await mergeWorkspaceDotEnv(workspace.path, config.lifecycle?.env);

        const updateSuccess = await runWorkspaceUpdateCommands(
          workspace.path,
          config,
          workspace.taskId,
          planFileForUpdateCommands,
          {
            repoPath: baseDir,
            workspaceName:
              selectedWorkspace?.workspace.name ??
              findWorkspaceInfosByTaskId(workspace.taskId)[0]?.name ??
              workspace.taskId,
            branch: preparedBranchName,
            planData,
          }
        );
        if (!updateSuccess) {
          throw new Error(
            `Failed to run workspace update commands for workspace at ${workspace.path}`
          );
        }

        try {
          const gitStatus = logSpawn(['git', 'status'], {
            cwd: workspace.path,
            stdio: ['pipe', 'pipe', 'pipe'],
          });

          await gitStatus.exited;
          if (gitStatus.exitCode !== 0) {
            warn(
              `Workspace at ${workspace.path} may not be properly initialized. Git operations failed.`
            );
          }
        } catch (err) {
          warn(`Error validating workspace: ${err as Error}`);
        }

        if (isNewWorkspace) {
          planFile = workspace.planFilePathInWorkspace ?? workspacePlanFile ?? planFile;
        }

        if (!options.skipBaseTracking) {
          const trunkBranch = await getTrunkBranch(workspace.path);
          await updateBaseCommitTracking({
            baseDir: workspace.path,
            config,
            planId: options.planId,
            planUuid: planData?.uuid ?? options.planUuid,
            planBranch: branchName,
            baseBranch,
            baseBranchSource,
            trunkBranch,
            isJj: workspaceIsJj,
          });
        }

        baseDir = workspace.path;
        try {
          await trackJjSessionBookmarks(baseDir);
        } catch (err) {
          warn(`Failed to track stack bookmarks in ${baseDir}: ${err as Error}`);
        }
        sendStructured({
          type: 'workspace_info',
          timestamp: timestamp(),
          workspaceId: workspace.taskId,
          path: workspace.path,
          planFile,
        });
        updateHeadlessSessionInfo({ workspacePath: workspace.path });

        log('---');

        return {
          baseDir,
          planFile,
          workspaceTaskId,
          isNewWorkspace,
          branchCreatedDuringSetup,
        };
      } catch (err) {
        await WorkspaceLock.releaseLock(workspace.path, { force: true });
        throw err;
      }
    }
  }

  try {
    const lockInfo = await WorkspaceLock.acquireLock(baseDir, commandLabel, { type: 'pid' });
    WorkspaceLock.setupCleanupHandlers(baseDir, lockInfo.type);
  } catch (err) {
    if (options.allowPrimaryWorkspaceWhenLocked && err instanceof WorkspaceAlreadyLocked) {
      warn(
        `Primary workspace is already locked; continuing without acquiring a lock for this run: ${err as Error}`
      );
    } else {
      throw err;
    }
  }

  if (typeof options.planId === 'number' && !currentPlanFile) {
    await resolveMaterializedPlanForWorkspace(baseDir);
  }

  if (!options.skipBaseTracking) {
    const trunkBranch = await getTrunkBranch(baseDir);
    await updateBaseCommitTracking({
      baseDir,
      config,
      planId: options.planId,
      planUuid: branchContext.planData?.uuid ?? options.planUuid,
      planBranch: branchContext.branchName,
      baseBranch: branchContext.baseBranch,
      baseBranchSource: branchContext.baseBranchSource,
      trunkBranch,
    });
  }

  try {
    await trackJjSessionBookmarks(baseDir);
  } catch (err) {
    warn(`Failed to track stack bookmarks in ${baseDir}: ${err as Error}`);
  }

  return {
    baseDir,
    planFile,
    workspaceTaskId,
    isNewWorkspace,
    branchCreatedDuringSetup,
  };
}

/**
 * Lock an auto workspace that has an existing branch checked out, and run its setup commands. It
 * never uses the primary workspace.
 */
export async function setupBranchWorkspace(
  cwd: string,
  config: TimConfig,
  commandLabel: string,
  branch: string,
  options: { nonInteractive?: boolean } = {}
): Promise<WorkspaceSetupResult> {
  // This asks for an isolated workspace. Use the standard workspace defaults when the config has no
  // workspaceCreation section, while keeping generic workspace creation off.
  const branchConfig: TimConfig = config.workspaceCreation
    ? config
    : { ...config, workspaceCreation: {} };
  const result = await setupWorkspace(
    {
      autoWorkspace: true,
      nonInteractive: options.nonInteractive,
      requireWorkspace: true,
      checkoutBranch: branch,
      createBranch: false,
      allowPrimaryWorkspaceWhenLocked: false,
    },
    cwd,
    undefined,
    branchConfig,
    commandLabel
  );
  await prepareWorkspaceWithoutRoundTrip(result.baseDir);
  return result;
}

/**
 * Lock an auto workspace that has the trunk branch checked out, for an agent that can move
 * between branches. It never uses the primary workspace, and nothing commits or pushes for it
 * at the end. The lock is released when the process exits. Returns the workspace path.
 */
export async function setupTrunkWorkspace(
  cwd: string,
  config: TimConfig,
  commandLabel: string,
  options: { nonInteractive?: boolean } = {}
): Promise<string> {
  // Check before any Git command runs.
  await assertLocationSupportsGit(cwd, 'a trunk workspace');
  let trunk: string;
  try {
    trunk = await getRemoteTrunkBranch(cwd);
  } catch (err) {
    const identity = await getRepositoryIdentity({ cwd });
    if (identity.remoteUrl) throw err;
    // A local repository project can have no origin. Use its local trunk branch in that case.
    trunk = await getTrunkBranch(cwd);
  }
  const result = await setupBranchWorkspace(cwd, config, commandLabel, trunk, options);
  return result.baseDir;
}
