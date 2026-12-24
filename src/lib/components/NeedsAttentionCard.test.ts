import { render } from 'svelte/server';
import { describe, expect, test, vi } from 'vitest';

import type { PlanAttentionItem } from '#lib/utils/dashboard_attention.js';
import NeedsAttentionCard from './NeedsAttentionCard.svelte';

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
  finishPlanQuick: vi.fn(),
}));

vi.mock('#lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => ({
    selectSession: vi.fn(),
  }),
}));

vi.mock('svelte-sonner', () => ({
  toast: {
    error: vi.fn(),
  },
}));

function makeItem(overrides: Partial<PlanAttentionItem> = {}): PlanAttentionItem {
  return {
    kind: 'plan',
    planUuid: 'plan-1',
    planId: 1,
    planTitle: 'Needs attention',
    projectId: 123,
    epic: false,
    docsUpdatedAt: null,
    lessonsAppliedAt: null,
    canUpdateDocs: false,
    hasPr: false,
    reasons: [{ type: 'needs_review' }],
    ...overrides,
  };
}

describe('NeedsAttentionCard', () => {
  test('shows Actions when finish work still needs an executor', () => {
    const { body } = render(NeedsAttentionCard, {
      props: {
        item: makeItem({ canUpdateDocs: true }),
        projectId: '123',
      },
    });

    expect(body).toContain('Actions');
    expect(body).not.toContain('Update Docs');
    expect(body).not.toContain('Finish');
  });

  test('shows Actions when no finish executor is needed and plan has PR', () => {
    const { body } = render(NeedsAttentionCard, {
      props: {
        item: makeItem({ canUpdateDocs: false, hasPr: true }),
        projectId: '123',
      },
    });

    expect(body).toContain('Actions');
    expect(body).not.toContain('Finish');
    expect(body).not.toContain('Update Docs');
    expect(body).not.toContain('Create PR');
  });

  test('shows Actions when no PR and pr-based workflow', () => {
    const { body } = render(NeedsAttentionCard, {
      props: {
        item: makeItem({ canUpdateDocs: false, hasPr: false }),
        projectId: '123',
        developmentWorkflow: 'pr-based',
      },
    });

    expect(body).toContain('Actions');
    expect(body).not.toContain('Create PR');
    expect(body).not.toContain('Finish');
    expect(body).not.toContain('Update Docs');
  });

  test('shows Actions without Create PR when trunk-based workflow', () => {
    const { body } = render(NeedsAttentionCard, {
      props: {
        item: makeItem({ canUpdateDocs: false, hasPr: false }),
        projectId: '123',
        developmentWorkflow: 'trunk-based',
      },
    });

    expect(body).not.toContain('Create PR');
    expect(body).toContain('Actions');
    expect(body).not.toContain('Finish');
  });

  test('does not show Create PR for epic plans', () => {
    const { body } = render(NeedsAttentionCard, {
      props: {
        item: makeItem({ epic: true, canUpdateDocs: false, hasPr: false }),
        projectId: '123',
        developmentWorkflow: 'pr-based',
      },
    });

    expect(body).not.toContain('Create PR');
    expect(body).toContain('Actions');
    expect(body).not.toContain('Finish');
  });

  test('shows Actions when finish executor is needed regardless of PR status', () => {
    const { body } = render(NeedsAttentionCard, {
      props: {
        item: makeItem({ canUpdateDocs: true, hasPr: false }),
        projectId: '123',
        developmentWorkflow: 'pr-based',
      },
    });

    expect(body).toContain('Actions');
    expect(body).not.toContain('Update Docs');
    expect(body).not.toContain('Create PR');
  });
});
