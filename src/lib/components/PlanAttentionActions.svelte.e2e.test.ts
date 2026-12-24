import { beforeEach, describe, expect, test, vi, type Mock } from 'vitest';
import type { ComponentProps } from 'svelte';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import { startMerge } from '#lib/remote/plan_actions.remote.js';
import PlanAttentionActions from './PlanAttentionActions.svelte';

vi.mock('#lib/remote/managed_launches.remote.js', () => ({
  getManagedLaunchStatus: vi.fn(() => ({ current: null, refresh: vi.fn() })),
  cancelManagedLaunch: vi.fn(),
  retryManagedDelivery: vi.fn(),
}));

vi.mock(
  '#lib/remote/launch_state.remote.js',
  () => import('#lib/test-utils/launch_state_mock.svelte.js')
);
vi.mock('$app/navigation', () => ({
  goto: vi.fn(),
  refreshAll: vi.fn(),
}));

vi.mock('#lib/remote/plan_actions.remote.js', () => ({
  startUpdateDocs: vi.fn(),
  startCreatePr: vi.fn(),
  startPrStack: vi.fn(),
  startMerge: vi.fn(),
  startReview: vi.fn(),
  finishPlanQuick: vi.fn(),
}));

vi.mock('#lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => ({
    selectSession: vi.fn(),
    sessions: new Map(),
    onEvent: () => () => {},
  }),
}));

async function openMenu(
  props: Partial<ComponentProps<typeof PlanAttentionActions>>
): Promise<string[]> {
  render(PlanAttentionActions, {
    props: {
      planUuid: 'plan-1',
      projectId: '123',
      planProjectId: 123,
      reasons: [{ type: 'needs_review' }],
      reviewIssueCount: 0,
      canUpdateDocs: false,
      hasPr: false,
      epic: false,
      developmentWorkflow: 'trunk-based',
      ...props,
    },
  });
  await page.getByRole('button', { name: 'Actions' }).click();
  await expect.element(page.getByRole('menuitem', { name: 'Review' })).toBeInTheDocument();
  return page
    .getByRole('menuitem')
    .elements()
    .map((element) => element.textContent?.trim() ?? '');
}

describe('PlanAttentionActions', () => {
  beforeEach(() => {
    (startMerge as unknown as Mock).mockReset().mockResolvedValue({ status: 'started' });
  });

  test('makes Merge to Main the first action when no docs update is needed', async () => {
    expect(await openMenu({})).toEqual(['Merge to Main', 'Review', 'Finish']);

    await page.getByRole('menuitem', { name: 'Merge to Main' }).click();
    expect(startMerge).toHaveBeenCalledWith({ planUuid: 'plan-1' });
  });

  test('keeps Update Docs first when a docs update is needed', async () => {
    expect(await openMenu({ canUpdateDocs: true })).toEqual([
      'Update Docs',
      'Review',
      'Merge to Main',
    ]);
  });

  test('does not offer a merge for epics', async () => {
    expect(await openMenu({ epic: true })).toEqual(['Finish', 'Review']);
  });

  test('offers Create PR and no merge in pr-based projects', async () => {
    expect(await openMenu({ developmentWorkflow: 'pr-based' })).toEqual([
      'Create PR',
      'Review',
      'Finish',
    ]);
  });
});
