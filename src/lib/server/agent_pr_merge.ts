import type { Database } from 'bun:sqlite';

import { parseOwnerRepoFromRepositoryId } from '$common/github/pull_requests.js';
import type { AsyncMergeResult, StackMergeMethod } from '$common/github/stack_merge.js';
import type { ApprovalTarget, ProtectedOperation } from '$tim/db/agent_approval.js';
import { getProjectById, type Project } from '$tim/db/project.js';

import type { ApprovalAction, ApprovalActions } from './agent_approvals.js';
import {
  getAffectedPrs,
  loadMergeTarget,
  readMergeResult,
  refreshCachedPrs,
  startMerge,
  turnOnAutoMerge,
  type MergeRequestTarget,
  type MergeTarget,
} from './pr_merge_operations.js';
import { projectLabel } from './session_tool_targets.js';

/**
 * The approval actions of the operations `merge_pr` and `enable_auto_merge`. The card shows every
 * PR that the action affects, with its head. See `docs/session-tools.md`.
 */

export interface PrMergePayload {
  projectId: number;
  prNumber: number;
  mergeMethod: StackMergeMethod;
  /** The head of the requested PR at the proposal. GitHub gets this head. */
  expectedHeadSha: string;
}

export interface PrMergeRequest {
  projectId: number;
  prNumber: number;
  /** Null means the default method of the repository. */
  mergeMethod: StackMergeMethod | null;
}

/** How long a merge that GitHub still processes is polled. */
export interface PrMergePolling {
  attempts: number;
  delayMs: number;
}

const DEFAULT_POLLING: PrMergePolling = { attempts: 5, delayMs: 2000 };

type MergeOperation = Extract<ProtectedOperation, 'merge_pr' | 'enable_auto_merge'>;

function requireRepository(
  db: Database,
  projectId: number
): { project: Project; owner: string; repo: string } {
  const project = getProjectById(db, projectId);
  const repository = project && parseOwnerRepoFromRepositoryId(project.repository_id);
  if (!project || !repository) throw new Error('The project of this PR has no GitHub repository.');
  return { project, ...repository };
}

/** The exact action for a new proposal, from the live state of GitHub. */
export async function preparePrMerge(
  db: Database,
  request: PrMergeRequest
): Promise<PrMergePayload> {
  const { projectId, prNumber } = request;
  const { owner, repo } = requireRepository(db, projectId);
  const { info, target } = await loadMergeTarget(owner, repo, prNumber);
  const mergeMethod = request.mergeMethod ?? info.defaultMergeMethod;
  if (!mergeMethod) {
    throw new Error('The repository has no default merge method. Give `method`.');
  }
  return { projectId, prNumber, mergeMethod, expectedHeadSha: target.headRefOid };
}

/** Throws when the approved action is not possible on the live state. */
function checkMergeTarget(
  operation: MergeOperation,
  payload: PrMergePayload,
  { info, target }: MergeTarget
): void {
  const { prNumber, mergeMethod, expectedHeadSha } = payload;
  if (target.headRefOid !== expectedHeadSha) {
    throw new Error(
      `The head of PR #${prNumber} changed from ${expectedHeadSha} to ${target.headRefOid}.`
    );
  }
  if (!info.allowedMergeMethods.includes(mergeMethod)) {
    throw new Error(
      `The repository does not allow the merge method ${mergeMethod.toLowerCase()}. Allowed: ${info.allowedMergeMethods.join(', ').toLowerCase()}.`
    );
  }
  if (operation !== 'enable_auto_merge') return;
  if (target.autoMerge) {
    throw new Error(
      `Auto-merge is already on for PR #${prNumber}. Nothing needs to be done. The merge is still pending.`
    );
  }
  if (!target.viewerCanEnableAutoMerge) {
    throw new Error(
      `GitHub does not permit auto-merge for PR #${prNumber}. The repository can have auto-merge off, the PR can be a draft or ready to merge now, or the GitHub user has no permission.`
    );
  }
}

async function describeTargets(
  db: Database,
  operation: MergeOperation,
  payload: PrMergePayload
): Promise<ApprovalTarget[]> {
  const { projectId, prNumber, mergeMethod } = payload;
  const { project, owner, repo } = requireRepository(db, projectId);
  const mergeTarget = await loadMergeTarget(owner, repo, prNumber);
  checkMergeTarget(operation, payload, mergeTarget);
  const stackNumber = mergeTarget.info.nativeStack?.number;
  return getAffectedPrs(mergeTarget).map((pr) => ({
    projectId,
    title: `PR #${pr.number} ${pr.title}`,
    details: [
      { label: 'Project', value: projectLabel(project) },
      {
        label: 'Operation',
        value: operation === 'merge_pr' ? 'Merge now' : 'Enable auto-merge',
      },
      { label: 'Method', value: mergeMethod.toLowerCase() },
      { label: 'Head', value: pr.headRefOid },
      {
        label: 'Role',
        value:
          pr.number === prNumber
            ? 'The requested PR'
            : `Below PR #${prNumber} in GitHub stack #${stackNumber}, merged together`,
      },
      { label: 'URL', value: pr.url },
    ],
  }));
}

/** The live state for the execution. */
async function loadExecution(
  db: Database,
  payload: PrMergePayload
): Promise<{ mergeTarget: MergeTarget; request: MergeRequestTarget; names: string }> {
  const { projectId, prNumber } = payload;
  const { owner, repo } = requireRepository(db, projectId);
  const mergeTarget = await loadMergeTarget(owner, repo, prNumber);
  const numbers = getAffectedPrs(mergeTarget).map((pr) => pr.number);
  return {
    mergeTarget,
    request: { projectId, owner, repo, prNumber, refreshPrNumbers: numbers },
    names: numbers.map((number) => `PR #${number}`).join(', '),
  };
}

/** Throws for a failed merge. Each other status is a different outcome. */
function describeMergeResult(result: AsyncMergeResult, names: string): string {
  switch (result.status) {
    case 'merged':
      return `Merge completed. GitHub merged: ${names}.`;
    case 'enqueued':
      return `Added to the merge queue: ${names}. The merge is still pending. Check it later with ReadTimPrStatus.`;
    case 'pending':
      return `Merge pending. GitHub is still processing the merge of ${names}, so it is not complete. Check it later with ReadTimPrStatus.`;
    case 'failed':
      throw new Error(
        `GitHub could not merge ${names}: ${result.message ?? 'GitHub gave no reason.'}`
      );
  }
}

async function mergeNow(
  db: Database,
  payload: PrMergePayload,
  polling: PrMergePolling
): Promise<string> {
  const { mergeMethod, expectedHeadSha } = payload;
  const { request, names } = await loadExecution(db, payload);
  let result = await startMerge(db, request, { mergeMethod, expectedHeadSha });
  for (let attempt = 0; attempt < polling.attempts; attempt++) {
    if (result.status !== 'pending' || !result.uuid) break;
    await new Promise((resolve) => setTimeout(resolve, polling.delayMs));
    try {
      result = await readMergeResult(db, request, result.uuid);
    } catch (err) {
      // GitHub accepted the merge, so a read error is not a failed merge.
      console.warn('[agent_pr_merge] Failed to poll a merge', err);
      break;
    }
  }
  return describeMergeResult(result, names);
}

async function enableAuto(db: Database, payload: PrMergePayload): Promise<string> {
  const { projectId, mergeMethod, expectedHeadSha } = payload;
  const { mergeTarget, request, names } = await loadExecution(db, payload);
  await turnOnAutoMerge(mergeTarget, { mergeMethod, expectedHeadSha });
  await refreshCachedPrs(db, projectId, request.refreshPrNumbers);
  return `Auto-merge is on for ${names}. The merge is still pending: GitHub merges when all merge requirements are met.`;
}

export function createPrMergeApprovalActions(
  db: Database,
  polling: PrMergePolling = DEFAULT_POLLING
): ApprovalActions {
  const action = (
    operation: MergeOperation,
    run: (payload: PrMergePayload) => Promise<string>
  ): ApprovalAction<PrMergePayload> => ({
    resolve: (payload) => describeTargets(db, operation, payload),
    execute: async (payload) => ({ success: true, text: await run(payload) }),
  });
  return {
    merge_pr: action('merge_pr', (payload) => mergeNow(db, payload, polling)),
    enable_auto_merge: action('enable_auto_merge', (payload) => enableAuto(db, payload)),
  };
}
