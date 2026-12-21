import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import { invalidateAll } from '$app/navigation';
import { updateProjectSettings } from '$lib/remote/project_settings.remote.js';
import SettingsPage from './+page.svelte';

vi.mock('$app/navigation', () => ({
  goto: vi.fn(),
  invalidateAll: vi.fn(async () => {}),
  afterNavigate: vi.fn(),
}));
vi.mock('$lib/remote/project_settings.remote.js', () => ({
  updateProjectSettings: vi.fn(async () => {}),
}));
vi.mock('$lib/remote/projects.remote.js', () => ({
  updateProjectMetadata: vi.fn(),
  archiveProject: vi.fn(),
  unarchiveProject: vi.fn(),
  adoptProject: vi.fn(),
  deleteProject: vi.fn(),
  getProjectDeleteSummary: vi.fn(),
}));

type HostPolicyData = { mode: 'any' } | { mode: 'default' | 'required'; hostId: string };

function renderPage(
  hostPolicy: HostPolicyData,
  autoRunServerOnlyHostName: string | null = null
): void {
  render(SettingsPage, {
    props: {
      data: {
        projectId: '7',
        settings: {},
        settingMetadata: hostPolicy.mode === 'any' ? {} : { hostPolicy: { revision: 3 } },
        primaryWorkspacePath: '/srv/app',
        hostPolicy,
        hosts: [
          { hostId: 'server-node', name: 'main', kind: 'server', revoked: false },
          { hostId: 'laptop', name: 'laptop', kind: 'runner', revoked: false },
        ],
        hostLocations: [],
        autoRunServerOnlyHostName,
      } as never,
    } as never,
  });
}

const modeSelect = page.getByRole('combobox', { name: 'Host Policy' });
const hostSelect = page.getByRole('combobox', { name: 'Policy Host' });
const save = page.getByRole('button', { name: 'Save Settings' });

beforeEach(() => {
  vi.clearAllMocks();
});

describe('project settings page host policy', () => {
  test('refuses a policy without a host, then saves it with the chosen host', async () => {
    renderPage({ mode: 'any' });
    await expect.element(save).toBeDisabled();
    await modeSelect.selectOptions('default');
    await save.click();
    await expect.element(page.getByText('Choose a host for the host policy.')).toBeVisible();
    expect(updateProjectSettings).not.toHaveBeenCalled();

    await hostSelect.selectOptions('laptop');
    await save.click();
    expect(updateProjectSettings).toHaveBeenCalledWith({
      projectId: 7,
      settings: [
        { setting: 'hostPolicy', value: { mode: 'default', hostId: 'laptop' }, baseRevision: 0 },
      ],
    });
    await vi.waitFor(() => expect(invalidateAll).toHaveBeenCalled());
  });

  test('clears the setting for any', async () => {
    renderPage({ mode: 'default', hostId: 'laptop' });
    await modeSelect.selectOptions('any');
    await save.click();
    expect(updateProjectSettings).toHaveBeenCalledWith({
      projectId: 7,
      settings: [{ setting: 'hostPolicy', value: '', baseRevision: 3 }],
    });
  });

  test('a policy for a removed host does not block other settings', async () => {
    renderPage({ mode: 'required', hostId: 'removed' });
    await expect.element(hostSelect).toHaveValue('removed');
    await page.getByLabelText('Branch Prefix').fill('di/');
    await save.click();
    expect(updateProjectSettings).toHaveBeenCalledWith({
      projectId: 7,
      settings: [{ setting: 'branchPrefix', value: 'di/', baseRevision: 0 }],
    });
  });
});

describe('project settings page automatic execution', () => {
  const note = page.getByText('Automatic execution runs only on the server for now');
  const autoRunSwitch = page.getByRole('switch', { name: 'Automatic Plan Execution' });

  test('shows the server-only note for a runner host, and keeps the switch enabled', async () => {
    renderPage({ mode: 'required', hostId: 'laptop' }, 'laptop');
    await expect.element(note).toBeVisible();
    await expect.element(autoRunSwitch).toBeEnabled();
  });

  test('shows no note without a runner host', async () => {
    renderPage({ mode: 'any' });
    await expect.element(autoRunSwitch).toBeVisible();
    await expect.element(note).not.toBeInTheDocument();
  });
});
