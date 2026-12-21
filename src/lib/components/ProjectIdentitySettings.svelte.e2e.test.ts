import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import { goto, invalidateAll } from '$app/navigation';
import {
  adoptProject,
  archiveProject,
  deleteProject,
  getProjectDeleteSummary,
  unarchiveProject,
  updateProjectMetadata,
  type WebProjectDeleteSummary,
} from '$lib/remote/projects.remote.js';
import ProjectIdentitySettings, { type ProjectIdentity } from './ProjectIdentitySettings.svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn(), invalidateAll: vi.fn() }));
vi.mock('$lib/remote/projects.remote.js', () => ({
  updateProjectMetadata: vi.fn(),
  archiveProject: vi.fn(),
  unarchiveProject: vi.fn(),
  adoptProject: vi.fn(),
  deleteProject: vi.fn(),
  getProjectDeleteSummary: vi.fn(),
}));

const summary: WebProjectDeleteSummary = {
  projectId: 7,
  displayName: 'App',
  repositoryId: 'github.com__acme__app',
  plans: 3,
  tasks: 11,
  workspaces: 2,
  permissions: 1,
  reviews: 0,
  prStatuses: 0,
  settings: 4,
  scheduledTasks: 5,
  jobs: 0,
  inboxItems: 0,
  proofRuns: 0,
  correctionRuns: 0,
  otherRecords: 0,
  filesKept: true,
};

function project(overrides: Partial<ProjectIdentity> = {}): ProjectIdentity {
  return {
    id: 7,
    name: 'App',
    description: null,
    displayName: 'App',
    origin: 'created',
    archivedAt: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getProjectDeleteSummary).mockImplementation(
    () => ({ current: summary }) as unknown as ReturnType<typeof getProjectDeleteSummary>
  );
  vi.mocked(deleteProject).mockResolvedValue({ projectId: 7 } as never);
});

describe('ProjectIdentitySettings', () => {
  test('the delete dialog shows the summary, and Cancel deletes nothing', async () => {
    render(ProjectIdentitySettings, { props: { project: project() } });
    await page.getByRole('button', { name: 'Delete project' }).click();

    const dialog = page.getByRole('dialog');
    await expect.element(dialog).toBeVisible();
    expect(getProjectDeleteSummary).toHaveBeenCalledWith({ projectId: 7 });
    const list = page.getByTestId('delete-summary');
    await expect.element(list).toHaveTextContent(/Plans\s*3/);
    await expect.element(list).toHaveTextContent(/Tasks\s*11/);
    await expect.element(list).toHaveTextContent(/Scheduled tasks\s*5/);
    await expect.element(dialog).toHaveTextContent('Files on disk');
    await expect.element(dialog).toHaveTextContent('are kept');

    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect.poll(() => page.getByRole('dialog').elements()).toHaveLength(0);
    expect(deleteProject).not.toHaveBeenCalled();
    expect(goto).not.toHaveBeenCalled();
  });

  test('confirming the delete deletes the project and goes to all sessions', async () => {
    render(ProjectIdentitySettings, { props: { project: project() } });
    await page.getByRole('button', { name: 'Delete project' }).click();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();

    await vi.waitFor(() =>
      expect(goto).toHaveBeenCalledWith('/projects/all/sessions', { invalidateAll: true })
    );
    expect(deleteProject).toHaveBeenCalledWith({ projectId: 7 });
  });

  test('a failed name save shows the server error', async () => {
    vi.mocked(updateProjectMetadata).mockRejectedValue({
      status: 400,
      body: { message: 'Project name "Notes" is already in use by project 3.' },
    });
    render(ProjectIdentitySettings, { props: { project: project() } });

    await page.getByLabelText('Name').fill('notes');
    await page.getByRole('button', { name: 'Save Name and Description' }).click();

    expect(updateProjectMetadata).toHaveBeenCalledWith({ projectId: 7, name: 'notes' });
    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent('Project name "Notes" is already in use by project 3.');
    expect(invalidateAll).not.toHaveBeenCalled();
  });

  test('a description save sends only the description and reloads', async () => {
    vi.mocked(updateProjectMetadata).mockResolvedValue({} as never);
    render(ProjectIdentitySettings, { props: { project: project() } });

    await page.getByLabelText('Description').fill('The app');
    await page.getByRole('button', { name: 'Save Name and Description' }).click();

    expect(updateProjectMetadata).toHaveBeenCalledWith({ projectId: 7, description: 'The app' });
    await vi.waitFor(() => expect(invalidateAll).toHaveBeenCalled());
  });

  test('shows Archive, Unarchive, and Adopt for the project state', async () => {
    vi.mocked(archiveProject).mockResolvedValue({} as never);
    vi.mocked(unarchiveProject).mockResolvedValue({} as never);
    vi.mocked(adoptProject).mockResolvedValue({} as never);

    const { rerender } = render(ProjectIdentitySettings, { props: { project: project() } });
    expect(page.getByRole('button', { name: 'Adopt' }).elements()).toHaveLength(0);
    await page.getByRole('button', { name: 'Archive' }).click();
    expect(archiveProject).toHaveBeenCalledWith({ projectId: 7 });
    await vi.waitFor(() => expect(invalidateAll).toHaveBeenCalledTimes(1));

    await rerender({
      project: project({ origin: 'discovered', archivedAt: '2026-12-01T00:00:00.000Z' }),
    });
    await page.getByRole('button', { name: 'Unarchive' }).click();
    expect(unarchiveProject).toHaveBeenCalledWith({ projectId: 7 });
    await page.getByRole('button', { name: 'Adopt' }).click();
    expect(adoptProject).toHaveBeenCalledWith({ projectId: 7 });
  });
});
