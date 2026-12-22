import type {
  StackMergeInfo,
  StackMergeMethod,
  StackMergePrInfo,
} from '$common/github/stack_merge.js';

export type StackMergeMode = 'native' | 'inferred';

export interface StackMergeRow {
  pr: StackMergePrInfo;
  /** 1 is the bottom of the stack. */
  position: number;
  /** True when the user can pick this PR as the top of the merge. */
  selectable: boolean;
  /** Why the PR cannot be the top of the merge. */
  notSelectableReason: string | null;
  /** Problems that stop GitHub from merging the PR. */
  blockers: string[];
  /** Things that can delay or stop the merge, but that GitHub decides when it runs. */
  warnings: string[];
}

export interface StackMergeModel {
  mode: StackMergeMode;
  stackNumber: number | null;
  baseRefName: string | null;
  rows: StackMergeRow[];
  /** PRs that tim shows in this stack but that are not in the native GitHub stack. */
  prsOutsideNativeStack: number[];
  usesMergeQueue: boolean;
  allowedMergeMethods: StackMergeMethod[];
  defaultMergeMethod: StackMergeMethod | null;
  /** The PR whose auto-merge request covers the stack now, if any. */
  autoMergePrNumber: number | null;
}

/** The valid chains of PRs to create a stack or extend its tip, longest first. */
export function getStackMembershipOptions(info: StackMergeInfo): number[][] {
  const native = info.nativeStack;
  if (native && native.entries.length !== native.size) {
    return [];
  }
  const root = native ? native.entries.at(-1)?.pr : info.prs[0];
  if (!root || root.state !== 'OPEN' || root.isCrossRepository) {
    return [];
  }

  const nativeNumbers = new Set(native?.entries.map(({ pr }) => pr.number));
  const available = info.prs.filter(
    (pr) =>
      pr.state === 'OPEN' &&
      !pr.isCrossRepository &&
      !pr.nativeStack &&
      !nativeNumbers.has(pr.number)
  );
  const paths: number[][] = [];
  const visit = (parent: StackMergePrInfo, path: number[]): void => {
    for (const pr of available) {
      if (
        pr.baseRefName === parent.headRefName &&
        pr.number !== root.number &&
        !path.includes(pr.number)
      ) {
        const next = [...path, pr.number];
        paths.push(next);
        visit(pr, next);
      }
    }
  };
  visit(root, native ? [] : [root.number]);
  return paths.sort((a, b) => b.length - a.length);
}

export interface StackMergeSelection {
  /** The open PRs that a merge or auto-merge request on the top PR covers, from the bottom up. */
  included: StackMergeRow[];
  /** Why the PRs cannot be merged now. Empty when a merge can start. */
  mergeBlockers: string[];
  /** Why auto-merge cannot be turned on. Empty when it can. */
  autoMergeBlockers: string[];
  warnings: string[];
}

const READY_MERGE_STATES = new Set(['CLEAN', 'HAS_HOOKS', 'UNSTABLE']);

function describeMergeState(state: string | null): string | null {
  switch (state) {
    case null:
    case 'CLEAN':
    case 'HAS_HOOKS':
    case 'UNSTABLE':
      return null;
    case 'BLOCKED':
      return 'GitHub reports the merge as blocked (reviews, checks, or rules)';
    case 'BEHIND':
      return 'Behind its base branch';
    case 'DIRTY':
      return null; // Reported as a conflict.
    case 'DRAFT':
      return null; // Reported as a draft.
    case 'UNKNOWN':
      return 'GitHub has not computed the merge state yet';
    default:
      return `Merge state: ${state}`;
  }
}

function getRowProblems(pr: StackMergePrInfo): { blockers: string[]; warnings: string[] } {
  const blockers: string[] = [];
  const warnings: string[] = [];
  if (pr.state !== 'OPEN') {
    return { blockers, warnings };
  }

  if (pr.isDraft) {
    blockers.push('Draft');
  }
  if (pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY') {
    blockers.push('Merge conflicts');
  }

  if (pr.checkState === 'FAILURE' || pr.checkState === 'ERROR') {
    warnings.push('Checks failing');
  } else if (pr.checkState === 'PENDING' || pr.checkState === 'EXPECTED') {
    warnings.push('Checks pending');
  }
  if (pr.reviewDecision === 'CHANGES_REQUESTED') {
    warnings.push('Changes requested');
  } else if (pr.reviewDecision === 'REVIEW_REQUIRED') {
    warnings.push('Review required');
  }
  if (!READY_MERGE_STATES.has(pr.mergeStateStatus ?? 'CLEAN')) {
    const description = describeMergeState(pr.mergeStateStatus);
    if (description) {
      warnings.push(description);
    }
  }
  return { blockers, warnings };
}

function toRow(
  pr: StackMergePrInfo,
  position: number,
  notSelectableReason: string | null
): StackMergeRow {
  const reason =
    notSelectableReason ??
    (pr.state === 'MERGED' ? 'Merged' : pr.state === 'CLOSED' ? 'Closed' : null);
  return {
    pr,
    position,
    selectable: reason === null,
    notSelectableReason: reason,
    ...getRowProblems(pr),
  };
}

/**
 * Builds the merge dialog model. When a PR of the tim stack is in a native GitHub stack, the
 * model uses the native stack, because GitHub merges it as a unit. Otherwise only the bottom PR
 * can merge: a PR higher in an inferred stack targets the branch of the PR below it, so a merge
 * there would not reach the base branch.
 */
export function buildStackMergeModel(info: StackMergeInfo): StackMergeModel {
  const common = {
    allowedMergeMethods: info.allowedMergeMethods,
    defaultMergeMethod: info.defaultMergeMethod,
  };

  if (info.nativeStack) {
    const stack = info.nativeStack;
    const nativeNumbers = new Set(stack.entries.map((entry) => entry.pr.number));
    const rows = stack.entries.map((entry) => toRow(entry.pr, entry.position, null));
    return {
      ...common,
      mode: 'native',
      stackNumber: stack.number,
      baseRefName: stack.baseRefName,
      rows,
      prsOutsideNativeStack: info.prs
        .map((pr) => pr.number)
        .filter((prNumber) => !nativeNumbers.has(prNumber)),
      usesMergeQueue: rows.some((row) => row.pr.isMergeQueueEnabled),
      autoMergePrNumber: findAutoMergePr(rows),
    };
  }

  const rows = info.prs.map((pr, index) =>
    toRow(
      pr,
      index + 1,
      index === 0 ? null : 'Not a GitHub stack: only the bottom PR can merge to the base branch'
    )
  );
  return {
    ...common,
    mode: 'inferred',
    stackNumber: null,
    baseRefName: info.prs[0]?.baseRefName ?? null,
    rows,
    prsOutsideNativeStack: [],
    usesMergeQueue: rows[0]?.pr.isMergeQueueEnabled ?? false,
    autoMergePrNumber: findAutoMergePr(rows.slice(0, 1)),
  };
}

function findAutoMergePr(rows: StackMergeRow[]): number | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const autoMerge = rows[i].pr.autoMerge;
    if (autoMerge) {
      return autoMerge.prNumber ?? rows[i].pr.number;
    }
  }
  return null;
}

/** The highest PR that the user can pick as the top of the merge, as a default choice. */
export function getDefaultTopPr(model: StackMergeModel): number | null {
  const selectable = model.rows.filter((row) => row.selectable);
  if (selectable.length === 0) {
    return null;
  }
  // Prefer the highest PR with no blockers up to it.
  let best: number | null = null;
  for (const row of model.rows) {
    if (row.pr.state !== 'OPEN') {
      continue;
    }
    if (row.blockers.length > 0) {
      break;
    }
    if (row.selectable) {
      best = row.pr.number;
    }
  }
  return best ?? selectable[0].pr.number;
}

/** Finds what a merge or auto-merge request on `topPrNumber` covers and what stops it. */
export function getStackMergeSelection(
  model: StackMergeModel,
  topPrNumber: number | null
): StackMergeSelection {
  const topIndex = model.rows.findIndex((row) => row.pr.number === topPrNumber);
  if (topIndex === -1 || !model.rows[topIndex].selectable) {
    return {
      included: [],
      mergeBlockers: ['Select the top PR to merge'],
      autoMergeBlockers: ['Select the top PR to merge'],
      warnings: [],
    };
  }

  const included = model.rows.slice(0, topIndex + 1).filter((row) => row.pr.state === 'OPEN');
  const mergeBlockers = included.flatMap((row) =>
    row.blockers.map((blocker) => `#${row.pr.number}: ${blocker}`)
  );
  const warnings = included.flatMap((row) =>
    row.warnings.map((warning) => `#${row.pr.number}: ${warning}`)
  );

  const top = model.rows[topIndex].pr;
  const autoMergeBlockers = included
    .filter((row) => row.pr.isDraft)
    .map((row) => `#${row.pr.number}: Draft`);
  if (autoMergeBlockers.length === 0 && !top.viewerCanEnableAutoMerge) {
    autoMergeBlockers.push(
      top.autoMerge
        ? `Auto-merge is already on for #${top.number}`
        : 'GitHub does not allow auto-merge for this PR now. The PR may be ready to merge already, or the repository may not allow auto-merge.'
    );
  }

  return { included, mergeBlockers, autoMergeBlockers, warnings };
}

export const MERGE_METHOD_LABELS: Record<StackMergeMethod, string> = {
  MERGE: 'Merge commit',
  SQUASH: 'Squash and merge',
  REBASE: 'Rebase and merge',
};
