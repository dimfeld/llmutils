import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import type { ChatLaunchHost } from '$lib/types/chat_launch.js';
import ChatOptionsDialog from './ChatOptionsDialog.svelte';

vi.mock('$lib/remote/chat_launch.remote.js', () => ({
  listHostDirectories: vi.fn(async () => ({ parent: null, entries: [] })),
  getRecentDirectories: vi.fn(async () => []),
}));

const hosts: ChatLaunchHost[] = [
  {
    hostId: 'server-node',
    name: 'server',
    kind: 'server',
    available: true,
    projectAvailable: true,
    setupAvailable: false,
  },
  {
    hostId: 'laptop',
    name: 'laptop',
    kind: 'runner',
    available: false,
    unavailableReason: 'Offline',
    projectAvailable: false,
    setupAvailable: false,
  },
  {
    hostId: 'desktop',
    name: 'desktop',
    kind: 'runner',
    available: true,
    projectAvailable: false,
    setupAvailable: false,
    projectUnavailableReason: 'Project is not on this host',
  },
];

const options = [{ executor: 'claude-code' as const, model: 'opus' }];
const hostSelect = page.getByRole('combobox', { name: 'Host' });
const option = (name: RegExp) => page.getByRole('option', { name });

beforeEach(() => {
  localStorage.clear();
});

function renderDialog(props: Record<string, unknown> = {}) {
  const onselect = vi.fn();
  render(ChatOptionsDialog, {
    props: { open: true, options, onOpenChange: vi.fn(), onselect, ...props },
  });
  return onselect;
}

describe('ChatOptionsDialog host selector', () => {
  test('disables hosts that are offline or do not have the project, with the reason', async () => {
    renderDialog({ launch: { hosts, hasProject: true } });
    await expect.element(hostSelect).toBeVisible();
    await expect.element(option(/^server/)).toBeEnabled();
    await expect.element(option(/laptop — Offline/)).toBeDisabled();
    await expect.element(option(/desktop — Project is not on this host/)).toBeDisabled();

    // In directory mode, a host without the project can be chosen. An offline host cannot.
    await page.getByRole('button', { name: 'A directory' }).click();
    await expect.element(option(/^desktop$/)).toBeEnabled();
    await expect.element(option(/laptop — Offline/)).toBeDisabled();
  });

  test('requires a directory in directory mode and gives the placement', async () => {
    const onselect = renderDialog({ launch: { hosts, hasProject: true } });
    await page.getByRole('button', { name: 'A directory' }).click();
    await hostSelect.selectOptions('desktop');
    await page.getByRole('button', { name: /^opus/ }).click();
    await expect.element(page.getByRole('alert')).toHaveTextContent('Enter a directory.');
    expect(onselect).not.toHaveBeenCalled();

    await page.getByRole('combobox', { name: 'Directory' }).fill('  /home/me/notes ');
    await page.getByRole('button', { name: /^opus/ }).click();
    expect(onselect).toHaveBeenCalledWith(options[0], undefined, undefined, {
      hostId: 'desktop',
      directory: '/home/me/notes',
    });
  });

  test('uses the server when the remembered host cannot start a project chat', async () => {
    localStorage.setItem('tim:chat-launch-host', 'desktop');
    const onselect = renderDialog({ launch: { hosts, hasProject: true } });
    await page.getByRole('button', { name: /^opus/ }).click();
    expect(onselect).toHaveBeenCalledWith(options[0], undefined, undefined, {
      hostId: 'server-node',
    });
  });

  test('shows no host selector or mode for other chats', async () => {
    const onselect = renderDialog();
    await expect.element(page.getByRole('dialog')).toBeVisible();
    expect(hostSelect.elements()).toHaveLength(0);
    expect(page.getByRole('button', { name: 'A directory' }).elements()).toHaveLength(0);
    await page.getByRole('button', { name: /^opus/ }).click();
    expect(onselect).toHaveBeenCalledWith(options[0], undefined, undefined, undefined);
  });
});
