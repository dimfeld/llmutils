import { toast } from 'svelte-sonner';

import type { AsyncMergeResult, StackMergeMethod } from '$common/github/stack_merge.js';
import {
  getStackMergeResult,
  setStackAutoMerge,
  startStackMerge,
} from '#lib/remote/pr_stack_merge.remote.js';
import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';

const POLL_INTERVAL_MS = 3_000;
const POLL_TIMEOUT_MS = 10 * 60_000;

export interface StackMergeRequest {
  projectId: number;
  /** The top PR. A native stack merges every open PR below it too. */
  prNumber: number;
  /** Every PR that the request covers, for the toast text and the cache refresh. */
  includedPrNumbers: number[];
  mergeMethod: StackMergeMethod | null;
  expectedHeadSha: string | null;
  usesMergeQueue: boolean;
}

function describePrs(prNumbers: number[]): string {
  const list = prNumbers.map((prNumber) => `#${prNumber}`).join(', ');
  return prNumbers.length === 1 ? `PR ${list}` : `${prNumbers.length} PRs (${list})`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function reportFinal(toastId: string | number, label: string, result: AsyncMergeResult): void {
  switch (result.status) {
    case 'merged':
      toast.success(`Merged ${label}`, { id: toastId });
      return;
    case 'enqueued':
      toast.success(`Added ${label} to the merge queue`, { id: toastId });
      return;
    case 'failed':
      toast.error(`GitHub did not merge ${label}`, {
        id: toastId,
        description: result.message ?? undefined,
        duration: 30_000,
      });
      return;
    case 'pending':
      toast.message(`The merge of ${label} is still running on GitHub`, {
        id: toastId,
        description: 'Check the PR on GitHub for the result.',
      });
      return;
  }
}

/**
 * Starts a merge and follows it until GitHub reports a final result. The caller does not wait;
 * toasts show the progress.
 */
export async function runStackMergeInBackground(request: StackMergeRequest): Promise<void> {
  const label = describePrs(request.includedPrNumbers);
  const toastId = toast.loading(
    request.usesMergeQueue ? `Adding ${label} to the merge queue...` : `Merging ${label}...`
  );
  const target = {
    projectId: request.projectId,
    prNumber: request.prNumber,
    refreshPrNumbers: request.includedPrNumbers,
  };

  try {
    let result = await startStackMerge({
      ...target,
      mergeMethod: request.mergeMethod,
      expectedHeadSha: request.expectedHeadSha,
    });

    const deadline = Date.now() + POLL_TIMEOUT_MS;
    while (result.status === 'pending' && result.uuid && Date.now() < deadline) {
      await sleep(POLL_INTERVAL_MS);
      result = await getStackMergeResult({ ...target, uuid: result.uuid });
    }
    reportFinal(toastId, label, result);
  } catch (err) {
    toast.error(`Failed to merge ${label}`, {
      id: toastId,
      description: extractRemoteErrorMessage(err),
      duration: 30_000,
    });
  }
}

/** Turns auto-merge on or off in the background and reports the result in a toast. */
export async function runStackAutoMergeInBackground(
  request: Omit<StackMergeRequest, 'usesMergeQueue'> & { enabled: boolean }
): Promise<void> {
  const label = describePrs(request.includedPrNumbers);
  const toastId = toast.loading(
    request.enabled ? `Turning on auto-merge for ${label}...` : 'Turning off auto-merge...'
  );
  try {
    await setStackAutoMerge({
      projectId: request.projectId,
      prNumber: request.prNumber,
      refreshPrNumbers: request.includedPrNumbers,
      enabled: request.enabled,
      mergeMethod: request.mergeMethod,
      expectedHeadSha: request.expectedHeadSha,
    });
    toast.success(request.enabled ? `Auto-merge is on for ${label}` : 'Auto-merge is off', {
      id: toastId,
    });
  } catch (err) {
    toast.error(
      request.enabled
        ? `Failed to turn on auto-merge for ${label}`
        : 'Failed to turn off auto-merge',
      { id: toastId, description: extractRemoteErrorMessage(err), duration: 30_000 }
    );
  }
}
