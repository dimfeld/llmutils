import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import { invalidateAll } from '$app/navigation';
import { updateProjectSetting } from '$lib/remote/project_settings.remote.js';
import {
  adoptProject,
  deleteProject,
  getProjectDeleteSummary,
  unarchiveProject,
  type WebProjectDeleteSummary,
} from '$lib/remote/projects.remote.js';
import type { ProjectWithMetadata } from '$lib/server/db_queries.js';
import ProjectsManager from './ProjectsManager.svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn(), invalidateAll: vi.fn() }));
vi.mock('$lib/remote/project_settings.remote.js', () => ({ updateProjectSetting: vi.fn() }));
vi.mock('$lib/remote/projects.remote.js', () => ({
  adoptProject: vi.fn(),
  unarchiveProject: vi.fn(),
  deleteProject: vi.fn(),
  getProjectDeleteSummary: vi.fn(),
}));

function project(
  id: number,
  displayName: string,
  origin: ProjectWithMetadata['origin'],
  archivedAt: string | null = null
): ProjectWithMetadata {
  return {
    id,
    displayName,
    name: displayName,
    origin,
    archivedAt,
    planCount: 0,
    sidebarVisibility: 'auto',
    featured: true,
  } as ProjectWithMetadata;
}

const projects = [
  project(1, 'Active app', 'created'),
  project(2, 'Found dir', 'discovered'),
  project(3, 'Old app', 'created', '2026-12-01T00:00:00.000Z'),
];

function section(name: string) {
  return page.getByRole('region', { name });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(adoptProject).mockResolvedValue({} as never);
  vi.mocked(unarchiveProject).mockResolvedValue({} as never);
  vi.mocked(updateProjectSetting).mockResolvedValue({} as never);
  vi.mocked(deleteProject).mockResolvedValue({ projectId: 2 } as never);
  vi.mocked(getProjectDeleteSummary).mockImplementation(
    ({ projectId }) =>
      ({
        current: { projectId, displayName: 'Found dir', plans: 0 } as WebProjectDeleteSummary,
      }) as unknown as ReturnType<typeof getProjectDeleteSummary>
  );
});

describe('ProjectsManager', () => {
  test('each section shows its projects and actions', async () => {
    render(ProjectsManager, { props: { projects, revisions: {} } });

    const active = section('Active');
    await expect.element(active).toHaveTextContent('Active app');
    await expect
      .element(active.getByRole('radiogroup', { name: 'Sidebar visibility for Active app' }))
      .toBeVisible();
    expect(active.getByRole('button', { name: /Delete|Adopt|Unarchive/ }).elements()).toEqual([]);

    const discovered = section('Discovered');
    await expect.element(discovered).toHaveTextContent('Found dir');
    await expect.element(discovered.getByRole('button', { name: 'Adopt Found dir' })).toBeVisible();
    await expect
      .element(discovered.getByRole('button', { name: 'Delete Found dir' }))
      .toBeVisible();

    const archived = section('Archived');
    await expect.element(archived).toHaveTextContent('Old app');
    await expect.element(archived.getByRole('button', { name: 'Unarchive Old app' })).toBeVisible();
    await expect.element(archived.getByRole('button', { name: 'Delete Old app' })).toBeVisible();
  });

  test('hides the Discovered and Archived sections when they are empty', async () => {
    render(ProjectsManager, { props: { projects: [projects[0]], revisions: {} } });
    await expect.element(section('Active')).toBeVisible();
    expect(section('Discovered').elements()).toHaveLength(0);
    expect(section('Archived').elements()).toHaveLength(0);
  });

  test('Adopt and Unarchive call the server and reload', async () => {
    render(ProjectsManager, { props: { projects, revisions: {} } });

    await page.getByRole('button', { name: 'Adopt Found dir' }).click();
    expect(adoptProject).toHaveBeenCalledWith({ projectId: 2 });
    await vi.waitFor(() => expect(invalidateAll).toHaveBeenCalledTimes(1));

    await page.getByRole('button', { name: 'Unarchive Old app' }).click();
    expect(unarchiveProject).toHaveBeenCalledWith({ projectId: 3 });
    await vi.waitFor(() => expect(invalidateAll).toHaveBeenCalledTimes(2));
  });

  test('a failed action shows the error', async () => {
    vi.mocked(adoptProject).mockRejectedValue({
      status: 400,
      body: { message: 'Project name "Found dir" is already in use by project 9.' },
    });
    render(ProjectsManager, { props: { projects, revisions: {} } });

    await page.getByRole('button', { name: 'Adopt Found dir' }).click();
    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent('Could not update Found dir: Project name "Found dir" is already in use');
    expect(invalidateAll).not.toHaveBeenCalled();
  });

  test('Delete asks for confirmation and then reloads the list', async () => {
    render(ProjectsManager, { props: { projects, revisions: {} } });

    await page.getByRole('button', { name: 'Delete Found dir' }).click();
    await expect.element(page.getByRole('dialog')).toHaveTextContent('Delete project Found dir?');
    expect(getProjectDeleteSummary).toHaveBeenCalledWith({ projectId: 2 });
    expect(deleteProject).not.toHaveBeenCalled();

    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    expect(deleteProject).toHaveBeenCalledWith({ projectId: 2 });
    await vi.waitFor(() => expect(invalidateAll).toHaveBeenCalled());
  });

  test('the visibility control saves the setting with its revision', async () => {
    render(ProjectsManager, { props: { projects, revisions: { '1': 4 } } });

    await page.getByRole('radio', { name: 'Always hide' }).click();
    expect(updateProjectSetting).toHaveBeenCalledWith({
      projectId: 1,
      setting: 'sidebarVisibility',
      value: 'hide',
      baseRevision: 4,
    });
    await vi.waitFor(() => expect(invalidateAll).toHaveBeenCalled());
  });
});
