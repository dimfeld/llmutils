import { SvelteMap } from 'svelte/reactivity';
import { beforeEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import type { AgentConversationView } from '#lib/remote/agent_conversations.remote.js';

const drafts = new Map<string, { messageDraft: string }>();

vi.mock('$app/state', async () => {
  const { SvelteURL } = await import('svelte/reactivity');
  return { page: { url: new SvelteURL('http://localhost/projects/1/agent') } };
});
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('#lib/remote/agent_conversations.remote.js', () => ({
  getAgentConversationView: vi.fn(),
  sendAgentConversationMessage: vi.fn(),
  startNewAgentConversation: vi.fn(),
  createAgentTaskConversation: vi.fn(),
  decideAgentApproval: vi.fn(),
  setAgentConversationDefaults: vi.fn(),
  getAgentInstructions: vi.fn(),
  getAgentRelatedWork: vi.fn(),
  saveAgentInstructions: vi.fn(),
  setOverseerEvents: vi.fn(),
  markAgentConversationSeen: vi.fn(async () => {}),
}));
vi.mock('#lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => ({ sessions: new Map(), onEvent: () => () => {} }),
}));
vi.mock('#lib/stores/ui_state.svelte.js', () => ({
  useUIState: () => ({
    getSessionState: (key: string) => drafts.get(key) ?? { messageDraft: '' },
    setSessionState: (key: string, patch: { messageDraft: string }) => drafts.set(key, patch),
  }),
}));

import { goto } from '$app/navigation';
import { page as appPage } from '$app/state';

import {
  createAgentTaskConversation,
  getAgentConversationView,
  getAgentInstructions,
  saveAgentInstructions,
} from '#lib/remote/agent_conversations.remote.js';
import Page from './+page.svelte';

function projectView(projectId: number): AgentConversationView {
  return {
    id: `main-${projectId}`,
    kind: 'main',
    title: `app${projectId} agent`,
    agentName: `app${projectId} agent`,
    archived: false,
    choice: { provider: 'codex', model: null },
    defaults: { provider: 'codex', model: null },
    settingRevision: 4,
    eventSettings: null,
    modelOptions: [{ provider: 'codex', model: null }],
    state: 'idle',
    lastError: null,
    connectionId: null,
    messages: [],
    hasEarlier: false,
    approvals: [],
    mainNeedsApproval: false,
    tasks: [],
    earlierConversations: [],
  };
}

const disabled = new SvelteMap<number, boolean>();

beforeEach(() => {
  vi.clearAllMocks();
  drafts.clear();
  disabled.clear();
  appPage.url.href = 'http://localhost/projects/1/agent';
  vi.mocked(goto).mockImplementation(async (to) => {
    appPage.url.href = new URL(String(to), appPage.url).href;
  });
  vi.mocked(getAgentConversationView).mockImplementation(
    ({ projectId }) =>
      ({
        get current() {
          return disabled.get(projectId!) ? undefined : projectView(projectId!);
        },
        get error() {
          return disabled.get(projectId!) ? { status: 409, message: 'disabled' } : undefined;
        },
        refresh: async () => {},
      }) as never
  );
});

const renderProject = (projectId: string) =>
  render(Page, { props: { data: { projectId } as never } });

test('opens a new task on the page of the project', async () => {
  vi.mocked(createAgentTaskConversation).mockResolvedValue({ conversationId: 'task-1' });
  renderProject('1');

  await page.getByRole('button', { name: 'New conversation', exact: true }).click();

  await vi.waitFor(() =>
    expect(appPage.url.pathname + appPage.url.search).toBe('/projects/1/agent?conversation=task-1')
  );
  expect(createAgentTaskConversation).toHaveBeenCalledWith({ projectId: 1, choice: undefined });
});

test('keeps no text of one project on the page of another', async () => {
  vi.mocked(getAgentInstructions).mockImplementation(
    () => Object.assign(Promise.resolve(''), { refresh: async () => {} }) as never
  );
  const screen = renderProject('1');
  const settings = page.getByRole('button', { name: 'Agent, model, and instructions' });
  const editor = page.getByRole('textbox', { name: 'Instructions for the agent' });
  await page.getByRole('textbox', { name: 'Message to app1 agent' }).fill('for one');
  await settings.click();
  await editor.fill('unsaved of one');

  await screen.rerender({ data: { projectId: '2' } as never });

  await expect
    .element(page.getByRole('textbox', { name: 'Message to app2 agent' }))
    .toHaveValue('');
  await settings.click();
  await expect.element(editor).toHaveValue('');
  await editor.fill('for two');
  await page.getByRole('button', { name: 'Save instructions' }).click();
  expect(saveAgentInstructions).toHaveBeenCalledExactlyOnceWith({
    projectId: 2,
    content: 'for two',
  });
});

test('changes to the disabled state with a link to the settings', async () => {
  renderProject('1');
  const textbox = page.getByRole('textbox', { name: 'Message to app1 agent' });
  await expect.element(textbox).toBeVisible();

  disabled.set(1, true);

  await expect
    .element(page.getByRole('link', { name: 'project settings' }))
    .toHaveAttribute('href', '/projects/1/settings');
  await expect.element(textbox).not.toBeInTheDocument();
  await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
});
