import { describe, expect, test } from 'vitest';

import type { StackMergeInfo, StackMergePrInfo } from '$common/github/stack_merge.js';
import { buildStackMergeModel, getDefaultTopPr, getStackMergeSelection } from './pr_stack_merge.js';

function pr(number: number, overrides: Partial<StackMergePrInfo> = {}): StackMergePrInfo {
  return {
    id: `PR_${number}`,
    number,
    title: `PR ${number}`,
    url: `https://github.com/example/repo/pull/${number}`,
    state: 'OPEN',
    isDraft: false,
    headRefName: `branch-${number}`,
    baseRefName: 'main',
    headRefOid: 'a'.repeat(40),
    mergeStateStatus: 'CLEAN',
    mergeable: 'MERGEABLE',
    reviewDecision: 'APPROVED',
    checkState: 'SUCCESS',
    isInMergeQueue: false,
    isMergeQueueEnabled: false,
    autoMerge: null,
    viewerCanEnableAutoMerge: true,
    viewerCanDisableAutoMerge: false,
    nativeStack: null,
    ...overrides,
  };
}

function nativeInfo(prs: StackMergePrInfo[], timPrs: number[] = []): StackMergeInfo {
  const entries = prs.map((p, index) => ({ position: index + 1, pr: p }));
  return {
    allowedMergeMethods: ['MERGE', 'SQUASH'],
    defaultMergeMethod: 'SQUASH',
    prs: timPrs.length > 0 ? timPrs.map((n) => prs.find((p) => p.number === n) ?? pr(n)) : prs,
    nativeStack: { number: 3, size: prs.length, baseRefName: 'main', entries },
  };
}

function inferredInfo(prs: StackMergePrInfo[]): StackMergeInfo {
  return {
    allowedMergeMethods: ['SQUASH'],
    defaultMergeMethod: 'SQUASH',
    prs,
    nativeStack: null,
  };
}

describe('buildStackMergeModel', () => {
  test('uses the native stack and lists tim PRs that are not in it', () => {
    const model = buildStackMergeModel(nativeInfo([pr(1), pr(2), pr(3)], [1, 2, 3, 9]));

    expect(model.mode).toBe('native');
    expect(model.stackNumber).toBe(3);
    expect(model.rows.map((row) => [row.position, row.pr.number, row.selectable])).toEqual([
      [1, 1, true],
      [2, 2, true],
      [3, 3, true],
    ]);
    expect(model.prsOutsideNativeStack).toEqual([9]);
  });

  test('merged PRs in a native stack cannot be the top of the merge', () => {
    const model = buildStackMergeModel(nativeInfo([pr(1, { state: 'MERGED' }), pr(2)]));

    expect(model.rows[0].selectable).toBe(false);
    expect(model.rows[0].notSelectableReason).toBe('Merged');
    expect(model.rows[1].selectable).toBe(true);
  });

  test('an inferred stack lets only the bottom PR merge', () => {
    const model = buildStackMergeModel(inferredInfo([pr(1), pr(2, { baseRefName: 'branch-1' })]));

    expect(model.mode).toBe('inferred');
    expect(model.baseRefName).toBe('main');
    expect(model.rows.map((row) => row.selectable)).toEqual([true, false]);
  });

  test('reports blockers and warnings for each PR', () => {
    const model = buildStackMergeModel(
      nativeInfo([
        pr(1, { isDraft: true }),
        pr(2, { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }),
        pr(3, {
          checkState: 'PENDING',
          reviewDecision: 'REVIEW_REQUIRED',
          mergeStateStatus: 'BLOCKED',
        }),
      ])
    );

    expect(model.rows[0].blockers).toEqual(['Draft']);
    expect(model.rows[1].blockers).toEqual(['Merge conflicts']);
    expect(model.rows[1].warnings).toEqual([]);
    expect(model.rows[2].blockers).toEqual([]);
    expect(model.rows[2].warnings).toEqual([
      'Checks pending',
      'Review required',
      'GitHub reports the merge as blocked (reviews, checks, or rules)',
    ]);
  });

  test('finds the PR whose auto-merge request covers the stack', () => {
    const model = buildStackMergeModel(
      nativeInfo([
        pr(1, { autoMerge: { enabledAt: null, mergeMethod: 'SQUASH', prNumber: 2 } }),
        pr(2, { autoMerge: { enabledAt: null, mergeMethod: 'SQUASH', prNumber: 2 } }),
        pr(3),
      ])
    );

    expect(model.autoMergePrNumber).toBe(2);
  });

  test('detects a merge queue', () => {
    const model = buildStackMergeModel(nativeInfo([pr(1, { isMergeQueueEnabled: true })]));
    expect(model.usesMergeQueue).toBe(true);
  });
});

describe('getDefaultTopPr', () => {
  test('picks the highest PR with no blockers at or below it', () => {
    const model = buildStackMergeModel(nativeInfo([pr(1), pr(2), pr(3, { isDraft: true })]));
    expect(getDefaultTopPr(model)).toBe(2);
  });

  test('picks the bottom PR when the bottom PR has a blocker', () => {
    const model = buildStackMergeModel(nativeInfo([pr(1, { isDraft: true }), pr(2)]));
    expect(getDefaultTopPr(model)).toBe(1);
  });
});

describe('getStackMergeSelection', () => {
  test('covers the open PRs up to the top PR', () => {
    const model = buildStackMergeModel(
      nativeInfo([pr(1, { state: 'MERGED' }), pr(2), pr(3), pr(4)])
    );
    const selection = getStackMergeSelection(model, 3);

    expect(selection.included.map((row) => row.pr.number)).toEqual([2, 3]);
    expect(selection.mergeBlockers).toEqual([]);
    expect(selection.autoMergeBlockers).toEqual([]);
  });

  test('a blocker below the top PR blocks the merge', () => {
    const model = buildStackMergeModel(
      nativeInfo([pr(1, { mergeable: 'CONFLICTING' }), pr(2, { checkState: 'FAILURE' })])
    );
    const selection = getStackMergeSelection(model, 2);

    expect(selection.mergeBlockers).toEqual(['#1: Merge conflicts']);
    expect(selection.warnings).toEqual(['#2: Checks failing']);
    // Auto-merge waits for the conflicts to be fixed, so only drafts block it.
    expect(selection.autoMergeBlockers).toEqual([]);
  });

  test('drafts block auto-merge', () => {
    const model = buildStackMergeModel(nativeInfo([pr(1, { isDraft: true }), pr(2)]));
    expect(getStackMergeSelection(model, 2).autoMergeBlockers).toEqual(['#1: Draft']);
  });

  test('auto-merge is blocked when GitHub does not allow it for the top PR', () => {
    const model = buildStackMergeModel(
      nativeInfo([
        pr(1),
        pr(2, {
          viewerCanEnableAutoMerge: false,
          autoMerge: { enabledAt: null, mergeMethod: 'SQUASH', prNumber: 2 },
        }),
      ])
    );
    expect(getStackMergeSelection(model, 2).autoMergeBlockers).toEqual([
      'Auto-merge is already on for #2',
    ]);
  });

  test('a PR that cannot be the top gives no selection', () => {
    const model = buildStackMergeModel(inferredInfo([pr(1), pr(2)]));
    const selection = getStackMergeSelection(model, 2);

    expect(selection.included).toEqual([]);
    expect(selection.mergeBlockers).toEqual(['Select the top PR to merge']);
  });
});
