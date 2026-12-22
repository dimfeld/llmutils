import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { $ } from 'bun';

import {
  getCurrentBranchName,
  getCurrentCommitHash,
  getUsingJj,
  getWorkingCopyStatus,
} from '../../common/git.js';
import { commitAll } from '../../common/process.js';
import { boldMarkdownHeaders, log } from '../../logging.js';
import { ensureArtifactFile, listArtifactsForPlanUuid } from '../artifacts/service.js';
import { isProofArtifact } from '../artifacts/proof.js';
import { setWorkspaceBookmarkToCurrent } from '../commands/workspace.js';
import { getDatabase } from '../db/database.js';
import { getLatestProofRun, updateProofRunResult, type ProofRun } from '../db/proof_run.js';
import { buildTimWorkspaceCommandEnvironmentOptionsForPath } from '../environment_options.js';
import { buildAllowedToolsOptions } from '../executors/allowed_tools.js';
import {
  buildExecutorAndLog,
  DEFAULT_EXECUTOR,
  defaultModelForExecutor,
} from '../executors/index.js';
import { ensureMaterializeDir, TMP_DIR } from '../plan_materialize.js';
import { refreshBeforeRead } from '../plan_server/activation.js';
import { refreshProofState } from '../results/proof_state.js';
import { resolvePlanByUuid } from '../plans.js';
import { applyNotDefectReasons, buildProofFixPrompt, type ProofFixStack } from './fix_prompt.js';
import { listProofManualChecks } from '../db/proof_manual_check.js';
import { loadWorkspaceProofDisplay } from './display.js';
import { listFixableProofFailures, listOpenProofFailures, type ProofFailure } from './outcome.js';
import { updatePlanProofNote } from './plan_note.js';
import type { ProofScenarioSelection } from './prompt.js';
import type { ProofFixStopReason, StoredProofResult } from './results_schema.js';
import {
  isProofConfigured,
  ProofNotConfiguredError,
  runProofGeneration,
  updateStoredProofResult,
  type ProofResult,
  type RunProofGenerationOptions,
} from './runner.js';

const DEFAULT_MAX_FIX_ROUNDS = 2;
/** The fix agent writes this file in the tim-managed directory, which Git ignores. */
const NOT_DEFECTS_FILENAME = 'proof-not-defects.json';

export interface ProofFixOptions {
  /** Overrides `proofGeneration.maxFixRounds`. */
  maxFixRounds?: number;
  /** CLI overrides for the fix session. The executor of the proof agent does not apply to it. */
  executor?: string;
  model?: string;
  /** Returns the title of the command that failed, or null. */
  runPostApplyCommands: () => Promise<string | null>;
  isShuttingDown: () => boolean;
  /** Set when the plan has a split stack. The fix agent then commits and pushes the branches. */
  stack?: ProofFixStack;
}

export interface RunProofWithFixesOptions extends Omit<RunProofGenerationOptions, 'runId'> {
  /** Starts with the newest stored result and not with a proof run. */
  startFromStoredResult?: boolean;
  /** Absent for a run that only reports. Such a run does not commit. */
  fix?: ProofFixOptions;
}

export interface ProofWithFixesResult {
  /** The newest stored run. */
  run: ProofRun;
  /** The newest proof run of this call. Absent when it started from a stored result only. */
  lastProof?: ProofResult;
  fixSessions: number;
  /** True when a fix session changed the code, also when the loop then stopped with an error. */
  codeChanged: boolean;
  stopReason: ProofFixStopReason;
  /** The error for `fix_error` and `proof_error`. */
  error?: Error;
  /** The title of the command for `post_apply_failed`. */
  failedPostApplyCommand?: string;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** A value for the content of the checkout. Undefined when it is not available. */
async function getContentId(gitRoot: string): Promise<string | undefined> {
  const usingJj = await getUsingJj(gitRoot);
  const status = await getWorkingCopyStatus(gitRoot);
  // In jj, the working copy is a commit, so its tree has all changes.
  const commit = await getCurrentCommitHash(gitRoot, !usingJj);
  if (!commit || status.checkFailed) {
    return undefined;
  }
  const tree = await $`git rev-parse ${`${commit}^{tree}`}`.cwd(gitRoot).quiet().nothrow();
  if (tree.exitCode !== 0) {
    return undefined;
  }
  return `${tree.stdout.toString().trim()}:${usingJj ? '' : (status.diffHash ?? '')}`;
}

function listScenarioIds(failures: ProofFailure[]): string[] {
  return [...new Set(failures.map(({ scenario }) => scenario.id))];
}

/**
 * Returns the path of each evidence file of the failures. A file that is not available gives a
 * warning, because the text of the failure is still useful without it.
 */
async function loadEvidencePaths(
  { planUuid, config, logger }: RunProofWithFixesOptions,
  failures: ProofFailure[]
): Promise<Map<string, string>> {
  const evidence = new Set(failures.flatMap(({ check }) => check.evidence ?? []));
  const artifacts = (await listArtifactsForPlanUuid({ planUuid, config })).filter(
    (artifact) => isProofArtifact(artifact.message) && evidence.has(artifact.filename)
  );
  const paths = new Map<string, string>();
  for (const artifact of artifacts) {
    let problem = 'the file is missing.';
    try {
      if (await ensureArtifactFile(artifact)) {
        paths.set(artifact.filename, artifact.storagePath);
        continue;
      }
    } catch (err) {
      problem = toError(err).message;
    }
    logger.warn(`The fix agent does not get the evidence file ${artifact.filename}: ${problem}`);
  }
  return paths;
}

/** Runs one fix session. Returns the text of the file for failures that are not defects. */
async function runFixSession(
  options: RunProofWithFixesOptions,
  fix: ProofFixOptions,
  failures: ProofFailure[]
): Promise<{ notDefectsText?: string; error?: Error }> {
  const { config, workspacePath, gitRoot } = options;
  const { plan, planPath } = await resolvePlanByUuid(options.planUuid, gitRoot);

  await ensureMaterializeDir(workspacePath);
  const notDefectsPath = path.join(workspacePath, TMP_DIR, NOT_DEFECTS_FILENAME);
  await fs.mkdir(path.dirname(notDefectsPath), { recursive: true });
  await fs.rm(notDefectsPath, { force: true });

  const prompt = buildProofFixPrompt({
    planTitle: plan.title ?? `Plan ${plan.id}`,
    planGoal: plan.goal ?? '',
    planFilePath: planPath,
    failures,
    evidencePaths: await loadEvidencePaths(options, failures),
    notDefectsPath,
    usingJj: await getUsingJj(workspacePath),
    stack: fix.stack,
  });

  const executorName = fix.executor || config.defaultExecutor || DEFAULT_EXECUTOR;
  const executor = buildExecutorAndLog(
    executorName,
    {
      baseDir: workspacePath,
      model:
        fix.model || config.models?.execution || defaultModelForExecutor(executorName, 'execution'),
      terminalInput: options.terminalInput,
      timEnvironment: buildTimWorkspaceCommandEnvironmentOptionsForPath(
        config,
        workspacePath,
        {
          planId: plan.id,
          planUuid: plan.uuid,
          planFilePath: planPath,
          // An epic has no branch of its own.
          branch: fix.stack?.tipBranch ?? plan.branch,
        },
        gitRoot
      ),
    },
    config,
    // The agent restacks and pushes the branches of a split stack.
    fix.stack && buildAllowedToolsOptions(executorName, config, ['Bash(git:*)', 'Bash(jj:*)'])
  );

  log(boldMarkdownHeaders('\n## Fixing Proof Failures\n'));
  let error: Error | undefined;
  try {
    await executor.execute(prompt, {
      planId: plan.id?.toString() ?? 'unknown',
      planTitle: plan.title ?? 'Fix Proof Failures',
      planFilePath: planPath ?? '',
      executionMode: 'bare',
      captureOutput: 'none',
    });
  } catch (err) {
    error = toError(err);
  }

  const notDefectsText = await fs.readFile(notDefectsPath, 'utf8').catch(() => undefined);
  await fs.rm(notDefectsPath, { force: true });
  return { notDefectsText, error };
}

/**
 * Runs proof for a plan and, when `fix` is set, fixes the failures: a fix session, the post-apply
 * commands, a commit, and then proof for the failed scenarios again. Also updates the plan note.
 *
 * Throws only when the first proof run cannot start or cannot be saved. After that, problems are in
 * the returned value, so that the caller always knows if the code changed.
 */
export async function runProofWithFixes(
  options: RunProofWithFixesOptions
): Promise<ProofWithFixesResult> {
  const { fix, startFromStoredResult, selection, ...proofOptions } = options;
  const { config, logger, workspacePath } = options;
  if (!isProofConfigured(config)) {
    throw new ProofNotConfiguredError();
  }
  const maxFixRounds =
    fix?.maxFixRounds ?? config.proofGeneration?.maxFixRounds ?? DEFAULT_MAX_FIX_ROUNDS;
  const isShuttingDown = (): boolean => fix?.isShuttingDown() ?? false;

  const runProof = async (runSelection?: ProofScenarioSelection): Promise<ProofResult> => {
    await refreshBeforeRead();
    await refreshProofState(options.planUuid);
    return await runProofGeneration({
      ...proofOptions,
      runId: randomUUID(),
      selection: runSelection,
    });
  };

  /** Commits all changes. The tip of a stack in jj needs its bookmark on the new commit. */
  const commit = async (message: string): Promise<void> => {
    if ((await commitAll(message, workspacePath)) !== 0) {
      logger.warn(
        'tim was not able to commit the changes. The proof result has the old commit ID.'
      );
    }
    if (fix?.stack && (await getUsingJj(workspacePath))) {
      await setWorkspaceBookmarkToCurrent(workspacePath, fix.stack.tipBranch, '@-');
    }
  };

  if (fix) {
    // The stored commit ID must contain the code that proof tests.
    await commit('Save work before proof');
  }

  let lastProof: ProofResult | undefined;
  let run: ProofRun;
  if (startFromStoredResult) {
    await refreshProofState(options.planUuid);
    const stored = getLatestProofRun(getDatabase(), options.planUuid);
    if (!stored) {
      throw new Error('The plan has no stored proof result.');
    }
    run = stored;
  } else {
    lastProof = await runProof(selection);
    run = lastProof.proofRun;
  }

  let fixSessions = 0;
  let codeChanged = false;

  /** The result with the manual checks that are valid for the committed code of the workspace. */
  const withManualChecks = async (current: ProofRun): Promise<StoredProofResult> => {
    await refreshProofState(options.planUuid);
    const db = getDatabase();
    if (listProofManualChecks(db, options.planUuid).length === 0) {
      return current.result;
    }
    try {
      const { plan } = await resolvePlanByUuid(options.planUuid, options.gitRoot);
      return (
        await loadWorkspaceProofDisplay(db, current, { plan, gitRoot: options.gitRoot, config })
      ).result;
    } catch (err) {
      logger.warn(`tim was not able to read the manual checks: ${toError(err).message}`);
      return current.result;
    }
  };

  const runRounds = async (): Promise<
    Pick<ProofWithFixesResult, 'stopReason' | 'error' | 'failedPostApplyCommand'>
  > => {
    while (true) {
      if (isShuttingDown()) {
        return { stopReason: 'shutdown' };
      }
      if (lastProof && (lastProof.runError || run.result.validationError !== undefined)) {
        return { stopReason: 'proof_error', error: lastProof.runError };
      }
      // A failure that the user accepted by hand does not start a fix session.
      const shown = await withManualChecks(run);
      if (listOpenProofFailures(shown).length === 0) {
        return { stopReason: 'passed_or_gaps' };
      }
      if (!fix) {
        return { stopReason: 'report_only' };
      }
      const failures = listFixableProofFailures(shown);
      if (failures.length === 0) {
        return { stopReason: 'not_a_defect' };
      }
      if (fixSessions >= maxFixRounds) {
        return { stopReason: 'limit' };
      }

      const commitBefore = await getCurrentCommitHash(workspacePath);
      const contentBefore = await getContentId(workspacePath);
      fixSessions += 1;
      await refreshBeforeRead();
      const session = await runFixSession(options, fix, failures).catch(
        (err: unknown): Awaited<ReturnType<typeof runFixSession>> => ({ error: toError(err) })
      );
      const contentAfter = await getContentId(workspacePath);
      // When the content is not known, a review that is not necessary is better than no review.
      const changed = contentBefore === undefined || contentBefore !== contentAfter;
      codeChanged ||= changed;
      if (isShuttingDown()) {
        return { stopReason: 'shutdown' };
      }

      if (session.notDefectsText !== undefined) {
        const reasons = applyNotDefectReasons(run.result, session.notDefectsText);
        if (reasons.error) {
          logger.warn(`tim ignored the file with failures that are not defects: ${reasons.error}`);
        }
        // Save the reasons now, because the next proof run reads the stored result.
        run = updateProofRunResult(getDatabase(), run, run.overall, reasons.result);
      }

      if (changed) {
        const tipBranch = fix.stack?.tipBranch;
        const branch = tipBranch ? await getCurrentBranchName(workspacePath) : undefined;
        if (branch !== tipBranch) {
          return {
            stopReason: 'fix_error',
            error: new Error(
              `The fix session did not check out the branch ${tipBranch} at the end. The current branch is ${branch ?? 'not known'}.`
            ),
          };
        }
        const failedPostApplyCommand = await fix.runPostApplyCommands();
        if (failedPostApplyCommand) {
          return { stopReason: 'post_apply_failed', failedPostApplyCommand };
        }
        if (isShuttingDown()) {
          return { stopReason: 'shutdown' };
        }
        await commit(`Fix proof failures (${listScenarioIds(failures).join(', ')})`);
      }
      if (session.error) {
        return { stopReason: 'fix_error', error: session.error };
      }

      const remaining = listFixableProofFailures(await withManualChecks(run));
      if (remaining.length === 0) {
        return { stopReason: 'not_a_defect' };
      }
      if (!changed) {
        return { stopReason: 'no_change' };
      }

      const commitAfter = await getCurrentCommitHash(workspacePath);
      const diffCommand = (await getUsingJj(workspacePath))
        ? `jj diff --git --from ${commitBefore} --to ${commitAfter}`
        : `git diff ${commitBefore} ${commitAfter}`;
      lastProof = await runProof({
        scenarioIds: listScenarioIds(remaining),
        context: `A fix session changed the code after these failures. This command shows the change: \`${diffCommand}\``,
      });
      run = lastProof.proofRun;
    }
  };

  let outcome: Awaited<ReturnType<typeof runRounds>>;
  try {
    outcome = await runRounds();
  } catch (err) {
    // For example, tim was not able to start the next proof run.
    outcome = { stopReason: 'proof_error', error: toError(err) };
  }

  // These updates must not hide the outcome from the caller.
  if (fixSessions > 0) {
    try {
      run = await updateStoredProofResult({
        proofRun: run,
        result: {
          ...run.result,
          fixLoop: { sessions: fixSessions, stopReason: outcome.stopReason },
        },
        config,
        logger,
        artifactsDir: lastProof?.artifactsDir,
      });
    } catch (err) {
      logger.warn(`tim was not able to update the proof result: ${toError(err).message}`);
    }
  }
  try {
    await updatePlanProofNote(options.planUuid, options.gitRoot, await withManualChecks(run));
  } catch (err) {
    logger.warn(`tim was not able to update the plan note: ${toError(err).message}`);
  }

  return { run, lastProof, fixSessions, codeChanged, ...outcome };
}
