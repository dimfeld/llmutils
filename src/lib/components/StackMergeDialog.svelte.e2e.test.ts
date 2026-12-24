import { beforeEach, describe, expect, test, vi, type Mock } from 'vitest';
import { page } from 'vitest/browser';
import { SvelteMap } from 'svelte/reactivity';
import { render } from 'vitest-browser-svelte';

import type { StackMergeInfo, StackMergePrInfo } from '$common/github/stack_merge.js';

vi.mock('#lib/remote/pr_stack_merge.remote.js', () => ({
  getStackMergeInfo: vi.fn(),
  updateStackMembership: vi.fn(async () => undefined),
}));

vi.mock('#lib/utils/run_stack_merge.js', () => ({
  runStackMergeInBackground: vi.fn(async () => undefined),
  runStackAutoMergeInBackground: vi.fn(async () => undefined),
}));

import { getStackMergeInfo, updateStackMembership } from '#lib/remote/pr_stack_merge.remote.js';
import {
  runStackAutoMergeInBackground,
  runStackMergeInBackground,
} from '#lib/utils/run_stack_merge.js';
import StackMergeDialog from './StackMergeDialog.svelte';

function pr(number: number, overrides: Partial<StackMergePrInfo> = {}): StackMergePrInfo {
  return {
    id: `PR_${number}`,
    number,
    title: `Change ${number}`,
    url: `https://github.com/example/repo/pull/${number}`,
    state: 'OPEN',
    isDraft: false,
    headRefName: `branch-${number}`,
    baseRefName: 'main',
    headRefOid: String(number).repeat(40).slice(0, 40),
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

function nativeInfo(prs: StackMergePrInfo[]): StackMergeInfo {
  return {
    allowedMergeMethods: ['MERGE', 'SQUASH'],
    defaultMergeMethod: 'SQUASH',
    prs,
    nativeStack: {
      number: 5,
      size: prs.length,
      baseRefName: 'main',
      entries: prs.map((p, index) => ({ position: index + 1, pr: p })),
    },
  };
}

function mockInfo(info: StackMergeInfo): void {
  (getStackMergeInfo as unknown as Mock).mockReturnValue({
    current: info,
    error: null,
    loading: false,
    refresh: vi.fn(async () => undefined),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('StackMergeDialog', () => {
  test('creates a GitHub stack from the chosen branch chain', async () => {
    const root = pr(10);
    const left = pr(11, { baseRefName: root.headRefName });
    const right = pr(12, { baseRefName: root.headRefName });
    const data = new SvelteMap<string, StackMergeInfo>([
      ['current', { ...nativeInfo([root, left, right]), nativeStack: null }],
    ]);
    let saved = false;
    vi.mocked(updateStackMembership).mockImplementationOnce(async () => {
      saved = true;
    });
    (getStackMergeInfo as unknown as Mock).mockReturnValue({
      get current(): StackMergeInfo | undefined {
        return data.get('current');
      },
      error: null,
      loading: false,
      refresh: vi.fn(async () => {
        if (saved) {
          data.set('current', { ...nativeInfo([root, right]), prs: [root, left, right] });
        }
      }),
    });
    render(StackMergeDialog, { props: { projectId: 3, prNumbers: [10, 11, 12] } });

    await page.getByRole('button', { name: /Merge…/ }).click();
    await page.getByRole('combobox', { name: 'PRs in the new stack' }).selectOptions('10,12');
    await page.getByRole('button', { name: 'Create GitHub stack' }).click();

    expect(updateStackMembership).toHaveBeenCalledWith({
      projectId: 3,
      prNumbers: [10, 11, 12],
      stackNumber: null,
      selectedPrNumbers: [10, 12],
    });
    await expect.element(page.getByText(/GitHub stack #5/)).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Merge 2 PRs' })).toBeEnabled();
  });

  test('adds a PR on top of the GitHub stack', async () => {
    const root = pr(10);
    const top = pr(11, { baseRefName: root.headRefName });
    const next = pr(12, { baseRefName: top.headRefName });
    mockInfo({ ...nativeInfo([root, top]), prs: [root, top, next] });
    render(StackMergeDialog, { props: { projectId: 3, prNumbers: [10, 11, 12] } });

    await page.getByRole('button', { name: /Merge…/ }).click();
    await page.getByRole('button', { name: 'Add to GitHub stack' }).click();

    expect(updateStackMembership).toHaveBeenCalledWith({
      projectId: 3,
      prNumbers: [10, 11, 12],
      stackNumber: 5,
      selectedPrNumbers: [12],
    });
  });

  test('merges up to the selected PR of a native stack', async () => {
    mockInfo(nativeInfo([pr(10), pr(11), pr(12, { isDraft: true })]));
    render(StackMergeDialog, { props: { projectId: 3, prNumbers: [10, 11, 12] } });

    await page.getByRole('button', { name: /Merge…/ }).click();
    await expect.element(page.getByText(/GitHub stack #5/)).toBeVisible();

    // The default is the highest PR with no blockers up to it.
    await expect.element(page.getByRole('radio', { name: 'Merge up to PR #11' })).toBeChecked();
    await expect.element(page.getByText('Covers #10, #11.')).toBeVisible();

    await page.getByRole('button', { name: 'Merge 2 PRs' }).click();

    expect(runStackMergeInBackground).toHaveBeenCalledWith({
      projectId: 3,
      prNumber: 11,
      includedPrNumbers: [10, 11],
      mergeMethod: 'SQUASH',
      expectedHeadSha: pr(11).headRefOid,
      usesMergeQueue: false,
    });
  });

  test('a draft below the selected PR blocks the merge but shows why', async () => {
    mockInfo(nativeInfo([pr(10), pr(11), pr(12, { isDraft: true })]));
    render(StackMergeDialog, { props: { projectId: 3, prNumbers: [10, 11, 12] } });

    await page.getByRole('button', { name: /Merge…/ }).click();
    await page.getByRole('radio', { name: 'Merge up to PR #12' }).click();

    await expect.element(page.getByText(/Cannot merge now: #12: Draft/)).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Merge 3 PRs' })).toBeDisabled();
    await expect
      .element(page.getByRole('button', { name: 'Turn on auto-merge for 3 PRs' }))
      .toBeDisabled();
  });

  test('turns on auto-merge for the selected PRs', async () => {
    mockInfo(nativeInfo([pr(10), pr(11, { checkState: 'PENDING' })]));
    render(StackMergeDialog, { props: { projectId: 3, prNumbers: [10, 11] } });

    await page.getByRole('button', { name: /Merge…/ }).click();
    await expect.element(page.getByText(/#11: Checks pending/)).toBeVisible();
    await page.getByRole('button', { name: 'Turn on auto-merge for 2 PRs' }).click();

    expect(runStackAutoMergeInBackground).toHaveBeenCalledWith(
      expect.objectContaining({ prNumber: 11, includedPrNumbers: [10, 11], enabled: true })
    );
  });

  test('offers to turn off an auto-merge request that covers the stack', async () => {
    const autoMerge = { enabledAt: null, mergeMethod: 'SQUASH', prNumber: 11 };
    mockInfo(
      nativeInfo([
        pr(10, { autoMerge }),
        pr(11, { autoMerge, viewerCanEnableAutoMerge: false }),
        pr(12),
      ])
    );
    render(StackMergeDialog, { props: { projectId: 3, prNumbers: [10, 11, 12] } });

    await page.getByRole('button', { name: /Merge…/ }).click();
    await page.getByRole('button', { name: 'Turn off auto-merge (#11)' }).click();

    expect(runStackAutoMergeInBackground).toHaveBeenCalledWith(
      expect.objectContaining({ prNumber: 11, includedPrNumbers: [10, 11], enabled: false })
    );
  });

  test('uses the merge queue wording and no merge method when the branch has a queue', async () => {
    mockInfo(nativeInfo([pr(10, { isMergeQueueEnabled: true })]));
    render(StackMergeDialog, { props: { projectId: 3, prNumbers: [10] } });

    await page.getByRole('button', { name: /Merge…/ }).click();
    await expect.element(page.getByRole('combobox')).not.toBeInTheDocument();
    await page.getByRole('button', { name: 'Add 1 PR to merge queue' }).click();

    expect(runStackMergeInBackground).toHaveBeenCalledWith(
      expect.objectContaining({ mergeMethod: null, usesMergeQueue: true })
    );
  });

  test('in an inferred stack, only the bottom PR can merge', async () => {
    mockInfo({
      allowedMergeMethods: ['SQUASH'],
      defaultMergeMethod: 'SQUASH',
      prs: [pr(10), pr(11, { baseRefName: 'branch-10' })],
      nativeStack: null,
    });
    render(StackMergeDialog, { props: { projectId: 3, prNumbers: [10, 11] } });

    await page.getByRole('button', { name: /Merge…/ }).click();
    await expect.element(page.getByText(/tim found this stack from the PR branches/)).toBeVisible();
    await expect.element(page.getByRole('radio', { name: 'Merge up to PR #11' })).toBeDisabled();
    await expect.element(page.getByRole('radio', { name: 'Merge up to PR #10' })).toBeChecked();
    await page.getByRole('button', { name: 'Merge 1 PR' }).click();

    expect(runStackMergeInBackground).toHaveBeenCalledWith(
      expect.objectContaining({ prNumber: 10, includedPrNumbers: [10] })
    );
  });

  test('enables auto-merge for a single PR', async () => {
    mockInfo({
      allowedMergeMethods: ['SQUASH'],
      defaultMergeMethod: 'SQUASH',
      prs: [pr(10)],
      nativeStack: null,
    });
    render(StackMergeDialog, { props: { projectId: 3, prNumbers: [10] } });

    await page.getByRole('button', { name: /Merge…/ }).click();
    await expect.element(page.getByRole('heading', { name: 'Merge PR' })).toBeVisible();
    await page.getByRole('button', { name: 'Turn on auto-merge for 1 PR' }).click();

    expect(runStackAutoMergeInBackground).toHaveBeenCalledWith(
      expect.objectContaining({ prNumber: 10, includedPrNumbers: [10], enabled: true })
    );
  });

  test('shows a load error with retry', async () => {
    const refresh = vi.fn(async () => undefined);
    (getStackMergeInfo as unknown as Mock).mockReturnValue({
      current: undefined,
      error: new Error('Bad credentials'),
      loading: false,
      refresh,
    });
    render(StackMergeDialog, { props: { projectId: 3, prNumbers: [10] } });

    await page.getByRole('button', { name: /Merge…/ }).click();
    await expect.element(page.getByText('Bad credentials')).toBeVisible();
    await page.getByRole('button', { name: 'Retry' }).click();
    expect(refresh).toHaveBeenCalled();
  });
});
