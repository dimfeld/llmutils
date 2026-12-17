import { beforeEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { SvelteMap } from 'svelte/reactivity';

import MessageInput from './MessageInput.svelte';

const sendUserInput = vi.fn<(connectionId: string, content: string) => Promise<boolean>>();
const drafts = new SvelteMap<string, string>();

vi.mock('$lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => ({ sendUserInput }),
}));
vi.mock('$lib/stores/ui_state.svelte.js', () => ({
  useUIState: () => ({
    getSessionState: (id: string) => ({ messageDraft: drafts.get(id) ?? '' }),
    setSessionState: (id: string, patch: { messageDraft: string }) =>
      drafts.set(id, patch.messageDraft),
  }),
}));

const textbox = page.getByRole('textbox', { name: 'Send input to session' });

beforeEach(() => {
  sendUserInput.mockReset();
  drafts.clear();
});

test('sends the text, clears the box, and keeps the focus', async () => {
  sendUserInput.mockResolvedValue(true);
  const onSent = vi.fn();
  render(MessageInput, { props: { connectionId: 'conn-1', onSent } });

  await textbox.fill('hello');
  await page.getByRole('button', { name: 'Send' }).click();

  await expect.element(textbox).toHaveValue('');
  await expect.element(textbox).toHaveFocus();
  expect(sendUserInput).toHaveBeenCalledExactlyOnceWith('conn-1', 'hello');
  expect(onSent).toHaveBeenCalledOnce();
});

test('shows an error and keeps the text when the send fails', async () => {
  sendUserInput.mockResolvedValue(false);
  const onSent = vi.fn();
  render(MessageInput, { props: { connectionId: 'conn-1', onSent } });

  await textbox.fill('hello');
  await userEvent.keyboard('{Shift>}{Enter}{/Shift}');

  await expect.element(page.getByRole('alert')).toBeVisible();
  await expect.element(textbox).toHaveValue('hello');
  expect(onSent).not.toHaveBeenCalled();

  await textbox.fill('hello again');
  await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
});
