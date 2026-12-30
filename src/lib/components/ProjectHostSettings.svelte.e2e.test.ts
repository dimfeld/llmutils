import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import { removeProjectHostLocation, setUpProjectOnHost } from '#lib/remote/project_hosts.remote.js';
import type { ProjectHostLocationView, ProjectHostView } from '#lib/types/project_hosts.js';
import { providerOptionValue } from '#lib/utils/launch_target.js';
import ProjectHostSettings from './ProjectHostSettings.svelte';

vi.mock('#lib/remote/project_hosts.remote.js', () => ({
  removeProjectHostLocation: vi.fn(async () => {}),
  setUpProjectOnHost: vi.fn(),
}));
vi.mock('#lib/remote/chat_launch.remote.js', () => ({
  listHostDirectories: vi.fn(async () => ({ parent: null, entries: [] })),
  getRecentDirectories: vi.fn(async () => []),
}));

const hosts: ProjectHostView[] = [
  { hostId: 'server-node', name: 'main', kind: 'server', state: 'online', location: null },
  { hostId: 'laptop', name: 'My laptop', kind: 'runner', state: 'online', location: null },
  { hostId: 'old', name: 'Old desktop', kind: 'runner', state: 'revoked', location: null },
];
const failedLaptop: ProjectHostLocationView = {
  hostId: 'laptop',
  path: '/Users/me/app',
  state: 'failed',
  error: 'Clone failed',
};

function withLocations(...locations: ProjectHostLocationView[]): ProjectHostView[] {
  return hosts.map((host) => ({
    ...host,
    location: locations.find((location) => location.hostId === host.hostId) ?? null,
  }));
}

const modeSelect = page.getByRole('combobox', { name: 'Host Policy' });
const hostSelect = page.getByRole('combobox', { name: 'Policy Host' });
const warning = page.getByRole('status');

function renderSettings(
  options: {
    mode?: string;
    hostId?: string;
    hosts?: ProjectHostView[];
    primaryWorkspacePath?: string | null;
  } = {}
): void {
  render(ProjectHostSettings, {
    props: {
      mode: (options.mode ?? 'any') as 'any',
      target: options.hostId ?? '',
      tagHostRules: [],
      knownTags: [],
      projectHosts: {
        projectId: 7,
        projectKind: 'repository',
        hasRemote: true,
        providers: [],
        primaryWorkspacePath:
          options.primaryWorkspacePath === undefined ? '/srv/app' : options.primaryWorkspacePath,
        hosts: options.hosts ?? hosts,
      },
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ProjectHostSettings', () => {
  test('shows the host select only for default and required', async () => {
    renderSettings();
    await expect.element(modeSelect).toHaveValue('any');
    expect(hostSelect.elements()).toHaveLength(0);

    await modeSelect.selectOptions('default');
    // No host is chosen yet, and the first host is not shown as the choice.
    await expect.element(hostSelect).toHaveValue('');
    await expect
      .element(hostSelect.getByRole('option', { name: 'Old desktop (revoked)' }))
      .toBeInTheDocument();
    await modeSelect.selectOptions('required');
    await expect.element(hostSelect).toBeVisible();
    await modeSelect.selectOptions('any');
    expect(hostSelect.elements()).toHaveLength(0);
  });

  test('lists the server location and the runner locations with state and error', async () => {
    renderSettings({
      hosts: withLocations(failedLaptop, {
        hostId: 'old',
        path: '/home/me/app',
        state: 'ready',
        error: null,
      }),
    });
    const items = page.getByRole('listitem');
    await expect.element(items.nth(0)).toHaveTextContent('Server: /srv/app');
    await expect
      .element(items.nth(1))
      .toHaveTextContent('My laptop: /Users/me/app (Failed) Clone failed');
    await expect.element(items.nth(2)).toHaveTextContent('Old desktop: /home/me/app (Ready)');
    expect(page.getByRole('textbox').elements()).toHaveLength(0);
  });

  test('warns when the policy names a host that does not exist', async () => {
    renderSettings({ mode: 'required', hostId: 'removed' });
    await expect
      .element(warning)
      .toHaveTextContent('The policy names host removed, which does not exist.');
    await expect.element(hostSelect).toHaveValue('removed');
  });

  test('warns when the policy host has no ready location', async () => {
    renderSettings({ mode: 'default', hostId: 'laptop', hosts: withLocations(failedLaptop) });
    await expect
      .element(warning)
      .toHaveTextContent('Host My laptop has no ready location of this project.');
    // The primary workspace is the location of the server host.
    await hostSelect.selectOptions('server-node');
    expect(warning.elements()).toHaveLength(0);
  });

  test('warns when the policy names the server and the project is not on the server', async () => {
    renderSettings({ mode: 'required', hostId: 'server-node', primaryWorkspacePath: null });
    await expect.element(warning).toHaveTextContent('Host main has no ready location');
    await expect.element(page.getByText('No location on the server')).toBeVisible();
  });

  test('the server has no actions, and each runner host has the actions of its state', async () => {
    renderSettings({
      hosts: [
        ...withLocations({ hostId: 'laptop', path: '', state: 'setting_up', error: null }),
        { hostId: 'desk', name: 'Desk', kind: 'runner', state: 'offline', location: null },
        {
          hostId: 'nas',
          name: 'NAS',
          kind: 'runner',
          state: 'online',
          location: { hostId: 'nas', path: '', state: 'failed', error: 'No access' },
        },
      ],
    });
    const items = page.getByRole('listitem');
    await expect.element(items).toHaveLength(5);
    expect(items.nth(0).getByRole('button').elements()).toHaveLength(0);

    // A setup without a known path shows only the state. It can be removed when it is stale.
    await expect.element(items.nth(1)).toHaveTextContent('My laptop: Setting up Remove');
    expect(page.getByRole('button', { name: 'Set up on My laptop' }).elements()).toHaveLength(0);

    await expect.element(items.nth(2)).toHaveTextContent('The token of the host was revoked.');
    await expect
      .element(page.getByRole('button', { name: 'Set up on Old desktop' }))
      .toBeDisabled();
    await expect
      .element(items.nth(3))
      .toHaveTextContent('Desk: Not on this host The host is offline.');
    await expect.element(page.getByRole('button', { name: 'Set up on Desk' })).toBeDisabled();
    expect(page.getByRole('button', { name: 'Remove from Desk' }).elements()).toHaveLength(0);

    await expect.element(items.nth(4)).toHaveTextContent('NAS: Failed No access');
    await expect.element(page.getByRole('button', { name: 'Set up on NAS' })).toBeEnabled();
    await expect.element(page.getByRole('button', { name: 'Remove from NAS' })).toBeEnabled();
  });

  test('adds, orders, and removes tag rules', async () => {
    renderSettings();
    const tag = page.getByLabelText('Tag of the new rule');
    const host = page.getByLabelText('Host of the new rule');
    const add = page.getByRole('button', { name: 'Add rule' });
    const rules = page.getByRole('list', { name: 'Tag Rules' }).getByRole('listitem');

    await tag.fill(' GPU ');
    await host.selectOptions('laptop');
    await add.click();
    await tag.fill('ios');
    await host.selectOptions('server-node');
    await add.click();
    await expect.element(rules.nth(0)).toHaveTextContent('gpu → My laptop');
    await expect.element(rules.nth(1)).toHaveTextContent('ios → main');

    await tag.fill('gpu');
    await host.selectOptions('server-node');
    await expect.element(add).toBeDisabled();

    await page.getByRole('button', { name: 'Move rule ios up' }).click();
    await expect.element(rules.nth(0)).toHaveTextContent('ios → main');
    await page.getByRole('button', { name: 'Remove rule ios' }).click();
    await expect.element(rules).toHaveLength(1);
    await expect.element(rules.nth(0)).toHaveTextContent('gpu → My laptop');
  });

  test('Set up opens the setup dialog for the host', async () => {
    vi.mocked(setUpProjectOnHost).mockResolvedValue({
      location: { hostId: 'laptop', path: '/Users/me/app', state: 'ready', error: null },
    });
    renderSettings();
    await page.getByRole('button', { name: 'Set up on My laptop' }).click();
    const dialog = page.getByRole('dialog', { name: 'Set up on My laptop' });
    await dialog.getByRole('button', { name: 'Set up' }).click();
    expect(setUpProjectOnHost).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 7, hostId: 'laptop', method: 'clone' })
    );
    await expect.element(dialog.getByText('/Users/me/app')).toBeVisible();
  });

  test('Remove asks first, and shows an error', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderSettings({ hosts: withLocations(failedLaptop) });
    const remove = page.getByRole('button', { name: 'Remove from My laptop' });
    await remove.click();
    expect(confirm.mock.calls[0][0]).toContain('The files on the host are not deleted.');
    expect(removeProjectHostLocation).not.toHaveBeenCalled();

    confirm.mockReturnValue(true);
    vi.mocked(removeProjectHostLocation).mockRejectedValueOnce(new Error('A setup is in progress'));
    await remove.click();
    expect(removeProjectHostLocation).toHaveBeenCalledWith({ projectId: 7, hostId: 'laptop' });
    await expect.element(page.getByRole('alert')).toHaveTextContent('A setup is in progress');
  });
});

describe('ProjectHostSettings managed machines', () => {
  function renderPolicy(projectAvailable: boolean): void {
    render(ProjectHostSettings, {
      props: {
        mode: 'default',
        target: providerOptionValue('sprites'),
        tagHostRules: [],
        knownTags: [],
        projectHosts: {
          projectId: 7,
          projectKind: 'repository',
          hasRemote: true,
          providers: [
            {
              provider: 'sprites',
              label: 'Sprites 2',
              projectAvailable,
              unavailableReason: projectAvailable ? undefined : 'Not enabled',
              limits: { idleMinutes: 10, sleepRetentionHours: 24, maxActiveMachines: 2 },
            },
          ],
          primaryWorkspacePath: '/srv/app',
          hosts,
        },
      },
    });
  }

  test('shows the cost of a provider policy', async () => {
    renderPolicy(true);
    await expect.element(page.getByText(/a machine that Sprites 2 bills/)).toBeVisible();
    expect(warning.elements()).toHaveLength(0);
  });

  test('warns when the provider cannot be used now', async () => {
    renderPolicy(false);
    await expect.element(warning).toHaveTextContent('Sprites 2 cannot be used now: Not enabled');
  });

  test('asks for a repair of an invalid stored policy and does not show it as any', async () => {
    renderSettings({ mode: 'invalid' });
    await expect.element(modeSelect).toHaveValue('invalid');
    await expect.element(warning).toBeVisible();
  });
});
