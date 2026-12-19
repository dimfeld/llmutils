import type { TimWorkspaceCommandEnvironmentOptions } from '../../common/env.js';
import { getCurrentBranchName, getUsingJj } from '../../common/git.js';
import { getLoggerAdapter } from '../../logging/adapter.js';
import { ConsoleAdapter } from '../../logging/console.js';
import { error, log } from '../../logging.js';
import { isTunnelActive } from '../../logging/tunnel_client.js';
import { executePostApplyCommand } from '../actions.js';
import { loadEffectiveConfig } from '../configLoader.js';
import type { TimConfig } from '../configSchema.js';
import { getDatabase } from '../db/database.js';
import { getAssignmentEntry } from '../db/assignment.js';
import { getLatestProofRun } from '../db/proof_run.js';
import { buildTimEnvironmentTemplateContext } from '../environment.js';
import { runWithHeadlessAdapterIfEnabled } from '../headless.js';
import { LifecycleManager } from '../lifecycle.js';
import { resolveProjectContext } from '../plan_materialize.js';
import { parsePlanIdFromCliArg, resolvePlanByUuid } from '../plans.js';
import { resolveRepoRoot } from '../plan_repo_root.js';
import { resolveEffectivePlanBaseWithSource } from '../plans/base_plan_resolution.js';
import type { EpicProofScope } from '../proof/epic_scope.js';
import {
  fetchEpicTips,
  findEpicPushTarget,
  loadEpicProofScope,
  resolveEpicTips,
  type EpicProofTip,
} from '../proof/epic_tips.js';
import { runProofWithFixes } from '../proof/fix_loop.js';
import {
  formatProofResultLine,
  getProofFailureSentence,
  listProofFailures,
} from '../proof/outcome.js';
import { updateProofResultInPr } from '../proof/pr_body_update.js';
import { findProofPushTarget, type ProofPushTarget } from '../proof/push_target.js';
import { ProofNotConfiguredError } from '../proof/runner.js';
import { isShuttingDown } from '../shutdown_state.js';
import { getWorkspaceInfoByPath } from '../workspace/workspace_info.js';
import { setupWorkspace } from '../workspace/workspace_setup.js';
import { prepareStackedBranches } from './pr_rebase.js';
import { pushWorkspaceRefToRemote, setWorkspaceBookmarkToCurrent } from './workspace.js';

interface RootCommandLike {
  parent?: RootCommandLike;
  opts?: () => {
    config?: string;
  };
}

interface ProofCliOptions {
  executor?: string;
  model?: string;
  autoWorkspace?: boolean;
  terminalInput?: boolean;
  fix?: boolean;
  onlyFailed?: boolean;
  maxFixRounds?: number;
}

/** Runs the post-apply commands. Returns the title of the command that failed, or null. */
async function runPostApplyCommands(
  config: TimConfig,
  gitRoot: string,
  timEnvironment: TimWorkspaceCommandEnvironmentOptions
): Promise<string | null> {
  for (const command of config.postApplyCommands ?? []) {
    if (isShuttingDown()) {
      return null;
    }
    if (!(await executePostApplyCommand(command, gitRoot, true, { timEnvironment }))) {
      return command.title;
    }
  }
  return null;
}

/** Makes sure that the fixes go on the branches of the PR, and not on a different branch. */
async function preparePushTarget(target: ProofPushTarget, gitRoot: string): Promise<void> {
  const currentBranch = await getCurrentBranchName(gitRoot);
  if (currentBranch !== target.branch) {
    throw new Error(
      `The plan has an open PR for the branch ${target.branch}, but the current branch is ${currentBranch ?? 'not known'}. Check out ${target.branch}, or use --auto-workspace.`
    );
  }
  const lowerBranches = target.stack?.slice(0, -1) ?? [];
  const prepared = await prepareStackedBranches(gitRoot, lowerBranches, await getUsingJj(gitRoot), {
    createGitBranches: true,
  });
  if (prepared.length < lowerBranches.length) {
    throw new Error('tim was not able to prepare all branches of the split stack.');
  }
}

/** Finds the code to check out for an epic, and refuses a fix that tim cannot do. */
async function prepareEpicTips(
  scope: EpicProofScope,
  repoRoot: string,
  fix: boolean
): Promise<EpicProofTip[]> {
  // The agents work in other clones, so this clone can be behind origin.
  await fetchEpicTips(repoRoot, scope);
  const tips = await resolveEpicTips(repoRoot, scope);
  if (fix && (tips.length > 1 || tips[0].merged)) {
    const reason =
      tips.length > 1
        ? `it has more than one tip (plans ${tips.map((tip) => tip.plan.id).join(', ')})`
        : `the work of plan ${tips[0].plan.id} is already merged`;
    throw new Error(
      `tim cannot fix proof failures for epic ${scope.epic.id}, because ${reason}. Fix the failures in the child plans, and then run proof for the epic again without --fix.`
    );
  }
  return tips;
}

function getRootOptions(command: RootCommandLike | undefined): { config?: string } {
  let current = command;
  while (current?.parent) {
    current = current.parent;
  }

  return current?.opts?.() ?? {};
}

export async function handleProofCommand(
  planIdArg: string | number | undefined,
  options: ProofCliOptions,
  rootCommand: RootCommandLike | undefined
): Promise<void> {
  if (planIdArg === undefined) {
    throw new Error('A numeric plan ID is required');
  }

  if (options.maxFixRounds !== undefined && !options.fix) {
    throw new Error('--max-fix-rounds requires --fix');
  }

  const globalOpts = getRootOptions(rootCommand);
  const config = await loadEffectiveConfig(globalOpts.config);
  const planId = typeof planIdArg === 'number' ? planIdArg : parsePlanIdFromCliArg(planIdArg);
  const repoRoot = await resolveRepoRoot(globalOpts.config, process.cwd());
  const context = await resolveProjectContext(repoRoot);
  const planUuid = context.planIdToUuid.get(planId);
  if (!planUuid) {
    throw new Error(`Plan not found: ${planId}`);
  }

  const storedRun = options.onlyFailed ? getLatestProofRun(getDatabase(), planUuid) : null;
  const storedFailures = storedRun ? listProofFailures(storedRun.result) : [];
  if (options.onlyFailed && storedFailures.length === 0) {
    log('The plan has no stored proof failures.');
    return;
  }

  const { plan, planPath } = await resolvePlanByUuid(planUuid, repoRoot, { context });
  const assignment = getAssignmentEntry(getDatabase(), context.projectId, planUuid);
  const hasConfiguredWorkspace = (assignment?.workspacePaths.length ?? 0) > 0;

  let workspacePath = repoRoot;
  let workspacePlanPath = planPath ?? undefined;
  const epicScope = loadEpicProofScope(getDatabase(), planUuid) ?? undefined;
  const epicTip = epicScope
    ? (await prepareEpicTips(epicScope, repoRoot, options.fix === true))[0]
    : undefined;
  const workspaceMode =
    epicTip !== undefined || options.autoWorkspace === true || hasConfiguredWorkspace;

  await runWithHeadlessAdapterIfEnabled({
    enabled: !isTunnelActive(),
    command: 'proof',
    interactive: options.terminalInput !== false,
    plan: {
      id: plan.id,
      uuid: plan.uuid,
      title: plan.title,
    },
    callback: async () => {
      if (workspaceMode) {
        const workspaceResult = await setupWorkspace(
          {
            autoWorkspace: true,
            planId,
            planUuid,
            nonInteractive: options.terminalInput === false,
            allowPrimaryWorkspaceWhenLocked: true,
            // An epic has no branch of its own. Do not create one, and do not change the epic.
            ...(epicTip && {
              checkoutBranch: epicTip.branch,
              createBranch: false,
              requireWorkspace: true,
              skipBaseTracking: true,
            }),
          },
          repoRoot,
          planPath ?? undefined,
          config,
          'tim proof'
        );
        workspacePath = workspaceResult.baseDir;
        workspacePlanPath = workspaceResult.planFile || workspacePlanPath;
      }

      const logger = getLoggerAdapter() ?? new ConsoleAdapter();
      const workspaceInfo = getWorkspaceInfoByPath(workspacePath);
      const timEnvironment = {
        environment: config.environment,
        context: buildTimEnvironmentTemplateContext({
          repoPath: repoRoot,
          workspace: workspaceInfo
            ? {
                workspaceId: workspaceInfo.taskId,
                workspaceName: workspaceInfo.name,
                workspacePath: workspaceInfo.workspacePath,
              }
            : {
                workspacePath,
              },
          plan: {
            planId: plan.id,
            planUuid: plan.uuid,
            planFilePath: workspacePlanPath,
            branch: epicTip?.branch ?? plan.branch,
          },
        }),
      };
      const lifecycleManager =
        config.lifecycle?.commands && config.lifecycle.commands.length > 0
          ? new LifecycleManager(
              config.lifecycle.commands,
              workspacePath,
              workspaceInfo?.workspaceType,
              'proof',
              undefined,
              { timEnvironment }
            )
          : undefined;

      try {
        await lifecycleManager?.startup();
        const gitRoot = workspaceMode ? workspacePath : repoRoot;
        let pushTarget: ProofPushTarget | undefined;
        if (options.fix && epicScope && epicTip) {
          const { baseBranch } = await resolveEffectivePlanBaseWithSource({
            plan,
            config,
            baseDir: gitRoot,
          });
          pushTarget = await findEpicPushTarget(getDatabase(), {
            gitRoot,
            scope: epicScope,
            tip: epicTip,
            baseBranch,
          });
        } else if (options.fix) {
          pushTarget = findProofPushTarget(getDatabase(), plan);
        }
        if (pushTarget) {
          await preparePushTarget(pushTarget, gitRoot);
        }

        const result = await runProofWithFixes({
          planUuid,
          gitRoot,
          workspacePath,
          config,
          logger,
          executor: options.executor,
          model: options.model,
          terminalInput: options.terminalInput,
          epicScope,
          startFromStoredResult: options.fix && options.onlyFailed,
          selection:
            options.onlyFailed && !options.fix
              ? { scenarioIds: [...new Set(storedFailures.map(({ scenario }) => scenario.id))] }
              : undefined,
          fix: options.fix
            ? {
                maxFixRounds: options.maxFixRounds,
                executor: options.executor,
                model: options.model,
                runPostApplyCommands: () => runPostApplyCommands(config, gitRoot, timEnvironment),
                isShuttingDown,
                stack: pushTarget?.stack && {
                  branches: pushTarget.stack,
                  tipBranch: pushTarget.branch,
                },
              }
            : undefined,
        });

        const { lastProof, stopReason } = result;
        const storedResult = result.run.result;
        log(formatProofResultLine(storedResult));
        const failureSentence = getProofFailureSentence(storedResult);
        if (options.fix && failureSentence) {
          log(failureSentence);
        }
        if (storedResult.validationError) {
          error(storedResult.validationError);
        }
        if (lastProof) {
          log(
            `Proof generation complete: attached ${lastProof.attachedArtifactUuids.length} artifact(s).`
          );
          if (lastProof.skippedFiles.length > 0) {
            error(`Skipped ${lastProof.skippedFiles.length} oversized proof artifact(s).`);
          }
        }

        await updateProofResultInPr(plan);

        if (
          pushTarget &&
          result.codeChanged &&
          stopReason !== 'post_apply_failed' &&
          stopReason !== 'shutdown'
        ) {
          if ((await getCurrentBranchName(gitRoot)) === pushTarget.branch) {
            if (await getUsingJj(gitRoot)) {
              await setWorkspaceBookmarkToCurrent(gitRoot, pushTarget.branch, '@-');
            }
            await pushWorkspaceRefToRemote({
              workspacePath: gitRoot,
              refName: pushTarget.branch,
              forceWithLease: pushTarget.stack !== undefined,
            });
          } else {
            error(`tim did not push, because ${pushTarget.branch} is not checked out.`);
          }
        }
        if (result.failedPostApplyCommand) {
          throw new Error(
            `Required command "${result.failedPostApplyCommand}" failed after the fix.`
          );
        }
        if (result.error) {
          throw result.error;
        }
      } catch (err) {
        if (err instanceof ProofNotConfiguredError) {
          throw new Error(
            'No proofGeneration config found. Add a proofGeneration block to .tim/config/tim.yml; see README for an example.',
            { cause: err }
          );
        }
        throw err;
      } finally {
        await lifecycleManager?.shutdown();
      }
    },
  });
}
