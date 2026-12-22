import type { Database } from 'bun:sqlite';
import { command, query } from '$app/server';
import { error } from '@sveltejs/kit';
import * as z from 'zod';

import { refreshPrStatus as refreshPrStatusFromApi } from '$common/github/pr_status_service.js';
import {
  disableAutoMerge,
  enableAutoMerge,
  fetchStackMergeInfo,
  getAsyncMergeResult,
  isBranchHeadOfOpenPr,
  startAsyncMerge,
  writeNativePrStack,
  type AsyncMergeResult,
  type StackMergeInfo,
  type StackMergePrInfo,
} from '$common/github/stack_merge.js';
import { resolveGitHubToken } from '$common/github/token.js';
import { getServerContext } from '$lib/server/init.js';
import { getProjectIdsForPrUrls } from '$lib/server/pr_event_utils.js';
import { getStackMembershipOptions } from '$lib/utils/pr_stack_merge.js';
import { getSessionManager } from '$lib/server/session_context.js';
import { getPrStatusByProjectAndNumber, type PrStatusDetail } from '$tim/db/pr_status.js';

const prNumberSchema = z.number().int().positive();
const mergeMethodSchema = z.enum(['MERGE', 'SQUASH', 'REBASE']);
const headShaSchema = z
  .string()
  .regex(/^[0-9a-f]{40}$/i)
  .nullable()
  .optional();

const stackInfoSchema = z.object({
  projectId: z.number().int().positive(),
  prNumbers: z.array(prNumberSchema).min(1).max(50),
});

const stackTargetSchema = z.object({
  projectId: z.number().int().positive(),
  prNumber: prNumberSchema,
  /** The PRs to refresh in the tim cache when the action completes. */
  refreshPrNumbers: z.array(prNumberSchema).max(100).default([]),
});

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function requireToken(): void {
  if (!resolveGitHubToken()) {
    error(400, 'GITHUB_TOKEN not configured');
  }
}

function loadCachedPr(db: Database, projectId: number, prNumber: number): PrStatusDetail {
  const pr = getPrStatusByProjectAndNumber(db, projectId, prNumber);
  if (!pr) {
    error(404, `PR #${prNumber} not found`);
  }
  return pr;
}

/**
 * Loads the target PR from GitHub and checks that a merge request on it reaches the base
 * branch: the PR is in a native stack, or it is not stacked on another open PR.
 */
async function loadMergeTarget(
  owner: string,
  repo: string,
  prNumber: number
): Promise<{ target: StackMergePrInfo; native: boolean }> {
  let info: StackMergeInfo;
  try {
    info = await fetchStackMergeInfo(owner, repo, [prNumber]);
  } catch (err) {
    error(500, `Failed to load PR #${prNumber} from GitHub: ${errorMessage(err)}`);
  }

  const target = info.prs[0];
  if (!target) {
    error(404, `PR #${prNumber} not found on GitHub`);
  }
  if (target.state !== 'OPEN') {
    error(400, `PR #${prNumber} is not open`);
  }

  if (info.nativeStack) {
    return { target, native: true };
  }

  let stacked: boolean;
  try {
    stacked = await isBranchHeadOfOpenPr(owner, repo, target.baseRefName);
  } catch (err) {
    error(500, `Failed to check the base of PR #${prNumber}: ${errorMessage(err)}`);
  }
  if (stacked) {
    error(
      400,
      `PR #${prNumber} targets ${target.baseRefName}, which is the branch of another open PR, and it is not in a GitHub stack. Merge the PR below it first.`
    );
  }
  return { target, native: false };
}

/** Refreshes PRs in the tim cache and tells open pages. Errors are logged, not thrown. */
async function refreshCachedPrs(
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
        console.warn(`[pr_stack_merge] Failed to refresh ${prUrl}`, err);
      }
    })
  );

  try {
    const sessionManager = getSessionManager();
    if (prUrls.length > 0 && sessionManager.hasPrUpdateListeners()) {
      sessionManager.emitPrUpdate(prUrls, getProjectIdsForPrUrls(db, prUrls));
    }
  } catch (err) {
    console.warn('[pr_stack_merge] Failed to emit PR update event', err);
  }
}

/**
 * The live merge state from GitHub for the PRs of a stack that tim shows, from the bottom up,
 * and for the native GitHub stack that they are in.
 */
async function loadStackInfo(
  db: Database,
  projectId: number,
  prNumbers: number[]
): Promise<{ owner: string; repo: string; info: StackMergeInfo }> {
  if (new Set(prNumbers).size !== prNumbers.length) {
    error(400, 'Select each PR only once');
  }
  const { owner, repo } = loadCachedPr(db, projectId, prNumbers[0]).status;
  for (const prNumber of prNumbers.slice(1)) {
    const pr = loadCachedPr(db, projectId, prNumber);
    if (pr.status.owner !== owner || pr.status.repo !== repo) {
      error(400, 'All PRs must be in the same repository');
    }
  }

  try {
    return { owner, repo, info: await fetchStackMergeInfo(owner, repo, prNumbers) };
  } catch (err) {
    error(500, `Failed to load the stack from GitHub: ${errorMessage(err)}`);
  }
}

export const getStackMergeInfo = query(
  stackInfoSchema,
  async ({ projectId, prNumbers }): Promise<StackMergeInfo> => {
    requireToken();
    const { db } = await getServerContext();
    return (await loadStackInfo(db, projectId, prNumbers)).info;
  }
);

export const updateStackMembership = command(
  stackInfoSchema.extend({
    stackNumber: prNumberSchema.nullable(),
    selectedPrNumbers: z.array(prNumberSchema).min(1).max(50),
  }),
  async ({ projectId, prNumbers, stackNumber, selectedPrNumbers }): Promise<void> => {
    requireToken();
    const { db } = await getServerContext();
    const { owner, repo, info } = await loadStackInfo(db, projectId, prNumbers);
    if (
      (info.nativeStack?.number ?? null) !== stackNumber ||
      !getStackMembershipOptions(info).some(
        (option) =>
          option.length === selectedPrNumbers.length &&
          option.every((number, index) => number === selectedPrNumbers[index])
      )
    ) {
      error(
        409,
        'The selected PRs no longer form an eligible chain. Refresh the stack and try again.'
      );
    }

    try {
      await writeNativePrStack(owner, repo, stackNumber, selectedPrNumbers);
    } catch (err) {
      error(502, `GitHub could not update the stack. ${errorMessage(err)}`);
    }
    await refreshCachedPrs(db, projectId, [
      ...prNumbers,
      ...(info.nativeStack?.entries.map(({ pr }) => pr.number) ?? []),
    ]);
  }
);

/**
 * Starts a merge of a PR. In a native stack, GitHub merges or queues every open PR below it in
 * the stack too, as one unit. The result can be pending; poll it with `getStackMergeResult`.
 */
export const startStackMerge = command(
  stackTargetSchema.extend({
    mergeMethod: mergeMethodSchema.nullable().optional(),
    expectedHeadSha: headShaSchema,
  }),
  async ({
    projectId,
    prNumber,
    refreshPrNumbers,
    mergeMethod,
    expectedHeadSha,
  }): Promise<AsyncMergeResult> => {
    requireToken();
    const { db } = await getServerContext();
    const cached = loadCachedPr(db, projectId, prNumber);
    const { owner, repo } = cached.status;
    const { target } = await loadMergeTarget(owner, repo, prNumber);

    let result: AsyncMergeResult;
    try {
      result = await startAsyncMerge(owner, repo, prNumber, {
        mergeMethod,
        expectedHeadSha: expectedHeadSha ?? target.headRefOid,
      });
    } catch (err) {
      error(500, `GitHub did not accept the merge of PR #${prNumber}: ${errorMessage(err)}`);
    }

    if (result.status !== 'pending') {
      await refreshCachedPrs(db, projectId, [prNumber, ...refreshPrNumbers]);
    }
    return result;
  }
);

/** Reads the result of a merge that `startStackMerge` started. */
export const getStackMergeResult = command(
  stackTargetSchema.extend({ uuid: z.string().min(1).max(100) }),
  async ({ projectId, prNumber, refreshPrNumbers, uuid }): Promise<AsyncMergeResult> => {
    requireToken();
    const { db } = await getServerContext();
    const { owner, repo } = loadCachedPr(db, projectId, prNumber).status;

    let result: AsyncMergeResult;
    try {
      result = await getAsyncMergeResult(owner, repo, prNumber, uuid);
    } catch (err) {
      error(500, `Failed to read the merge result for PR #${prNumber}: ${errorMessage(err)}`);
    }

    if (result.status !== 'pending') {
      await refreshCachedPrs(db, projectId, [prNumber, ...refreshPrNumbers]);
    }
    return result;
  }
);

/**
 * Turns auto-merge on or off for a PR. In a native stack the request covers every eligible PR
 * below it too, and the group merges when all of them meet the merge requirements.
 */
export const setStackAutoMerge = command(
  stackTargetSchema.extend({
    enabled: z.boolean(),
    mergeMethod: mergeMethodSchema.nullable().optional(),
    expectedHeadSha: headShaSchema,
  }),
  async ({
    projectId,
    prNumber,
    refreshPrNumbers,
    enabled,
    mergeMethod,
    expectedHeadSha,
  }): Promise<{ success: true }> => {
    requireToken();
    const { db } = await getServerContext();
    const { owner, repo } = loadCachedPr(db, projectId, prNumber).status;

    if (enabled) {
      const { target, native } = await loadMergeTarget(owner, repo, prNumber);
      try {
        await enableAutoMerge(target.id, {
          mergeMethod,
          includeStack: native,
          expectedHeadOid: expectedHeadSha ?? target.headRefOid,
        });
      } catch (err) {
        error(500, `Failed to turn on auto-merge for PR #${prNumber}: ${errorMessage(err)}`);
      }
    } else {
      let info: StackMergeInfo;
      try {
        info = await fetchStackMergeInfo(owner, repo, [prNumber]);
      } catch (err) {
        error(500, `Failed to load PR #${prNumber} from GitHub: ${errorMessage(err)}`);
      }
      const target = info.prs[0];
      if (!target) {
        error(404, `PR #${prNumber} not found on GitHub`);
      }
      try {
        await disableAutoMerge(target.id, { includeStack: info.nativeStack !== null });
      } catch (err) {
        error(500, `Failed to turn off auto-merge for PR #${prNumber}: ${errorMessage(err)}`);
      }
    }

    await refreshCachedPrs(db, projectId, [prNumber, ...refreshPrNumbers]);
    return { success: true };
  }
);
