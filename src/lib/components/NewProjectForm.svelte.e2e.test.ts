import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

vi.mock('$app/navigation', () => ({
  goto: vi.fn(() => Promise.resolve()),
}));

vi.mock('$lib/remote/projects.remote.js', () => ({
  detectNewProject: vi.fn(),
  createProject: vi.fn(),
}));

vi.mock('$lib/remote/chat_launch.remote.js', () => ({
  listHostDirectories: vi.fn(async () => ({ parent: '/', entries: [] })),
  getRecentDirectories: vi.fn(async () => []),
}));

import { goto } from '$app/navigation';
import { createProject, detectNewProject } from '$lib/remote/projects.remote.js';
import type { NewProjectDetection } from '$lib/remote/projects.remote.js';
import NewProjectForm from './NewProjectForm.svelte';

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
  await page.getByRole('combobox').fill(path);
  await page.getByRole('button', { name: 'Check', exact: true }).click();
}

beforeEach(() => {
  vi.clearAllMocks();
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
      expect(goto).toHaveBeenCalledWith('/projects/12/sessions', { invalidateAll: true });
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

    const target = page.getByRole('combobox');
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
});
