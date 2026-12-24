import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { clearManagedDirectoryContentsSafely } from '../../common/fs.js';
import { computePatchMap, listChangedPaths, type PatchMap } from '../../common/patch_identity.js';
import {
  getChangedFilesOnBranch,
  getCurrentCommitHash,
  getMergeBase,
  getUsingJj,
} from '../../common/git.js';
import type { LoggerAdapter } from '../../logging/adapter.js';
import { PlanServerUnavailableError } from '../plan_server/client.js';
import { MAX_ARTIFACT_BYTES } from '../artifacts/constants.js';
import { buildProofArtifactMessage, isProofArtifact } from '../artifacts/proof.js';
import {
  addArtifactByPlanUuid,
  keepArtifactForDelivery,
  listArtifactsForPlanUuid,
  softDeleteArtifact,
  type PlanArtifactWithFileState,
} from '../artifacts/service.js';
import type { TimConfig } from '../configSchema.js';
import { getDatabase } from '../db/database.js';
import {
  getLatestProofRun,
  insertProofRun,
  updateProofRunResult,
  type ProofRun,
} from '../db/proof_run.js';
import { retryOnSqliteBusy } from '../db/sqlite_retry.js';
import { refreshProofState } from '../results/proof_state.js';
import { buildTimWorkspaceCommandEnvironmentOptionsForPath } from '../environment_options.js';
import {
  buildExecutorAndLog,
  DEFAULT_EXECUTOR,
  defaultModelForExecutor,
} from '../executors/index.js';
import { buildAllowedToolsOptions } from '../executors/allowed_tools.js';
import { CodexCliExecutorName } from '../executors/schemas.js';
import type { ExecutorCommonOptions } from '../executors/types.js';
import {
  ensureMaterializeDir,
  requireExistingProjectContext,
  resolveProjectContext,
} from '../plan_materialize.js';
import type { PlanSchema } from '../planSchema.js';
import { resolvePlanByUuid } from '../plans.js';
import { resolveEffectivePlanBaseWithSource } from '../plans/base_plan_resolution.js';
import { getPreferredProjectGitRoot } from '../workspace/workspace_info.js';
import { parsePlanScenarios, type PlanScenario } from './acceptance_scenarios.js';
import {
  describeProofCurrency,
  getWorkspaceProofCurrency,
  keepProofCommits,
  type ProofCurrency,
} from './currency.js';
import type { EpicProofScope } from './epic_scope.js';
import {
  computeTipsPatchMap,
  findTipBaseCommit,
  resolveEpicTips,
  type EpicProofTip,
} from './epic_tips.js';
import { mergeProofResults } from './merge_results.js';
import { loadWorkspaceProofDisplay } from './display.js';
import { getOpenFollowUpItems } from '../plans/plan_checklist.js';
import { getProofDisplayResult, getProofOverallResult } from './outcome.js';
import {
  buildProofPrompt,
  type EarlierProofFailure,
  type ProofEpicPromptOptions,
  type ProofScenarioSelection,
} from './prompt.js';
import { buildProofReport, PROOF_REPORT_FILENAME } from './report.js';
import {
  PROOF_INVALID_RESULTS_FILENAME,
  PROOF_RESULTS_FILENAME,
  type ProofEpicScope,
  type StoredProofResult,
} from './results_schema.js';
import { buildStoredProofResult, scenarioIdKey } from './stored_result.js';
import { isManagedMachineMode } from '../runner/managed_machine_mode.js';

const DEFAULT_PROOF_ARTIFACTS_DIR = '.tim/proofs';
/** The files that tim makes from the stored result. */
const PROOF_DOCUMENTS = [PROOF_RESULTS_FILENAME, PROOF_REPORT_FILENAME];

export interface ProofResult {
  runId: string;
  /** The stored run, with the overall result and the structured result. */
  proofRun: ProofRun;
  /** Set when the executor failed. The result is saved also in this case. */
  runError?: ProofRunError;
  attachedArtifactUuids: string[];
  skippedFiles: { path: string; size: number }[];
  /** The absolute proof directory in the workspace. */
  artifactsDir: string;
}

export interface RunProofGenerationOptions {
  planUuid: string;
  gitRoot: string;
  workspacePath: string;
  config: TimConfig;
  runId: string;
  logger: LoggerAdapter;
  /** CLI executor override; takes precedence over config values. */
  executor?: string;
  /** CLI model override; takes precedence over config values. */
  model?: string;
  terminalInput?: boolean;
  /**
   * Checks only these scenarios and the ones that the agent adds, and keeps the other results.
   * The run is complete when the plan has no earlier result.
   */
  selection?: ProofScenarioSelection;
  /**
   * Set only for an epic: the run covers these child plans and checks the code of their tips. The
   * first tip must be checked out. Each run reads the commits of the tips again.
   */
  epicScope?: EpicProofScope;
}

export class ProofNotConfiguredError extends Error {
  constructor() {
    super('Proof generation is not configured for this project.');
    this.name = 'ProofNotConfiguredError';
  }
}

export class ProofRunError extends Error {
  readonly cause: unknown;

  constructor(cause: unknown) {
    super(
      `Proof generation executor failed: ${cause instanceof Error ? cause.message : String(cause)}`
    );
    this.name = 'ProofRunError';
    this.cause = cause;
  }
}

async function walkFiles(directory: string): Promise<string[]> {
  let entries: Array<{
    name: string;
    isDirectory(): boolean;
    isFile(): boolean;
  }>;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }

  const files = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        return await walkFiles(entryPath);
      }
      if (entry.isFile()) {
        return [entryPath];
      }
      return [];
    })
  );

  return files.flat().toSorted((a, b) => a.localeCompare(b));
}

async function listProofArtifacts(
  planUuid: string,
  config: TimConfig
): Promise<PlanArtifactWithFileState[]> {
  const artifacts = await listArtifactsForPlanUuid({ planUuid, config });
  return artifacts.filter((artifact) => isProofArtifact(artifact.message));
}

export interface AutomaticProofDecision {
  skip: boolean;
  /** For the log, for example "the result is stale: src/a.ts". */
  reason: string;
}

/**
 * The automatic proof phase skips a plan when its result is current and not Failed. Call it after
 * the commit before proof, because it compares with the committed HEAD of the workspace.
 */
export async function decideAutomaticProof(options: {
  planUuid: string;
  gitRoot: string;
  config: TimConfig;
}): Promise<AutomaticProofDecision> {
  await refreshProofState(options.planUuid);
  let run: ProofRun | null;
  try {
    run = getLatestProofRun(getDatabase(), options.planUuid);
  } catch (err) {
    return { skip: false, reason: `the stored result is not readable (${err as Error})` };
  }
  if (!run) {
    return { skip: false, reason: 'the plan has no proof result' };
  }
  let currency: ProofCurrency;
  try {
    const { plan } = await resolvePlanByUuid(options.planUuid, options.gitRoot);
    if (run.overall === 'failed') {
      // A failure that the user accepted by hand, for the current code, is not open.
      const display = await loadWorkspaceProofDisplay(getDatabase(), run, {
        plan,
        gitRoot: options.gitRoot,
        config: options.config,
      });
      if (getProofDisplayResult(display.result) === 'failed') {
        return { skip: false, reason: 'the stored result is Failed' };
      }
    }
    currency = await getWorkspaceProofCurrency({
      run,
      plan,
      gitRoot: options.gitRoot,
      config: options.config,
    });
  } catch (err) {
    return { skip: false, reason: `the result is unknown: ${err as Error}` };
  }
  if (currency.state === 'current') {
    return {
      skip: true,
      reason:
        run.overall === 'failed'
          ? 'the result is current, and the user accepted each failure by hand'
          : 'the result is current and not Failed',
    };
  }
  return { skip: false, reason: `the result is ${describeProofCurrency(currency)}` };
}

/** The patch identity of the checked code, or null when tim cannot make it. */
async function computeCheckedPatchFiles(
  gitRoot: string,
  baseCommit: string | null,
  checkedCommit: string | null,
  logger: LoggerAdapter
): Promise<PatchMap | null> {
  if (!baseCommit || !checkedCommit) {
    return null;
  }
  try {
    return await computePatchMap(gitRoot, baseCommit, checkedCommit);
  } catch (err) {
    logger.warn(`Could not make the patch identity of the proof result: ${err as Error}`);
    return null;
  }
}

/** The code that a run checks. */
interface CheckedCode {
  baseCommit: string | null;
  checkedCommit: string | null;
  /** Empty for an epic, because each tip has its own changed files. */
  changedFiles: string[];
  computePatchFiles: () => Promise<PatchMap | null>;
}

async function inspectWorkspaceCode(
  gitRoot: string,
  baseBranch: string,
  logger: LoggerAdapter
): Promise<CheckedCode> {
  const baseCommit = await findBaseCommit(gitRoot, baseBranch);
  const checkedCommit = await getCurrentCommitHash(gitRoot);
  return {
    baseCommit,
    checkedCommit,
    changedFiles: await getChangedFilesOnBranch(gitRoot, { baseBranch: baseCommit ?? baseBranch }),
    computePatchFiles: () => computeCheckedPatchFiles(gitRoot, baseCommit, checkedCommit, logger),
  };
}

async function inspectEpicCode(
  gitRoot: string,
  tips: EpicProofTip[],
  baseBranch: string,
  logger: LoggerAdapter
): Promise<CheckedCode> {
  const checkedCommit = tips[0].commit;
  const baseCommit = await findTipBaseCommit(gitRoot, checkedCommit, baseBranch);
  return {
    baseCommit,
    checkedCommit,
    changedFiles: [],
    computePatchFiles: async () => {
      // The patch of merged work is empty, so a comparison would always give `current`.
      if (tips.some((tip) => tip.merged)) {
        return null;
      }
      if (tips.length === 1) {
        return await computeCheckedPatchFiles(gitRoot, baseCommit, checkedCommit, logger);
      }
      try {
        return await computeTipsPatchMap(
          gitRoot,
          tips.map(({ plan, commit }) => ({ planId: plan.id, commit })),
          baseBranch
        );
      } catch (err) {
        logger.warn(`Could not make the patch identity of the proof result: ${err as Error}`);
        return null;
      }
    },
  };
}

function planReference(plan: PlanSchema): { id: number; title: string } {
  return { id: plan.id, title: plan.title ?? `Plan ${plan.id}` };
}

function tipReference({
  plan,
  branch,
  commit,
  merged,
}: EpicProofTip): ProofEpicScope['tips'][number] {
  return { ...planReference(plan), branch, commit, merged };
}

async function buildEpicPromptOptions(
  gitRoot: string,
  scope: EpicProofScope,
  tips: EpicProofTip[],
  baseBranch: string
): Promise<ProofEpicPromptOptions> {
  return {
    plans: scope.plans.map((plan) => ({
      ...planReference(plan),
      goal: plan.goal ?? '',
      details: plan.details ?? '',
    })),
    tips: await Promise.all(
      tips.map(async (tip) => {
        const base = await findTipBaseCommit(gitRoot, tip.commit, baseBranch);
        const changed = base ? await listChangedPaths(gitRoot, base, tip.commit) : [];
        return { ...tipReference(tip), changedFiles: changed.map((entry) => entry.path) };
      })
    ),
    leftOut: scope.leftOut.map(({ plan, reason }) => ({ ...planReference(plan), reason })),
    usingJj: await getUsingJj(gitRoot),
  };
}

export function isProofConfigured(config: TimConfig): boolean {
  return Boolean(config.proofGeneration?.instructions?.trim());
}

/** Finds the merge base with the base branch, also when the branch exists only locally or remotely. */
async function findBaseCommit(gitRoot: string, baseBranch: string): Promise<string | null> {
  return (
    (await getMergeBase(gitRoot, baseBranch)) ??
    ((await getUsingJj(gitRoot))
      ? await getMergeBase(gitRoot, `${baseBranch}@origin`)
      : await getMergeBase(gitRoot, baseBranch, 'HEAD', { useRemoteRef: false }))
  );
}

/**
 * Makes evidence paths relative to the proof directory, and records the paths that are not in
 * `availableFiles`. It only compares names, so a path outside the directory is never read.
 */
function resolveEvidence(
  result: StoredProofResult,
  proofDir: string,
  availableFiles: ReadonlySet<string>
): StoredProofResult {
  return {
    ...result,
    scenarios: result.scenarios.map((scenario) => ({
      ...scenario,
      checks: scenario.checks.map((check) => {
        if (!check.evidence) {
          return check;
        }
        const evidence = check.evidence.map((filename) => {
          const relative = path.relative(proofDir, path.resolve(proofDir, filename));
          return availableFiles.has(relative) ? relative : filename;
        });
        const missing = evidence.filter((filename) => !availableFiles.has(filename));
        return {
          ...check,
          evidence,
          missingEvidence: missing.length > 0 ? missing : undefined,
        };
      }),
    })),
  };
}

/** Selects the earlier artifacts that belong to scenarios or failures that this run kept. */
function findRetainedArtifacts(
  priorArtifacts: PlanArtifactWithFileState[],
  result: StoredProofResult,
  runId: string,
  newFiles: string[]
): PlanArtifactWithFileState[] {
  const directories = new Set<string>();
  const evidence = new Set<string>();
  for (const scenario of result.scenarios) {
    const isEarlier = scenario.checkedByRunId !== undefined && scenario.checkedByRunId !== runId;
    const earlierChecks = scenario.checks.filter((check) => isEarlier || check.carriedOver);
    if (earlierChecks.length > 0) {
      directories.add(scenario.id.toLowerCase());
      for (const filename of earlierChecks.flatMap((check) => check.evidence ?? [])) {
        evidence.add(filename);
      }
    }
  }
  const replaced = new Set(newFiles);
  return priorArtifacts.filter(({ filename }) => {
    const [directory, ...rest] = filename.split('/');
    return (
      !replaced.has(filename) &&
      (evidence.has(filename) || (rest.length > 0 && directories.has(directory.toLowerCase())))
    );
  });
}

/** Replaces a file that the agent could have made, also when it is a link to a different file. */
async function replaceProofFile(proofDir: string, name: string, content: string): Promise<void> {
  const filePath = path.join(proofDir, name);
  await fs.rm(filePath, { force: true, recursive: true });
  await fs.writeFile(filePath, content, { flag: 'wx' });
}

/** Writes the two files that tim makes. `files` are the evidence files for the list in the report. */
async function writeProofDocuments(
  proofDir: string,
  result: StoredProofResult,
  files: string[]
): Promise<void> {
  await replaceProofFile(proofDir, PROOF_RESULTS_FILENAME, `${JSON.stringify(result, null, 2)}\n`);
  await replaceProofFile(
    proofDir,
    PROOF_REPORT_FILENAME,
    buildProofReport(
      result,
      // This file is for a diagnosis of tim, and the PR comment has no link to it.
      files
        .filter((file) => file !== PROOF_INVALID_RESULTS_FILENAME)
        .toSorted((a, b) => a.localeCompare(b))
    )
  );
}

function unsentFilesNote(): string {
  return isManagedMachineMode()
    ? 'tim keeps them, and uploads them at the delivery of the launch.'
    : 'tim does not queue artifact uploads.';
}

async function attachProofFiles(options: {
  proofDir: string;
  filenames: string[];
  planUuid: string;
  runId: string;
  config: TimConfig;
}): Promise<string[]> {
  const uuids: string[] = [];
  /** The first failure. A managed machine keeps all other files of the run too. */
  let failure: { error: unknown } | undefined;
  for (const filename of options.filenames) {
    const file = {
      planUuid: options.planUuid,
      sourcePath: path.join(options.proofDir, filename),
      // Retain the subpath relative to the proofs directory so grouped proof
      // files (e.g. per-scenario subdirectories) stay together.
      originalFilename: filename,
      message: buildProofArtifactMessage(options.runId),
      config: options.config,
    };
    if (failure) {
      await keepArtifactForDelivery(file);
      continue;
    }
    try {
      uuids.push((await addArtifactByPlanUuid(file)).uuid);
    } catch (error) {
      if (!isManagedMachineMode()) throw error;
      failure = { error };
    }
  }
  if (failure) throw failure.error;
  return uuids;
}

/**
 * Changes the result of a stored run, and replaces the attached `report.md` and `results.json`, so
 * that they agree with it.
 */
export async function updateStoredProofResult(options: {
  proofRun: ProofRun;
  result: StoredProofResult;
  config: TimConfig;
  logger: Pick<LoggerAdapter, 'warn'>;
  /** The proof directory with the files of the run. Absent when this workspace does not have it. */
  artifactsDir?: string;
}): Promise<ProofRun> {
  const { config, result } = options;
  const proofRun = await retryOnSqliteBusy(
    () =>
      updateProofRunResult(getDatabase(), options.proofRun, getProofOverallResult(result), result),
    { label: 'update proof result' }
  );

  const artifacts = await listProofArtifacts(proofRun.planUuid, config);
  const isDocument = (artifact: PlanArtifactWithFileState): boolean =>
    PROOF_DOCUMENTS.includes(artifact.filename);
  const temporaryDir = options.artifactsDir
    ? undefined
    : await fs.mkdtemp(path.join(os.tmpdir(), 'tim-proof-'));
  const proofDir = options.artifactsDir ?? temporaryDir!;
  try {
    await writeProofDocuments(
      proofDir,
      result,
      artifacts.filter((artifact) => !isDocument(artifact)).map((artifact) => artifact.filename)
    );
    try {
      await attachProofFiles({
        proofDir,
        filenames: PROOF_DOCUMENTS,
        planUuid: proofRun.planUuid,
        runId: proofRun.runId,
        config,
      });
    } catch (err) {
      if (!(err instanceof PlanServerUnavailableError)) throw err;
      options.logger.warn(
        `The proof result is saved on this machine, but its updated documents were not uploaded because the tim server is not available. ${unsentFilesNote()}`
      );
      return proofRun;
    }
  } finally {
    if (temporaryDir) {
      await fs.rm(temporaryDir, { recursive: true, force: true });
    }
  }
  try {
    for (const artifact of artifacts.filter(isDocument)) {
      await softDeleteArtifact(artifact.uuid, { config });
    }
  } catch (err) {
    if (!(err instanceof PlanServerUnavailableError)) throw err;
    options.logger.warn(
      `The proof result is saved on this machine, but the tim server is not available to remove its earlier proof documents. The new documents are attached; some earlier documents may remain.`
    );
  }
  return proofRun;
}

function validateSelection(
  selection: ProofScenarioSelection,
  planScenarios: PlanScenario[],
  earlier: StoredProofResult
): void {
  const knownIds = new Set(
    [...planScenarios, ...earlier.scenarios].map((scenario) => scenarioIdKey(scenario.id))
  );
  const unknownIds = selection.scenarioIds.filter((id) => !knownIds.has(scenarioIdKey(id)));
  if (unknownIds.length > 0) {
    throw new Error(`Unknown proof scenarios: ${unknownIds.join(', ')}`);
  }
}

function listEarlierFailures(
  planScenarios: PlanScenario[],
  earlier: StoredProofResult | undefined
): EarlierProofFailure[] {
  const planIds = new Set(planScenarios.map((scenario) => scenarioIdKey(scenario.id)));
  return (earlier?.scenarios ?? [])
    .filter((scenario) => scenario.source === 'added' || planIds.has(scenarioIdKey(scenario.id)))
    .flatMap((scenario) =>
      scenario.checks
        .filter((check) => check.state === 'fail')
        .map((check) => ({
          scenarioId: scenario.id,
          scenarioTitle: scenario.title,
          checkTitle: check.title,
        }))
    );
}

/**
 * Runs proof for a plan and stores the result. An executor error does not throw: the result is
 * saved, and `runError` contains the error.
 */
export async function runProofGeneration(options: RunProofGenerationOptions): Promise<ProofResult> {
  const proofConfig = options.config.proofGeneration;
  const rawInstructions = proofConfig?.instructions;
  if (!proofConfig || !rawInstructions?.trim()) {
    throw new ProofNotConfiguredError();
  }
  const configuredProof: NonNullable<TimConfig['proofGeneration']> = proofConfig;
  const instructions = rawInstructions;

  const db = getDatabase();
  const context = requireExistingProjectContext(await resolveProjectContext(options.gitRoot));
  const { plan, planPath } = await resolvePlanByUuid(options.planUuid, options.gitRoot, {
    context,
  });

  const planDetails = plan.details ?? '';
  const planScenarios = parsePlanScenarios(planDetails);
  const earlierRun = getLatestProofRun(db, options.planUuid);
  // Without an earlier result, there is nothing to keep for the other scenarios.
  const selection = earlierRun ? options.selection : undefined;
  if (earlierRun && selection) {
    validateSelection(selection, planScenarios, earlierRun.result);
  }

  const { epicScope } = options;
  const tips = epicScope ? await resolveEpicTips(options.gitRoot, epicScope) : undefined;

  const artifactsDir = DEFAULT_PROOF_ARTIFACTS_DIR;

  // Ensure tim-managed git excludes (which include `.tim/proofs/`) are written
  // to the execution workspace before any proof files land on disk. Otherwise a
  // standalone `tim proof` invocation in a checkout that has never run
  // `tim agent` could leave generated media tracked by git.
  await ensureMaterializeDir(options.gitRoot);

  await clearManagedDirectoryContentsSafely({
    baseDir: options.workspacePath,
    relativeDir: artifactsDir,
    label: 'proof artifacts',
  });
  const absoluteArtifactsDir = path.resolve(await fs.realpath(options.workspacePath), artifactsDir);

  const { baseBranch } = await resolveEffectivePlanBaseWithSource({
    plan,
    config: options.config,
    baseDir: options.gitRoot,
  });
  const code = tips
    ? await inspectEpicCode(options.gitRoot, tips, baseBranch, options.logger)
    : await inspectWorkspaceCode(options.gitRoot, baseBranch, options.logger);
  const { baseCommit, checkedCommit, changedFiles } = code;

  const executorName =
    options.executor ||
    configuredProof.executor ||
    options.config.defaultExecutor ||
    DEFAULT_EXECUTOR;
  const prompt = buildProofPrompt({
    absoluteArtifactsDir,
    artifactsDir,
    goal: plan.goal ?? '',
    details: planDetails,
    openFollowUpItems: getOpenFollowUpItems(plan),
    scenarios: planScenarios,
    earlierAddedScenarios: (earlierRun?.result.scenarios ?? []).filter(
      (scenario) => scenario.source === 'added'
    ),
    earlierFailures: listEarlierFailures(planScenarios, earlierRun?.result),
    selection,
    baseBranch,
    baseCommit,
    changedFiles,
    instructions,
    sandboxedShell: executorName === CodexCliExecutorName,
    epic:
      epicScope && tips
        ? await buildEpicPromptOptions(options.gitRoot, epicScope, tips, baseBranch)
        : undefined,
  });

  const model =
    options.model ||
    configuredProof.model ||
    options.config.models?.execution ||
    defaultModelForExecutor(executorName, 'execution');
  const sharedExecutorOptions: ExecutorCommonOptions = {
    baseDir: options.workspacePath,
    model,
    terminalInput: options.terminalInput,
    showImageTool: true,
    timEnvironment: buildTimWorkspaceCommandEnvironmentOptionsForPath(
      options.config,
      options.workspacePath,
      {
        planId: plan.id,
        planUuid: plan.uuid,
        planFilePath: planPath,
        branch: tips ? tips[0].branch : plan.branch,
      },
      options.gitRoot
    ),
  };
  const executor = buildExecutorAndLog(
    executorName,
    sharedExecutorOptions,
    options.config,
    // The agent reads the child plans, and checks out each tip when there is more than one.
    ...(tips
      ? [
          buildAllowedToolsOptions(executorName, options.config, [
            'Bash(tim show:*)',
            ...(tips.length > 1 ? ['Bash(git:*)', 'Bash(jj:*)'] : []),
          ]),
        ]
      : [])
  );

  let runError: ProofRunError | undefined;
  let executorError: string | undefined;
  try {
    await executor.execute(prompt, {
      planId: plan.id?.toString() ?? 'unknown',
      planTitle: plan.title ?? 'Proof Generation',
      planFilePath: planPath ?? '',
      executionMode: 'bare',
      captureOutput: 'none',
    });
  } catch (error) {
    runError = new ProofRunError(error);
    executorError = error instanceof Error ? error.message : String(error);
  }

  const artifactFiles = await walkFiles(absoluteArtifactsDir);
  if (artifactFiles.length === 0) {
    options.logger.warn(`Proof generation produced no artifacts in ${absoluteArtifactsDir}`);
  }

  const agentFilePath = path.join(absoluteArtifactsDir, PROOF_RESULTS_FILENAME);
  const agentFileText = artifactFiles.includes(agentFilePath)
    ? await fs.readFile(agentFilePath, 'utf8')
    : undefined;

  // The files that the agent made, without the two files that tim writes.
  const skippedFiles: { path: string; size: number }[] = [];
  const agentFiles: string[] = [];
  for (const filePath of artifactFiles) {
    const filename = path.relative(absoluteArtifactsDir, filePath);
    if (PROOF_DOCUMENTS.includes(filename)) {
      continue;
    }
    const stat = await fs.stat(filePath);
    if (stat.size > MAX_ARTIFACT_BYTES) {
      options.logger.warn(
        `Skipping oversized proof artifact ${filePath} (${stat.size} bytes; max ${MAX_ARTIFACT_BYTES})`
      );
      skippedFiles.push({ path: filePath, size: stat.size });
      continue;
    }
    agentFiles.push(filename);
  }

  const scope: ProofEpicScope | undefined = epicScope &&
    tips && { plans: epicScope.plans.map(planReference), tips: tips.map(tipReference) };
  const runResult = resolveEvidence(
    {
      ...buildStoredProofResult({
        agentFileText,
        planDetails,
        childPlanDetails: epicScope?.plans.map((child) => child.details ?? ''),
        runId: options.runId,
        executorError,
      }),
      ...(scope ? { scope } : {}),
    },
    absoluteArtifactsDir,
    new Set(agentFiles)
  );
  const result = earlierRun
    ? mergeProofResults({
        runId: options.runId,
        current: runResult,
        earlier: earlierRun,
        selectedScenarioIds: selection?.scenarioIds,
      })
    : runResult;

  const patchFiles = await code.computePatchFiles();
  // Save the result before the artifacts, so that a problem with a file cannot lose it.
  const proofRun = await retryOnSqliteBusy(
    () =>
      insertProofRun(db, {
        runId: options.runId,
        planUuid: options.planUuid,
        projectId: context.projectId,
        overall: getProofOverallResult(result),
        result,
        checkedCommit,
        baseCommit,
        patchFiles,
      }),
    { label: 'save proof result' }
  );
  if (checkedCommit && baseCommit) {
    try {
      await keepProofCommits({
        planUuid: options.planUuid,
        workspaceRoot: options.gitRoot,
        primaryRoot: getPreferredProjectGitRoot(db, context.projectId) ?? options.gitRoot,
        checkedCommit,
        baseCommit,
      });
    } catch (err) {
      options.logger.warn(`Could not keep the checked commit of the proof result: ${err as Error}`);
    }
  }

  const proofResult: ProofResult = {
    runId: options.runId,
    proofRun,
    runError,
    attachedArtifactUuids: [],
    skippedFiles,
    artifactsDir: absoluteArtifactsDir,
  };

  if (runResult.validationError !== undefined && agentFileText !== undefined) {
    await replaceProofFile(absoluteArtifactsDir, PROOF_INVALID_RESULTS_FILENAME, agentFileText);
    if (!agentFiles.includes(PROOF_INVALID_RESULTS_FILENAME)) {
      agentFiles.push(PROOF_INVALID_RESULTS_FILENAME);
    }
  }

  const priorArtifacts = await listProofArtifacts(options.planUuid, options.config);
  const retainedArtifacts = findRetainedArtifacts(
    priorArtifacts,
    result,
    options.runId,
    agentFiles
  );
  await writeProofDocuments(absoluteArtifactsDir, result, [
    ...agentFiles,
    ...retainedArtifacts.map((artifact) => artifact.filename),
  ]);

  const finishedAnyCheck = runResult.scenarios.some(
    (scenario) => scenario.checkedByRunId === options.runId
  );
  if (!finishedAnyCheck && priorArtifacts.length > 0) {
    options.logger.warn(
      `No proof check finished in this run. tim saved the result and kept the earlier proof artifacts. The files of this run are in ${absoluteArtifactsDir}`
    );
    return proofResult;
  }

  try {
    proofResult.attachedArtifactUuids = await attachProofFiles({
      proofDir: absoluteArtifactsDir,
      filenames: [...agentFiles, ...PROOF_DOCUMENTS],
      planUuid: options.planUuid,
      runId: options.runId,
      config: options.config,
    });
  } catch (err) {
    if (!(err instanceof PlanServerUnavailableError)) throw err;
    options.logger.warn(
      `The proof result is saved on this machine, but its evidence files were not uploaded because the tim server is not available. The files stay in ${absoluteArtifactsDir}. ${unsentFilesNote()}`
    );
    return proofResult;
  }

  // Delete the earlier artifacts last, so that a crash does not lose proof.
  const retainedUuids = new Set(retainedArtifacts.map((artifact) => artifact.uuid));
  try {
    for (const artifact of priorArtifacts) {
      if (!retainedUuids.has(artifact.uuid)) {
        await softDeleteArtifact(artifact.uuid, { config: options.config });
      }
    }
  } catch (err) {
    if (!(err instanceof PlanServerUnavailableError)) throw err;
    options.logger.warn(
      `The proof result is saved on this machine, but the tim server is not available to remove its earlier proof artifacts. The new artifacts are attached; some earlier artifacts may remain.`
    );
  }

  return proofResult;
}
