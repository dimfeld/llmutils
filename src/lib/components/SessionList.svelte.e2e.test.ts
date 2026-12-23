import { expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import type { SessionData, SessionGroup } from '#lib/types/session.js';
import { nestChildSessions } from '#lib/utils/session_nesting.js';
import SessionList from './SessionList.svelte';

const { goto } = vi.hoisted(() => ({ goto: vi.fn(async () => {}) }));

vi.mock('$app/navigation', () => ({ goto }));
vi.mock('#lib/remote/plan_task_counts.remote.js', () => ({ getPlanOpenFollowUpCount: vi.fn() }));
vi.mock('#lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => ({ hasSessionAttention: () => false, dismissSession: vi.fn() }),
}));

function session(id: string, parentChatId: string | null = null): SessionData {
  return {
    connectionId: id,
    sessionInfo: { command: 'chat', projectChatId: id, customTitle: `Chat ${id}` },
    pty: false,
    status: 'active',
    hostId: null,
    hostName: null,
    parentChatId,
    projectId: null,
    planContent: null,
    planTasks: [],
    processTree: [],
    messages: [],
    activePrompts: [],
    isReplaying: false,
    groupKey: '',
    connectedAt: '2026-01-01T00:00:00.000Z',
    disconnectedAt: null,
  };
}

function group(label: string, sessions: SessionData[]): SessionGroup {
  return { groupKey: label, label, projectId: null, sessions, nestingLevels: new Map() };
}

test('a nested child counts, navigates, and collapses with the group of its parent', async (): Promise<void> => {
  const groups = nestChildSessions(
    [
      group('alpha', [session('parent'), session('last')]),
      group('beta', [session('child', 'parent')]),
    ],
    () => 0
  );
  render(SessionList, {
    props: { groups, selectedSessionId: 'parent', sessionHref: (id: string) => `/s/${id}` },
  });

  const toggle = page.getByRole('button', { name: 'Toggle alpha group' });
  await expect.element(toggle).toHaveTextContent('3');
  await expect
    .element(page.getByRole('button', { name: 'Toggle beta group' }))
    .not.toBeInTheDocument();
  const ids = [...document.querySelectorAll('[data-list-item-id]')].map((row) =>
    row.getAttribute('data-list-item-id')
  );
  expect(ids).toEqual(['parent', 'child', 'last']);

  await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}');
  expect(goto).toHaveBeenLastCalledWith('/s/child');

  await toggle.click();
  await expect.element(page.getByRole('link', { name: /Chat child/ })).not.toBeInTheDocument();
});
