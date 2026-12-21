import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import ProjectHostSettings, {
  type ProjectSettingsHost,
  type ProjectSettingsLocation,
} from './ProjectHostSettings.svelte';

const hosts: ProjectSettingsHost[] = [
  { hostId: 'server-node', name: 'main', kind: 'server', revoked: false },
  { hostId: 'laptop', name: 'My laptop', kind: 'runner', revoked: false },
  { hostId: 'old', name: 'Old desktop', kind: 'runner', revoked: true },
];
const failedLaptop: ProjectSettingsLocation = {
  hostId: 'laptop',
  path: '/Users/me/app',
  state: 'failed',
  error: 'Clone failed',
};

const modeSelect = page.getByRole('combobox', { name: 'Host Policy' });
const hostSelect = page.getByRole('combobox', { name: 'Policy Host' });
const warning = page.getByRole('status');

function renderSettings(props: Record<string, unknown> = {}): void {
  render(ProjectHostSettings, {
    props: {
      mode: 'any',
      hostId: '',
      hosts,
      locations: [],
      primaryWorkspacePath: '/srv/app',
      ...props,
    },
  });
}

describe('ProjectHostSettings', () => {
  test('shows the host select only for default and required', async () => {
    renderSettings();
    await expect.element(modeSelect).toHaveValue('any');
    expect(hostSelect.elements()).toHaveLength(0);

    await modeSelect.selectOptions('default');
    // No host is chosen yet, and the first host is not shown as the choice.
    await expect.element(hostSelect).toHaveValue('');
    await expect
      .element(page.getByRole('option', { name: 'Old desktop (revoked)' }))
      .toBeInTheDocument();
    await modeSelect.selectOptions('required');
    await expect.element(hostSelect).toBeVisible();
    await modeSelect.selectOptions('any');
    expect(hostSelect.elements()).toHaveLength(0);
  });

  test('lists the server location and the runner locations with state and error', async () => {
    renderSettings({
      locations: [
        failedLaptop,
        { hostId: 'old', path: '/home/me/app', state: 'ready', error: null },
      ],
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
    renderSettings({ mode: 'default', hostId: 'laptop', locations: [failedLaptop] });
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
});
