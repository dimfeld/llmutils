import type { Database } from 'bun:sqlite';

import { fetchRemoteBranch, getTrunkBranch, remoteBranchExists } from '../../common/git.js';
import {
  computePatchMap,
  findMergeBase,
  resolveBaseBranchCommit,
  resolveBranchHead,
  resolveCommit,
  type PatchMap,
} from '../../common/patch_identity.js';
import {
  getPlanByUuid,
  getPlanDependenciesByProject,
  getPlansByProject,
  getPlanTasksByProject,
} from '../db/plan.js';
import type { PlanSchema } from '../planSchema.js';
import { planRowToSchemaInput } from '../plans_db.js';
import type { StackedBranch } from '../shepherd_bot/stack.js';
import { buildEpicProofScope, findNearestDependencies, type EpicProofScope } from './epic_scope.js';
import { findProofPushTarget, type ProofPushTarget } from './push_target.js';

/** A tip of an epic with the code that proof checks for it. */
export interface EpicProofTip {
  plan: PlanSchema;
  /** The plan branch, or the trunk branch for a merged tip. */
  branch: string;
  commit: string;
  /** The plan is done and its branch no longer exists, so trunk has the work. */
  merged: boolean;
}

/** The commit of one tip, for the patch identity. */
export interface ProofTipCommit {
  planId: number;
  commit: string;
}

/** All plans of a project, with the fields that buildEpicProofScope() needs. */
export function loadProofScopePlans(db: Database, projectId: number): PlanSchema[] {
  const rows = getPlansByProject(db, projectId);
  const uuidToPlanId = new Map(rows.map((row) => [row.uuid, row.plan_id]));
  const tasks = Map.groupBy(getPlanTasksByProject(db, projectId), (task) => task.plan_uuid);
  const dependencies = Map.groupBy(
    getPlanDependenciesByProject(db, projectId),
    (dependency) => dependency.plan_uuid
  );
  return rows.map((row) =>
    planRowToSchemaInput(
      row,
      (tasks.get(row.uuid) ?? []).map(({ title, description, done }) => ({
        title,
        description,
        done: done === 1,
      })),
      (dependencies.get(row.uuid) ?? []).map((dependency) => dependency.depends_on_uuid),
      [],
      uuidToPlanId
    )
  );
}

/** The proof scope of an epic. Null for a plan to which the ordinary proof applies. */
export function loadEpicProofScope(db: Database, planUuid: string): EpicProofScope | null {
  const epicRow = getPlanByUuid(db, planUuid);
  if (epicRow?.epic !== 1) {
    return null;
  }
  const plans = loadProofScopePlans(db, epicRow.project_id);
  const epic = plans.find((plan) => plan.uuid === planUuid);
  return epic ? buildEpicProofScope(epic, plans) : null;
}

/**
 * Finds the code of a work plan in a clone. A done plan without a branch on origin is merged: the
 * clone can still have an old copy of the branch. Null when the plan is not done and has no branch.
 */
async function resolvePlanHead(
  gitRoot: string,
  plan: PlanSchema
): Promise<{ commit: string } | 'merged' | null> {
  if (plan.status === 'done') {
    if (!plan.branch || !(await remoteBranchExists(gitRoot, plan.branch))) {
      return 'merged';
    }
  }
  const commit = plan.branch ? await resolveBranchHead(gitRoot, plan.branch) : null;
  return commit ? { commit } : null;
}

/** Gets the newest commits of the tip branches from origin. A branch can exist only locally. */
export async function fetchEpicTips(gitRoot: string, scope: EpicProofScope): Promise<void> {
  for (const { branch } of scope.tips) {
    if (branch) {
      await fetchRemoteBranch(gitRoot, branch);
    }
  }
}

/**
 * Finds the code of each tip in a clone. The first tip is the one to check out. With one tip, the
 * local branch has the newest code, because a fix session can commit to it. With several tips, tim
 * never commits to them, and a workspace can have old local copies of the branches. Then origin has
 * the newest code.
 */
export async function resolveEpicTips(
  gitRoot: string,
  scope: EpicProofScope
): Promise<EpicProofTip[]> {
  const tips: EpicProofTip[] = [];
  for (const plan of scope.tips) {
    const head = await resolvePlanHead(gitRoot, plan);
    if (!head) {
      throw new Error(
        plan.branch
          ? `The branch ${plan.branch} of plan ${plan.id} (${plan.title}) does not exist, and the plan is not done.`
          : `Plan ${plan.id} (${plan.title}) has no branch and is not done.`
      );
    }
    if (head !== 'merged') {
      const branch = plan.branch!;
      const remoteCommit =
        scope.tips.length > 1
          ? await resolveCommit(gitRoot, `refs/remotes/origin/${branch}`)
          : null;
      tips.push({ plan, branch, commit: remoteCommit ?? head.commit, merged: false });
      continue;
    }
    const branch = await getTrunkBranch(gitRoot);
    const commit = await resolveBaseBranchCommit(gitRoot, branch);
    if (!commit) {
      throw new Error(`The trunk branch ${branch} is not available.`);
    }
    tips.push({ plan, branch, commit, merged: true });
  }
  return tips.toSorted((a, b) => Number(a.merged) - Number(b.merged));
}

/**
 * The branches that a fix session can change for an epic with one tip: the branch of each plan that
 * is not merged, and the lower branches of a plan with a split stack. Each branch comes after the
 * branch that it is based on.
 */
export async function findEpicPushTarget(
  db: Database,
  options: { gitRoot: string; scope: EpicProofScope; tip: EpicProofTip; baseBranch: string }
): Promise<ProofPushTarget> {
  const { gitRoot, scope, tip, baseBranch } = options;
  const liveBranches = new Map<number, string>();
  const stack: StackedBranch[] = [];
  for (const plan of scope.plans) {
    const head = await resolvePlanHead(gitRoot, plan);
    if (!head || head === 'merged' || !plan.branch) {
      continue;
    }
    const nearest = findNearestDependencies(scope.dependencies, plan.id, (id) =>
      liveBranches.has(id)
    );
    // The plans are in dependency order, so the last one is the nearest to this plan.
    const basePlan = scope.plans.findLast(({ id }) => nearest.has(id));
    const base = basePlan ? liveBranches.get(basePlan.id)! : baseBranch;
    liveBranches.set(plan.id, plan.branch);

    const split = findProofPushTarget(db, plan);
    const branches =
      split?.stack && split.branch === plan.branch
        ? split.stack.map((entry, index) => (index === 0 ? { ...entry, baseBranch: base } : entry))
        : [{ headBranch: plan.branch, baseBranch: base }];
    stack.push(
      ...branches.filter(
        ({ headBranch }) => !stack.some((existing) => existing.headBranch === headBranch)
      )
    );
  }
  return { branch: tip.branch, stack };
}

/** The merge base of a tip with the base branch, or null when tim cannot find it. */
export async function findTipBaseCommit(
  gitRoot: string,
  commit: string,
  baseBranch: string
): Promise<string | null> {
  const base = await resolveBaseBranchCommit(gitRoot, baseBranch);
  return base ? await findMergeBase(gitRoot, commit, base) : null;
}

/**
 * The patch identity of several tips: the union of their patch maps. Each key has the plan of its
 * tip, for example `#12:src/a.ts`. Null when a tip has no merge base with the base branch.
 */
export async function computeTipsPatchMap(
  gitRoot: string,
  tips: readonly ProofTipCommit[],
  baseBranch: string
): Promise<PatchMap | null> {
  const union: PatchMap = {};
  for (const { planId, commit } of tips) {
    const base = await findTipBaseCommit(gitRoot, commit, baseBranch);
    if (!base) {
      return null;
    }
    for (const [file, hash] of Object.entries(await computePatchMap(gitRoot, base, commit))) {
      union[`#${planId}:${file}`] = hash;
    }
  }
  return union;
}
