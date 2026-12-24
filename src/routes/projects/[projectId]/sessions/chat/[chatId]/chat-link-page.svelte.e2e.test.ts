import { SvelteMap } from 'svelte/reactivity';
import { expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import { goto } from '$app/navigation';
import type { SessionData } from '#lib/types/session.js';
import ChatLinkPage from './+page.svelte';

const sessions = new SvelteMap<string, Partial<SessionData>>();

vi.mock('#lib/remote/managed_launches.remote.js', () => ({
  getManagedLaunchStatus: vi.fn(() => ({ current: null, refresh: vi.fn() })),
  cancelManagedLaunch: vi.fn(),
  retryManagedDelivery: vi.fn(),
}));

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('#lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => ({ sessions }),
}));

function addChat(connectionId: string, projectChatId: string): void {
  sessions.set(connectionId, {
    connectionId,
    sessionInfo: { command: 'chat', projectChatId } as SessionData['sessionInfo'],
  });
}

test('waits for the session of the chat, and then opens it', async () => {
  addChat('conn-1', 'other');
  render(ChatLinkPage, { props: { params: { projectId: '7', chatId: 'c1' } } as never });
  await expect.element(page.getByRole('status')).toHaveTextContent('not in the session list');
  expect(goto).not.toHaveBeenCalled();

  addChat('conn-2', 'c1');
  await expect
    .poll(() => vi.mocked(goto).mock.calls)
    .toEqual([['/projects/7/sessions/conn-2', { replace: true }]]);
});
