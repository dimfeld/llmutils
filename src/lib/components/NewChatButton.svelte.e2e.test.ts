import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { SvelteMap } from 'svelte/reactivity';

import { goto } from '$app/navigation';
import { getChatLaunchOptions, startChatOnHost } from '$lib/remote/chat_launch.remote.js';
import type { ChatLaunchHost, ChatLaunchHostOptions } from '$lib/types/chat_launch.js';
import type { SessionData } from '$lib/types/session.js';
import NewChatButton from './NewChatButton.svelte';

const sessions = {
  sessions: new SvelteMap<string, Partial<SessionData>>(),
  sessionsByPlanUuid: new SvelteMap(),
  sessionsByPrUrl: new SvelteMap(),
};

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/remote/plan_actions.remote.js', () => ({ startChat: vi.fn() }));
vi.mock('$lib/remote/review_thread_actions.remote.js', () => ({ startPrChat: vi.fn() }));
vi.mock('$lib/remote/trunk_chat_actions.remote.js', () => ({ startTrunkChat: vi.fn() }));
vi.mock('$lib/remote/chat_launch.remote.js', () => ({
  getChatLaunchOptions: vi.fn(),
  startChatOnHost: vi.fn(),
  listHostDirectories: vi.fn(async () => ({ parent: null, entries: [] })),
  getRecentDirectories: vi.fn(async () => []),
}));
vi.mock('$lib/stores/session_windows.svelte.js', () => ({
  useSessionWindows: () => ({ open: vi.fn() }),
}));
vi.mock('$lib/stores/session_state.svelte.js', () => ({ useSessionManager: () => sessions }));

const button = page.getByRole('button', { name: 'New Chat' });

function host(overrides: Partial<ChatLaunchHost> & { hostId: string }): ChatLaunchHost {
  return {
    name: overrides.hostId,
    kind: 'runner',
    available: true,
    projectAvailable: true,
    setupAvailable: false,
    ...overrides,
  };
}

let hosts: ChatLaunchHost[];
let policy: ChatLaunchHostOptions['policy'];
const refresh = vi.fn(async () => {});

beforeEach(() => {
  vi.clearAllMocks();
  sessions.sessions.clear();
  localStorage.clear();
  hosts = [host({ hostId: 'server-node', name: 'server', kind: 'server' })];
  policy = { mode: 'any' };
  vi.mocked(startChatOnHost).mockResolvedValue({
    status: 'started',
    chatId: 'chat-1',
    hostId: 'server-node',
  });
  vi.mocked(getChatLaunchOptions).mockImplementation(
    ({ projectId }) =>
      ({
        refresh,
        current: {
          hosts,
          policy: projectId === undefined ? null : policy,
          preselectedHostId:
            projectId === undefined
              ? null
              : policy && policy.mode !== 'any'
                ? policy.hostId
                : 'server-node',
          chatExecutorOptions: [{ executor: 'claude-code', model: `model-${projectId ?? 'all'}` }],
          chatPrompts: [],
        },
      }) as unknown as ReturnType<typeof getChatLaunchOptions>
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

describe('NewChatButton', () => {
  test('starts a chat in the project and opens its session', async () => {
    render(NewChatButton, { props: { projectId: '7' } });
    await button.click();
    await page.getByRole('button', { name: /^model-7/ }).click();
    expect(startChatOnHost).toHaveBeenCalledWith(
      expect.objectContaining({ hostId: 'server-node', projectId: 7, model: 'model-7' })
    );
    expect(vi.mocked(startChatOnHost).mock.calls[0][0]).not.toHaveProperty('directory');
    await expect.element(page.getByRole('status')).toBeVisible();
    addSession();
    await vi.waitFor(() => expect(goto).toHaveBeenCalledWith('/projects/7/sessions/conn-1'));
  });

  test('preselects the policy host, and loads the hosts again when the dialog opens', async () => {
    hosts.push(host({ hostId: 'laptop' }));
    policy = { mode: 'default', hostId: 'laptop' };
    render(NewChatButton, { props: { projectId: '7' } });
    await expect.element(button).toBeVisible();
    expect(refresh).not.toHaveBeenCalled();
    await button.click();
    expect(refresh).toHaveBeenCalledTimes(1);
    await expect.element(page.getByRole('combobox', { name: 'Host' })).toHaveValue('laptop');
    await page.getByRole('button', { name: /^model-7/ }).click();
    expect(startChatOnHost).toHaveBeenCalledWith(
      expect.objectContaining({ hostId: 'laptop', projectId: 7 })
    );
  });

  test('shows the error from the host when the start fails', async () => {
    vi.mocked(startChatOnHost).mockRejectedValue(
      new Error('Host laptop: Directory /nope does not exist.')
    );
    render(NewChatButton, { props: { projectId: '7' } });
    await button.click();
    await page.getByRole('button', { name: /^model-7/ }).click();
    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent('Host laptop: Directory /nope does not exist.');
  });

  test('opens the dialog with Alt+T, also from a text field', async () => {
    render(NewChatButton, { props: { projectId: '7' } });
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
    render(NewChatButton, { props: { projectId: '7' } });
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

  test('on all projects, starts a directory chat and opens it without a project', async () => {
    hosts = [
      host({ hostId: 'server-node', name: 'server', kind: 'server', projectAvailable: false }),
      host({ hostId: 'laptop', projectAvailable: false }),
    ];
    vi.mocked(startChatOnHost).mockResolvedValue({
      status: 'started',
      chatId: 'chat-1',
      hostId: 'laptop',
    });
    render(NewChatButton, { props: { projectId: 'all' } });
    await button.click();
    expect(getChatLaunchOptions).toHaveBeenCalledWith({ projectId: undefined });
    // There is no project, so there is no mode choice.
    expect(page.getByRole('button', { name: 'This project' }).elements()).toHaveLength(0);
    await page.getByRole('combobox', { name: 'Host' }).selectOptions('laptop');
    await page.getByRole('combobox', { name: 'Directory' }).fill('/Users/me/notes');
    await page.getByRole('button', { name: /^model-all/ }).click();
    expect(startChatOnHost).toHaveBeenCalledWith(
      expect.objectContaining({ hostId: 'laptop', directory: '/Users/me/notes' })
    );
    expect(vi.mocked(startChatOnHost).mock.calls[0][0]).not.toHaveProperty('projectId');
    expect(localStorage.getItem('tim:chat-launch-host')).toBe('laptop');
    addSession();
    await vi.waitFor(() => expect(goto).toHaveBeenCalledWith('/projects/all/sessions/conn-1'));
  });

  test('does not open a starting chat after the user goes to a different project', async () => {
    const { rerender } = render(NewChatButton, { props: { projectId: '7' } });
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
