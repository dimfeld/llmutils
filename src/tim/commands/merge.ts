import chalk from 'chalk';
import type { Command } from 'commander';
import {
  ensureLocalJjBookmark,
  fetchRemoteBranch,
  getGitRoot,
  getMergeBase,
  getTrunkBranch,
  getUsingJj,
  hasUncommittedChanges,
  remoteBranchExists,
  stashUncommittedGitChanges,
} from '../../common/git.js';
import { spawnAndLogOutput } from '../../common/process.js';
import { log, warn } from '../../logging.js';
import { isTunnelActive } from '../../logging/tunnel_client.js';
import { loadEffectiveConfig } from '../configLoader.js';
import type { TimConfig } from '../configSchema.js';
import { DEFAULT_EXECUTOR } from '../executors/index.js';
import type { Executor } from '../executors/types.js';
import { runWithHeadlessAdapterIfEnabled, updateHeadlessSessionInfo } from '../headless.js';
import { materializePlan, resolveProjectContext, withPlanAutoSync } from '../plan_materialize.js';
import { resolveRepoRoot } from '../plan_repo_root.js';
import type { PlanSchema } from '../planSchema.js';
import { resolvePlanByNumericId, setPlanStatusById } from '../plans.js';
import { loadPlansFromDb } from '../plans_db.js';
import { resolveEffectivePlanBase } from '../plans/base_plan_resolution.js';
import { checkAndMarkParentDone } from '../plans/parent_cascade.js';
import { squashPlanBranch } from '../workspace/squash_plan_branch.js';
import { setupWorkspace } from '../workspace/workspace_setup.js';
import {
  abortGitRebase,
  isBranchRebasedOnto,
  isGitRebaseInProgress,
  resolvePlanBranchName,
  resolveRebaseConflicts,
} from './rebase_shared.js';
import { MERGEABLE_PLAN_STATUSES, resolveMergeSequence } from './merge_sequence.js';
import { pullWorkspaceRefIfExists } from './workspace.js';

const MAX_PUSH_ATTEMPTS = 3;

export interface MergeCommandOptions {
  executor?: string;
  model?: string;
  terminalInput?: boolean;
  workspace?: string;
  autoWorkspace?: boolean;
  newWorkspace?: boolean;
}

interface MergeContext {
  /** The checkout in which the merge runs. */
  baseDir: string;
  isJj: boolean;
  branchName: string;
  trunkBranch: string;
  /** Origin's trunk, as a Git ref or a jj revset. */
  trunkRef: string;
  plan: PlanSchema;
  planFile: string;
  config: TimConfig;
  options: MergeCommandOptions;
  executor?: Executor;
}

export type FinalizePlanBranchResult = { merged: true } | { merged: false; note: string };

/**
 * Finalize an already checked-out completed plan without changing its status. A plan with an
 * unmerged base is not merged, and its work stays on the plan branch.
 */
export async function finalizePlanBranch(options: {
  baseDir: string;
  isJj: boolean;
  branchName: string;
  plan: PlanSchema;
  planFile: string;
  config: TimConfig;
  executor: Executor;
}): Promise<FinalizePlanBranchResult> {
  const trunkBranch = await getTrunkBranch(options.baseDir);
  if (options.branchName === trunkBranch) {
    throw new Error(`The plan branch is the trunk branch "${trunkBranch}".`);
  }
  const ctx: MergeContext = {
    ...options,
    trunkBranch,
    trunkRef: options.isJj ? `${trunkBranch}@origin` : `origin/${trunkBranch}`,
    options: {},
  };
  await ensureCleanCheckout(ctx.baseDir, ctx.isJj, false);
  if (!(await fetchRemoteBranch(ctx.baseDir, trunkBranch))) {
    throw new Error(`Could not fetch ${trunkBranch} from origin.`);
  }
  await alignLocalTrunk(ctx);
  const unmergedBase = await findUnmergedBase(ctx);
  if (unmergedBase !== undefined) {
    return {
      merged: false,
      note: `Plan ${ctx.plan.id} was not merged because its base branch "${unmergedBase}" is unmerged.`,
    };
  }
  const restoreBranch = await captureBranchState(ctx);
  try {
    await mergeBranchIntoTrunk(ctx, []);
  } catch (err) {
    await restoreBranch();
    throw err;
  }
  await deleteBranchAndCheckOutTrunk(ctx);
  return { merged: true };
}

export async function handleMergeCommand(
  planId: number,
  options: MergeCommandOptions,
  command: Command
): Promise<void> {
  const globalOpts = command.parent?.opts() ?? {};
  const fallbackRoot = (await getGitRoot()) || process.cwd();
  const repoRoot = await resolveRepoRoot(globalOpts.config, fallbackRoot);
  const config = await loadEffectiveConfig(globalOpts.config, { cwd: repoRoot });
  const { plan, planPath } = await resolvePlanByNumericId(planId, repoRoot);

  await runWithHeadlessAdapterIfEnabled({
    enabled: !isTunnelActive(),
    command: 'merge',
    interactive: options.terminalInput !== false,
    plan: { id: plan.id, uuid: plan.uuid, title: plan.title },
    callback: async () => {
      try {
        await runMerge();
      } catch (err) {
        // The session must have the reason, for a caller that reads only the session.
        warn(`The merge failed: ${(err as Error).message}`);
        throw err;
      }
    },
  });

  // These checks run in the session, so that a refusal is recorded as a failed job.
  async function runMerge(): Promise<void> {
    if (config.developmentWorkflow !== 'trunk-based') {
      throw new Error('tim merge is available only when developmentWorkflow is "trunk-based".');
    }

    const trunkBranch = await getTrunkBranch(repoRoot);
    const { repository } = await resolveProjectContext(repoRoot);
    const { plans } = loadPlansFromDb(repoRoot, repository.repositoryId);
    plans.set(plan.id, plan);
    const branchNames = new Map<number, string>();
    async function branchOf(entry: PlanSchema): Promise<string> {
      let branchName = branchNames.get(entry.id);
      if (branchName === undefined) {
        branchName = await resolvePlanBranchName(entry, repoRoot, config);
        branchNames.set(entry.id, branchName);
      }
      return branchName;
    }

    // Validate the plan before the stack lookup, which contacts origin.
    if (!plan.epic && !MERGEABLE_PLAN_STATUSES.has(plan.status)) {
      throw new Error(
        `Plan ${plan.id} has the status "${plan.status}". Only plans with the status needs_review, reviewed, or done can be merged.`
      );
    }
    if (!plan.epic && (await branchOf(plan)) === trunkBranch) {
      throw new Error(`The branch of plan ${plan.id} is the trunk branch "${trunkBranch}".`);
    }

    const sequence = await resolveMergeSequence({
      target: plan,
      plans,
      hasRemoteBranch: async (entry) => remoteBranchExists(repoRoot, await branchOf(entry)),
    });
    for (const entry of sequence) {
      if ((await branchOf(entry)) === trunkBranch) {
        throw new Error(`The branch of plan ${entry.id} is the trunk branch "${trunkBranch}".`);
      }
    }
    if (sequence.length === 0) {
      log(`The work of epic ${plan.id} is already merged to ${trunkBranch}.`);
      return;
    }
    if (sequence.length > 1 || sequence[0].id !== plan.id) {
      log(
        `Merging ${sequence.length} plans in this order: ${sequence.map((entry) => entry.id).join(', ')}`
      );
    }

    let baseDir = repoRoot;
    let planFile = planPath ?? '';
    let preparedWorkspace = false;

    if (options.workspace !== undefined || options.autoWorkspace || options.newWorkspace) {
      const workspaceResult = await setupWorkspace(
        {
          workspace: options.workspace,
          autoWorkspace: options.autoWorkspace,
          newWorkspace: options.newWorkspace,
          createBranch: false,
          planId: plan.id,
          planUuid: plan.uuid,
          checkoutBranch: await branchOf(sequence[0]),
          allowPrimaryWorkspaceWhenLocked: true,
        },
        baseDir,
        planFile || undefined,
        config,
        'tim merge'
      );
      baseDir = workspaceResult.baseDir;
      planFile = workspaceResult.planFile;
      preparedWorkspace = workspaceResult.workspaceTaskId !== undefined;
      updateHeadlessSessionInfo({ workspacePath: baseDir });
    }

    const isJj = await getUsingJj(baseDir);
    await ensureCleanCheckout(baseDir, isJj, preparedWorkspace);

    // The heads of the branches that this run merged, as they were before the merge. A plan
    // stacked on one of them still has its original commits.
    const mergedHeads: string[] = [];
    for (const entry of sequence) {
      // Read the plan again, because the merge of a plan below it can change it.
      const resolved = await resolvePlanByNumericId(entry.id, repoRoot);
      const ctx: MergeContext = {
        baseDir,
        isJj,
        branchName: await branchOf(entry),
        trunkBranch,
        trunkRef: isJj ? `${trunkBranch}@origin` : `origin/${trunkBranch}`,
        plan: resolved.plan,
        planFile: entry.id === plan.id ? planFile : (resolved.planPath ?? ''),
        config,
        options,
      };
      try {
        mergedHeads.push(await mergePlan(ctx, repoRoot, mergedHeads));
      } catch (err) {
        if (mergedHeads.length > 0) {
          const merged = sequence.slice(0, mergedHeads.length).map((done) => done.id);
          warn(
            `Plans ${merged.join(', ')} are merged to ${trunkBranch}. Plan ${entry.id} is not. Fix the problem and run "tim merge ${plan.id}" again to merge the rest.`
          );
        }
        throw err;
      }
    }

    if (sequence.length > 1) {
      log(chalk.green(`✓ Merged ${sequence.length} plans to ${trunkBranch}.`));
    }
  }
}

/**
 * Merge one plan branch to trunk, mark the plan done, and delete the branch. Returns the head of
 * the branch before the merge.
 */
async function mergePlan(
  ctx: MergeContext,
  repoRoot: string,
  mergedHeads: readonly string[]
): Promise<string> {
  const { baseDir, branchName, isJj, plan, planFile, trunkBranch } = ctx;
  log(`Checking out ${branchName}...`);
  const checkedOut = await pullWorkspaceRefIfExists(baseDir, branchName, 'origin', planFile, {
    skipJjDescription: true,
  });
  if (!checkedOut) {
    throw new Error(`Branch "${branchName}" does not exist locally or on origin.`);
  }
  await alignLocalTrunk(ctx);
  // The merge would also push the commits of an unmerged base branch.
  const unmergedBase = await findUnmergedBase(ctx);
  if (unmergedBase !== undefined) {
    throw new Error(
      `Plan ${plan.id} is stacked on branch "${unmergedBase}", which is not merged yet. Merge the base branch first.`
    );
  }

  const headBefore = await getCommitId(ctx, branchName);
  const restoreBranch = await captureBranchState(ctx);
  let trunkIsCurrent = false;
  try {
    await mergeBranchIntoTrunk(ctx, mergedHeads);
    trunkIsCurrent = true;
    await completePlan(ctx, repoRoot);
  } catch (err) {
    // After the trunk push, only Git needs the original branch for a second run: a Git
    // checkout of the branch fails if the branch is different from origin. In jj, the
    // restore would also move the trunk bookmark back.
    if (!trunkIsCurrent || !isJj) {
      await restoreBranch();
    }
    throw err;
  }

  await deleteBranchAndCheckOutTrunk(ctx);
  log(chalk.green(`✓ Plan ${plan.id} is merged to ${trunkBranch} and marked done.`));
  return headBefore;
}

/**
 * Make sure that the squash, which commits all pending changes, does not include changes that are
 * not part of the plan branch.
 */
async function ensureCleanCheckout(
  baseDir: string,
  isJj: boolean,
  preparedWorkspace: boolean
): Promise<void> {
  if (!(await hasUncommittedChanges(baseDir))) {
    return;
  }

  if (!preparedWorkspace) {
    throw new Error(
      `${baseDir} has uncommitted changes. Commit them or move them away before you merge the plan.`
    );
  }

  // The setup starts from a clean checkout, so these changes come from the setup itself, such as
  // a lock file that an update command changed. In jj they stay behind in their own commit when
  // the plan branch is checked out.
  if (!isJj) {
    const message = await stashUncommittedGitChanges(baseDir, 'changes from workspace setup');
    if (message) {
      warn(`Stashed the changes that the workspace setup made: "${message}".`);
    }
  }
}

async function runChecked(ctx: MergeContext, args: string[], description: string): Promise<string> {
  const result = await spawnAndLogOutput(args, { cwd: ctx.baseDir, quiet: true });
  if (result.exitCode !== 0) {
    throw new Error(`Failed to ${description}: ${(result.stderr || result.stdout).trim()}`);
  }
  return result.stdout.trim();
}

/** List the commits that `to` contains and `from` does not. */
async function listCommits(ctx: MergeContext, from: string, to: string): Promise<string[]> {
  const output = await runChecked(
    ctx,
    ctx.isJj
      ? ['jj', 'log', '-r', `${from}..${to}`, '--no-graph', '-T', 'commit_id ++ "\\n"']
      : ['git', 'rev-list', `${from}..${to}`],
    `list the commits in ${from}..${to}`
  );
  return output.split('\n').filter((line) => line.length > 0);
}

async function getCommitId(ctx: MergeContext, revision: string): Promise<string> {
  return runChecked(
    ctx,
    ctx.isJj
      ? ['jj', 'log', '-r', revision, '--no-graph', '-T', 'commit_id']
      : ['git', 'rev-parse', '--verify', `${revision}^{commit}`],
    `find ${revision}`
  );
}

/**
 * Stop if the local trunk has commits that are not on origin, because the merge moves the local
 * trunk to the new commit on origin. In jj, also put the local trunk bookmark at origin's trunk.
 */
async function alignLocalTrunk(ctx: MergeContext): Promise<void> {
  let localTrunk: string;
  if (ctx.isJj) {
    // This form also works when the bookmark does not exist or has a conflict.
    localTrunk = `bookmarks(exact:${JSON.stringify(ctx.trunkBranch)})`;
  } else {
    localTrunk = `refs/heads/${ctx.trunkBranch}`;
    const exists = await spawnAndLogOutput(['git', 'rev-parse', '--verify', '-q', localTrunk], {
      cwd: ctx.baseDir,
      quiet: true,
    });
    if (exists.exitCode !== 0) {
      return;
    }
  }

  if ((await listCommits(ctx, ctx.trunkRef, localTrunk)).length > 0) {
    throw new Error(
      `The local branch "${ctx.trunkBranch}" has commits that are not on origin. Push or move them before you merge the plan.`
    );
  }
  if (ctx.isJj) {
    await ensureLocalJjBookmark(ctx.baseDir, ctx.trunkBranch);
  }
}

/** Return the live branch that the plan is stacked on, if there is one. */
async function findUnmergedBase(ctx: MergeContext): Promise<string | undefined> {
  const baseBranch = await resolveEffectivePlanBase({
    plan: ctx.plan,
    config: ctx.config,
    baseDir: ctx.baseDir,
    trunkBranch: ctx.trunkBranch,
  });
  if (baseBranch === ctx.trunkBranch || baseBranch === ctx.branchName) {
    return undefined;
  }
  return (await remoteBranchExists(ctx.baseDir, baseBranch)) ? baseBranch : undefined;
}

/** Record the state of the plan branch, and return a function that restores it. */
async function captureBranchState(ctx: MergeContext): Promise<() => Promise<void>> {
  const { branchName, isJj } = ctx;
  const state = isJj
    ? await runChecked(
        ctx,
        ['jj', 'op', 'log', '--limit', '1', '--no-graph', '-T', 'id'],
        'read the jj operation log'
      )
    : await getCommitId(ctx, 'HEAD');

  return async () => {
    try {
      if (isJj) {
        await runChecked(ctx, ['jj', 'op', 'restore', state], 'restore the jj operation');
      } else {
        if (await isGitRebaseInProgress(ctx.baseDir)) {
          await abortGitRebase(ctx.baseDir);
        }
        await runChecked(
          ctx,
          ['git', 'checkout', '--force', '-B', branchName, state],
          'restore the branch'
        );
      }
      log(`Restored "${branchName}" to its state before the merge.`);
    } catch (err) {
      warn(
        `Could not restore "${branchName}" to ${isJj ? 'operation' : 'commit'} ${state}: ${err as Error}`
      );
    }
  };
}

/**
 * Squash the plan branch, rebase it onto origin's trunk, and push it as the new trunk. Returns
 * when origin's trunk contains the plan's changes, and throws in all other cases.
 */
async function mergeBranchIntoTrunk(
  ctx: MergeContext,
  mergedHeads: readonly string[]
): Promise<void> {
  const { branchName, trunkBranch, trunkRef } = ctx;
  if ((await listCommits(ctx, trunkRef, branchName)).length === 0) {
    log(`${branchName} is already merged to ${trunkBranch}.`);
    return;
  }

  let baseRevision = await resolveBaseRevision(ctx, mergedHeads);
  if ((await listCommits(ctx, baseRevision, branchName)).length === 0) {
    throw new Error(`Branch "${branchName}" has no commits after its base ${baseRevision}.`);
  }
  await squashBranch(ctx, baseRevision);

  for (let attempt = 1; attempt <= MAX_PUSH_ATTEMPTS; attempt++) {
    if (!(await rebaseOntoTrunk(ctx, baseRevision))) {
      log(`The changes of ${branchName} are already on ${trunkBranch}.`);
      return;
    }

    baseRevision = await getCommitId(ctx, trunkRef);
    if (await pushTrunk(ctx, baseRevision)) {
      return;
    }
    log(`${trunkBranch} moved on origin during the merge.`);
  }

  throw new Error(
    `Could not push to ${trunkBranch}: it moved on origin during each of ${MAX_PUSH_ATTEMPTS} attempts.`
  );
}

/**
 * Find the commit after which the plan's own commits start. `mergedHeads` are the heads of the
 * branches that this run already squash-merged, in merge order.
 */
async function resolveBaseRevision(
  ctx: MergeContext,
  mergedHeads: readonly string[]
): Promise<string> {
  // In Git, a branch stacked on a branch that this run merged still has the original commits of
  // that branch. They end at its old head. In jj, the squash already moved the stacked commits.
  for (const head of mergedHeads.toReversed()) {
    if (
      (await isAncestor(ctx, head, ctx.branchName)) &&
      !(await isAncestor(ctx, head, ctx.trunkRef))
    ) {
      return head;
    }
  }

  const { baseCommit } = ctx.plan;
  // If the base plan was squashed onto trunk, the branch still has the base plan's original
  // commits. They end at the recorded base commit.
  if (
    baseCommit &&
    (await isAncestor(ctx, baseCommit, ctx.branchName)) &&
    !(await isAncestor(ctx, baseCommit, ctx.trunkRef))
  ) {
    return baseCommit;
  }

  const mergeBase = await getMergeBase(
    ctx.baseDir,
    ctx.isJj ? ctx.trunkRef : ctx.trunkBranch,
    ctx.branchName
  );
  if (!mergeBase) {
    throw new Error(`Could not find a common commit of "${ctx.branchName}" and ${ctx.trunkRef}.`);
  }
  return mergeBase;
}

async function isAncestor(ctx: MergeContext, commit: string, descendant: string): Promise<boolean> {
  const result = await spawnAndLogOutput(
    ctx.isJj
      ? ['jj', 'log', '-r', `${commit} & ::${descendant}`, '--no-graph', '-T', 'commit_id']
      : ['git', 'merge-base', '--is-ancestor', commit, descendant],
    { cwd: ctx.baseDir, quiet: true }
  );
  return result.exitCode === 0 && (!ctx.isJj || result.stdout.trim().length > 0);
}

async function squashBranch(ctx: MergeContext, baseRevision: string): Promise<void> {
  const title = ctx.plan.title?.trim() || `Plan ${ctx.plan.id}`;
  const result = await squashPlanBranch({
    workspacePath: ctx.baseDir,
    refName: ctx.branchName,
    baseRevision,
    title,
    ignoreImmutable: true,
  });
  if (result.squashed) {
    return;
  }
  if (result.code !== 'too-few-commits') {
    throw new Error(`Could not squash "${ctx.branchName}": ${result.reason}`);
  }

  // A single commit keeps its message. jj does not push a commit without a description, and tim
  // uses "." as a placeholder for one.
  if (ctx.isJj) {
    const description = await runChecked(
      ctx,
      ['jj', 'log', '-r', ctx.branchName, '--no-graph', '-T', 'description'],
      'read the commit description'
    );
    if (description === '' || description === '.') {
      await runChecked(
        ctx,
        ['jj', 'describe', '--ignore-immutable', ctx.branchName, '-m', title],
        'describe the commit'
      );
    }
  }
}

/**
 * Rebase the plan's commits onto origin's trunk, and start the executor if there are conflicts.
 * Returns false when trunk already contains the changes, so that no commits are left.
 */
async function rebaseOntoTrunk(ctx: MergeContext, baseRevision: string): Promise<boolean> {
  const { baseDir, branchName, isJj, trunkRef, options, config } = ctx;
  log(`Rebasing ${branchName} onto ${trunkRef}...`);
  const result = await spawnAndLogOutput(
    isJj
      ? [
          'jj',
          'rebase',
          '--ignore-immutable',
          '--skip-emptied',
          '-s',
          `roots(${baseRevision}..${branchName})`,
          '-d',
          trunkRef,
        ]
      : ['git', 'rebase', '--onto', trunkRef, baseRevision],
    { cwd: baseDir }
  );
  if (result.exitCode !== 0 && (isJj || !(await isGitRebaseInProgress(baseDir)))) {
    throw new Error(`Rebase failed: ${result.stderr || result.stdout}`);
  }

  const hadConflicts = await hasUnfinishedRebase(ctx);
  if (hadConflicts) {
    log('Conflicts detected. Launching executor to resolve them...');
    await resolveRebaseConflicts({
      baseDir,
      plan: ctx.plan,
      planFilePath: ctx.planFile,
      isJj,
      executorName: options.executor ?? config.defaultExecutor ?? DEFAULT_EXECUTOR,
      model: options.model,
      terminalInput: options.terminalInput,
      configTerminalInput: config.terminalInput,
      config,
      executor: ctx.executor,
    });
    if (await hasUnfinishedRebase(ctx)) {
      throw new Error(`Conflicts remain in "${branchName}" after the executor session finished.`);
    }
  }

  if (!(await isBranchRebasedOnto(baseDir, branchName, trunkRef, isJj))) {
    throw new Error(`Branch "${branchName}" is not based on ${trunkRef} after the rebase.`);
  }

  const hasCommits = (await listCommits(ctx, trunkRef, branchName)).length > 0;
  if (!hasCommits && hadConflicts) {
    // Do not report the plan as merged if the executor dropped its changes.
    throw new Error(`The conflict resolution left no changes in "${branchName}".`);
  }
  return hasCommits;
}

async function hasUnfinishedRebase(ctx: MergeContext): Promise<boolean> {
  if (!ctx.isJj) {
    return isGitRebaseInProgress(ctx.baseDir);
  }
  const conflicts = await runChecked(
    ctx,
    [
      'jj',
      'log',
      '-r',
      `(${ctx.trunkRef}..${ctx.branchName}) & conflicts()`,
      '--no-graph',
      '-T',
      'commit_id',
    ],
    'check for conflicts'
  );
  return conflicts.length > 0;
}

/**
 * Push the plan branch as the new trunk, without force. Returns false if the push failed because
 * trunk is no longer at `expectedTrunk` on origin.
 */
async function pushTrunk(ctx: MergeContext, expectedTrunk: string): Promise<boolean> {
  const { baseDir, branchName, isJj, trunkBranch, trunkRef } = ctx;
  log(`Pushing ${branchName} to ${trunkBranch}...`);
  if (isJj) {
    await runChecked(
      ctx,
      ['jj', 'bookmark', 'set', trunkBranch, '-r', branchName],
      `move bookmark "${trunkBranch}"`
    );
  }

  const pushResult = await spawnAndLogOutput(
    isJj
      ? ['jj', 'git', 'push', '--remote', 'origin', '--bookmark', trunkBranch]
      : ['git', 'push', 'origin', `refs/heads/${branchName}:refs/heads/${trunkBranch}`],
    { cwd: baseDir }
  );
  if (pushResult.exitCode === 0) {
    return true;
  }

  if (isJj) {
    await runChecked(
      ctx,
      ['jj', 'bookmark', 'set', trunkBranch, '-r', trunkRef, '--allow-backwards'],
      `move bookmark "${trunkBranch}" back`
    );
  }
  const fetched = await fetchRemoteBranch(baseDir, trunkBranch);
  if (!fetched || (await getCommitId(ctx, trunkRef)) === expectedTrunk) {
    throw new Error(
      `Failed to push to ${trunkBranch}: ${(pushResult.stderr || pushResult.stdout).trim()}`
    );
  }
  return false;
}

async function completePlan(ctx: MergeContext, repoRoot: string): Promise<void> {
  const { plan, config, baseDir } = ctx;
  await withPlanAutoSync(plan.id, repoRoot, () => setPlanStatusById(plan.id, 'done', repoRoot));
  if (plan.parent) {
    await checkAndMarkParentDone(plan.parent, config, {
      baseDir: repoRoot,
      onParentMarkedDone(parentPlan) {
        log(chalk.green(`✓ Parent plan "${parentPlan.title}" marked as ${parentPlan.status}`));
      },
    });
  }

  if (baseDir !== repoRoot) {
    try {
      await materializePlan(plan.id, baseDir);
    } catch (err) {
      warn(`Failed to update the plan file in ${baseDir}: ${err as Error}`);
    }
  }
}

/** Failures only cause a warning, because the merge is already complete. */
async function deleteBranchAndCheckOutTrunk(ctx: MergeContext): Promise<void> {
  const { baseDir, branchName, isJj, trunkBranch, trunkRef } = ctx;
  try {
    const existsOnRemote = await remoteBranchExists(baseDir, branchName);

    if (isJj) {
      await runChecked(ctx, ['jj', 'new', trunkBranch], `check out ${trunkBranch}`);
      await runChecked(ctx, ['jj', 'bookmark', 'delete', branchName], 'delete the local branch');
    } else {
      await runChecked(ctx, ['git', 'checkout', trunkBranch, '--'], `check out ${trunkBranch}`);
      await runChecked(ctx, ['git', 'merge', '--ff-only', trunkRef], `update ${trunkBranch}`);
      await runChecked(ctx, ['git', 'branch', '-D', branchName], 'delete the local branch');
    }

    if (existsOnRemote) {
      // Both forms fail if the remote branch has commits that were not fetched.
      await runChecked(
        ctx,
        isJj
          ? ['jj', 'git', 'push', '--remote', 'origin', '--bookmark', branchName]
          : ['git', 'push', '--force-with-lease', 'origin', `:refs/heads/${branchName}`],
        'delete the branch on origin'
      );
    }
  } catch (err) {
    warn(
      `The plan is merged to ${trunkBranch}, but the cleanup of branch "${branchName}" is not complete: ${err as Error}`
    );
  }
}
