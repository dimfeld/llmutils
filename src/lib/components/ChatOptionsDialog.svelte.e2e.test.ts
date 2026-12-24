import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import type { ChatLaunchHost, ChatLaunchHostOptions } from '#lib/types/chat_launch.js';
import { setUpProjectOnHost } from '#lib/remote/project_hosts.remote.js';
import ChatOptionsDialog, { type ChatLaunchChoices } from './ChatOptionsDialog.svelte';

vi.mock('#lib/remote/chat_launch.remote.js', () => ({
  listHostDirectories: vi.fn(async () => ({ parent: null, entries: [] })),
  getRecentDirectories: vi.fn(async () => []),
}));

vi.mock('#lib/remote/project_hosts.remote.js', () => ({ setUpProjectOnHost: vi.fn() }));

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
    providers: [],
    preselected: {
      kind: 'host',
      hostId: policy && 'hostId' in policy ? policy.hostId : 'server-node',
    },
    project: { projectId: 7, projectKind: 'repository', hasRemote: true },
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

  test('a default provider preselects the provider, and permits the server', async () => {
    const data: ChatLaunchChoices = {
      ...launch({ mode: 'default', provider: 'sprites' }),
      preselected: { kind: 'provider', provider: 'sprites' },
      providers: [
        {
          provider: 'sprites',
          label: 'Sprites 2',
          projectAvailable: true,
          limits: { idleMinutes: 5, sleepRetentionHours: 24, maxActiveMachines: 3 },
        },
      ],
    };
    const onselect = renderDialog({ launch: data });
    await expect.element(hostSelect).toHaveValue('provider:sprites');
    await modelButton.click();
    expect(onselect).toHaveBeenLastCalledWith(options[0], undefined, undefined, { hostId: null });

    await hostSelect.selectOptions('server-node');
    await modelButton.click();
    expect(onselect).toHaveBeenLastCalledWith(options[0], undefined, undefined, {
      hostId: 'server-node',
    });
  });

  test('uses a server that is not in the host table', async () => {
    const onselect = renderDialog({
      launch: {
        ...launch(undefined, [{ ...hosts[0], hostId: null }]),
        preselected: { kind: 'host', hostId: null },
      },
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

describe('ChatOptionsDialog project setup', () => {
  const missingDesktop: ChatLaunchHost = { ...hosts[2], setupAvailable: true };
  const settingUpDesktop: ChatLaunchHost = {
    ...hosts[2],
    projectUnavailableReason: 'Setting up',
    locationState: 'setting_up',
  };
  const setUpButton = page.getByRole('button', { name: 'Set up on this host' });
  const setupDialog = page.getByRole('dialog', { name: 'Set up on desktop' });

  test('offers the setup only for a selected host that can take it', async () => {
    renderDialog({ launch: launch(undefined, [hosts[0], hosts[1], missingDesktop]) });
    await expect.element(hostSelect).toHaveValue('server-node');
    expect(setUpButton.elements()).toHaveLength(0);
    await expect.element(option(/laptop — Offline/)).toBeDisabled();

    await hostSelect.selectOptions('desktop');
    await expect.element(alert).toHaveTextContent('Project is not on this host');
    await expect.element(setUpButton).toBeVisible();
    await expect.element(modelButton).toBeDisabled();

    // A directory chat does not need the project.
    await page.getByRole('button', { name: 'A directory' }).click();
    await hostSelect.selectOptions('desktop');
    expect(setUpButton.elements()).toHaveLength(0);
    await expect.element(modelButton).toBeEnabled();
  });

  test('shows no setup for an offline default host', async () => {
    renderDialog({ launch: launch({ mode: 'default', hostId: 'laptop' }) });
    await expect.element(alert).toHaveTextContent('Offline');
    expect(setUpButton.elements()).toHaveLength(0);
  });

  test('a host that is being set up can be selected, but it starts nothing', async () => {
    const onselect = renderDialog({ launch: launch(undefined, [hosts[0], settingUpDesktop]) });
    await expect.element(option(/desktop — Setting up/)).toBeEnabled();
    await hostSelect.selectOptions('desktop');
    await expect
      .element(page.getByRole('status'))
      .toHaveTextContent('The project is being set up on host desktop.');
    expect(setUpButton.elements()).toHaveLength(0);
    await expect.element(modelButton).toBeDisabled();
    pressAlt1();
    expect(onselect).not.toHaveBeenCalled();
  });

  test('a failed setup shows its error, and the user can try again', async () => {
    const failed: ChatLaunchHost = {
      ...missingDesktop,
      projectUnavailableReason: 'Project setup failed',
      locationState: 'failed',
      setupError: 'No access',
    };
    renderDialog({ launch: launch({ mode: 'required', hostId: 'desktop' }, [hosts[0], failed]) });
    // The long error is not in the option.
    await expect.element(option(/desktop — Project setup failed$/)).toBeInTheDocument();
    await expect
      .element(alert)
      .toHaveTextContent('Host desktop cannot be used: Project setup failed: No access');
    await expect.element(setUpButton).toBeVisible();
  });

  test('sets up the host, keeps the typed text, and can then start a chat there', async () => {
    vi.mocked(setUpProjectOnHost).mockResolvedValue({
      location: { hostId: 'desktop', path: '/home/me/app', state: 'ready', error: null },
    });
    const onselect = vi.fn();
    const props = { options, onOpenChange: vi.fn(), onselect, open: true };
    // The server is usable, so only the dialogs can stop a shortcut.
    const { rerender } = render(ChatOptionsDialog, {
      props: { ...props, launch: launch(undefined, [hosts[0], missingDesktop]) },
    });
    await page.getByRole('textbox', { name: 'Initial prompt' }).fill('Fix the bug');
    await hostSelect.selectOptions('desktop');
    await setUpButton.click();
    await expect.element(setupDialog).toBeVisible();

    // The host becomes usable while the setup dialog is open. The shortcut must not start a chat.
    await setupDialog.getByRole('button', { name: 'Set up' }).click();
    await expect.element(setupDialog.getByText('/home/me/app')).toBeVisible();
    expect(setUpProjectOnHost).toHaveBeenCalledWith({
      projectId: 7,
      hostId: 'desktop',
      method: 'clone',
      path: undefined,
    });
    await rerender({
      launch: launch(undefined, [
        hosts[0],
        { ...hosts[2], projectAvailable: true, projectUnavailableReason: undefined },
      ]),
    });
    setupDialog.element().dispatchEvent(
      new KeyboardEvent('keydown', {
        code: 'Digit1',
        key: '1',
        altKey: true,
        bubbles: true,
        cancelable: true,
      })
    );
    expect(onselect).not.toHaveBeenCalled();

    await setupDialog.getByRole('button', { name: 'Close' }).first().click();
    await expect.element(setupDialog).not.toBeInTheDocument();
    await expect.element(hostSelect).toHaveValue('desktop');
    expect(alert.elements()).toHaveLength(0);
    await modelButton.click();
    expect(onselect).toHaveBeenCalledWith(options[0], 'Fix the bug', undefined, {
      hostId: 'desktop',
    });
  });
});

describe('ChatOptionsDialog managed machine providers', () => {
  const provider = {
    provider: 'sprites' as const,
    label: 'Sprites 2',
    projectAvailable: true,
    limits: { idleMinutes: 10, sleepRetentionHours: 24, maxActiveMachines: 2 },
  };

  test('shows the cost and gives the provider that the user chose', async () => {
    const onselect = renderDialog({ launch: { ...launch(), providers: [provider] } });
    await expect.element(hostSelect).toHaveValue('server-node');
    expect(page.getByText(/a machine that Sprites 2 bills/).elements()).toHaveLength(0);

    await hostSelect.selectOptions('Sprites 2');
    await expect.element(page.getByText(/a machine that Sprites 2 bills/)).toBeVisible();
    await modelButton.click();
    expect(onselect.mock.calls[0][3]).toEqual({ hostId: null, provider: 'sprites' });
  });

  test('does not let an unavailable provider be chosen', async () => {
    renderDialog({
      launch: {
        ...launch(),
        providers: [{ ...provider, projectAvailable: false, unavailableReason: 'Not enabled' }],
      },
    });
    await expect.element(option(/^Sprites 2 — Not enabled/)).toBeDisabled();
  });
});
