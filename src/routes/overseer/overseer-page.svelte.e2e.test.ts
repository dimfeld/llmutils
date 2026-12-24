import { beforeEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import type { AgentConversationView } from '#lib/remote/agent_conversations.remote.js';

const listeners = new Set<(eventName: string) => void>();
const drafts = new Map<string, { messageDraft: string }>();

vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/overseer') } }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('#lib/remote/agent_conversations.remote.js', () => ({
  getAgentConversationView: vi.fn(),
  sendAgentConversationMessage: vi.fn(),
  startNewAgentConversation: vi.fn(),
}));
vi.mock('#lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => ({
    sessions: new Map(),
    onEvent: (listener: (eventName: string) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  }),
}));
vi.mock('#lib/stores/ui_state.svelte.js', () => ({
  useUIState: () => ({
    getSessionState: (key: string) => drafts.get(key) ?? { messageDraft: '' },
    setSessionState: (key: string, patch: { messageDraft: string }) => drafts.set(key, patch),
  }),
}));

import { getAgentConversationView } from '#lib/remote/agent_conversations.remote.js';
import Page from './+page.svelte';

const view: AgentConversationView = {
  id: 'conversation-1',
  title: 'Overseer',
  archived: false,
  state: 'idle',
  lastError: null,
  connectionId: null,
  messages: [{ seq: 1, source: 'user', content: 'history', createdAt: '2026-01-01T10:00:00.000Z' }],
  hasEarlier: false,
  earlierConversations: [],
};

const refresh = vi.fn(async () => {});

beforeEach(() => {
  vi.clearAllMocks();
  drafts.clear();
  vi.mocked(getAgentConversationView).mockReturnValue({
    current: view,
    error: undefined,
    refresh,
  } as never);
});

test('refreshes after an update and after a reconnect', async () => {
  render(Page);
  await expect.element(page.getByText('history')).toBeVisible();

  for (const listener of listeners) listener('session:message');
  expect(refresh).not.toHaveBeenCalled();
  for (const listener of listeners) listener('agent-conversation:updated');
  for (const listener of listeners) listener('session:list');

  expect(refresh).toHaveBeenCalledTimes(2);
});

test('keeps the history when a refresh fails', async () => {
  refresh.mockRejectedValueOnce(new Error('offline'));
  render(Page);

  for (const listener of listeners) listener('session:list');

  await expect.element(page.getByText('history')).toBeVisible();
});

test('keeps the unsent text over a page change', async () => {
  const first = render(Page);
  await page.getByRole('textbox', { name: 'Message to Overseer' }).fill('not sent yet');
  first.unmount();
  render(Page);

  await expect
    .element(page.getByRole('textbox', { name: 'Message to Overseer' }))
    .toHaveValue('not sent yet');
});
