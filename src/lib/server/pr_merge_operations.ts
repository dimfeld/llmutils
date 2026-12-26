import type { Database } from 'bun:sqlite';

import { refreshPrStatus as refreshPrStatusFromApi } from '$common/github/pr_status_service.js';
import {
  enableAutoMerge,
  fetchStackMergeInfo,
  getAsyncMergeResult,
  isBranchHeadOfOpenPr,
  startAsyncMerge,
  type AsyncMergeResult,
  type StackMergeInfo,
  type StackMergeMethod,
  type StackMergePrInfo,
} from '$common/github/stack_merge.js';
import { getProjectIdsForPrUrls } from '#lib/server/pr_event_utils.js';
import { getSessionManager } from '#lib/server/session_context.js';
import { getPrStatusByProjectAndNumber } from '$tim/db/pr_status.js';

/**
 * Merge and auto-merge of PRs, for the web commands and the approval actions of the agents. A
 * refusal or a GitHub failure is a `PrMergeError`, with the HTTP status for a web request.
 */
export class PrMergeError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'PrMergeError';
  }
}

export interface MergeTarget {
  /** The live merge state from GitHub. */
  info: StackMergeInfo;
  target: StackMergePrInfo;
  /** The target is in a native GitHub stack. */
  native: boolean;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Loads the target PR from GitHub and checks that a merge request on it reaches the base
 * branch: the PR is in a native stack, or it is not stacked on another open PR.
 */
export async function loadMergeTarget(
  owner: string,
  repo: string,
  prNumber: number
): Promise<MergeTarget> {
  let info: StackMergeInfo;
  try {
    info = await fetchStackMergeInfo(owner, repo, [prNumber]);
  } catch (err) {
    throw new PrMergeError(500, `Failed to load PR #${prNumber} from GitHub: ${errorMessage(err)}`);
  }

  const target = info.prs[0];
  if (!target) {
    throw new PrMergeError(404, `PR #${prNumber} not found on GitHub`);
  }
  if (target.state !== 'OPEN') {
    throw new PrMergeError(400, `PR #${prNumber} is not open`);
  }

  if (info.nativeStack) {
    return { info, target, native: true };
  }

  let stacked: boolean;
  try {
    stacked = await isBranchHeadOfOpenPr(owner, repo, target.baseRefName);
  } catch (err) {
    throw new PrMergeError(
      500,
      `Failed to check the base of PR #${prNumber}: ${errorMessage(err)}`
    );
  }
  if (stacked) {
    throw new PrMergeError(
      400,
      `PR #${prNumber} targets ${target.baseRefName}, which is the branch of another open PR, and it is not in a GitHub stack. Merge the PR below it first.`
    );
  }
  return { info, target, native: false };
}

/**
 * The PRs that a merge or auto-merge request on the target changes, from the bottom up. In a native
 * stack these are the target and each open PR below it. Position 1 is the bottom.
 */
export function getAffectedPrs({ info, target }: MergeTarget): StackMergePrInfo[] {
  if (!info.nativeStack) return [target];
  const { entries, number } = info.nativeStack;
  const position = entries.find(({ pr }) => pr.number === target.number)?.position;
  if (position === undefined) {
    throw new PrMergeError(500, `PR #${target.number} is not in the entries of stack #${number}`);
  }
  const below = entries
    .filter((entry) => entry.position < position && entry.pr.state === 'OPEN')
    .map(({ pr }) => pr);
  return [...below, target];
}

/** Refreshes PRs in the tim cache and tells open pages. Errors are logged, not thrown. */
export async function refreshCachedPrs(
  db: Database,
  projectId: number,
  prNumbers: number[]
): Promise<void> {
  const prUrls = [...new Set(prNumbers)]
    .map((prNumber) => getPrStatusByProjectAndNumber(db, projectId, prNumber)?.status.pr_url)
    .filter((url): url is string => Boolean(url));

  await Promise.all(
    prUrls.map(async (prUrl) => {
      try {
        await refreshPrStatusFromApi(db, prUrl);
      } catch (err) {
        console.warn(`[pr_merge] Failed to refresh ${prUrl}`, err);
      }
    })
  );

  try {
    const sessionManager = getSessionManager();
    if (prUrls.length > 0 && sessionManager.hasPrUpdateListeners()) {
      sessionManager.emitPrUpdate(prUrls, getProjectIdsForPrUrls(db, prUrls));
    }
  } catch (err) {
    console.warn('[pr_merge] Failed to emit PR update event', err);
  }
}

export interface MergeRequestTarget {
  projectId: number;
  owner: string;
  repo: string;
  prNumber: number;
  /** The other PRs to refresh in the tim cache when the result is final. */
  refreshPrNumbers: number[];
}

async function refreshWhenFinal(
  db: Database,
  request: MergeRequestTarget,
  result: AsyncMergeResult
): Promise<AsyncMergeResult> {
  if (result.status !== 'pending') {
    await refreshCachedPrs(db, request.projectId, [request.prNumber, ...request.refreshPrNumbers]);
  }
  return result;
}

/**
 * Starts a merge of a PR whose head must be `expectedHeadSha`. The result can be pending; poll it
 * with `readMergeResult`.
 */
export async function startMerge(
  db: Database,
  request: MergeRequestTarget,
  options: { mergeMethod?: StackMergeMethod | null; expectedHeadSha: string }
): Promise<AsyncMergeResult> {
  const { owner, repo, prNumber } = request;
  let result: AsyncMergeResult;
  try {
    result = await startAsyncMerge(owner, repo, prNumber, options);
  } catch (err) {
    throw new PrMergeError(
      500,
      `GitHub did not accept the merge of PR #${prNumber}: ${errorMessage(err)}`
    );
  }
  return refreshWhenFinal(db, request, result);
}

/** Reads the result of a merge that `startMerge` started. */
export async function readMergeResult(
  db: Database,
  request: MergeRequestTarget,
  uuid: string
): Promise<AsyncMergeResult> {
  const { owner, repo, prNumber } = request;
  let result: AsyncMergeResult;
  try {
    result = await getAsyncMergeResult(owner, repo, prNumber, uuid);
  } catch (err) {
    throw new PrMergeError(
      500,
      `Failed to read the merge result for PR #${prNumber}: ${errorMessage(err)}`
    );
  }
  return refreshWhenFinal(db, request, result);
}

/** Turns on auto-merge for the target, and in a native stack for the PRs below it. */
export async function turnOnAutoMerge(
  { target, native }: MergeTarget,
  options: { mergeMethod?: StackMergeMethod | null; expectedHeadSha: string }
): Promise<void> {
  try {
    await enableAutoMerge(target.id, {
      mergeMethod: options.mergeMethod,
      includeStack: native,
      expectedHeadOid: options.expectedHeadSha,
    });
  } catch (err) {
    throw new PrMergeError(
      500,
      `Failed to turn on auto-merge for PR #${target.number}: ${errorMessage(err)}`
    );
  }
}
