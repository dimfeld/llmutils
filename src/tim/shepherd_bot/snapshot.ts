// Relative imports: this module runs in the CLI, which does not resolve SvelteKit aliases.
import { compileCheckNamePatterns } from '../../common/github/check_name_patterns.js';
import { classifyCheckRun } from '../../common/github/required_check_rollup.js';
import { getEffectiveReviewDecision } from '../../common/github/review_requests.js';
import {
  evaluatePrShepherd,
  summarizeCheckRollup,
  type PrShepherdStatus,
} from '../../lib/utils/pr_shepherd.js';
import type { PrStatusDetail } from '../db/pr_status.js';

/**
 * The parts of a PR's state that the shepherd bot reacts to. The trigger logic compares the
 * stored snapshot with a new one, and wakes the bot only when they differ. Because only the
 * latest state is kept, many pushes or check updates in a row become one change.
 *
 * `behind_by` is left out on purpose: it changes each time the base branch moves and the
 * bot does not act on it.
 */
export interface ShepherdBotPrSnapshot {
  state: string;
  draft: boolean;
  headSha: string | null;
  mergeable: string | null;
  checks: 'passing' | 'failing' | 'pending' | 'none';
  failingChecks: string[];
  reviewDecision: string | null;
  unresolvedThreadIds: string[];
  inMergeQueue: boolean;
  /**
   * The last removal from the merge queue, while the PR is open and not in the queue again.
   * Optional because snapshots stored before this field existed do not have it.
   */
  mergeQueueRemoval?: ShepherdBotMergeQueueRemoval | null;
  status: PrShepherdStatus;
}

export interface ShepherdBotMergeQueueRemoval {
  at: string;
  reason: string | null;
}

/**
 * The last removal of an open PR from the merge queue, or null when the PR is merged, closed,
 * or back in the queue.
 */
export function getActiveMergeQueueRemoval(
  status: Pick<
    PrStatusDetail['status'],
    'state' | 'merge_queue_enqueued_at' | 'merge_queue_dequeued_at' | 'merge_queue_dequeue_reason'
  >
): ShepherdBotMergeQueueRemoval | null {
  if (
    status.state !== 'open' ||
    status.merge_queue_enqueued_at ||
    !status.merge_queue_dequeued_at
  ) {
    return null;
  }
  return { at: status.merge_queue_dequeued_at, reason: status.merge_queue_dequeue_reason ?? null };
}

/** Describe a merge queue removal for the bot, for example "reason: CI_FAILURE". */
export function formatMergeQueueRemovalReason(removal: ShepherdBotMergeQueueRemoval): string {
  return `reason: ${removal.reason ?? 'not given'}`;
}

/** `detail` must already have the required-check rollup state applied. */
export function buildShepherdBotSnapshot(
  detail: Pick<PrStatusDetail, 'status' | 'checks' | 'reviews' | 'reviewThreads'> & {
    requiredCheckNames: string[];
    /** The project's `ciFix.ignoredChecks` patterns. Matching checks are left out. */
    ignoredCheckPatterns?: readonly string[];
  }
): ShepherdBotPrSnapshot {
  const { status } = detail;
  const isIgnored = compileCheckNamePatterns(detail.ignoredCheckPatterns ?? []);
  return {
    state: status.state,
    draft: Boolean(status.draft),
    headSha: status.head_sha,
    mergeable: status.mergeable,
    checks: summarizeCheckRollup(status.check_rollup_state),
    failingChecks: [
      ...new Set(
        detail.checks
          .filter((check) => classifyCheckRun(check) === 'failing' && !isIgnored(check.name))
          .map((check) => check.name)
      ),
    ].sort(),
    reviewDecision: getEffectiveReviewDecision(detail),
    unresolvedThreadIds: (detail.reviewThreads ?? [])
      .filter((thread) => !thread.thread.is_resolved)
      .map((thread) => thread.thread.thread_id)
      .sort(),
    inMergeQueue: Boolean(status.merge_queue_enqueued_at),
    mergeQueueRemoval: getActiveMergeQueueRemoval(status),
    status: evaluatePrShepherd(detail).status,
  };
}

export function serializeShepherdBotSnapshot(snapshot: ShepherdBotPrSnapshot): string {
  return JSON.stringify(snapshot);
}

export function parseShepherdBotSnapshot(value: string | null): ShepherdBotPrSnapshot | null {
  if (!value) {
    return null;
  }
  try {
    const parsed = JSON.parse(value) as Partial<ShepherdBotPrSnapshot> | null;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.state !== 'string' ||
      !Array.isArray(parsed.failingChecks) ||
      !Array.isArray(parsed.unresolvedThreadIds)
    ) {
      return null;
    }
    return parsed as ShepherdBotPrSnapshot;
  } catch {
    return null;
  }
}

function shortSha(sha: string | null): string {
  return sha ? sha.slice(0, 8) : 'none';
}

/**
 * Describe the differences between two snapshots, one line for each change. An empty list
 * means that nothing changed that the bot cares about.
 */
export function describeShepherdBotSnapshotChanges(
  previous: ShepherdBotPrSnapshot,
  next: ShepherdBotPrSnapshot
): string[] {
  const changes: string[] = [];

  if (previous.state !== next.state) {
    changes.push(`PR state changed from ${previous.state} to ${next.state}`);
  }
  if (previous.draft !== next.draft) {
    changes.push(next.draft ? 'PR was converted to a draft' : 'PR was marked ready for review');
  }
  if (previous.headSha !== next.headSha) {
    changes.push(
      `New commits were pushed (head ${shortSha(previous.headSha)} -> ${shortSha(next.headSha)})`
    );
  }

  const wasConflicting = previous.mergeable === 'CONFLICTING';
  const isConflicting = next.mergeable === 'CONFLICTING';
  if (!wasConflicting && isConflicting) {
    changes.push('Merge conflicts with the base branch appeared');
  } else if (wasConflicting && !isConflicting) {
    changes.push('Merge conflicts with the base branch are gone');
  }

  if (previous.checks !== next.checks) {
    changes.push(`Checks changed from ${previous.checks} to ${next.checks}`);
  }
  const previousFailing = new Set(previous.failingChecks);
  const newlyFailing = next.failingChecks.filter((name) => !previousFailing.has(name));
  if (newlyFailing.length > 0) {
    changes.push(`Checks that started failing: ${newlyFailing.join(', ')}`);
  }

  if (previous.reviewDecision !== next.reviewDecision) {
    changes.push(
      `Review decision changed from ${previous.reviewDecision ?? 'none'} to ${next.reviewDecision ?? 'none'}`
    );
  }

  const previousThreads = new Set(previous.unresolvedThreadIds);
  const nextThreads = new Set(next.unresolvedThreadIds);
  const newThreads = next.unresolvedThreadIds.filter((id) => !previousThreads.has(id));
  const resolvedThreads = previous.unresolvedThreadIds.filter((id) => !nextThreads.has(id));
  if (newThreads.length > 0) {
    changes.push(
      `${newThreads.length} new unresolved review thread${newThreads.length === 1 ? '' : 's'}`
    );
  }
  if (resolvedThreads.length > 0) {
    changes.push(
      `${resolvedThreads.length} review thread${resolvedThreads.length === 1 ? ' was' : 's were'} resolved`
    );
  }

  const removal = next.mergeQueueRemoval ?? null;
  const isNewRemoval = removal !== null && removal.at !== previous.mergeQueueRemoval?.at;
  if (isNewRemoval) {
    changes.push(`PR was removed from the merge queue (${formatMergeQueueRemovalReason(removal)})`);
  } else if (previous.inMergeQueue !== next.inMergeQueue) {
    changes.push(next.inMergeQueue ? 'PR entered the merge queue' : 'PR left the merge queue');
  }

  return changes;
}
