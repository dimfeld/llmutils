import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

vi.mock('$app/navigation', () => ({
  goto: vi.fn(() => Promise.resolve()),
}));

vi.mock('#lib/remote/projects.remote.js', () => ({
  detectNewProject: vi.fn(),
  createProject: vi.fn(),
}));

vi.mock('#lib/remote/chat_launch.remote.js', () => ({
  listHostDirectories: vi.fn(async () => ({ parent: '/', entries: [] })),
  getRecentDirectories: vi.fn(async () => []),
}));

vi.mock('#lib/remote/hosts.remote.js', () => ({ listHostsWithStatus: vi.fn() }));

const listeners = new Set<(eventName: string) => void>();
vi.mock('#lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => ({
    onEvent: (listener: (eventName: string) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  }),
}));

import { goto } from '$app/navigation';
import { listHostsWithStatus } from '#lib/remote/hosts.remote.js';
import { listHostDirectories } from '#lib/remote/chat_launch.remote.js';
import { createProject, detectNewProject } from '#lib/remote/projects.remote.js';
import type { NewProjectDetection } from '#lib/remote/projects.remote.js';
import type { HostState } from '#lib/types/host.js';
import { SvelteMap } from 'svelte/reactivity';
import NewProjectForm from './NewProjectForm.svelte';

type HostEntry = { hostId: string; name: string; kind: 'server' | 'runner'; state: HostState };

/** The host list of the query. A change of the map updates the form, as a refresh does. */
const queryData = new SvelteMap<'hosts', HostEntry[]>();
const refresh = vi.fn(async () => {});

function setLaptopState(state: HostState): void {
  queryData.set('hosts', [
    { hostId: 'laptop', name: 'Laptop', kind: 'runner', state },
    { hostId: 'server-node', name: 'main', kind: 'server', state: 'online' },
    { hostId: 'old', name: 'Old', kind: 'runner', state: 'revoked' },
    { hostId: 'new', name: 'New', kind: 'runner', state: 'never_connected' },
  ]);
}

const hostSelect = page.getByLabelText('Host', { exact: true });
const checkButton = page.getByRole('button', { name: 'Check', exact: true });
const createButton = page.getByRole('button', { name: 'Create project' });
const directoryInput = page.getByRole('combobox', { name: 'Directory' });

function detection(overrides: Partial<NewProjectDetection> = {}): NewProjectDetection {
  return {
    source: 'local',
    kind: 'repository',
    repositoryId: 'github.com__acme__app',
    remoteUrl: 'git@github.com:acme/app.git',
    gitRoot: '/src/app',
    targetDirectory: '/src/app',
    pathExists: true,
    insideGitRepository: false,
    suggestedName: 'acme/app',
    existingProject: null,
    action: 'create',
    conflictingProject: null,
    problems: [],
    ...overrides,
  };
}

async function detectLocal(path: string): Promise<void> {
  await directoryInput.fill(path);
  await page.getByRole('button', { name: 'Check', exact: true }).click();
}

beforeEach(() => {
  vi.clearAllMocks();
  setLaptopState('online');
  vi.mocked(listHostsWithStatus).mockImplementation(
    () =>
      ({
        get current() {
          return queryData.get('hosts');
        },
        refresh,
      }) as unknown as ReturnType<typeof listHostsWithStatus>
  );
});

describe('NewProjectForm', () => {
  test('detects a local repository, shows the values, and creates the project', async () => {
    vi.mocked(detectNewProject).mockResolvedValue(detection() as never);
    vi.mocked(createProject).mockResolvedValue({
      projectId: 12,
      displayName: 'App',
      action: 'create',
    } as never);
    render(NewProjectForm);

    await detectLocal('/src/app');

    expect(detectNewProject).toHaveBeenCalledWith({ source: 'local', path: '/src/app' });
    await expect.element(page.getByText('github.com__acme__app')).toBeVisible();
    await expect.element(page.getByText('git@github.com:acme/app.git')).toBeVisible();
    await expect.element(page.getByLabelText('Name')).toHaveValue('acme/app');

    await page.getByLabelText('Name').fill('App');
    await page.getByRole('button', { name: 'Create project' }).click();

    await vi.waitFor(() => {
      expect(createProject).toHaveBeenCalledWith({
        source: 'local',
        path: '/src/app',
        name: 'App',
      });
      expect(goto).toHaveBeenCalledWith('/projects/12/sessions', { refreshAll: true });
    });
  });

  test('the project agent is on by default, and the user can turn it off', async () => {
    vi.mocked(detectNewProject).mockResolvedValue(detection() as never);
    vi.mocked(createProject).mockResolvedValue({
      projectId: 12,
      displayName: 'App',
      action: 'create',
    } as never);
    render(NewProjectForm);

    await detectLocal('/src/app');
    const checkbox = page.getByRole('checkbox', { name: 'Enable the project agent' });
    await expect.element(checkbox).toBeChecked();
    await checkbox.click();
    await createButton.click();

    await vi.waitFor(() => {
      expect(createProject).toHaveBeenCalledWith(expect.objectContaining({ projectAgent: false }));
    });
  });

  test('a blocking problem disables the create and links to the existing project', async () => {
    vi.mocked(detectNewProject).mockResolvedValue(
      detection({
        action: 'refuse',
        problems: ['A project already exists for this location: "App" (ID 3, x)'],
        existingProject: {
          id: 3,
          uuid: 'u',
          repositoryId: 'github.com__acme__app',
          name: 'App',
          origin: 'created',
          displayName: 'App',
        },
      }) as never
    );
    render(NewProjectForm);

    await detectLocal('/src/app');

    await expect
      .element(page.getByText('A project already exists for this location'))
      .toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Create project' })).toBeDisabled();
    await expect
      .element(page.getByRole('link', { name: 'Open App' }))
      .toHaveAttribute('href', '/projects/3/sessions');
  });

  test('a create error shows on the page and the form stays on the confirm step', async () => {
    vi.mocked(detectNewProject).mockResolvedValue(detection() as never);
    vi.mocked(createProject).mockRejectedValue({
      status: 400,
      body: { message: 'The project name "notes" is in use by project "Notes" (ID 1, x).' },
    });
    render(NewProjectForm);

    await detectLocal('/src/app');
    await page.getByRole('button', { name: 'Create project' }).click();

    await expect.element(page.getByText('The project name "notes" is in use')).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Create project' })).toBeEnabled();
    expect(goto).not.toHaveBeenCalled();
  });

  test('Git URL: a changed target directory needs a new check before the create', async () => {
    vi.mocked(detectNewProject).mockImplementation((async (request: { directory?: string }) =>
      detection({
        source: 'git-url',
        gitRoot: request.directory ?? '/data/projects/app',
        targetDirectory: request.directory ?? '/data/projects/app',
        pathExists: false,
      })) as never);
    render(NewProjectForm);

    await page.getByRole('radio', { name: 'Git URL' }).click();
    await page.getByRole('textbox', { name: 'Git URL' }).fill('git@github.com:acme/app.git');
    await page.getByRole('button', { name: 'Check', exact: true }).click();

    const target = directoryInput;
    await expect.element(target).toHaveValue('/data/projects/app');
    await target.fill('/clones/app');
    await expect.element(page.getByRole('button', { name: 'Create project' })).toBeDisabled();

    await page.getByRole('button', { name: 'Check again' }).click();
    await vi.waitFor(() => {
      expect(detectNewProject).toHaveBeenLastCalledWith({
        source: 'git-url',
        url: 'git@github.com:acme/app.git',
        directory: '/clones/app',
      });
    });
    await expect.element(page.getByRole('button', { name: 'Create project' })).toBeEnabled();
  });

  test('the server is preselected and first, also without a host list', async () => {
    queryData.delete('hosts');
    vi.mocked(detectNewProject).mockResolvedValue(detection() as never);
    render(NewProjectForm);
    await expect.element(hostSelect).toHaveValue('');
    await expect.element(page.getByRole('option')).toHaveTextContent('Server (server)');

    setLaptopState('online');
    await expect.element(page.getByRole('option').first()).toHaveTextContent('main (server)');
    await expect.element(hostSelect).toHaveValue('');

    await detectLocal('/src/app');
    await expect.element(createButton).toBeEnabled();
    await expect.element(page.getByText('Host policy')).not.toBeInTheDocument();
  });

  test('a runner host is in the requests, with the required policy', async () => {
    vi.mocked(detectNewProject).mockResolvedValue(detection() as never);
    vi.mocked(createProject).mockResolvedValue({
      projectId: 12,
      displayName: 'App',
      action: 'create',
    } as never);
    render(NewProjectForm);
    await hostSelect.selectOptions('laptop');
    await expect.element(page.getByText('A Git or jj checkout on Laptop.')).toBeVisible();
    await detectLocal('/src/app');
    expect(detectNewProject).toHaveBeenCalledWith({
      source: 'local',
      path: '/src/app',
      hostId: 'laptop',
    });
    await vi.waitFor(() => {
      expect(listHostDirectories).toHaveBeenCalledWith(
        expect.objectContaining({ hostId: 'laptop' })
      );
    });

    await expect.element(page.getByRole('radio', { name: 'Required' })).toBeChecked();
    await expect
      .element(page.getByText('The project has no location on the server.'))
      .toBeVisible();
    await createButton.click();
    await vi.waitFor(() => {
      expect(createProject).toHaveBeenCalledWith({
        source: 'local',
        path: '/src/app',
        hostId: 'laptop',
        name: 'acme/app',
        hostPolicy: { mode: 'required', hostId: 'laptop' },
      });
    });
  });

  test('Git URL on a runner host: a cleared target needs a new check and keeps the policy', async () => {
    vi.mocked(detectNewProject).mockImplementation((async (request: { directory?: string }) =>
      detection({
        source: 'git-url',
        gitRoot: request.directory ?? null,
        targetDirectory: request.directory ?? '',
        pathExists: false,
      })) as never);
    render(NewProjectForm);
    await hostSelect.selectOptions('laptop');
    await page.getByRole('radio', { name: 'Git URL' }).click();
    await page.getByRole('textbox', { name: 'Git URL' }).fill('git@github.com:acme/app.git');
    await directoryInput.fill('/clones/app');
    await checkButton.click();

    await page.getByRole('radio', { name: 'Default' }).click();
    await directoryInput.fill('');
    await expect.element(createButton).toBeDisabled();
    await page.getByRole('button', { name: 'Check again' }).click();
    await vi.waitFor(() => {
      expect(detectNewProject).toHaveBeenLastCalledWith({
        source: 'git-url',
        url: 'git@github.com:acme/app.git',
        hostId: 'laptop',
      });
    });
    await expect.element(page.getByText('Default directory on the host')).toBeVisible();

    await createButton.click();
    await vi.waitFor(() => {
      expect(createProject).toHaveBeenCalledWith({
        source: 'git-url',
        url: 'git@github.com:acme/app.git',
        hostId: 'laptop',
        name: 'acme/app',
        hostPolicy: { mode: 'default', hostId: 'laptop' },
      });
    });
  });

  test('hosts that are not online cannot be selected', async () => {
    setLaptopState('offline');
    render(NewProjectForm);
    for (const name of ['Laptop — Offline', 'Old — Revoked', 'New — Never connected']) {
      await expect.element(page.getByRole('option', { name })).toBeDisabled();
    }
  });

  test('a selected host that goes offline stays selected and blocks the check', async () => {
    render(NewProjectForm);
    await hostSelect.selectOptions('laptop');
    await directoryInput.fill('/src/app');
    await expect.element(checkButton).toBeEnabled();

    for (const listener of listeners) listener('host:updated');
    expect(refresh).toHaveBeenCalled();
    setLaptopState('offline');
    await expect.element(checkButton).toBeDisabled();
    await expect.element(hostSelect).toHaveValue('laptop');
    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent('Host Laptop cannot be used: Offline');
  });
});
