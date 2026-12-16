import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { SvelteMap } from 'svelte/reactivity';

import { goto } from '$app/navigation';
import { getTrunkChatOptions, startTrunkChat } from '$lib/remote/trunk_chat_actions.remote.js';
import type { SessionData } from '$lib/types/session.js';
import TrunkChatButton from './TrunkChatButton.svelte';

const sessions = {
  sessions: new SvelteMap<string, Partial<SessionData>>(),
  sessionsByPlanUuid: new SvelteMap(),
  sessionsByPrUrl: new SvelteMap(),
};

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/remote/plan_actions.remote.js', () => ({ startChat: vi.fn() }));
vi.mock('$lib/remote/review_thread_actions.remote.js', () => ({ startPrChat: vi.fn() }));
vi.mock('$lib/remote/trunk_chat_actions.remote.js', () => ({
  getTrunkChatOptions: vi.fn(),
  startTrunkChat: vi.fn(),
}));
vi.mock('$lib/stores/session_windows.svelte.js', () => ({
  useSessionWindows: () => ({ open: vi.fn() }),
}));
vi.mock('$lib/stores/session_state.svelte.js', () => ({ useSessionManager: () => sessions }));

const button = page.getByRole('button', { name: 'Trunk Chat' });

beforeEach(() => {
  vi.clearAllMocks();
  sessions.sessions.clear();
  vi.mocked(startTrunkChat).mockResolvedValue({ status: 'started', chatId: 'chat-1' });
  vi.mocked(getTrunkChatOptions).mockImplementation(
    ({ projectId }) =>
      ({
        current: {
          available: projectId !== 9,
          chatExecutorOptions: [{ executor: 'claude-code', model: `model-${projectId}` }],
          chatPrompts: [],
        },
      }) as unknown as ReturnType<typeof getTrunkChatOptions>
  );
});

function pressAltT(target: EventTarget = document.body, init: KeyboardEventInit = {}): boolean {
  const event = new KeyboardEvent('keydown', {
    code: 'KeyT',
    key: '†',
    altKey: true,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

function addSession(): void {
  sessions.sessions.set('conn-1', {
    connectionId: 'conn-1',
    sessionInfo: { command: 'chat', projectChatId: 'chat-1' },
  } as unknown as Partial<SessionData>);
}

describe('TrunkChatButton', () => {
  test('starts a chat in the project and opens its session', async () => {
    render(TrunkChatButton, { props: { projectId: '7' } });
    await button.click();
    await page.getByRole('button', { name: /^model-7/ }).click();
    expect(startTrunkChat).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 7, model: 'model-7' })
    );
    await expect.element(page.getByRole('status')).toBeVisible();
    addSession();
    await vi.waitFor(() => expect(goto).toHaveBeenCalledWith('/projects/7/sessions/conn-1'));
  });

  test('opens the dialog with Alt+T, also from a text field', async () => {
    render(TrunkChatButton, { props: { projectId: '7' } });
    await expect.element(button).toBeVisible();
    const input = document.body.appendChild(document.createElement('input'));
    try {
      expect(pressAltT(input)).toBe(true);
      await expect.element(page.getByRole('dialog')).toBeVisible();
      // The open dialog is modal, so a second press does nothing.
      expect(pressAltT()).toBe(false);
    } finally {
      input.remove();
    }
  });

  test('ignores Alt+T in a terminal, behind a modal, and with other modifiers', async () => {
    render(TrunkChatButton, { props: { projectId: '7' } });
    await expect.element(button).toBeVisible();
    const element = document.body.appendChild(document.createElement('div'));
    try {
      element.setAttribute('data-terminal', '');
      expect(pressAltT(element)).toBe(false);
      element.removeAttribute('data-terminal');
      element.setAttribute('aria-modal', 'true');
      expect(pressAltT()).toBe(false);
    } finally {
      element.remove();
    }
    for (const init of [
      { altKey: false },
      { shiftKey: true },
      { ctrlKey: true },
      { metaKey: true },
      { repeat: true },
      { code: 'KeyC' },
    ]) {
      expect(pressAltT(document.body, init)).toBe(false);
    }
    expect(page.getByRole('dialog').elements()).toHaveLength(0);
  });

  test('ignores Alt+T when the project has no trunk chat', async () => {
    const { rerender } = render(TrunkChatButton, { props: { projectId: '7' } });
    await expect.element(button).toBeVisible();
    await rerender({ projectId: 'all' });
    expect(pressAltT()).toBe(false);
    expect(page.getByRole('dialog').elements()).toHaveLength(0);
  });

  test('shows no button for all projects or without a primary workspace', async () => {
    const { rerender } = render(TrunkChatButton, { props: { projectId: 'all' } });
    expect(button.elements()).toHaveLength(0);
    expect(getTrunkChatOptions).not.toHaveBeenCalled();
    await rerender({ projectId: '9' });
    expect(button.elements()).toHaveLength(0);
    await rerender({ projectId: '7' });
    await expect.element(button).toBeVisible();
  });

  test('does not open a starting chat after the user goes to a different project', async () => {
    const { rerender } = render(TrunkChatButton, { props: { projectId: '7' } });
    await button.click();
    await page.getByRole('button', { name: /^model-7/ }).click();
    await expect.element(page.getByRole('status')).toBeVisible();
    await rerender({ projectId: '8' });
    expect(page.getByRole('status').elements()).toHaveLength(0);
    addSession();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(goto).not.toHaveBeenCalled();
  });
});
