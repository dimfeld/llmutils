import type { Database } from 'bun:sqlite';

import {
  groupPrsIntoStacks,
  type PrStackEntry,
  type StackablePr,
} from '../../lib/utils/pr_shepherd.js';
import { listOpenRepoDecisions, type PrFixDecision } from '../db/pr_fix_item.js';
import { getPrStatusesForRepo, type PrStatusDetail } from '../db/pr_status.js';
import { getStackPathToPr } from './stack.js';

/** A PR of an open stack, with the open decisions whose change must go on its branch. */
export interface PrDecisionsEntry extends PrStackEntry<PrStatusDetail> {
  /** The feedback of a decision (`item.pr_url`) can be on a different PR. */
  decisions: PrFixDecision[];
}

/**
 * The open stacks of a repository that have open decisions, each from the PR nearest to the
 * trunk to the tip. The stacks include the PRs without decisions.
 *
 * A decision belongs to the open PR whose head branch is its `fix_branch`. When there is no such
 * PR, for example because it is merged, the decision belongs to the PR that has the feedback.
 */
export function loadOpenStackDecisions(
  db: Database,
  owner: string,
  repo: string
): PrDecisionsEntry[][] {
  const decisions = listOpenRepoDecisions(db, { owner, repo });
  if (decisions.length === 0) {
    return [];
  }

  const prs = getPrStatusesForRepo(db, owner, repo);
  const prByBranch = new Map(prs.map((pr) => [pr.status.head_branch, pr]));
  const prByUrl = new Map(prs.map((pr) => [pr.status.pr_url, pr]));
  const byPr = Map.groupBy(
    decisions,
    ({ item }) => prByBranch.get(item.fix_branch) ?? prByUrl.get(item.pr_url)
  );

  return groupPrsIntoStacks(prs)
    .map((stack) => stack.map((entry) => ({ ...entry, decisions: byPr.get(entry.pr) ?? [] })))
    .filter((stack) => stack.some((entry) => entry.decisions.length > 0));
}

/**
 * The PRs from the root of the stack up to and including `prNumber`, with their decisions. These
 * are the decisions that `tim pr decide` handles for that PR.
 */
export function getDecisionPath<T extends PrStackEntry<StackablePr>>(
  stack: readonly T[],
  prNumber: number
): T[] {
  return getStackPathToPr(stack, prNumber).flatMap(
    (pr) => stack.find((entry) => entry.pr === pr) ?? []
  );
}

export function countDecisions(path: ReadonlyArray<{ decisions: readonly unknown[] }>): number {
  return path.reduce((count, entry) => count + entry.decisions.length, 0);
}

/** The decision path of one PR. Empty when the stack of the PR has no open decisions. */
export function loadDecisionPath(
  db: Database,
  pr: { owner: string; repo: string; prNumber: number }
): PrDecisionsEntry[] {
  for (const stack of loadOpenStackDecisions(db, pr.owner, pr.repo)) {
    const path = getDecisionPath(stack, pr.prNumber);
    if (path.length > 0) {
      return path;
    }
  }
  return [];
}
