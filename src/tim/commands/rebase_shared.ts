import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnAndLogOutput } from '../../common/process.js';
import { error as logError } from '../../logging.js';
import type { TimConfig } from '../configSchema.js';
import { getDatabase } from '../db/database.js';
import { buildTimWorkspaceCommandEnvironmentOptionsForPath } from '../environment_options.js';
import { buildExecutorAndLog } from '../executors/index.js';
import type { Executor, ExecutorCommonOptions } from '../executors/types.js';
import { resolveProjectContext } from '../plan_materialize.js';
import type { PlanSchema } from '../planSchema.js';
import {
  generateBranchNameFromPlan,
  resolveBranchPrefix,
  resolveParentPlanForBranchName,
} from './branch.js';

const GIT_CONFLICT_PROMPT = `Run \`git status\` and \`git diff\` to see the current state of the repository.

This repository is in the middle of a rebase and has conflicts that need to be resolved.

Examine the conflicts and make a todo list of conflicts to fix.

For each conflicting file:
1. Examine the conflict markers and understand both sides
2. Look at the git log for both branches to understand the context of each change
3. Resolve the conflict in the file
4. Run \`git add <file>\` to mark it as resolved
5. After all conflicts in the current commit are resolved, run \`git rebase --continue\`

Note: There may be multiple commits that conflict. After running \`git rebase --continue\`, another commit may have conflicts. Repeat the process until the rebase is complete.

As you make edits, describe your reasoning. If it is not clear to you how a conflict should be resolved, stop and ask me what to do, and I will try to provide guidance or resolve it myself.`;

const JUJUTSU_CONFLICT_PROMPT = `Run \`jj status\` to see the current state of the repository.

This repository was just rebased and has conflicts that need to be resolved.

Examine the conflicts and make a todo list of conflicts to fix.

For each conflict, examine each side and the commits lower in the commit tree that modified the lines to get the context for each one. Unless there's an obvious merge, these conflicts were likely caused by rebasing this branch on top of another (likely main), and so the conflicting changes from the other branch are probably on "main" somewhere.

As you make edits, describe your reasoning. If it is not clear to you how a conflict should be resolved, stop and ask me what to do, and I will try to provide guidance or resolve it myself.

When you use \`jj squash\` as part of this process, do not give it any arguments since the squash message will overwrite the original commit message.`;

/** Get the plan's recorded branch, or the branch name that tim generates for the plan. */
export async function resolvePlanBranchName(
  plan: PlanSchema,
  repoRoot: string,
  config: TimConfig
): Promise<string> {
  if (plan.branch) {
    return plan.branch;
  }

  return generateBranchNameFromPlan(plan, {
    parentPlan: await resolveParentPlanForBranchName(plan, repoRoot),
    branchPrefix: resolveBranchPrefix({
      config,
      db: getDatabase(),
      projectId: (await resolveProjectContext(repoRoot)).projectId,
    }),
  });
}

export async function hasJujutsuConflicts(baseDir: string): Promise<boolean> {
  const result = await spawnAndLogOutput(['jj', 'resolve', '--list'], {
    cwd: baseDir,
    quiet: true,
  });
  // jj resolve --list exits non-zero when there are no conflicts,
  // so we simply check if stdout has content (conflict info).
  return result.stdout.trim().length > 0;
}

export async function isGitRebaseInProgress(baseDir: string): Promise<boolean> {
  const mergePath = await resolveGitPath(baseDir, 'rebase-merge');
  const applyPath = await resolveGitPath(baseDir, 'rebase-apply');
  return fs.existsSync(mergePath) || fs.existsSync(applyPath);
}

async function resolveGitPath(baseDir: string, subpath: string): Promise<string> {
  const result = await spawnAndLogOutput(['git', 'rev-parse', '--git-path', subpath], {
    cwd: baseDir,
    quiet: true,
  });

  if (result.exitCode !== 0) {
    return path.join(baseDir, '.git', subpath);
  }

  const resolved = result.stdout.trim();
  if (resolved.length === 0) {
    return path.join(baseDir, '.git', subpath);
  }

  return path.isAbsolute(resolved) ? resolved : path.join(baseDir, resolved);
}

export async function resolveRebaseConflicts(options: {
  baseDir: string;
  plan: PlanSchema;
  planFilePath: string;
  isJj: boolean;
  executorName: string;
  model?: string;
  terminalInput?: boolean;
  configTerminalInput?: boolean;
  config: TimConfig;
  executor?: Executor;
}): Promise<void> {
  const sharedExecutorOptions: ExecutorCommonOptions = {
    baseDir: options.baseDir,
    model: options.model,
    extraAllowedTools: [
      'Bash(jj squash)',
      'Bash(jj new:*)',
      'Bash(jj edit:*)',
      'Bash(jj resolve:*)',
    ],
    terminalInput:
      options.terminalInput !== false &&
      options.configTerminalInput !== false &&
      process.stdin.isTTY,
    disableInactivityTimeout: true,
    timEnvironment: buildTimWorkspaceCommandEnvironmentOptionsForPath(
      options.config,
      options.baseDir,
      {
        planId: options.plan.id,
        planUuid: options.plan.uuid,
        planFilePath: options.planFilePath,
        branch: options.plan.branch,
      }
    ),
  };

  const executor =
    options.executor ??
    buildExecutorAndLog(options.executorName, sharedExecutorOptions, options.config);
  let executorError: unknown;

  try {
    const result = await executor.execute(
      options.isJj ? JUJUTSU_CONFLICT_PROMPT : GIT_CONFLICT_PROMPT,
      {
        planId: options.plan.id ? String(options.plan.id) : (options.plan.uuid ?? 'rebase'),
        planTitle: options.plan.title || `Rebase ${options.isJj ? 'jj' : 'git'} conflicts`,
        planFilePath: options.planFilePath,
        executionMode: 'bare',
      }
    );
    if (result?.success === false) {
      throw new Error(result.failureDetails?.problems ?? 'Conflict resolution failed.');
    }
  } catch (error) {
    executorError = error;
  }

  if (!options.isJj && executorError && (await isGitRebaseInProgress(options.baseDir))) {
    try {
      await abortGitRebase(options.baseDir);
    } catch (abortError) {
      logError(`Original executor error: ${executorError as Error}`);
      throw abortError;
    }
  }

  if (executorError) {
    throw executorError;
  }

  const conflictsRemain = options.isJj
    ? await hasJujutsuConflicts(options.baseDir)
    : await isGitRebaseInProgress(options.baseDir);

  if (conflictsRemain) {
    throw new Error(
      'Conflicts remain after the executor session finished. Please resolve them manually.'
    );
  }
}

export async function abortGitRebase(baseDir: string): Promise<void> {
  const result = await spawnAndLogOutput(['git', 'rebase', '--abort'], {
    cwd: baseDir,
    quiet: true,
  });

  if (result.exitCode !== 0) {
    throw new Error(`Failed to abort git rebase: ${result.stderr || result.stdout}`);
  }
}

export async function isBranchRebasedOnto(
  baseDir: string,
  branchName: string,
  target: string,
  isJj: boolean
): Promise<boolean> {
  if (isJj) {
    // Check if the target is an ancestor of the branch using ancestors() revset
    const result = await spawnAndLogOutput(
      ['jj', 'log', '-r', `${target} & ancestors(${branchName})`, '--no-graph', '-T', 'commit_id'],
      { cwd: baseDir, quiet: true }
    );
    // If the target commit appears in the ancestors of the branch, the rebase succeeded
    return result.exitCode === 0 && result.stdout.trim().length > 0;
  }

  // For Git, check if rebaseTarget is an ancestor of HEAD
  const result = await spawnAndLogOutput(['git', 'merge-base', '--is-ancestor', target, 'HEAD'], {
    cwd: baseDir,
    quiet: true,
  });
  return result.exitCode === 0;
}
