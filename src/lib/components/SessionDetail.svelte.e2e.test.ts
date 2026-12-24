import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import '../../routes/layout.css';
import type { DisplayMessage, SessionData } from '#lib/types/session.js';

const mocks = vi.hoisted(() => ({
  getPlanOpenFollowUpCount: vi.fn(),
  getPlanAttentionState: vi.fn(),
}));
vi.mock(
  '#lib/remote/launch_state.remote.js',
  () => import('#lib/test-utils/launch_state_mock.svelte.js')
);
vi.mock('$app/state', () => ({ page: { params: { projectId: '1' }, data: {} } }));
vi.mock('$app/navigation', () => ({ afterNavigate: vi.fn(), refreshAll: vi.fn() }));
vi.mock('#lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => ({ openSession: () => () => {}, onEvent: () => () => {} }),
}));
vi.mock('#lib/stores/ui_state.svelte.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('#lib/stores/ui_state.svelte.js')>();
  const store = new original.UIStateStore();
  return { ...original, useUIState: () => store };
});
vi.mock('#lib/remote/session_actions.remote.js', () => ({
  createPtyTicket: vi.fn(),
  sendSessionPromptResponse: vi.fn(),
  endExecutor: vi.fn(),
  terminateExecutor: vi.fn(),
}));
vi.mock('#lib/remote/plan_task_counts.remote.js', () => ({
  getPlanOpenFollowUpCount: mocks.getPlanOpenFollowUpCount,
}));
vi.mock('#lib/remote/plan_attention_state.remote.js', () => ({
  getPlanAttentionState: mocks.getPlanAttentionState,
}));
vi.mock('#lib/remote/plan_actions.remote.js', () => ({
  startAgent: vi.fn(),
  queueOrStartAgent: vi.fn(),
}));
// Components that show nothing.
vi.mock('./PlanAttentionActions.svelte', () => ({ default: () => {} }));
vi.mock('./SessionPrDiffPane.svelte', () => ({ default: () => {} }));

import TooltipProviderHarness from '#lib/test-utils/TooltipProviderHarness.svelte';
import SessionDetail from './SessionDetail.svelte';

/** A remote query that has a value, but whose promise never resolves. */
function stalledQuery<T>(current: T): Promise<T> & { current: T } {
  return Object.assign(new Promise<T>(() => {}), { current });
}

function createMessage(seq: number): DisplayMessage {
  return {
    id: `message-${seq}`,
    seq,
    timestamp: '2026-01-01T00:00:00.000Z',
    category: 'log',
    bodyType: 'text',
    rawType: 'log',
    body: { type: 'text', text: `Message number ${seq}` },
  };
}

function createSession(overrides: Partial<SessionData>): SessionData {
  return {
    connectionId: 'conn-1',
    sessionInfo: { command: 'agent', interactive: false, planUuid: 'plan-uuid', planId: 7 },
    pty: false,
    status: 'active',
    projectId: 1,
    planContent: null,
    planTasks: [],
    processTree: [],
    messages: [],
    activePrompts: [],
    isReplaying: false,
    groupKey: 'group',
    connectedAt: '2026-01-01T00:00:00.000Z',
    disconnectedAt: null,
    ...overrides,
  };
}

describe('SessionDetail with a plan query that does not resolve', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getPlanOpenFollowUpCount.mockImplementation(() => stalledQuery({ open: 2 }));
    mocks.getPlanAttentionState.mockImplementation(() => stalledQuery(null));
  });

  test.each(['active', 'offline'] as const)(
    'shows new messages of an %s session and does not read the query again for each one',
    async (status) => {
      const getProps = (count: number): Record<string, unknown> => ({
        component: SessionDetail,
        props: {
          session: createSession({
            status,
            messages: Array.from({ length: count }, (_, i) => createMessage(i)),
          }),
        },
      });
      const view = render(TooltipProviderHarness, { props: getProps(1) as never });
      await expect.element(page.getByText('Message number 0')).toBeVisible();
      await expect.element(page.getByText('2 open follow-ups')).toBeVisible();
      const initialCalls = mocks.getPlanOpenFollowUpCount.mock.calls.length;

      for (let count = 2; count <= 5; count++) {
        // `rerender` takes a top-level `props` as its old call format, so wrap the harness props.
        await view.rerender({ props: getProps(count) } as never);
        await expect.element(page.getByText(`Message number ${count - 1}`)).toBeVisible();
      }
      expect(mocks.getPlanOpenFollowUpCount.mock.calls.length).toBe(initialCalls);
    }
  );
});
