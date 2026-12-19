import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import {
  comparePatchMaps,
  computePatchMap,
  countCommitsBetween,
  findMergeBase,
  listChangedPaths,
  mergeOntoNewBase,
  relevantPaths,
  resolveBaseBranchCommit,
  runGit,
  tryEnsureCommits,
  type PatchMap,
} from '../../common/patch_identity.js';
import { getCurrentCommitHash } from '../../common/git.js';
import type { TimConfig } from '../configSchema.js';
import { getDatabase } from '../db/database.js';
import type { ProofRun } from '../db/proof_run.js';
import type { PlanSchema } from '../planSchema.js';
import { resolveEffectivePlanBaseWithSource } from '../plans/base_plan_resolution.js';
import {
  computeTipsPatchMap,
  loadEpicProofScope,
  resolveEpicTips,
  type ProofTipCommit,
} from './epic_tips.js';

/** Is the stored proof result still valid for the current code? */
export type ProofCurrencyState = 'current' | 'stale' | 'unknown';

export interface ProofCurrency {
  state: ProofCurrencyState;
  /** The relevant files that changed after proof. Empty unless the state is `stale`. */
  changedFiles: string[];
  /** The number of commits that the base branch moved after proof, or null when not known. */
  baseMoved: number | null;
  /** Why tim gave this state, as a sentence. */
  reason: string;
}

export interface ProofCurrencyInput {
  run: Pick<ProofRun, 'checkedCommit' | 'baseCommit' | 'patchFiles'>;
  /** A clone that has the commits, usually the primary workspace. */
  gitRoot: string;
  /** The commit of the current code, for example the PR head. */
  headCommit: string;
  /** The effective base branch of the plan. Never the base branch of a PR in a split stack. */
  baseBranch: string;
  /**
   * All tips of an epic with more than one tip. `headCommit` is then the commit of the first tip.
   * Only the patch maps of all tips then decide.
   */
  tips?: readonly ProofTipCommit[];
}

function unknown(reason: string, baseMoved: number | null = null): ProofCurrency {
  return { state: 'unknown', changedFiles: [], baseMoved, reason };
}

function stale(changedFiles: string[], baseMoved: number | null, reason: string): ProofCurrency {
  return { state: 'stale', changedFiles, baseMoved, reason };
}

/** Compares the patch maps of an epic with more than one tip. */
async function getTipsCurrency(
  input: ProofCurrencyInput,
  tips: readonly ProofTipCommit[]
): Promise<ProofCurrency> {
  const { run, gitRoot, baseBranch } = input;
  if (!run.patchFiles) {
    return unknown('The result has no stored patch identity.');
  }
  for (const { planId, commit } of tips) {
    if (!(await tryEnsureCommits(gitRoot, [commit]))) {
      return unknown(`The commit ${commit.slice(0, 12)} of plan ${planId} is not available.`);
    }
  }
  let current: PatchMap | null;
  try {
    current = await computeTipsPatchMap(gitRoot, tips, baseBranch);
  } catch (err) {
    return unknown(`tim could not read the patch: ${err as Error}`);
  }
  if (!current) {
    return unknown(`A tip has no merge base with ${baseBranch}.`);
  }
  const changedFiles = comparePatchMaps(run.patchFiles, current);
  return changedFiles.length === 0
    ? {
        state: 'current',
        changedFiles: [],
        baseMoved: null,
        reason: 'The patch of each tip is the same as the patch that proof checked.',
      }
    : stale(changedFiles, null, 'Relevant files of the tips changed after proof.');
}

/**
 * Compares the patch that proof checked with the patch of `headCommit`. The same patch map means
 * `current`. When the maps are different, the merged tree decides: the changes that proof checked,
 * applied onto the new base, compared with the head. This keeps a result current when only the
 * base moved, for example when a lower PR of a split stack merged.
 */
export async function getProofCurrency(input: ProofCurrencyInput): Promise<ProofCurrency> {
  const { run, gitRoot, headCommit, baseBranch } = input;
  if (input.tips) {
    return await getTipsCurrency(input, input.tips);
  }
  if (!run.checkedCommit || !run.baseCommit || !run.patchFiles) {
    return unknown('The result has no stored patch identity.');
  }
  if (!(await tryEnsureCommits(gitRoot, [headCommit]))) {
    return unknown(`The commit ${headCommit.slice(0, 12)} is not available.`);
  }
  const baseCommit = await resolveBaseBranchCommit(gitRoot, baseBranch);
  if (!baseCommit) {
    return unknown(`The base branch ${baseBranch} is not available.`);
  }
  const newBase = await findMergeBase(gitRoot, headCommit, baseCommit);
  if (!newBase) {
    return unknown(`The code has no merge base with ${baseBranch}.`);
  }

  let changedInMap: string[];
  try {
    changedInMap = comparePatchMaps(
      run.patchFiles,
      await computePatchMap(gitRoot, newBase, headCommit)
    );
  } catch (err) {
    return unknown(`tim could not read the patch: ${err as Error}`);
  }

  // The checked commits can be on origin when the primary workspace has no proof ref.
  const checkedAvailable = await tryEnsureCommits(gitRoot, [run.checkedCommit, run.baseCommit]);
  const baseMoved = checkedAvailable
    ? await countCommitsBetween(gitRoot, run.baseCommit, newBase)
    : null;

  if (changedInMap.length === 0) {
    return {
      state: 'current',
      changedFiles: [],
      baseMoved,
      reason: 'The patch is the same as the patch that proof checked.',
    };
  }

  if (!checkedAvailable) {
    return stale(
      changedInMap,
      baseMoved,
      'The checked commit is not available, so tim compared only the patch of each file.'
    );
  }

  const merged = await mergeOntoNewBase(gitRoot, {
    oldBase: run.baseCommit,
    newBase,
    checkedCommit: run.checkedCommit,
  });
  if (merged.status === 'conflict') {
    return stale(
      changedInMap,
      baseMoved,
      'The base changed the same lines as the patch, so tim compared only the patch of each file.'
    );
  }
  if (merged.status === 'error') {
    return stale(
      changedInMap,
      baseMoved,
      `tim could not apply the checked patch onto the new base (${merged.message}), so it compared only the patch of each file.`
    );
  }

  const changedFiles = relevantPaths(await listChangedPaths(gitRoot, merged.tree, headCommit));
  if (changedFiles.length === 0) {
    return {
      state: 'current',
      changedFiles: [],
      baseMoved,
      reason: 'The code is the same as the code that proof checked, after the base changes.',
    };
  }
  return stale(changedFiles, baseMoved, 'Relevant files changed after proof.');
}

/**
 * The code of a workspace that tim compares a stored run with: the committed HEAD and the effective
 * base of the plan. In jj, the Git HEAD is the parent of the working-copy commit. For a run that
 * covered an epic, it is the code of the tips in this workspace.
 */
export async function resolveWorkspaceProofCode(options: {
  run: Pick<ProofRun, 'result'>;
  plan: PlanSchema;
  gitRoot: string;
  config: TimConfig;
}): Promise<Omit<ProofCurrencyInput, 'run'> | { unknownReason: string }> {
  const { plan, gitRoot } = options;
  let headCommit: string | null;
  let tips: ProofTipCommit[] | undefined;
  if (options.run.result.scope) {
    const scope = plan.uuid ? loadEpicProofScope(getDatabase(), plan.uuid) : null;
    if (!scope) {
      return { unknownReason: 'The epic has no implemented child plan.' };
    }
    const resolved = await resolveEpicTips(gitRoot, scope);
    const merged = resolved.find((tip) => tip.merged);
    if (merged) {
      return { unknownReason: `The work of plan ${merged.plan.id} is merged.` };
    }
    headCommit = resolved[0].commit;
    tips = resolved.map((tip) => ({ planId: tip.plan.id, commit: tip.commit }));
  } else {
    headCommit = await getCurrentCommitHash(gitRoot);
  }
  if (!headCommit) {
    return { unknownReason: 'tim could not read HEAD.' };
  }
  const { baseBranch } = await resolveEffectivePlanBaseWithSource({
    plan,
    config: options.config,
    baseDir: gitRoot,
  });
  return { gitRoot, headCommit, baseBranch, ...(tips && tips.length > 1 ? { tips } : {}) };
}

/** The currency of a result for the code of a workspace. See resolveWorkspaceProofCode(). */
export async function getWorkspaceProofCurrency(options: {
  run: ProofRun;
  plan: PlanSchema;
  gitRoot: string;
  config: TimConfig;
}): Promise<ProofCurrency> {
  const code = await resolveWorkspaceProofCode(options);
  return 'unknownReason' in code
    ? unknown(code.unknownReason)
    : await getProofCurrency({ run: options.run, ...code });
}

/** Names the files of a stale result for a log line. */
export function describeProofCurrency(currency: ProofCurrency): string {
  if (currency.state === 'stale') {
    const files = currency.changedFiles.slice(0, 10).join(', ');
    const more =
      currency.changedFiles.length > 10 ? ` and ${currency.changedFiles.length - 10} more` : '';
    return `stale: ${files}${more}`;
  }
  return `${currency.state}: ${currency.reason}`;
}

export function proofRefName(planUuid: string): string {
  return `refs/tim/proof/${planUuid}`;
}

export function proofBaseRefName(planUuid: string): string {
  return `refs/tim/proof/${planUuid}-base`;
}

async function gitCommonDir(gitRoot: string): Promise<string> {
  const output = (
    await runGit(gitRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  ).trim();
  return await fs.realpath(path.resolve(gitRoot, output));
}

/**
 * Keeps the checked commit and its base commit in the primary workspace, so that Git does not
 * remove them and the web server can compare with them. Workspaces are separate clones, so tim
 * fetches the refs from the workspace when it is a different repository.
 */
export async function keepProofCommits(options: {
  planUuid: string;
  workspaceRoot: string;
  primaryRoot: string;
  checkedCommit: string;
  baseCommit: string;
}): Promise<void> {
  const { planUuid, workspaceRoot, primaryRoot, checkedCommit, baseCommit } = options;
  const refs: Array<[string, string]> = [
    [proofRefName(planUuid), checkedCommit],
    [proofBaseRefName(planUuid), baseCommit],
  ];
  for (const [ref, commit] of refs) {
    await runGit(workspaceRoot, ['update-ref', ref, commit]);
  }
  if ((await gitCommonDir(workspaceRoot)) === (await gitCommonDir(primaryRoot))) {
    return;
  }
  await runGit(primaryRoot, [
    'fetch',
    '--quiet',
    '--no-tags',
    '--no-write-fetch-head',
    workspaceRoot,
    ...refs.map(([ref]) => `+${ref}:${ref}`),
  ]);
}
