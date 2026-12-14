import { beforeEach, describe, expect, test, vi, type Mock } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

vi.mock('$lib/remote/pr_status.remote.js', () => ({
  getRecentReviewersForRepo: vi.fn(),
  getAssignableReviewersForRepo: vi.fn(),
  requestPrReviewers: vi.fn(),
  requestTimReviewLabel: vi.fn(),
  togglePrDraftStatus: vi.fn(),
}));

vi.mock('$lib/remote/project_prs.remote.js', () => ({
  getProjectPrs: vi.fn(() => ({ refresh: vi.fn(async () => undefined) })),
}));

vi.mock('svelte-sonner', () => ({
  toast: {
    loading: vi.fn(() => 'toast-id'),
    success: vi.fn(),
    error: vi.fn(),
  },
}));

import { toast } from 'svelte-sonner';
import {
  getAssignableReviewersForRepo,
  getRecentReviewersForRepo,
  requestPrReviewers,
  requestTimReviewLabel,
  togglePrDraftStatus,
} from '$lib/remote/pr_status.remote.js';
import type { PrReviewActionTarget } from '$lib/utils/pr_review_actions.js';
import PrReviewActionsMenu from './PrReviewActionsMenu.svelte';

interface FakeResource<T> {
  current: T | undefined;
  error: unknown;
  loading: boolean;
  refresh: Mock;
}

function resource<T>(current: T | undefined, overrides: Partial<FakeResource<T>> = {}) {
  return { current, error: null, loading: false, refresh: vi.fn(), ...overrides };
}

const baseProps = {
  owner: 'example',
  repo: 'repo',
  prNumber: 7,
  prUrl: 'https://github.com/example/repo/pull/7',
};

function target(overrides: Partial<PrReviewActionTarget> = {}): PrReviewActionTarget {
  return {
    ...baseProps,
    title: 'Current PR',
    draft: false,
    canToggleDraft: false,
    hasTimReviewLabel: false,
    exclude: [],
    ...overrides,
  };
}

function stackTarget(
  prNumber: number,
  overrides: Partial<PrReviewActionTarget> = {}
): PrReviewActionTarget {
  return target({
    prNumber,
    prUrl: `https://github.com/example/repo/pull/${prNumber}`,
    title: `Stack PR ${prNumber}`,
    ...overrides,
  });
}

function stackPr(prNumber: number) {
  return { ...baseProps, prNumber, prUrl: `https://github.com/example/repo/pull/${prNumber}` };
}

beforeEach(() => {
  vi.clearAllMocks();
  (getRecentReviewersForRepo as unknown as Mock).mockReturnValue(resource(['carol', 'alice']));
  (getAssignableReviewersForRepo as unknown as Mock).mockReturnValue(
    resource(['alice', 'author', 'bob', 'carol', 'dave'])
  );
  (requestPrReviewers as unknown as Mock).mockResolvedValue({ success: true });
  (requestTimReviewLabel as unknown as Mock).mockResolvedValue({ success: true });
  (togglePrDraftStatus as unknown as Mock).mockResolvedValue({ success: true });
});

describe('PrReviewActionsMenu', () => {
  test('does not load reviewers until the dropdown opens', async () => {
    render(PrReviewActionsMenu, { props: { target: target() } });

    await expect.element(page.getByRole('button', { name: /Review/ })).toBeVisible();
    expect(getRecentReviewersForRepo).not.toHaveBeenCalled();
    expect(getAssignableReviewersForRepo).not.toHaveBeenCalled();
  });

  test('requests several reviewers and closes at once without waiting for GitHub', async () => {
    // The request does not finish while the test checks the menu.
    let finishRequest: (value: unknown) => void = () => {};
    (requestPrReviewers as unknown as Mock).mockReturnValue(
      new Promise((resolve) => (finishRequest = resolve))
    );
    render(PrReviewActionsMenu, {
      props: { target: target({ exclude: ['author', 'dave'] }) },
    });

    await page.getByRole('button', { name: /Review/ }).click();

    await expect.element(page.getByText('Recent reviewers')).toBeVisible();
    await expect.element(page.getByRole('option', { name: 'author' })).not.toBeInTheDocument();
    await expect.element(page.getByRole('option', { name: 'dave' })).not.toBeInTheDocument();

    await page.getByRole('option', { name: 'carol' }).click();
    await page.getByRole('option', { name: 'bob' }).click();

    // The dropdown stays open after each selection.
    await page.getByRole('button', { name: 'Request 2 reviewers' }).click();

    expect(requestPrReviewers).toHaveBeenCalledWith({
      ...baseProps,
      reviewers: ['carol', 'bob'],
    });
    // The menu closes and can open again while the request is still running.
    await expect.element(page.getByText('Recent reviewers')).not.toBeInTheDocument();
    await page.getByRole('button', { name: /Review/ }).click();
    await expect.element(page.getByRole('button', { name: 'Select an action' })).toBeDisabled();
    expect(toast.success).not.toHaveBeenCalled();

    finishRequest({ success: true });
    await vi.waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        'Updated PR #7',
        expect.objectContaining({ id: 'toast-id' })
      )
    );
    expect(togglePrDraftStatus).not.toHaveBeenCalled();
    expect(requestTimReviewLabel).not.toHaveBeenCalled();
  });

  test('a second click on a reviewer removes it from the selection', async () => {
    render(PrReviewActionsMenu, { props: { target: target() } });

    await page.getByRole('button', { name: /Review/ }).click();
    await page.getByRole('option', { name: 'alice' }).click();
    await expect.element(page.getByRole('button', { name: 'Request 1 reviewer' })).toBeVisible();

    await page.getByRole('option', { name: 'alice' }).click();
    await expect.element(page.getByRole('button', { name: 'Select an action' })).toBeDisabled();
  });

  test('shows a request error in a toast', async () => {
    (requestPrReviewers as unknown as Mock).mockRejectedValue(
      new Error('Reviews may only be requested from collaborators')
    );
    render(PrReviewActionsMenu, { props: { target: target() } });

    await page.getByRole('button', { name: /Review/ }).click();
    await page.getByRole('option', { name: 'bob' }).click();
    await page.getByRole('button', { name: 'Request 1 reviewer' }).click();

    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Failed to update PR #7',
        expect.objectContaining({
          id: 'toast-id',
          description: '#7: Reviews may only be requested from collaborators',
        })
      )
    );
  });

  test('shows an error with retry when the full list fails, and keeps recent reviewers', async () => {
    const failed = resource<string[]>(undefined, { error: new Error('GitHub is down') });
    (getAssignableReviewersForRepo as unknown as Mock).mockReturnValue(failed);
    render(PrReviewActionsMenu, { props: { target: target() } });

    await page.getByRole('button', { name: /Review/ }).click();

    await expect.element(page.getByText('GitHub is down')).toBeVisible();
    await expect.element(page.getByRole('option', { name: 'carol' })).toBeVisible();
    await page.getByRole('button', { name: 'Retry' }).click();
    expect(failed.refresh).toHaveBeenCalled();
  });

  test('offers a typed username that is in no list', async () => {
    render(PrReviewActionsMenu, { props: { target: target() } });

    await page.getByRole('button', { name: /Review/ }).click();
    await page.getByPlaceholder('Search people...').fill('@new-person');

    await page.getByRole('option', { name: 'new-person' }).click();
    await page.getByRole('button', { name: 'Request 1 reviewer' }).click();

    expect(requestPrReviewers).toHaveBeenCalledWith({ ...baseProps, reviewers: ['new-person'] });
  });

  test('marks a draft ready and requests reviewers and a tim review in one submit', async () => {
    render(PrReviewActionsMenu, {
      props: { target: target({ draft: true, canToggleDraft: true }) },
    });

    await page.getByRole('button', { name: /Review/ }).click();

    // Mark ready is checked by default for a draft PR.
    await expect
      .element(page.getByRole('checkbox', { name: 'Mark ready for review' }))
      .toBeChecked();
    await page.getByRole('checkbox', { name: 'Request tim review' }).click();
    await page.getByRole('option', { name: 'bob' }).click();

    await page
      .getByRole('button', { name: 'Mark ready + Request 1 reviewer + tim review' })
      .click();

    await vi.waitFor(() => expect(requestTimReviewLabel).toHaveBeenCalledWith(baseProps));
    expect(togglePrDraftStatus).toHaveBeenCalledWith({ ...baseProps, draft: false });
    expect(requestPrReviewers).toHaveBeenCalledWith({ ...baseProps, reviewers: ['bob'] });
    // The PR is marked ready before reviewers are requested.
    expect((togglePrDraftStatus as unknown as Mock).mock.invocationCallOrder[0]).toBeLessThan(
      (requestPrReviewers as unknown as Mock).mock.invocationCallOrder[0]
    );
  });

  test('can mark a draft ready without requesting reviewers', async () => {
    render(PrReviewActionsMenu, {
      props: { target: target({ draft: true, canToggleDraft: true }) },
    });

    await page.getByRole('button', { name: /Review/ }).click();
    await page.getByRole('button', { name: 'Mark ready' }).click();

    await vi.waitFor(() =>
      expect(togglePrDraftStatus).toHaveBeenCalledWith({ ...baseProps, draft: false })
    );
    expect(requestPrReviewers).not.toHaveBeenCalled();
    expect(requestTimReviewLabel).not.toHaveBeenCalled();
  });

  test('shows the tim review as requested when the label is already on the PR', async () => {
    render(PrReviewActionsMenu, {
      props: { target: target({ hasTimReviewLabel: true }) },
    });

    await page.getByRole('button', { name: /Review/ }).click();

    const checkbox = page.getByRole('checkbox', { name: 'Request tim review' });
    await expect.element(checkbox).toBeChecked();
    await expect.element(checkbox).toBeDisabled();
    await expect.element(page.getByText('tim review requested')).toBeVisible();
  });

  test('offers Convert to draft for a ready PR the user can change', async () => {
    render(PrReviewActionsMenu, {
      props: { target: target({ draft: false, canToggleDraft: true }) },
    });

    await page.getByRole('button', { name: /Review/ }).click();
    await expect
      .element(page.getByRole('checkbox', { name: 'Mark ready for review' }))
      .not.toBeInTheDocument();
    await page.getByRole('button', { name: 'Convert to draft' }).click();

    await vi.waitFor(() =>
      expect(togglePrDraftStatus).toHaveBeenCalledWith({ ...baseProps, draft: true })
    );
    await vi.waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('PR #7 is now a draft', { id: 'toast-id' })
    );
  });

  test('does not offer draft changes when the user cannot change the draft state', async () => {
    render(PrReviewActionsMenu, {
      props: { target: target({ draft: true, canToggleDraft: false }) },
    });

    await page.getByRole('button', { name: /Review/ }).click();
    await expect
      .element(page.getByRole('checkbox', { name: 'Mark ready for review' }))
      .not.toBeInTheDocument();
    await expect.element(page.getByRole('button', { name: 'Select an action' })).toBeDisabled();
  });

  test('does not show the stack section when there are no stack PRs', async () => {
    render(PrReviewActionsMenu, { props: { target: target() } });

    await page.getByRole('button', { name: /Review/ }).click();
    await expect.element(page.getByText('Also apply to stack PRs')).not.toBeInTheDocument();
  });

  test('requests the same reviewers on the chosen stack PRs', async () => {
    render(PrReviewActionsMenu, {
      props: {
        target: target(),
        stackTargets: [
          stackTarget(8, { exclude: ['author', 'bob'] }),
          stackTarget(9),
          stackTarget(10),
        ],
      },
    });

    await page.getByRole('button', { name: /Review/ }).click();
    await expect.element(page.getByText('Also apply to stack PRs')).toBeVisible();
    await page.getByRole('checkbox', { name: 'Also apply to PR #8' }).click();
    await page.getByRole('checkbox', { name: 'Also apply to PR #9' }).click();
    await page.getByRole('option', { name: 'bob' }).click();
    await page.getByRole('option', { name: 'carol' }).click();

    await page.getByRole('button', { name: 'Request 2 reviewers on 3 PRs' }).click();

    await vi.waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(requestPrReviewers).toHaveBeenCalledTimes(3);
    expect(requestPrReviewers).toHaveBeenCalledWith({ ...baseProps, reviewers: ['bob', 'carol'] });
    // bob is already a reviewer on #8, so only carol is requested there.
    expect(requestPrReviewers).toHaveBeenCalledWith({ ...stackPr(8), reviewers: ['carol'] });
    expect(requestPrReviewers).toHaveBeenCalledWith({
      ...stackPr(9),
      reviewers: ['bob', 'carol'],
    });
    expect(toast.loading).toHaveBeenCalledWith('Updating 3 PRs (#7, #8, #9)...');
  });

  test('All selects every stack PR, and only draft PRs are marked ready', async () => {
    render(PrReviewActionsMenu, {
      props: {
        target: target(),
        stackTargets: [
          stackTarget(8, { draft: true, canToggleDraft: true }),
          stackTarget(9, { hasTimReviewLabel: true }),
        ],
      },
    });

    await page.getByRole('button', { name: /Review/ }).click();
    // The current PR is not a draft, so mark ready shows only after a draft stack PR is chosen.
    await expect
      .element(page.getByRole('checkbox', { name: 'Mark ready for review' }))
      .not.toBeInTheDocument();
    await page.getByRole('button', { name: 'All', exact: true }).click();
    await page.getByRole('checkbox', { name: 'Mark ready for review' }).click();
    await page.getByRole('checkbox', { name: 'Request tim review' }).click();

    await page.getByRole('button', { name: 'Mark ready + tim review on 2 PRs' }).click();

    await vi.waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(togglePrDraftStatus).toHaveBeenCalledTimes(1);
    expect(togglePrDraftStatus).toHaveBeenCalledWith({ ...stackPr(8), draft: false });
    // #9 already has the label.
    expect(requestTimReviewLabel).toHaveBeenCalledTimes(2);
    expect(requestTimReviewLabel).toHaveBeenCalledWith(baseProps);
    expect(requestTimReviewLabel).toHaveBeenCalledWith(stackPr(8));
  });

  test('reports which stack PRs failed', async () => {
    (requestPrReviewers as unknown as Mock).mockImplementation(
      async ({ prNumber }: { prNumber: number }) => {
        if (prNumber === 8) {
          throw new Error('Not a collaborator');
        }
        return { success: true };
      }
    );
    render(PrReviewActionsMenu, {
      props: { target: target(), stackTargets: [stackTarget(8)] },
    });

    await page.getByRole('button', { name: /Review/ }).click();
    await page.getByRole('checkbox', { name: 'Also apply to PR #8' }).click();
    await page.getByRole('option', { name: 'bob' }).click();
    await page.getByRole('button', { name: 'Request 1 reviewer on 2 PRs' }).click();

    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Failed to update 1 of 2 PRs',
        expect.objectContaining({ description: '#8: Not a collaborator' })
      )
    );
  });
});
