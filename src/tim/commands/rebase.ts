import type { Command } from 'commander';
import { spawnAndLogOutput } from '../../common/process.js';
import {
  ensureLocalJjBookmark,
  fetchRemoteBranch,
  getCurrentCommitHash,
  getGitRoot,
  getJjChangeId,
  getMergeBase,
  getTrunkBranch,
  getUsingJj,
  remoteBranchExists,
  remoteBranchExistsGit,
  remoteBranchExistsJj,
} from '../../common/git.js';
import { log, warn } from '../../logging.js';
import { isTunnelActive } from '../../logging/tunnel_client.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { getDatabase } from '../db/database.js';
import { resolvePlanByNumericId } from '../plans.js';
import { DEFAULT_EXECUTOR } from '../executors/index.js';
import { runWithHeadlessAdapterIfEnabled, updateHeadlessSessionInfo } from '../headless.js';
import { materializePlan } from '../plan_materialize.js';
import { resolveRepoRoot } from '../plan_repo_root.js';
import type { PlanSchema } from '../planSchema.js';
import { clearPlanBaseTracking, setPlanBaseTracking } from '../db/plan.js';
import { resolveEffectivePlanBase } from '../plans/base_plan_resolution.js';
import { findNextPlanFromDb } from './plan_discovery.js';
import {
  hasJujutsuConflicts,
  isBranchRebasedOnto,
  isGitRebaseInProgress,
  resolvePlanBranchName,
  resolveRebaseConflicts,
} from './rebase_shared.js';
import { pullWorkspaceRefIfExists } from './workspace.js';
import { setupWorkspace } from '../workspace/workspace_setup.js';

export interface RebaseCommandOptions {
  current?: boolean;
  next?: boolean;
  executor?: string;
  model?: string;
  push?: boolean;
  terminalInput?: boolean;
  workspace?: string;
  autoWorkspace?: boolean;
  newWorkspace?: boolean;
  base?: string;
}

interface RebasePlanContext {
  planId: number;
  plan: PlanSchema;
  planFile: string;
  repoRoot: string;
}

export async function handleRebaseCommand(
  planId: number | undefined,
  options: RebaseCommandOptions,
  command: Command
): Promise<void> {
  const globalOpts = command.parent?.opts() ?? {};
  const fallbackRoot = (await getGitRoot()) || process.cwd();
  const config = await loadEffectiveConfig(globalOpts.config);
  const initialRepoRoot = await resolveRepoRoot(globalOpts.config, fallbackRoot);
  const resolved = await resolveRebasePlan(planId, options, initialRepoRoot, globalOpts.config);
  const effectiveConfig =
    resolved.repoRoot !== fallbackRoot
      ? await loadEffectiveConfig(globalOpts.config, { cwd: resolved.repoRoot })
      : config;
  const branchName = await resolvePlanBranchName(resolved.plan, resolved.repoRoot, effectiveConfig);
  const workspaceMode =
    options.workspace !== undefined ||
    options.autoWorkspace === true ||
    options.newWorkspace === true;

  await runWithHeadlessAdapterIfEnabled({
    enabled: !isTunnelActive(),
    command: 'rebase',
    interactive: options.terminalInput !== false,
    plan: {
      id: resolved.plan.id,
      uuid: resolved.plan.uuid,
      title: resolved.plan.title,
    },
    callback: async () => {
      let baseDir = resolved.repoRoot;
      let currentPlanFile = resolved.planFile;

      if (workspaceMode) {
        const workspaceResult = await setupWorkspace(
          {
            workspace: options.workspace,
            autoWorkspace: options.autoWorkspace,
            newWorkspace: options.newWorkspace,
            createBranch: false,
            planId: resolved.plan.id,
            planUuid: resolved.plan.uuid,
            checkoutBranch: branchName,
            allowPrimaryWorkspaceWhenLocked: true,
          },
          baseDir,
          currentPlanFile || undefined,
          effectiveConfig,
          'tim rebase'
        );
        baseDir = workspaceResult.baseDir;
        currentPlanFile = workspaceResult.planFile;
        updateHeadlessSessionInfo({ workspacePath: baseDir });
      }

      const isJj = await getUsingJj(baseDir);
      const trunkBranch = await getTrunkBranch(baseDir);

      // Always pull the branch to ensure it's at the latest remote state.
      // For workspace mode, copy-based clones may have a stale branch.
      log(`Checking out ${branchName}...`);
      const checkedOut = await pullWorkspaceRefIfExists(
        baseDir,
        branchName,
        'origin',
        currentPlanFile,
        {
          skipJjDescription: true,
        }
      );
      if (!checkedOut) {
        throw new Error(`Branch "${branchName}" does not exist locally or on origin.`);
      }

      const beforeRevision = await getRebaseTargetRevision(baseDir, branchName, isJj);
      let effectiveBaseBranch: string | null = null;
      let shouldClearBaseFields = false;

      if (options.base) {
        if (options.base === branchName) {
          throw new Error(
            `Base branch "${options.base}" is the same as the plan's own branch. A plan cannot use its own branch as its base.`
          );
        }
        await fetchRemoteBranch(baseDir, options.base);
        const existsOnRemote = await remoteBranchExists(baseDir, options.base);
        if (!existsOnRemote) {
          throw new Error(`Base branch "${options.base}" does not exist on remote.`);
        }
        if (options.base === trunkBranch) {
          shouldClearBaseFields = true;
        } else {
          effectiveBaseBranch = options.base;
        }
      } else if (resolved.plan.baseBranch && resolved.plan.baseBranch !== trunkBranch) {
        if (resolved.plan.baseBranch === branchName) {
          log(
            `Plan's baseBranch "${resolved.plan.baseBranch}" is the same as its own branch. Clearing and using trunk.`
          );
          shouldClearBaseFields = true;
        } else {
          await fetchRemoteBranch(baseDir, resolved.plan.baseBranch);
          const existsOnRemote = await remoteBranchExists(baseDir, resolved.plan.baseBranch);
          if (existsOnRemote) {
            effectiveBaseBranch = resolved.plan.baseBranch;
          } else {
            log(
              `Base branch "${resolved.plan.baseBranch}" no longer exists on remote. Falling back to trunk.`
            );
            shouldClearBaseFields = true;
          }
        }
      } else if (!resolved.plan.baseBranch && (resolved.plan.basePlan || resolved.plan.parent)) {
        const resolvedBaseBranch = await resolveEffectivePlanBase({
          plan: resolved.plan,
          config: effectiveConfig,
          baseDir,
          trunkBranch,
          fetchBasePlanRemote: true,
          onMissingBasePlanBranch: (basePlanBranch) => {
            log(
              `Base plan branch "${basePlanBranch}" no longer exists on remote. Falling back to trunk.`
            );
          },
        });
        if (resolvedBaseBranch !== branchName && resolvedBaseBranch !== trunkBranch) {
          effectiveBaseBranch = resolvedBaseBranch;
        }
      }

      const rebaseTargetBranch = effectiveBaseBranch ?? trunkBranch;
      const rebaseTarget = isJj ? rebaseTargetBranch : `origin/${rebaseTargetBranch}`;

      if (isJj && effectiveBaseBranch) {
        await ensureLocalJjBookmark(baseDir, effectiveBaseBranch);
      }

      log(`Rebasing ${branchName} onto ${rebaseTarget}...`);
      const rebaseResult = isJj
        ? await spawnAndLogOutput(['jj', 'rebase', '-b', branchName, '-d', rebaseTargetBranch], {
            cwd: baseDir,
          })
        : await spawnAndLogOutput(['git', 'rebase', rebaseTarget], { cwd: baseDir });

      if (!isJj && rebaseResult.exitCode !== 0 && !(await isGitRebaseInProgress(baseDir))) {
        throw new Error(`Git rebase failed: ${rebaseResult.stderr || rebaseResult.stdout}`);
      }

      if (isJj && rebaseResult.exitCode !== 0) {
        throw new Error(`Jujutsu rebase failed: ${rebaseResult.stderr || rebaseResult.stdout}`);
      }

      const conflictsDetected = isJj
        ? await hasJujutsuConflicts(baseDir)
        : await isGitRebaseInProgress(baseDir);

      if (conflictsDetected) {
        log('Conflicts detected. Launching executor to resolve them...');
        await resolveRebaseConflicts({
          baseDir,
          plan: resolved.plan,
          planFilePath: currentPlanFile,
          isJj,
          executorName: options.executor ?? effectiveConfig.defaultExecutor ?? DEFAULT_EXECUTOR,
          model: options.model,
          terminalInput: options.terminalInput,
          configTerminalInput: effectiveConfig.terminalInput,
          config: effectiveConfig,
        });

        // Verify the branch is actually rebased onto trunk (not silently aborted).
        const isRebased = await isBranchRebasedOnto(baseDir, branchName, rebaseTarget, isJj);
        if (!isRebased) {
          throw new Error(
            `Rebase appears to have been aborted or backed out. Branch "${branchName}" is not based on ${rebaseTarget}.`
          );
        }
      }

      const afterCommit = await getRebaseTargetRevision(baseDir, branchName, isJj);
      const changed =
        beforeRevision === null || afterCommit === null ? true : beforeRevision !== afterCommit;

      if (resolved.plan.uuid) {
        const db = getDatabase();
        if (shouldClearBaseFields) {
          await clearPlanBaseTracking(db, effectiveConfig, resolved.plan.uuid);
          log('Cleared base tracking fields (rebased onto trunk).');
        } else if (effectiveBaseBranch) {
          const mergeBase = await getMergeBase(baseDir, effectiveBaseBranch, branchName);
          if (mergeBase) {
            const changeId = isJj ? await getJjChangeId(baseDir, mergeBase) : undefined;
            await setPlanBaseTracking(db, effectiveConfig, resolved.plan.uuid, {
              ...(options.base ? { baseBranch: effectiveBaseBranch } : {}),
              baseCommit: mergeBase,
              baseChangeId: changeId,
            });
          } else if (options.base) {
            // Still persist the baseBranch even if merge-base fails
            await setPlanBaseTracking(db, effectiveConfig, resolved.plan.uuid, {
              baseBranch: effectiveBaseBranch,
            });
          }
        }

        try {
          const repoRootForMaterialize = (await getGitRoot(baseDir)) ?? baseDir;
          await materializePlan(resolved.planId, repoRootForMaterialize);
        } catch (err) {
          warn(
            `Failed to rematerialize plan ${resolved.planId} after base tracking update: ${err as Error}`
          );
        }
      }

      if (options.push === false) {
        log('Skipping push because --no-push was provided.');
        if (!changed) {
          log(`Branch ${branchName} is already up to date with ${rebaseTargetBranch}.`);
        }
        return;
      }

      if (!changed) {
        // Even if the rebase was a no-op, the branch may not be on the remote yet.
        const hasRemote = isJj
          ? await remoteBranchExistsJj(baseDir, branchName)
          : await remoteBranchExistsGit(baseDir, branchName);
        if (hasRemote) {
          log(`Branch ${branchName} is already up to date with ${rebaseTargetBranch}.`);
          return;
        }
        log(`Branch ${branchName} is up to date with ${rebaseTargetBranch} but not yet pushed.`);
      }

      log(`Pushing ${branchName}...`);
      await pushRebasedBranch(baseDir, branchName, isJj);
      log(`Successfully rebased ${branchName} onto ${rebaseTargetBranch}.`);
    },
  });
}

async function resolveRebasePlan(
  planId: number | undefined,
  options: Pick<RebaseCommandOptions, 'current' | 'next'>,
  repoRoot: string,
  configPath?: string
): Promise<RebasePlanContext> {
  if (options.next || options.current) {
    const plan = await findNextPlanFromDb(repoRoot, repoRoot, {
      includePending: true,
      includeInProgress: options.current,
    });

    if (!plan) {
      if (options.current) {
        throw new Error(
          'No current plans found. No plans are in progress or ready to be implemented.'
        );
      }
      throw new Error('No ready plans found. All pending plans have incomplete dependencies.');
    }

    if (typeof plan.id !== 'number') {
      throw new Error('Resolved plan does not have a numeric ID.');
    }

    const resolved = await resolvePlanByNumericId(plan.id, repoRoot);
    return {
      planId: plan.id,
      plan: resolved.plan,
      planFile: resolved.planPath ?? '',
      repoRoot,
    };
  }

  if (!planId) {
    throw new Error('Please provide a numeric plan ID or use --next/--current to find a plan.');
  }

  const planRepoRoot = await resolveRepoRoot(configPath, repoRoot);
  const resolved = await resolvePlanByNumericId(planId, planRepoRoot);
  const resolvedPlanId = resolved.plan.id;
  if (typeof resolvedPlanId !== 'number') {
    throw new Error('Resolved plan does not have a numeric ID.');
  }
  return {
    planId: resolvedPlanId,
    plan: resolved.plan,
    planFile: resolved.planPath ?? '',
    repoRoot: planRepoRoot,
  };
}

async function getRebaseTargetRevision(
  baseDir: string,
  branchName: string,
  isJj: boolean
): Promise<string | null> {
  if (!isJj) {
    return getCurrentCommitHash(baseDir);
  }

  return getBookmarkCommitHash(baseDir, branchName);
}

async function getBookmarkCommitHash(baseDir: string, branchName: string): Promise<string | null> {
  const result = await spawnAndLogOutput(
    ['jj', 'log', '-r', branchName, '--no-graph', '-T', 'commit_id'],
    {
      cwd: baseDir,
      quiet: true,
    }
  );

  if (result.exitCode !== 0) {
    return null;
  }

  const commitId = result.stdout.trim();
  return commitId.length > 0 ? commitId : null;
}

async function pushRebasedBranch(
  baseDir: string,
  branchName: string,
  isJj: boolean
): Promise<void> {
  const result = isJj
    ? await spawnAndLogOutput(['jj', 'git', 'push', '--bookmark', branchName], { cwd: baseDir })
    : await spawnAndLogOutput(['git', 'push', '--force-with-lease', 'origin', branchName], {
        cwd: baseDir,
      });

  if (result.exitCode !== 0) {
    const vcsName = isJj ? 'Jujutsu' : 'Git';
    throw new Error(`${vcsName} push failed: ${result.stderr || result.stdout}`);
  }
}
