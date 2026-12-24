import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import type { EpicReadyForProof } from '#lib/utils/epic_proof.js';

const mocks = vi.hoisted(() => ({ startProof: vi.fn() }));

vi.mock(
  '#lib/remote/launch_state.remote.js',
  () => import('#lib/test-utils/launch_state_mock.svelte.js')
);
vi.mock('#lib/remote/plan_actions.remote.js', () => ({ startProof: mocks.startProof }));
// SvelteKit's client runtime also imports `afterNavigate`.
vi.mock('$app/navigation', () => ({ refreshAll: vi.fn(), afterNavigate: vi.fn() }));
vi.mock('#lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => ({ sessions: new Map(), onEvent: () => () => {} }),
}));

import EpicProofRow from './EpicProofRow.svelte';

const EPIC: EpicReadyForProof = {
  planUuid: 'epic-uuid',
  planId: 12,
  title: 'My epic',
  projectId: 7,
  reason: 'no_result',
  planCount: 3,
  merged: false,
  hints: { unresolvedThreads: 1, failingPrs: 0, unapprovedPrs: 2 },
};

describe('EpicProofRow', () => {
  const button = page.getByRole('button', { name: 'Generate Proof' });

  beforeEach(() => {
    mocks.startProof.mockReset();
  });

  test('shows the reason and the hints, and starts proof', async () => {
    mocks.startProof.mockResolvedValue({ status: 'started' });
    render(EpicProofRow, { epic: EPIC, projectId: '7' });
    await expect.element(page.getByText('No proof yet')).toBeVisible();
    await expect.element(page.getByText('3 plans reviewed')).toBeVisible();
    await expect.element(page.getByText('1 unresolved thread')).toBeVisible();
    await expect.element(page.getByText('2 PRs not approved')).toBeVisible();

    await button.click();
    await expect.element(page.getByRole('status')).toHaveTextContent('Starting Proof…');
    expect(mocks.startProof).toHaveBeenCalledWith({ planUuid: 'epic-uuid' });
  });

  test('shows an error and lets the user try again', async () => {
    mocks.startProof.mockRejectedValue(new Error('No workspace'));
    render(EpicProofRow, { epic: { ...EPIC, merged: true }, projectId: '7' });
    await expect.element(page.getByText('Already merged')).toBeVisible();
    await button.click();
    await expect.element(page.getByRole('alert')).toHaveTextContent('No workspace');
    await expect.element(button).toBeEnabled();
  });

  test('links to the active session of the epic', async () => {
    render(EpicProofRow, { epic: EPIC, projectId: '7', activeSessionId: 'session-1' });
    await expect
      .element(page.getByRole('link', { name: 'View session' }))
      .toHaveAttribute('href', '/projects/7/sessions/session-1');
    await expect.element(button).not.toBeInTheDocument();
  });
});
