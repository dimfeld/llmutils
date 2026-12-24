// Relative imports: the CLI reaches this module through the webhook ingest orchestrator,
// and the CLI build does not resolve the SvelteKit path aliases.
import { classifyCheckRun } from '../../common/github/check_classification.js';
import { compileCheckNamePatterns } from '../../common/github/check_name_patterns.js';
import { getEffectiveReviewDecision, isPrApproved } from '../../common/github/review_requests.js';
import type { PrDraftPreparationState } from '../../tim/db/pr_draft_preparation.js';
import type { PrStatusDetail } from '../../tim/db/pr_status.js';

/**
 * The overall state of a shepherded PR. The order of the checks in `evaluatePrShepherd`
 * decides which state wins when more than one applies.
 */
export type PrShepherdStatus =
  | 'done'
  | 'paused'
  | 'needs_attention'
  | 'waiting_checks'
  | 'waiting_review'
  | 'ready'
  | 'in_merge_queue';

export type PrShepherdAttentionKind =
  | 'conflicts'
  | 'ci_failed'
  | 'ci_failed_ignored'
  | 'changes_requested'
  | 'unresolved_threads'
  | 'checks_cancelled'
  | 'behind_base';

export interface PrShepherdAttentionItem {
  kind: PrShepherdAttentionKind;
  label: string;
  /** A blocking item puts the PR in `needs_attention`. A non-blocking item is only a hint. */
  blocking: boolean;
}

export interface PrShepherdEvaluation {
  status: PrShepherdStatus;
  attention: PrShepherdAttentionItem[];
}

export type PrShepherdInput = Pick<PrStatusDetail, 'status' | 'reviews' | 'reviewThreads'> & {
  checks: Pick<
    PrStatusDetail['checks'][number],
    'name' | 'status' | 'conclusion' | 'details_url' | 'completed_at'
  >[];
  /** The checks that branch protection or rulesets require. Empty when nothing is required. */
  requiredCheckNames: string[];
  /**
   * The project's `ciFix.ignoredChecks` patterns. A CI fix ignores failing checks that match
   * them, so the shepherd does not ask for a CI fix when only those checks fail. They still
   * block the merge.
   */
  ignoredCheckPatterns?: readonly string[];
};

/**
 * Flags that produce a notification when they become true. Other states are reported
 * through the existing inbox signals (CI failures, review comments).
 */
export type PrShepherdNotificationFlag = 'conflicts' | 'ready';

export function countUnresolvedReviewThreads(pr: Pick<PrStatusDetail, 'reviewThreads'>): number {
  return pr.reviewThreads?.filter((thread) => !thread.thread.is_resolved).length ?? 0;
}

/** Same mapping as `checkRollupToSummaryStatus` in `pr_display.ts`, without its alias imports. */
export function summarizeCheckRollup(
  rollupState: string | null
): 'passing' | 'failing' | 'pending' | 'none' {
  switch (rollupState) {
    case 'success':
      return 'passing';
    case 'failure':
    case 'error':
      return 'failing';
    case 'pending':
    case 'expected':
      return 'pending';
    default:
      return 'none';
  }
}

export interface CiFailureBreakdown {
  /** Failing checks that a CI fix can handle. */
  fixable: string[];
  /** Failing checks that match `ciFix.ignoredChecks`. */
  ignored: string[];
}

/**
 * Split the failing checks that count for the check rollup into checks that a CI fix handles
 * and checks that it ignores. With required checks, only the required checks count.
 * Otherwise every check counts, as in GitHub's own rollup.
 */
export function getCiFailureBreakdown(
  pr: Pick<PrShepherdInput, 'checks' | 'requiredCheckNames' | 'ignoredCheckPatterns'>
): CiFailureBreakdown {
  const required = new Set(pr.requiredCheckNames);
  const isIgnored = compileCheckNamePatterns(pr.ignoredCheckPatterns ?? []);
  const fixable = new Set<string>();
  const ignored = new Set<string>();
  for (const check of pr.checks) {
    if (required.size > 0 && !required.has(check.name)) {
      continue;
    }
    if (classifyCheckRun(check) !== 'failing') {
      continue;
    }
    (isIgnored(check.name) ? ignored : fixable).add(check.name);
  }
  const sorted = (names: Set<string>): string[] => [...names].sort((a, b) => a.localeCompare(b));
  return { fixable: sorted(fixable), ignored: sorted(ignored) };
}

/**
 * True when the PR's checks fail because of checks that a CI fix can handle. False when
 * the checks do not fail, or when only checks from `ciFix.ignoredChecks` fail.
 */
export function hasFixableCiFailure(
  pr: Pick<PrShepherdInput, 'status' | 'checks' | 'requiredCheckNames' | 'ignoredCheckPatterns'>
): boolean {
  if (summarizeCheckRollup(pr.status.check_rollup_state) !== 'failing') {
    return false;
  }
  const breakdown = getCiFailureBreakdown(pr);
  // When no failing check is found, the rollup is the only signal. Trust it.
  return breakdown.fixable.length > 0 || breakdown.ignored.length === 0;
}

export interface CancelledCheck {
  name: string;
  detailsUrl: string | null;
  completedAt: string | null;
  required: boolean;
}

/**
 * The checks whose latest run was cancelled. GitHub does not merge a PR while a required
 * check is cancelled, but the check rollup counts a cancelled check as not blocking.
 */
export function getCancelledChecks(
  pr: Pick<PrShepherdInput, 'checks' | 'requiredCheckNames'>
): CancelledCheck[] {
  const required = new Set(pr.requiredCheckNames);
  return pr.checks
    .filter((check) => check.conclusion === 'cancelled')
    .map((check) => ({
      name: check.name,
      detailsUrl: check.details_url,
      completedAt: check.completed_at,
      required: required.has(check.name),
    }));
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/**
 * Decide the shepherd state of a PR from cached data. The function is pure so that the
 * server (notifications) and the browser (the shepherd page) always agree.
 */
export function evaluatePrShepherd(pr: PrShepherdInput): PrShepherdEvaluation {
  const { status } = pr;
  if (status.state !== 'open') {
    return { status: 'done', attention: [] };
  }

  const attention: PrShepherdAttentionItem[] = [];
  if (status.mergeable === 'CONFLICTING') {
    attention.push({ kind: 'conflicts', label: 'Merge conflicts', blocking: true });
  }

  const checks = summarizeCheckRollup(status.check_rollup_state);
  if (checks === 'failing') {
    if (hasFixableCiFailure(pr)) {
      attention.push({ kind: 'ci_failed', label: 'CI failing', blocking: true });
    } else {
      // Only checks that a CI fix ignores fail. Something else (such as a PR fix) handles
      // them, so do not ask for a CI fix. They still block the merge below.
      const ignored = getCiFailureBreakdown(pr).ignored;
      attention.push({
        kind: 'ci_failed_ignored',
        label: `Ignored ${ignored.length === 1 ? 'check' : 'checks'} failing: ${ignored.join(', ')}`,
        blocking: false,
      });
    }
  }

  if (getEffectiveReviewDecision(pr) === 'CHANGES_REQUESTED') {
    attention.push({ kind: 'changes_requested', label: 'Changes requested', blocking: true });
  }

  const unresolvedThreads = countUnresolvedReviewThreads(pr);
  if (unresolvedThreads > 0) {
    attention.push({
      kind: 'unresolved_threads',
      label: plural(unresolvedThreads, 'unresolved thread'),
      blocking: true,
    });
  }

  const cancelledChecks = getCancelledChecks(pr);
  if (cancelledChecks.length > 0) {
    attention.push({
      kind: 'checks_cancelled',
      label: `${plural(cancelledChecks.length, 'check')} cancelled`,
      blocking: cancelledChecks.some((check) => check.required),
    });
  }

  // Being behind is not a blocker: many repositories merge PRs that are behind, and an
  // update starts new CI runs. The UI offers a button but the shepherd never asks for it.
  if ((status.behind_by ?? 0) > 0 && status.mergeable !== 'CONFLICTING') {
    attention.push({
      kind: 'behind_base',
      label: `${plural(status.behind_by ?? 0, 'commit')} behind ${status.base_branch ?? 'base'}`,
      blocking: false,
    });
  }

  if (status.draft) {
    return { status: 'paused', attention };
  }

  // A queued PR needs no action. GitHub removes it from the queue when something fails,
  // and the next evaluation then shows the problem.
  if (status.merge_queue_enqueued_at) {
    return { status: 'in_merge_queue', attention };
  }

  if (attention.some((item) => item.blocking)) {
    return { status: 'needs_attention', attention };
  }

  // Failing ignored checks still block the merge, so the PR is not ready.
  if (checks === 'pending' || checks === 'failing') {
    return { status: 'waiting_checks', attention };
  }

  if (!isPrApproved(pr)) {
    return { status: 'waiting_review', attention };
  }

  // A stacked PR is ready even while its base PR is open, because the whole stack can go
  // into the merge queue together.
  return { status: 'ready', attention };
}

export function getPrShepherdNotificationFlags(
  evaluation: PrShepherdEvaluation
): PrShepherdNotificationFlag[] {
  const flags: PrShepherdNotificationFlag[] = [];
  if (evaluation.status === 'done' || evaluation.status === 'paused') {
    return flags;
  }
  if (evaluation.attention.some((item) => item.kind === 'conflicts')) {
    flags.push('conflicts');
  }
  if (evaluation.status === 'ready') {
    flags.push('ready');
  }
  return flags;
}

export const PR_SHEPHERD_STATUS_LABELS: Record<PrShepherdStatus, string> = {
  done: 'Done',
  paused: 'Draft',
  needs_attention: 'Needs attention',
  waiting_checks: 'Waiting for checks',
  waiting_review: 'Waiting for review',
  ready: 'Ready to merge',
  in_merge_queue: 'In merge queue',
};

export const PR_DRAFT_PREPARATION_LABELS: Record<
  Exclude<PrDraftPreparationState, 'ended'>,
  string
> = {
  requested: 'Preparation queued',
  reviewing: 'Reviewing',
  fixing: 'Fixing',
  proving: 'Running proof',
  prepared: 'Prepared',
  failed: 'Preparation failed',
};

export interface StackablePr {
  status: Pick<
    PrStatusDetail['status'],
    'owner' | 'repo' | 'pr_number' | 'base_branch' | 'head_branch'
  >;
}

export interface PrStackEntry<T extends StackablePr> {
  pr: T;
  /** 0 for a PR whose base is not another PR in the list, +1 for each PR below it. */
  depth: number;
}

function repoKey(pr: StackablePr): string {
  return `${pr.status.owner}/${pr.status.repo}`.toLowerCase();
}

/**
 * Group PRs into stacks. Two PRs are in the same stack when the base branch of one is the
 * head branch of the other (in the same repository). Each group is ordered from the PR
 * nearest to the trunk to the tip, and siblings are ordered by PR number.
 */
export function groupPrsIntoStacks<T extends StackablePr>(prs: readonly T[]): PrStackEntry<T>[][] {
  const byHead = new Map<string, T>();
  for (const pr of prs) {
    if (pr.status.head_branch) {
      byHead.set(`${repoKey(pr)}#${pr.status.head_branch}`, pr);
    }
  }

  const parentOf = (pr: T): T | null => {
    if (!pr.status.base_branch) {
      return null;
    }
    const parent = byHead.get(`${repoKey(pr)}#${pr.status.base_branch}`);
    return parent && parent !== pr ? parent : null;
  };

  const children = new Map<T, T[]>();
  const roots: T[] = [];
  for (const pr of prs) {
    const parent = parentOf(pr);
    if (parent) {
      const list = children.get(parent) ?? [];
      list.push(pr);
      children.set(parent, list);
    } else {
      roots.push(pr);
    }
  }

  const byNumber = (a: T, b: T): number => a.status.pr_number - b.status.pr_number;
  const visited = new Set<T>();
  const groups: PrStackEntry<T>[][] = [];

  const walk = (pr: T, depth: number, group: PrStackEntry<T>[]): void => {
    if (visited.has(pr)) {
      return;
    }
    visited.add(pr);
    group.push({ pr, depth });
    for (const child of (children.get(pr) ?? []).toSorted(byNumber)) {
      walk(child, depth + 1, group);
    }
  };

  for (const root of roots.toSorted(byNumber)) {
    const group: PrStackEntry<T>[] = [];
    walk(root, 0, group);
    groups.push(group);
  }

  // A branch cycle has no root. Start such a group from its lowest PR number.
  for (const pr of prs.toSorted(byNumber)) {
    if (!visited.has(pr)) {
      const group: PrStackEntry<T>[] = [];
      walk(pr, 0, group);
      groups.push(group);
    }
  }

  return groups;
}

export type ShepherdListPr = StackablePr & {
  status: Pick<PrStatusDetail['status'], 'state' | 'pr_updated_at'>;
  shepherd: unknown;
};

export interface ShepherdList<T extends ShepherdListPr> {
  /** Stacks that contain at least one shepherded PR, ordered by root PR number. */
  groups: PrStackEntry<T>[][];
  /** Open PRs that are not in the list and not in a stack with a shepherded PR. */
  unwatched: T[];
}

/**
 * Build the shepherd page model from the user's own PRs. Stacks are kept together, so a
 * PR that is not in the list still shows when it is part of a stack with a shepherded PR.
 */
export function buildShepherdList<T extends ShepherdListPr>(prs: readonly T[]): ShepherdList<T> {
  const openPrs = prs.filter((pr) => pr.status.state === 'open');
  const groups: PrStackEntry<T>[][] = [];
  const unwatched: T[] = [];

  for (const group of groupPrsIntoStacks(openPrs)) {
    if (group.some((entry) => entry.pr.shepherd)) {
      groups.push(group);
    } else {
      unwatched.push(...group.map((entry) => entry.pr));
    }
  }

  // Sort by root PR number so stacks keep their place when PR status changes.
  const byRootPr = (a: PrStackEntry<T>[], b: PrStackEntry<T>[]): number =>
    a[0].pr.status.pr_number - b[0].pr.status.pr_number ||
    repoKey(a[0].pr).localeCompare(repoKey(b[0].pr));

  return {
    groups: groups.toSorted(byRootPr),
    unwatched: unwatched.toSorted(
      (a, b) =>
        (b.status.pr_updated_at ?? '').localeCompare(a.status.pr_updated_at ?? '') ||
        b.status.pr_number - a.status.pr_number ||
        repoKey(a).localeCompare(repoKey(b))
    ),
  };
}

export interface MergedPrDayGroup<T> {
  /** Local calendar date of the merge, as `YYYY-MM-DD`. */
  key: string;
  label: string;
  prs: T[];
}

function localDateKey(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

/**
 * Group merged PRs by the local calendar day they merged, most recent day first.
 * PRs without a valid `merged_at` are left out.
 */
export function groupPrsByMergedDay<T extends { status: { merged_at: string | null } }>(
  prs: readonly T[],
  now: Date = new Date()
): MergedPrDayGroup<T>[] {
  const todayKey = localDateKey(now);
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const yesterdayKey = localDateKey(yesterday);

  const dated = prs
    .flatMap((pr) => {
      const mergedAt = pr.status.merged_at ? new Date(pr.status.merged_at) : null;
      return mergedAt && !Number.isNaN(mergedAt.getTime()) ? [{ pr, mergedAt }] : [];
    })
    .toSorted((a, b) => b.mergedAt.getTime() - a.mergedAt.getTime());

  const groups: MergedPrDayGroup<T>[] = [];
  for (const { pr, mergedAt } of dated) {
    const key = localDateKey(mergedAt);
    const last = groups.at(-1);
    if (last?.key === key) {
      last.prs.push(pr);
      continue;
    }

    const label =
      key === todayKey
        ? 'Today'
        : key === yesterdayKey
          ? 'Yesterday'
          : mergedAt.toLocaleDateString(undefined, {
              weekday: 'long',
              month: 'short',
              day: 'numeric',
            });
    groups.push({ key, label, prs: [pr] });
  }
  return groups;
}
