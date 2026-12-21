import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import type { ChatLaunchHost, ChatLaunchHostOptions } from '$lib/types/chat_launch.js';
import ChatOptionsDialog, { type ChatLaunchChoices } from './ChatOptionsDialog.svelte';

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

/** The laptop, connected and with a ready location of the project. */
const readyLaptop: ChatLaunchHost = {
  hostId: 'laptop',
  name: 'My laptop',
  kind: 'runner',
  available: true,
  projectAvailable: true,
  setupAvailable: false,
};

/** Launch data in a project. Without a policy, the server is preselected. */
function launch(
  policy: ChatLaunchHostOptions['policy'] = { mode: 'any' },
  launchHosts: ChatLaunchHost[] = hosts
): ChatLaunchChoices {
  return {
    hosts: launchHosts,
    policy,
    preselectedHostId: policy && policy.mode !== 'any' ? policy.hostId : 'server-node',
    hasProject: true,
  };
}

const options = [{ executor: 'claude-code' as const, model: 'opus' }];
const hostSelect = page.getByRole('combobox', { name: 'Host' });
const alert = page.getByRole('alert');
const modelButton = page.getByRole('button', { name: /^opus/ });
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

function pressAlt1(): void {
  page
    .getByRole('dialog')
    .element()
    .dispatchEvent(
      new KeyboardEvent('keydown', {
        code: 'Digit1',
        key: '1',
        altKey: true,
        bubbles: true,
        cancelable: true,
      })
    );
}

describe('ChatOptionsDialog host selector', () => {
  test('disables hosts that are offline or do not have the project, with the reason', async () => {
    renderDialog({ launch: launch() });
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
    const onselect = renderDialog({ launch: launch() });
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

  test('project mode ignores the remembered host, and directory mode uses and writes it', async () => {
    localStorage.setItem('tim:chat-launch-host', 'desktop');
    const onselect = renderDialog({ launch: launch(undefined, [hosts[0], readyLaptop, hosts[2]]) });
    await expect.element(hostSelect).toHaveValue('server-node');
    await hostSelect.selectOptions('laptop');
    expect(localStorage.getItem('tim:chat-launch-host')).toBe('desktop');

    await page.getByRole('button', { name: 'A directory' }).click();
    await expect.element(hostSelect).toHaveValue('desktop');
    await hostSelect.selectOptions('server-node');
    expect(localStorage.getItem('tim:chat-launch-host')).toBe('server-node');

    // The project choice did not change.
    await page.getByRole('button', { name: 'This project' }).click();
    await expect.element(hostSelect).toHaveValue('laptop');
    await modelButton.click();
    expect(onselect).toHaveBeenCalledWith(options[0], undefined, undefined, { hostId: 'laptop' });
  });

  test('directory mode uses the server when the remembered host was removed', async () => {
    localStorage.setItem('tim:chat-launch-host', 'removed');
    renderDialog({ launch: launch() });
    await page.getByRole('button', { name: 'A directory' }).click();
    await expect.element(hostSelect).toHaveValue('server-node');
    expect(alert.elements()).toHaveLength(0);
  });

  test('directory mode keeps an offline remembered host and shows the reason', async () => {
    localStorage.setItem('tim:chat-launch-host', 'laptop');
    renderDialog({ launch: launch() });
    await page.getByRole('button', { name: 'A directory' }).click();
    await expect.element(hostSelect).toHaveValue('laptop');
    await expect.element(alert).toHaveTextContent('Host laptop cannot be used: Offline');
    await expect.element(modelButton).toBeDisabled();
  });

  test('preselects the default host, and the user can change it', async () => {
    localStorage.setItem('tim:chat-launch-host', 'desktop');
    const onselect = renderDialog({
      launch: launch({ mode: 'default', hostId: 'laptop' }, [hosts[0], readyLaptop, hosts[2]]),
    });
    await expect.element(hostSelect).toHaveValue('laptop');
    await hostSelect.selectOptions('server-node');
    await modelButton.click();
    expect(onselect).toHaveBeenCalledWith(options[0], undefined, undefined, {
      hostId: 'server-node',
    });
  });

  test('new launch data keeps the choice, and a new opening resets it', async () => {
    const choices = (): ChatLaunchChoices =>
      launch({ mode: 'default', hostId: 'laptop' }, [hosts[0], readyLaptop]);
    const props = { options, onOpenChange: vi.fn(), onselect: vi.fn() };
    const { rerender } = render(ChatOptionsDialog, {
      props: { ...props, open: true, launch: choices() },
    });
    await hostSelect.selectOptions('server-node');
    await rerender({ launch: choices() });
    await expect.element(hostSelect).toHaveValue('server-node');

    await rerender({ open: false });
    await rerender({ open: true });
    await expect.element(hostSelect).toHaveValue('laptop');
  });

  test('a required host is fixed in project mode but not in directory mode', async () => {
    const elsewhere = 'Project requires host My laptop';
    const onselect = renderDialog({
      launch: launch({ mode: 'required', hostId: 'laptop' }, [
        { ...hosts[0], projectAvailable: false, projectUnavailableReason: elsewhere },
        readyLaptop,
      ]),
    });
    await expect.element(hostSelect).toHaveValue('laptop');
    await expect.element(hostSelect).toBeDisabled();
    const note = page.getByText('This project requires host My laptop.');
    await expect.element(note).toBeVisible();
    await modelButton.click();
    expect(onselect).toHaveBeenCalledWith(options[0], undefined, undefined, { hostId: 'laptop' });

    await page.getByRole('button', { name: 'A directory' }).click();
    await expect.element(hostSelect).toBeEnabled();
    await expect.element(hostSelect).toHaveValue('server-node');
    await expect.element(option(/laptop/)).toBeEnabled();
    expect(note.elements()).toHaveLength(0);
  });

  test('an offline default host stays selected and starts nothing', async () => {
    const onselect = renderDialog({ launch: launch({ mode: 'default', hostId: 'laptop' }) });
    await expect.element(hostSelect).toHaveValue('laptop');
    await expect.element(alert).toHaveTextContent('Host laptop cannot be used: Offline');
    await expect.element(modelButton).toBeDisabled();
    pressAlt1();
    expect(onselect).not.toHaveBeenCalled();
  });

  test('a removed required host gives an error, and no other host is used', async () => {
    const onselect = renderDialog({
      launch: launch({ mode: 'required', hostId: 'removed' }, [hosts[0]]),
    });
    await expect.element(alert).toHaveTextContent('Host removed does not exist.');
    await expect.element(hostSelect).toHaveValue('removed');
    await expect.element(hostSelect).toBeDisabled();
    await expect.element(modelButton).toBeDisabled();
    pressAlt1();
    expect(onselect).not.toHaveBeenCalled();
  });

  test('a removed default host gives an error until the user chooses a different host', async () => {
    const onselect = renderDialog({
      launch: launch({ mode: 'default', hostId: 'removed' }, [hosts[0]]),
    });
    await expect.element(alert).toHaveTextContent('Host removed does not exist.');
    await expect.element(hostSelect).toHaveValue('removed');
    await hostSelect.selectOptions('server-node');
    await modelButton.click();
    expect(onselect).toHaveBeenCalledWith(options[0], undefined, undefined, {
      hostId: 'server-node',
    });
  });

  test('a default host without the project shows the reason, and the server can be chosen', async () => {
    const onselect = renderDialog({ launch: launch({ mode: 'default', hostId: 'desktop' }) });
    await expect.element(hostSelect).toHaveValue('desktop');
    await expect
      .element(alert)
      .toHaveTextContent('Host desktop cannot be used: Project is not on this host');
    await expect.element(modelButton).toBeDisabled();
    await hostSelect.selectOptions('server-node');
    expect(alert.elements()).toHaveLength(0);
    await modelButton.click();
    expect(onselect).toHaveBeenCalledWith(options[0], undefined, undefined, {
      hostId: 'server-node',
    });
  });

  test('uses a server that is not in the host table', async () => {
    const onselect = renderDialog({
      launch: { ...launch(undefined, [{ ...hosts[0], hostId: null }]), preselectedHostId: null },
    });
    await modelButton.click();
    expect(onselect).toHaveBeenCalledWith(options[0], undefined, undefined, { hostId: null });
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
