import type { Database } from 'bun:sqlite';

import { getPrStatusByUrl, type PrStatusRow } from '$tim/db/pr_status.js';
import { findOpenStackForPr, getLinearStackThroughPr } from '$tim/shepherd_bot/stack.js';

export interface StackDiffPr {
  prUrl: string;
  prNumber: number;
  title: string | null;
  /** The newest known head commit. */
  headSha: string | null;
}

function toStackDiffPr(status: PrStatusRow): StackDiffPr {
  return {
    prUrl: status.pr_url,
    prNumber: status.pr_number,
    title: status.title,
    headSha: status.head_sha,
  };
}

/**
 * The PRs of the linear stack that contains the PR, from the PR nearest to the trunk to the tip.
 * Only the PR itself when it is not open or not in a stack. Null when the PR is not cached.
 */
export function getStackDiffPrs(db: Database, prUrl: string): StackDiffPr[] | null {
  const status = getPrStatusByUrl(db, prUrl)?.status;
  if (!status) return null;
  if (status.state !== 'open') return [toStackDiffPr(status)];

  const path = getLinearStackThroughPr(findOpenStackForPr(db, status), status.pr_number);
  return path.length > 0 ? path.map((pr) => toStackDiffPr(pr.status)) : [toStackDiffPr(status)];
}
