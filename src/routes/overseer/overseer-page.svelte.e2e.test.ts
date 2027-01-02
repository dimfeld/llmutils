import { SvelteMap } from 'svelte/reactivity';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import type { AgentConversationView } from '#lib/remote/agent_conversations.remote.js';
import type { RelatedWork } from '#lib/types/related_work.js';
import { agentUnread } from '#lib/stores/agent_unread.svelte.js';

const listeners = new Set<(eventName: string, payload?: unknown) => void>();
const drafts = new Map<string, { messageDraft: string }>();
const sessions = new SvelteMap<string, { connectionId: string; activePrompts: never[] }>();
const acknowledgeSessionAttention = vi.fn();
const hasSessionAttention = vi.fn(() => true);

vi.mock('$app/state', async () => {
  const { SvelteURL } = await import('svelte/reactivity');
  return { page: { url: new SvelteURL('http://localhost/overseer') } };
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
  useSessionManager: () => ({
    sessions,
    acknowledgeSessionAttention,
    hasSessionAttention,
    onEvent: (listener: (eventName: string, payload?: unknown) => void) => {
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

import { goto } from '$app/navigation';
import { page as appPage } from '$app/state';

import {
  createAgentTaskConversation,
  decideAgentApproval,
  getAgentConversationView,
  getAgentInstructions,
  getAgentRelatedWork,
  markAgentConversationSeen,
  saveAgentInstructions,
  sendAgentConversationMessage,
  setAgentConversationDefaults,
  startNewAgentConversation,
} from '#lib/remote/agent_conversations.remote.js';
import Page from './+page.svelte';

const tasks = ['task-1', 'task-2'].map((id) => ({
  id,
  title: id,
  createdAt: '2026-01-01T10:00:00.000Z',
  needsApproval: false,
}));

const view: AgentConversationView = {
  id: 'conversation-1',
  kind: 'main',
  title: 'Overseer',
  agentName: 'Overseer',
  archived: false,
  choice: { provider: 'codex', model: null },
  defaults: { provider: 'codex', model: null },
  eventSettings: null,
  modelOptions: [
    { provider: 'codex', model: null },
    { provider: 'claude', model: null },
  ],
  state: 'idle',
  lastError: null,
  connectionId: null,
  messages: [{ seq: 1, source: 'user', content: 'history', createdAt: '2026-01-01T10:00:00.000Z' }],
  hasEarlier: false,
  approvals: [],
  mainNeedsApproval: false,
  tasks,
  earlierConversations: [],
};

function taskView(id: string, content: string): AgentConversationView {
  return {
    ...view,
    id,
    kind: 'task',
    title: id,
    messages: [{ seq: 1, source: 'user', content, createdAt: '2026-01-01T10:00:00.000Z' }],
  };
}

/** The data that the server returned, by selected conversation. Without an entry, it loads. */
const loaded = new SvelteMap<string, AgentConversationView>();
const textbox = page.getByRole('textbox', { name: 'Message to Overseer' });
const selector = page.getByRole('combobox', { name: 'Conversation' });

async function open(conversationId: string): Promise<void> {
  await selector.selectOptions(conversationId);
}

const refresh = vi.fn(async () => {});
/** The related work that the server returned, by conversation. Without an entry, it loads. */
const loadedWork = new SvelteMap<string, RelatedWork>();
const refreshWork = vi.fn(async () => {});

function relatedWork(conversationId: string, title: string): RelatedWork {
  return {
    conversationId,
    total: 1,
    entries: [
      {
        id: title,
        kind: 'chat',
        title,
        action: 'chat',
        project: 'acme/app',
        host: 'the server',
        state: 'idle',
        prompt: null,
        result: null,
        error: null,
        connectionId: 'child-connection',
        link: null,
        createdAt: '2026-01-01T10:00:00.000Z',
      },
    ],
  };
}

beforeEach(() => {
  agentUnread.reports = [];
  vi.clearAllMocks();
  drafts.clear();
  sessions.clear();
  loaded.clear();
  loaded.set('', view);
  loadedWork.clear();
  vi.mocked(getAgentRelatedWork).mockImplementation(
    ({ conversationId }) =>
      ({
        get current() {
          return loadedWork.get(conversationId);
        },
        error: undefined,
        refresh: refreshWork,
      }) as never
  );
  appPage.url.href = 'http://localhost/overseer';
  vi.mocked(goto).mockImplementation(async (to) => {
    appPage.url.href = new URL(String(to), appPage.url).href;
  });
  vi.mocked(getAgentConversationView).mockImplementation(
    ({ conversationId }) =>
      ({
        get current() {
          return loaded.get(conversationId ?? '');
        },
        error: undefined,
        refresh,
      }) as never
  );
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

test('follows the latest message until the user scrolls up and can jump back', async () => {
  const messages = Array.from({ length: 30 }, (_, index) => ({
    ...view.messages[0],
    seq: index + 1,
    content: `Message ${index + 1}`,
  }));
  loaded.set('', { ...view, messages });
  render(Page);

  const region = page.getByRole('region', { name: 'Messages' });
  await expect.element(region).toBeVisible();
  const transcript = region.element() as HTMLDivElement;
  // The page test has no app shell to limit the height of the transcript.
  transcript.style.cssText += '; height: 150px; flex: none; overflow-y: auto;';
  const atBottom = (): boolean =>
    transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop < 1;
  await expect.poll(atBottom).toBe(true);
  expect(transcript.scrollTop).toBeGreaterThan(0);

  const append = (seq: number): void => {
    messages.shift();
    messages.push({ ...view.messages[0], seq, content: `Message ${seq}` });
    loaded.set('', { ...view, messages: [...messages] });
  };

  append(31);
  await expect.element(page.getByText('Message 31', { exact: true })).toBeVisible();
  await expect.poll(atBottom).toBe(true);

  transcript.scrollTop = 0;
  await expect.element(page.getByRole('button', { name: 'Jump to latest' })).toBeVisible();
  append(32);
  const jump = page.getByRole('button', { name: 'New messages' });
  await expect.element(jump).toBeVisible();
  expect(transcript.scrollTop).toBe(0);

  await jump.click();
  await expect.poll(atBottom).toBe(true);
  await expect.element(jump).not.toBeInTheDocument();
});

test('refreshes the related work for session events', async () => {
  loadedWork.set('conversation-1', relatedWork('conversation-1', 'child chat'));
  render(Page);
  await expect.element(page.getByText('history')).toBeVisible();
  const emit = (eventName: string, payload?: unknown): void => {
    for (const listener of listeners) listener(eventName, payload);
  };

  emit('session:message');
  emit('managed:updated');
  emit('session:activity', { connectionId: 'other' });
  expect(refreshWork).toHaveBeenCalledTimes(2);
  emit('session:activity', { connectionId: 'child-connection' });
  emit('agent-conversation:updated');

  expect(refreshWork).toHaveBeenCalledTimes(4);
  expect(refresh).toHaveBeenCalledOnce();
});

test('never shows the related work of the conversation that the user left', async () => {
  loaded.set('task-1', taskView('task-1', 'first task'));
  loaded.set('task-2', taskView('task-2', 'second task'));
  loadedWork.set('conversation-1', relatedWork('conversation-1', 'work of main'));
  await page.viewport(1280, 800);
  onTestFinished(() => page.viewport(414, 896));
  render(Page);
  await expect.element(page.getByText('work of main')).toBeVisible();

  await open('task-1');
  await expect.element(page.getByText('work of main')).not.toBeInTheDocument();
  await open('task-2');
  loadedWork.set('task-2', relatedWork('task-2', 'work of task 2'));
  await expect.element(page.getByText('work of task 2')).toBeVisible();

  // The answer for the first task arrives late.
  loadedWork.set('task-1', relatedWork('task-1', 'late work of task 1'));
  for (const listener of listeners) listener('session:list');

  await expect.element(page.getByText('work of task 2')).toBeVisible();
  await expect.element(page.getByText('late work of task 1')).not.toBeInTheDocument();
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

test('shows no input of the old conversation while the next one loads', async () => {
  render(Page);
  await expect.element(page.getByText('history')).toBeVisible();

  await open('task-1');

  await expect.element(page.getByText('Loading the conversation…')).toBeVisible();
  await expect.element(textbox).not.toBeInTheDocument();
  await expect.element(page.getByText('history')).not.toBeInTheDocument();
  await expect.element(selector).toHaveValue('task-1');

  loaded.set('task-1', taskView('task-1', 'task history'));
  await expect.element(page.getByText('task history')).toBeVisible();
  await expect.element(textbox).toBeVisible();
});

test('keeps a late reply in its task and the second task selected', async () => {
  loaded.set('task-1', taskView('task-1', 'first task'));
  loaded.set('task-2', taskView('task-2', 'second task'));
  render(Page);
  await open('task-1');
  await open('task-2');
  await expect.element(page.getByText('second task')).toBeVisible();

  loaded.set('task-1', taskView('task-1', 'late reply'));
  for (const listener of listeners) listener('agent-conversation:updated');

  await expect.element(page.getByText('second task')).toBeVisible();
  await expect.element(page.getByText('late reply')).not.toBeInTheDocument();
  await expect.element(selector).toHaveValue('task-2');
});

test('keeps the draft of another task when a pending send ends', async () => {
  const sent = Promise.withResolvers<void>();
  vi.mocked(sendAgentConversationMessage).mockReturnValue(sent.promise as never);
  loaded.set('task-1', taskView('task-1', 'first task'));
  render(Page);
  await textbox.fill('for main');
  await page.getByRole('button', { name: 'Send' }).click();

  await open('task-1');
  await textbox.fill('for the task');
  sent.resolve();

  await vi.waitFor(() =>
    expect(drafts.get('agent-conversation:conversation-1')).toEqual({ messageDraft: '' })
  );
  await expect.element(textbox).toHaveValue('for the task');
  expect(sendAgentConversationMessage).toHaveBeenCalledExactlyOnceWith({
    conversationId: 'conversation-1',
    content: 'for main',
  });
});

test.each([false, true])(
  'opens a new task, unless the user moved in the meantime (%s)',
  async (moved) => {
    const created = Promise.withResolvers<{ conversationId: string }>();
    vi.mocked(createAgentTaskConversation).mockReturnValue(created.promise as never);
    loaded.set('task-1', taskView('task-1', 'first task'));
    render(Page);
    await page.getByRole('button', { name: 'New conversation', exact: true }).click();
    if (moved) await open('task-1');

    created.resolve({ conversationId: 'task-new' });

    await expect
      .element(page.getByRole('button', { name: 'New conversation', exact: true }))
      .toBeEnabled();
    expect(appPage.url.searchParams.get('conversation')).toBe(moved ? 'task-1' : 'task-new');
  }
);

test('opens the replacement of a failed task', async () => {
  vi.mocked(startNewAgentConversation).mockResolvedValue({ conversationId: 'task-3' } as never);
  loaded.set('task-1', { ...taskView('task-1', 'broken'), state: 'failed' });
  loaded.set('task-3', taskView('task-3', 'replacement'));
  render(Page);
  await open('task-1');

  await page.getByRole('button', { name: 'Start new conversation' }).click();

  await expect.element(page.getByText('replacement')).toBeVisible();
  expect(appPage.url.searchParams.get('conversation')).toBe('task-3');
});

test('creates a task with a selected agent and saves a default', async () => {
  vi.mocked(createAgentTaskConversation).mockResolvedValue({ conversationId: 'task-1' });
  render(Page);
  const options = page.getByRole('button', { name: 'Agent, model, and instructions' });
  const picker = page.getByRole('combobox', { name: 'Agent and model', exact: true });

  await options.click();
  await picker.selectOptions('claude:');
  await page.getByRole('button', { name: 'Save as default' }).click();
  await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
  expect(setAgentConversationDefaults).toHaveBeenCalledWith({ provider: 'claude', model: null });

  await options.click();
  await picker.selectOptions('claude:');
  await page.getByRole('button', { name: 'Create conversation' }).click();

  await vi.waitFor(() =>
    expect(createAgentTaskConversation).toHaveBeenCalledWith({
      choice: { provider: 'claude', model: null },
    })
  );
  await vi.waitFor(() => expect(appPage.url.search).toBe('?conversation=task-1'));
});

test('loads the current instructions on each open, and saves them', async () => {
  let file = 'first text';
  const reload = vi.fn(async () => {});
  // A query is a promise of its value, with methods.
  vi.mocked(getAgentInstructions).mockImplementation(
    () => Object.assign(Promise.resolve(file), { refresh: reload }) as never
  );
  vi.mocked(saveAgentInstructions).mockImplementation((async ({ content }: { content: string }) => {
    file = content;
  }) as never);
  render(Page);
  const settings = page.getByRole('button', { name: 'Agent, model, and instructions' });
  const editor = page.getByRole('textbox', { name: 'Instructions for the agent' });

  await settings.click();
  await expect.element(editor).toHaveValue('first text');
  await editor.fill('second text');
  await page.getByRole('button', { name: 'Save instructions' }).click();
  await expect.element(page.getByText('Saved', { exact: true })).toBeVisible();
  expect(saveAgentInstructions).toHaveBeenCalledExactlyOnceWith({ content: 'second text' });

  await settings.click();
  await expect.element(editor).not.toBeInTheDocument();
  file = 'changed on disk';
  await settings.click();
  await expect.element(editor).toHaveValue('changed on disk');
  expect(reload).toHaveBeenCalledTimes(2);
});

test('sends the decision about a card, and loads the conversation again', async () => {
  loaded.set('', {
    ...view,
    state: 'waiting',
    approvals: [
      {
        id: 'approval-1',
        operation: 'start_sessions',
        state: 'pending',
        targets: [{ projectId: 1, title: 'Job 1', details: [] }],
        createdAt: '2026-01-01T10:00:00.000Z',
      },
    ],
  });
  render(Page);

  await page.getByRole('button', { name: 'Approve' }).click();

  expect(decideAgentApproval).toHaveBeenCalledExactlyOnceWith({
    conversationId: 'conversation-1',
    approvalId: 'approval-1',
    decision: 'approve',
  });
  await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
});

test('marks unread conversations and reads the one whose history shows', async () => {
  const report = (conversationId: string, kind: 'main' | 'task', seq: number) => ({
    conversationId,
    projectId: null,
    kind,
    agentName: 'Overseer',
    href: '/overseer',
    seq,
    preview: 'A report.',
    trigger: null,
  });
  render(Page);
  await expect.element(page.getByText('history')).toBeVisible();

  // The history does not have the report of the main conversation yet.
  agentUnread.reports = [report('conversation-1', 'main', 2), report('task-2', 'task', 1)];
  await expect
    .element(page.getByRole('option', { name: '● Main conversation (unread)' }))
    .toBeInTheDocument();
  await expect.element(page.getByRole('option', { name: '● task-2 (unread)' })).toBeInTheDocument();
  expect(markAgentConversationSeen).not.toHaveBeenCalled();

  loaded.set('', {
    ...view,
    messages: [...view.messages, { ...view.messages[0], seq: 2, content: 'the report' }],
  });
  await expect.element(page.getByText('the report')).toBeVisible();
  await vi.waitFor(() =>
    expect(markAgentConversationSeen).toHaveBeenCalledExactlyOnceWith({
      conversationId: 'conversation-1',
      seq: 2,
    })
  );
});

test('acknowledges the session of the conversation that is shown', async () => {
  sessions.set('session-1', { connectionId: 'session-1', activePrompts: [] });
  sessions.set('session-2', { connectionId: 'session-2', activePrompts: [] });
  loaded.set('', { ...view, connectionId: 'session-1' });
  render(Page);

  await expect.element(page.getByText('history')).toBeVisible();
  await vi.waitFor(() =>
    expect(acknowledgeSessionAttention).toHaveBeenCalledExactlyOnceWith('session-1')
  );
});
