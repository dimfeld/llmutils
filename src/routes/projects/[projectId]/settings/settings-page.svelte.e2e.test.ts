import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { SvelteMap } from 'svelte/reactivity';

import { refreshAll } from '$app/navigation';
import { updateProjectSettings } from '#lib/remote/project_settings.remote.js';
import { getProjectHosts } from '#lib/remote/project_hosts.remote.js';
import type { ProjectHosts } from '#lib/types/project_hosts.js';
import SettingsPage from './+page.svelte';

vi.mock('$app/navigation', () => ({
  goto: vi.fn(),
  refreshAll: vi.fn(async () => {}),
  afterNavigate: vi.fn(),
}));
vi.mock('#lib/remote/project_settings.remote.js', () => ({
  updateProjectSettings: vi.fn(async () => {}),
}));
vi.mock('#lib/remote/projects.remote.js', () => ({
  updateProjectMetadata: vi.fn(),
  archiveProject: vi.fn(),
  unarchiveProject: vi.fn(),
  adoptProject: vi.fn(),
  deleteProject: vi.fn(),
  getProjectDeleteSummary: vi.fn(),
}));

vi.mock('#lib/remote/chat_launch.remote.js', () => ({
  listHostDirectories: vi.fn(async () => ({ parent: null, entries: [] })),
  getRecentDirectories: vi.fn(async () => []),
}));
vi.mock('#lib/remote/project_hosts.remote.js', () => ({
  getProjectHosts: vi.fn(),
  removeProjectHostLocation: vi.fn(),
  setUpProjectOnHost: vi.fn(),
}));

const listeners = new Set<(eventName: string) => void>();
vi.mock('#lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => ({
    onEvent: (listener: (eventName: string) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  }),
}));

/** The query data. A change of the map updates the page, as a refresh of the real query does. */
const queryData = new SvelteMap<'hosts', ProjectHosts>();
const refresh = vi.fn(async () => {});

function projectHosts(laptopPath: string | null): ProjectHosts {
  return {
    projectId: 7,
    projectKind: 'repository',
    hasRemote: true,
    providers: [],
    primaryWorkspacePath: '/srv/app',
    hosts: [
      { hostId: 'server-node', name: 'main', kind: 'server', state: 'online', location: null },
      {
        hostId: 'laptop',
        name: 'laptop',
        kind: 'runner',
        state: 'online',
        location: laptopPath
          ? { hostId: 'laptop', path: laptopPath, state: 'ready', error: null }
          : null,
      },
    ],
  };
}

type HostPolicyData = { mode: 'any' } | { mode: 'default' | 'required'; hostId: string };

function renderPage(hostPolicy: HostPolicyData): void {
  render(SettingsPage, {
    props: {
      data: {
        projectId: '7',
        settings: {},
        settingMetadata: hostPolicy.mode === 'any' ? {} : { hostPolicy: { revision: 3 } },
        hostPolicy,
        tagHostRules: [],
        knownTags: [],
        agentModelOptions: [{ provider: 'claude', model: null }],
      } as never,
    } as never,
  });
}

const modeSelect = page.getByRole('combobox', { name: 'Host Policy' });
const hostSelect = page.getByRole('combobox', { name: 'Policy Host' });
const save = page.getByRole('button', { name: 'Save Settings' });

beforeEach(() => {
  vi.clearAllMocks();
  queryData.set('hosts', projectHosts(null));
  vi.mocked(getProjectHosts).mockImplementation(
    () =>
      Object.assign(Promise.resolve(queryData.get('hosts')), { refresh }) as unknown as ReturnType<
        typeof getProjectHosts
      >
  );
});

describe('project settings page locations', () => {
  test('a host event refreshes the locations and keeps the unsaved settings', async () => {
    renderPage({ mode: 'any' });
    await page.getByLabelText('Branch Prefix').fill('di/');
    await modeSelect.selectOptions('default');
    await hostSelect.selectOptions('laptop');
    await expect.element(page.getByText('Not on this host')).toBeVisible();

    refresh.mockImplementationOnce(async () => {
      queryData.set('hosts', projectHosts('/Users/me/app'));
    });
    for (const listener of listeners) listener('host:updated');
    await expect.element(page.getByText('/Users/me/app')).toBeVisible();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refreshAll).not.toHaveBeenCalled();

    await expect.element(page.getByLabelText('Branch Prefix')).toHaveValue('di/');
    await expect.element(modeSelect).toHaveValue('default');
    await expect.element(hostSelect).toHaveValue('laptop');
  });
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
    await vi.waitFor(() => expect(refreshAll).toHaveBeenCalled());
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

describe('project settings page tag rules', () => {
  test('saves the changed rules', async () => {
    renderPage({ mode: 'any' });
    await page.getByLabelText('Tag of the new rule').fill('gpu');
    await page.getByLabelText('Host of the new rule').selectOptions('laptop');
    await page.getByRole('button', { name: 'Add rule' }).click();
    await save.click();
    expect(updateProjectSettings).toHaveBeenCalledWith({
      projectId: 7,
      settings: [
        { setting: 'tagHostRules', value: [{ tag: 'gpu', hostId: 'laptop' }], baseRevision: 0 },
      ],
    });
  });
});

describe('project settings page agent', () => {
  test('saves the switch, the default, and the events, and shows a conflict', async () => {
    vi.mocked(updateProjectSettings).mockRejectedValueOnce(new Error('The setting changed.'));
    renderPage({ mode: 'any' });
    await page.getByRole('switch', { name: 'Project Agent' }).click();
    await page
      .getByRole('combobox', { name: 'Default agent and model of the project agent' })
      .selectOptions('claude:');
    await page.getByRole('switch', { name: 'New inbox items' }).click();
    await save.click();

    await expect.element(page.getByText('The setting changed.')).toBeVisible();
    expect(updateProjectSettings).toHaveBeenCalledWith({
      projectId: 7,
      settings: [
        {
          setting: 'projectAgent',
          value: {
            enabled: true,
            provider: 'claude',
            model: null,
            events: expect.objectContaining({ inboxItems: false, sessions: true }),
          },
          baseRevision: 0,
        },
      ],
    });
  });
});
