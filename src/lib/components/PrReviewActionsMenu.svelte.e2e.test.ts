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

import {
  getAssignableReviewersForRepo,
  getRecentReviewersForRepo,
  requestPrReviewers,
  requestTimReviewLabel,
  togglePrDraftStatus,
} from '$lib/remote/pr_status.remote.js';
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
    render(PrReviewActionsMenu, { props: { ...baseProps, exclude: [] } });

    await expect.element(page.getByRole('button', { name: /Review/ })).toBeVisible();
    expect(getRecentReviewersForRepo).not.toHaveBeenCalled();
    expect(getAssignableReviewersForRepo).not.toHaveBeenCalled();
  });

  test('requests several reviewers selected in one open of the dropdown', async () => {
    const onDone = vi.fn();
    render(PrReviewActionsMenu, {
      props: { ...baseProps, exclude: ['author', 'dave'], onDone },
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
    await vi.waitFor(() =>
      expect(onDone).toHaveBeenCalledWith({
        markedReady: false,
        reviewers: ['carol', 'bob'],
        timReviewRequested: false,
        convertedToDraft: false,
      })
    );
    expect(togglePrDraftStatus).not.toHaveBeenCalled();
    expect(requestTimReviewLabel).not.toHaveBeenCalled();
  });

  test('a second click on a reviewer removes it from the selection', async () => {
    render(PrReviewActionsMenu, { props: { ...baseProps, exclude: [] } });

    await page.getByRole('button', { name: /Review/ }).click();
    await page.getByRole('option', { name: 'alice' }).click();
    await expect.element(page.getByRole('button', { name: 'Request 1 reviewer' })).toBeVisible();

    await page.getByRole('option', { name: 'alice' }).click();
    await expect.element(page.getByRole('button', { name: 'Select an action' })).toBeDisabled();
  });

  test('shows the request error and keeps the selection', async () => {
    (requestPrReviewers as unknown as Mock).mockRejectedValue(
      new Error('Reviews may only be requested from collaborators')
    );
    render(PrReviewActionsMenu, { props: { ...baseProps, exclude: [] } });

    await page.getByRole('button', { name: /Review/ }).click();
    await page.getByRole('option', { name: 'bob' }).click();
    await page.getByRole('button', { name: 'Request 1 reviewer' }).click();

    await expect
      .element(page.getByText('Reviews may only be requested from collaborators'))
      .toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Request 1 reviewer' })).toBeVisible();
  });

  test('shows an error with retry when the full list fails, and keeps recent reviewers', async () => {
    const failed = resource<string[]>(undefined, { error: new Error('GitHub is down') });
    (getAssignableReviewersForRepo as unknown as Mock).mockReturnValue(failed);
    render(PrReviewActionsMenu, { props: { ...baseProps, exclude: [] } });

    await page.getByRole('button', { name: /Review/ }).click();

    await expect.element(page.getByText('GitHub is down')).toBeVisible();
    await expect.element(page.getByRole('option', { name: 'carol' })).toBeVisible();
    await page.getByRole('button', { name: 'Retry' }).click();
    expect(failed.refresh).toHaveBeenCalled();
  });

  test('offers a typed username that is in no list', async () => {
    render(PrReviewActionsMenu, { props: { ...baseProps, exclude: [] } });

    await page.getByRole('button', { name: /Review/ }).click();
    await page.getByPlaceholder('Search people...').fill('@new-person');

    await page.getByRole('option', { name: 'new-person' }).click();
    await page.getByRole('button', { name: 'Request 1 reviewer' }).click();

    expect(requestPrReviewers).toHaveBeenCalledWith({ ...baseProps, reviewers: ['new-person'] });
  });

  test('marks a draft ready and requests reviewers and a tim review in one submit', async () => {
    const onDone = vi.fn();
    render(PrReviewActionsMenu, {
      props: { ...baseProps, exclude: [], draft: true, canToggleDraft: true, onDone },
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

    await vi.waitFor(() =>
      expect(onDone).toHaveBeenCalledWith({
        markedReady: true,
        reviewers: ['bob'],
        timReviewRequested: true,
        convertedToDraft: false,
      })
    );
    expect(togglePrDraftStatus).toHaveBeenCalledWith({ ...baseProps, draft: false });
    expect(requestPrReviewers).toHaveBeenCalledWith({ ...baseProps, reviewers: ['bob'] });
    expect(requestTimReviewLabel).toHaveBeenCalledWith(baseProps);
    // The PR is marked ready before reviewers are requested.
    expect((togglePrDraftStatus as unknown as Mock).mock.invocationCallOrder[0]).toBeLessThan(
      (requestPrReviewers as unknown as Mock).mock.invocationCallOrder[0]
    );
  });

  test('can mark a draft ready without requesting reviewers', async () => {
    render(PrReviewActionsMenu, {
      props: { ...baseProps, exclude: [], draft: true, canToggleDraft: true },
    });

    await page.getByRole('button', { name: /Review/ }).click();
    await page.getByRole('button', { name: 'Mark ready' }).click();

    await vi.waitFor(() =>
      expect(togglePrDraftStatus).toHaveBeenCalledWith({ ...baseProps, draft: false })
    );
    expect(requestPrReviewers).not.toHaveBeenCalled();
    expect(requestTimReviewLabel).not.toHaveBeenCalled();
  });

  test('a failed step stays in the form and completed steps are not repeated', async () => {
    (requestPrReviewers as unknown as Mock).mockRejectedValueOnce(new Error('Not a collaborator'));
    render(PrReviewActionsMenu, {
      props: { ...baseProps, exclude: [], draft: true, canToggleDraft: true },
    });

    await page.getByRole('button', { name: /Review/ }).click();
    await page.getByRole('option', { name: 'bob' }).click();
    await page.getByRole('button', { name: 'Mark ready + Request 1 reviewer' }).click();

    await expect.element(page.getByText('Not a collaborator')).toBeVisible();
    // Mark ready succeeded, so only the reviewer request remains.
    await page.getByRole('button', { name: 'Request 1 reviewer' }).click();

    await vi.waitFor(() => expect(requestPrReviewers).toHaveBeenCalledTimes(2));
    expect(togglePrDraftStatus).toHaveBeenCalledTimes(1);
  });

  test('shows the tim review as requested when the label is already on the PR', async () => {
    render(PrReviewActionsMenu, {
      props: { ...baseProps, exclude: [], hasTimReviewLabel: true },
    });

    await page.getByRole('button', { name: /Review/ }).click();

    const checkbox = page.getByRole('checkbox', { name: 'Request tim review' });
    await expect.element(checkbox).toBeChecked();
    await expect.element(checkbox).toBeDisabled();
    await expect.element(page.getByText('tim review requested')).toBeVisible();
  });

  test('offers Convert to draft for a ready PR the user can change', async () => {
    const onDone = vi.fn();
    render(PrReviewActionsMenu, {
      props: { ...baseProps, exclude: [], draft: false, canToggleDraft: true, onDone },
    });

    await page.getByRole('button', { name: /Review/ }).click();
    await expect
      .element(page.getByRole('checkbox', { name: 'Mark ready for review' }))
      .not.toBeInTheDocument();
    await page.getByRole('button', { name: 'Convert to draft' }).click();

    await vi.waitFor(() =>
      expect(togglePrDraftStatus).toHaveBeenCalledWith({ ...baseProps, draft: true })
    );
    expect(onDone).toHaveBeenCalledWith({
      markedReady: false,
      reviewers: [],
      timReviewRequested: false,
      convertedToDraft: true,
    });
  });

  test('does not offer draft changes when the user cannot change the draft state', async () => {
    render(PrReviewActionsMenu, {
      props: { ...baseProps, exclude: [], draft: true, canToggleDraft: false },
    });

    await page.getByRole('button', { name: /Review/ }).click();
    await expect
      .element(page.getByRole('checkbox', { name: 'Mark ready for review' }))
      .not.toBeInTheDocument();
    await expect.element(page.getByRole('button', { name: 'Select an action' })).toBeDisabled();
  });
});
