import { expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import type { PlanListItem } from '$lib/server/db_queries.js';
import PlansList from './PlansList.svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/state', () => ({ page: { params: { projectId: '7' } } }));
vi.mock('$lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => ({ sessions: new Map() }),
}));

function plan(uuid: string, status: PlanListItem['status']): PlanListItem {
  return {
    uuid,
    projectId: 7,
    planId: uuid === 'later' ? 1 : 2,
    title: uuid === 'later' ? 'Review this later' : 'Review this now',
    goal: null,
    status,
    displayStatus: status,
    priority: null,
    epic: false,
    updatedAt: '2026-09-15T00:00:00.000Z',
    hasPullRequests: false,
    prSummaryStatus: 'none',
    depsFullyResolved: true,
    taskCounts: { done: 1, total: 1 },
    reviewIssueCount: 0,
  };
}

test('the deferred review filter opens the group and shows only deferred reviews', async (): Promise<void> => {
  render(PlansList, {
    props: { plans: [plan('later', 'review_deferred'), plan('now', 'needs_review')] },
  });
  await expect
    .element(page.getByRole('link', { name: /Review this later/ }))
    .not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Review deferred 1', exact: true }).click();
  await expect.element(page.getByRole('link', { name: /Review this later/ })).toBeVisible();
  await expect.element(page.getByRole('link', { name: /Review this now/ })).not.toBeInTheDocument();
});

test('plan rows show an open follow-ups badge only when items are open', async (): Promise<void> => {
  const withOpen: PlanListItem = {
    ...plan('now', 'in_progress'),
    uuid: 'open-items',
    planId: 3,
    title: 'Plan with open items',
    taskCounts: { done: 1, total: 3 },
  };
  const allDone: PlanListItem = {
    ...plan('now', 'in_progress'),
    uuid: 'all-done',
    planId: 4,
    title: 'Plan with done items',
    taskCounts: { done: 2, total: 2 },
  };
  const noItems: PlanListItem = {
    ...plan('now', 'in_progress'),
    uuid: 'no-items',
    planId: 5,
    title: 'Plan without items',
    taskCounts: { done: 0, total: 0 },
  };
  render(PlansList, { props: { plans: [withOpen, allDone, noItems] } });

  await expect.element(page.getByRole('link', { name: /Plan with open items/ })).toBeVisible();
  await expect
    .element(page.getByRole('link', { name: /Plan with open items/ }))
    .toHaveTextContent(/2\s+open follow-ups/);
  await expect
    .element(page.getByRole('link', { name: /Plan with done items/ }))
    .not.toHaveTextContent(/open follow-up/);
  await expect
    .element(page.getByRole('link', { name: /Plan without items/ }))
    .not.toHaveTextContent(/open follow-up/);
  await expect.element(page.getByText('1/3')).not.toBeInTheDocument();
});
