import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { SvelteMap } from 'svelte/reactivity';
import type { SessionData } from '#lib/types/session.js';
import { startBoardflowInboxChat } from '#lib/remote/boardflow_inbox.remote.js';
import { startChat } from '#lib/remote/plan_actions.remote.js';
import { startPrChat } from '#lib/remote/review_thread_actions.remote.js';
import { startTrunkChat } from '#lib/remote/trunk_chat_actions.remote.js';
import { goto } from '$app/navigation';
import SessionChatButton from './SessionChatButton.svelte';

vi.mock(
  '#lib/remote/launch_state.remote.js',
  () => import('#lib/test-utils/launch_state_mock.svelte.js')
);
// SvelteKit's client runtime also imports `afterNavigate`.
vi.mock('$app/navigation', () => ({ goto: vi.fn(), refreshAll: vi.fn(), afterNavigate: vi.fn() }));
vi.mock('#lib/remote/boardflow_inbox.remote.js', () => ({ startBoardflowInboxChat: vi.fn() }));
vi.mock('#lib/remote/plan_actions.remote.js', () => ({ startChat: vi.fn() }));
vi.mock('#lib/remote/review_thread_actions.remote.js', () => ({ startPrChat: vi.fn() }));
vi.mock('#lib/remote/trunk_chat_actions.remote.js', () => ({ startTrunkChat: vi.fn() }));
vi.mock('#lib/stores/session_windows.svelte.js', () => ({
  useSessionWindows: () => ({ open }),
}));
vi.mock('#lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => sessions,
}));

const open = vi.fn();
const sessions = {
  sessions: new SvelteMap<string, Partial<SessionData>>(),
  sessionsByPlanUuid: new SvelteMap<string, Partial<SessionData>[]>(),
  sessionsByPrUrl: new SvelteMap<string, Partial<SessionData>[]>(),
};

beforeEach(() => {
  vi.clearAllMocks();
  sessions.sessionsByPlanUuid.clear();
  sessions.sessionsByPrUrl.clear();
  sessions.sessions.clear();
});

describe('review guide chat button', () => {
  test('shows the model first and starts the numbered choice from the keyboard', async () => {
    vi.mocked(startChat).mockResolvedValue({ status: 'started', planId: 42 });
    render(SessionChatButton, {
      props: {
        target: { planUuid: 'plan-uuid' },
        chatExecutorOptions: [
          { executor: 'claude-code', model: 'sonnet-test' },
          { executor: 'codex-cli', model: 'gpt-test' },
        ],
      },
    });
    await page.getByRole('button', { name: 'Chat with plan' }).click();
    await expect.element(page.getByRole('button', { name: 'gpt-test, Codex CLI' })).toBeVisible();
    await userEvent.keyboard('{Alt>}2{/Alt}');
    expect(startChat).toHaveBeenCalledWith({
      planUuid: 'plan-uuid',
      executor: 'codex-cli',
      model: 'gpt-test',
    });
  });

  test('groups options by executor and numbers them in displayed order', async () => {
    vi.mocked(startChat).mockResolvedValue({ status: 'started', planId: 42 });
    render(SessionChatButton, {
      props: {
        target: { planUuid: 'plan-uuid' },
        chatExecutorOptions: [
          { executor: 'claude-code', model: 'opus:high' },
          { executor: 'codex-cli', model: 'gpt-a' },
          { executor: 'claude-code', model: 'opus:medium' },
          { executor: 'codex-cli', model: 'gpt-b' },
          { executor: 'claude-code', model: 'sonnet' },
          { executor: 'codex-cli', model: 'gpt-c' },
          { executor: 'claude-code' },
          { executor: 'codex-cli' },
        ],
      },
    });
    await page.getByRole('button', { name: 'Chat with plan' }).click();

    const claudeGroup = page.getByRole('region', { name: 'Claude Code' });
    const codexGroup = page.getByRole('region', { name: 'Codex CLI' });
    await expect.element(claudeGroup.getByRole('button').nth(3)).toHaveTextContent('Default model');
    await expect.element(codexGroup.getByRole('button').first()).toHaveTextContent('gpt-a');
    await expect.element(codexGroup.getByRole('button').first()).toHaveTextContent('5');

    // Key 5 is the first Codex option on screen, not the fifth option in the config.
    await userEvent.keyboard('{Alt>}5{/Alt}');
    expect(startChat).toHaveBeenCalledWith({
      planUuid: 'plan-uuid',
      executor: 'codex-cli',
      model: 'gpt-a',
    });
  });

  test('starts a plan chat with the selected executor and opens it after discovery', async () => {
    vi.mocked(startChat).mockResolvedValue({ status: 'started', planId: 42 });
    render(SessionChatButton, {
      props: {
        target: { planUuid: 'plan-uuid' },
        chatExecutorOptions: [
          { executor: 'claude-code' },
          { executor: 'codex-cli', model: 'gpt-test' },
        ],
      },
    });
    await page.getByRole('button', { name: 'Chat with plan' }).click();
    await page.getByRole('button', { name: /Codex CLI/ }).click();
    expect(startChat).toHaveBeenCalledWith({
      planUuid: 'plan-uuid',
      executor: 'codex-cli',
      model: 'gpt-test',
    });
    await expect.element(page.getByRole('status')).toHaveTextContent('Waiting for session');
    expect(open).not.toHaveBeenCalled();
    sessions.sessionsByPlanUuid.set('plan-uuid', [
      { connectionId: 'plan-session', status: 'active' },
    ]);
    await expect.poll(() => open.mock.calls).toEqual([['plan-session']]);
    await expect.element(page.getByRole('button', { name: 'Chat with plan' })).toBeVisible();
    expect(startPrChat).not.toHaveBeenCalled();
  });

  test('opens an existing plan session', async () => {
    vi.mocked(startChat).mockResolvedValue({ status: 'already_running', connectionId: 'existing' });
    render(SessionChatButton, { props: { target: { planUuid: 'plan-uuid' } } });
    await page.getByRole('button', { name: 'Chat with plan' }).click();
    await page.getByRole('button', { name: /Claude Code/ }).click();
    expect(open).toHaveBeenCalledWith('existing');
  });

  test('closes the dialog at once and starts only one chat', async () => {
    let finishStart!: (result: { status: 'started'; planId: number }) => void;
    vi.mocked(startChat).mockReturnValue(
      new Promise((resolve) => {
        finishStart = resolve;
      }) as ReturnType<typeof startChat>
    );
    render(SessionChatButton, { props: { target: { planUuid: 'plan-uuid' } } });
    const chatButton = page.getByRole('button', { name: 'Chat with plan' });
    await chatButton.click();
    const option = page.getByRole('button', { name: /Claude Code/ });
    await expect.element(option).toBeVisible();
    const optionElement = option.element() as HTMLElement;
    optionElement.click();
    // The dialog can still be mounted for its close animation.
    optionElement.click();
    expect(startChat).toHaveBeenCalledTimes(1);

    await expect.poll(() => page.getByRole('dialog').elements()).toHaveLength(0);
    await expect.element(page.getByRole('status')).toHaveTextContent('Starting chat');
    await expect.element(chatButton).toBeDisabled();

    finishStart({ status: 'started', planId: 42 });
    await expect.element(page.getByRole('status')).toHaveTextContent('Waiting for session');
    await expect.element(chatButton).toBeEnabled();
  });

  test('shows a launch error and permits retry', async () => {
    vi.mocked(startChat).mockRejectedValueOnce(new Error('Workspace is unavailable'));
    render(SessionChatButton, { props: { target: { planUuid: 'plan-uuid' } } });
    await page.getByRole('button', { name: 'Chat with plan' }).click();
    await page.getByRole('button', { name: /Claude Code/ }).click();
    await expect.element(page.getByRole('alert')).toHaveTextContent('Workspace is unavailable');
    await expect.element(page.getByRole('button', { name: 'Chat with plan' })).toBeEnabled();
    expect(open).not.toHaveBeenCalled();
  });

  test('keeps PR chat linked to the selected PR', async () => {
    const prUrl = 'https://github.com/owner/repo/pull/42';
    vi.mocked(startPrChat).mockResolvedValue({ status: 'started', prUrl });
    render(SessionChatButton, { props: { target: { projectId: '7', prNumber: 42 } } });
    await page.getByRole('button', { name: 'Chat with PR' }).click();
    await page.getByRole('button', { name: /Claude Code/ }).click();
    expect(startPrChat).toHaveBeenCalledWith({
      projectId: 7,
      prNumber: 42,
      executor: 'claude-code',
      model: undefined,
    });
    sessions.sessionsByPrUrl.set(prUrl, [{ connectionId: 'pr-session', status: 'active' }]);
    await expect.poll(() => open.mock.calls).toEqual([['pr-session']]);
    expect(startChat).not.toHaveBeenCalled();
  });

  test('navigates to the trunk chat that was just started', async () => {
    const chatId = '11111111-1111-4111-8111-111111111111';
    vi.mocked(startTrunkChat).mockResolvedValue({ status: 'started', chatId });
    render(SessionChatButton, { props: { target: { projectId: '7', trunkChat: true } } });
    await page.getByRole('button', { name: 'Start trunk chat' }).click();
    await page.getByRole('button', { name: /Claude Code/ }).click();
    expect(startTrunkChat).toHaveBeenCalledWith({
      projectId: 7,
      executor: 'claude-code',
      model: undefined,
    });
    sessions.sessions.set('other', {
      connectionId: 'other',
      sessionInfo: { projectChatId: '22222222-2222-4222-8222-222222222222' },
    });
    expect(goto).not.toHaveBeenCalled();
    sessions.sessions.set('new', {
      connectionId: 'new',
      sessionInfo: { projectChatId: chatId },
    });
    await expect.poll(() => vi.mocked(goto).mock.calls).toEqual([['/projects/7/sessions/new']]);
    expect(open).not.toHaveBeenCalled();
  });

  test('navigates to the chat about an inbox thread', async () => {
    const chatId = '11111111-1111-4111-8111-111111111111';
    vi.mocked(startBoardflowInboxChat).mockResolvedValue({ status: 'started', chatId });
    render(SessionChatButton, {
      props: { target: { projectId: '7', inboxThreadId: 3 }, label: 'Discuss...' },
    });
    await page.getByRole('button', { name: 'Discuss...' }).click();
    await page.getByRole('button', { name: /Claude Code/ }).click();
    expect(startBoardflowInboxChat).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 3, executor: 'claude-code', initialPrompt: undefined })
    );
    sessions.sessions.set('new', {
      connectionId: 'new',
      sessionInfo: { projectChatId: chatId },
    });
    await expect.poll(() => vi.mocked(goto).mock.calls).toEqual([['/projects/7/sessions/new']]);
    expect(open).not.toHaveBeenCalled();
  });

  test('sends an initial prompt and starts from the prompt field with Alt+number', async () => {
    vi.mocked(startChat).mockResolvedValue({ status: 'started', planId: 42 });
    render(SessionChatButton, {
      props: {
        target: { planUuid: 'plan-uuid' },
        chatExecutorOptions: [
          { executor: 'claude-code', model: 'sonnet-test' },
          { executor: 'codex-cli', model: 'gpt-test' },
        ],
      },
    });
    await page.getByRole('button', { name: 'Chat with plan' }).click();
    const promptField = page.getByRole('textbox', { name: 'Initial prompt' });
    await expect.element(promptField).toHaveFocus();
    await userEvent.keyboard('What is left 2 do?');
    expect(startChat).not.toHaveBeenCalled();
    await userEvent.keyboard('{Alt>}2{/Alt}');
    expect(startChat).toHaveBeenCalledWith({
      planUuid: 'plan-uuid',
      executor: 'codex-cli',
      model: 'gpt-test',
      initialPrompt: 'What is left 2 do?',
    });
  });

  test('starts with a plain number when the focus is not in a text field', async () => {
    vi.mocked(startChat).mockResolvedValue({ status: 'started', planId: 42 });
    render(SessionChatButton, { props: { target: { planUuid: 'plan-uuid' } } });
    await page.getByRole('button', { name: 'Chat with plan' }).click();
    await expect.element(page.getByRole('textbox', { name: 'Initial prompt' })).toHaveFocus();
    await userEvent.tab();
    await userEvent.keyboard('1');
    expect(startChat).toHaveBeenCalledTimes(1);
  });

  test('sends a custom chat title and clears it when the dialog opens again', async () => {
    const chatId = '11111111-1111-4111-8111-111111111111';
    vi.mocked(startTrunkChat).mockResolvedValue({ status: 'started', chatId });
    render(SessionChatButton, { props: { target: { projectId: '7', trunkChat: true } } });
    await page.getByRole('button', { name: 'Start trunk chat' }).click();
    await page.getByRole('textbox', { name: 'Chat title' }).fill('  Release prep  ');
    await page.getByRole('button', { name: /Claude Code/ }).click();
    expect(startTrunkChat).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 7, title: 'Release prep' })
    );

    await page.getByRole('button', { name: 'Start trunk chat' }).click();
    await expect.element(page.getByRole('textbox', { name: 'Chat title' })).toHaveValue('');
    await userEvent.keyboard('{Alt>}1{/Alt}');
    expect(startTrunkChat).toHaveBeenLastCalledWith(expect.objectContaining({ title: undefined }));
  });

  test('clears the initial prompt when the dialog opens again', async () => {
    vi.mocked(startChat).mockResolvedValue({ status: 'started', planId: 42 });
    render(SessionChatButton, { props: { target: { planUuid: 'plan-uuid' } } });
    await page.getByRole('button', { name: 'Chat with plan' }).click();
    await page.getByRole('textbox', { name: 'Initial prompt' }).fill('Old prompt');
    await userEvent.keyboard('{Escape}');
    await page.getByRole('button', { name: 'Chat with plan' }).click();
    await expect.element(page.getByRole('textbox', { name: 'Initial prompt' })).toHaveValue('');
    await userEvent.keyboard('{Alt>}1{/Alt}');
    expect(startChat).toHaveBeenCalledWith(expect.objectContaining({ initialPrompt: undefined }));
  });

  test('starts a trunk chat with an initial prompt', async () => {
    const chatId = '11111111-1111-4111-8111-111111111111';
    vi.mocked(startTrunkChat).mockResolvedValue({ status: 'started', chatId });
    render(SessionChatButton, {
      props: { target: { projectId: '7', trunkChat: true } },
    });
    await expect
      .element(page.getByRole('button', { name: 'Start trunk chat' }))
      .toHaveTextContent('Trunk chat');
    await page.getByRole('button', { name: 'Start trunk chat' }).click();
    await expect.element(page.getByRole('heading', { name: 'Start Trunk Chat' })).toBeVisible();
    await page.getByRole('textbox', { name: 'Initial prompt' }).fill('Rebase plan 12');
    await page.getByRole('button', { name: /Claude Code/ }).click();
    expect(startTrunkChat).toHaveBeenCalledWith({
      projectId: 7,
      executor: 'claude-code',
      model: undefined,
      initialPrompt: 'Rebase plan 12',
    });
  });

  test('fills the initial prompt from a saved prompt and lets the user edit it', async () => {
    const chatId = '33333333-3333-4333-8333-333333333333';
    vi.mocked(startTrunkChat).mockResolvedValue({ status: 'started', chatId });
    render(SessionChatButton, {
      props: {
        target: { projectId: '7', trunkChat: true },
        chatPrompts: [
          { name: 'Review changes', prompt: 'Review the latest changes.' },
          { name: 'Explain', prompt: 'Explain this code.' },
        ],
      },
    });
    await page.getByRole('button', { name: 'Start trunk chat' }).click();
    const promptList = page.getByRole('navigation', { name: 'Saved prompts' });
    const promptField = page.getByRole('textbox', { name: 'Initial prompt' });
    await expect.element(promptField).toHaveFocus();

    await promptList.getByRole('button', { name: 'Review changes' }).click();
    await expect.element(promptField).toHaveValue('Review the latest changes.');
    await expect
      .element(promptList.getByRole('button', { name: 'Review changes' }))
      .toHaveAttribute('aria-pressed', 'true');

    await promptList.getByRole('button', { name: 'Explain' }).click();
    await expect.element(promptField).toHaveValue('Explain this code.');
    await expect
      .element(promptList.getByRole('button', { name: 'Review changes' }))
      .toHaveAttribute('aria-pressed', 'false');

    await promptField.click();
    await userEvent.keyboard('{End} Focus on the parser.');
    await page.getByRole('button', { name: /Claude Code/ }).click();
    expect(startTrunkChat).toHaveBeenCalledWith(
      expect.objectContaining({ initialPrompt: 'Explain this code. Focus on the parser.' })
    );
  });

  test('does not show the prompt list when no prompts are configured', async () => {
    render(SessionChatButton, { props: { target: { planUuid: 'plan-uuid' } } });
    await page.getByRole('button', { name: 'Chat with plan' }).click();
    await expect.element(page.getByRole('textbox', { name: 'Initial prompt' })).toBeVisible();
    expect(page.getByRole('navigation', { name: 'Saved prompts' }).elements()).toHaveLength(0);
  });

  test('uses a custom label and builds the first message from the request', async () => {
    const chatId = '22222222-2222-4222-8222-222222222222';
    vi.mocked(startTrunkChat).mockResolvedValue({ status: 'started', chatId });
    render(SessionChatButton, {
      props: {
        target: { projectId: '7', trunkChat: true },
        label: 'Ask agent...',
        dialogTitle: 'Ask about #12',
        buildInitialPrompt: (request: string | undefined) => `Issue #12. ${request ?? 'none'}`,
      },
    });
    await page.getByRole('button', { name: 'Ask agent...' }).click();
    await expect.element(page.getByRole('heading', { name: 'Ask about #12' })).toBeVisible();
    await page.getByRole('textbox', { name: 'Initial prompt' }).fill('Close it');
    await page.getByRole('button', { name: /Claude Code/ }).click();
    expect(startTrunkChat).toHaveBeenCalledWith(
      expect.objectContaining({ initialPrompt: 'Issue #12. Close it' })
    );
  });
});
