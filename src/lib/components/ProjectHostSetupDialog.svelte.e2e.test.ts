import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import { setUpProjectOnHost } from '#lib/remote/project_hosts.remote.js';
import type { ProjectHostSetupResult } from '#lib/types/project_hosts.js';
import ProjectHostSetupDialog from './ProjectHostSetupDialog.svelte';

vi.mock('#lib/remote/project_hosts.remote.js', () => ({ setUpProjectOnHost: vi.fn() }));
vi.mock('#lib/remote/chat_launch.remote.js', () => ({
  listHostDirectories: vi.fn(async () => ({ parent: null, entries: [] })),
  getRecentDirectories: vi.fn(async () => []),
}));

const cloneMethod = page.getByRole('radio', { name: 'Clone the repository' });
const existingMethod = page.getByRole('radio', { name: 'Use an existing directory' });
const directory = page.getByRole('combobox', { name: 'Directory' });
const createDirectory = page.getByRole('checkbox', { name: /Create the directory/ });
const submit = page.getByRole('button', { name: 'Set up' });
const cancel = page.getByRole('button', { name: 'Cancel' });
const alert = page.getByRole('alert');

const ready: ProjectHostSetupResult = {
  location: { hostId: 'laptop', path: '/Users/me/app', state: 'ready', error: null },
};

function renderDialog(props: Record<string, unknown> = {}): ReturnType<typeof vi.fn> {
  const onDone = vi.fn();
  render(ProjectHostSetupDialog, {
    props: {
      projectId: 7,
      projectKind: 'repository',
      hasRemote: true,
      host: { hostId: 'laptop', name: 'My laptop' },
      open: true,
      onDone,
      ...props,
    },
  });
  return onDone;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(setUpProjectOnHost).mockResolvedValue(ready);
});

describe('ProjectHostSetupDialog', () => {
  test('does not offer a clone for a directory project, and can create the directory', async () => {
    renderDialog({ projectKind: 'directory', hasRemote: false });
    await expect.element(directory).toBeVisible();
    expect(cloneMethod.elements()).toHaveLength(0);
    await directory.fill('~/notes');
    await createDirectory.click();
    await submit.click();
    expect(setUpProjectOnHost).toHaveBeenCalledWith({
      projectId: 7,
      hostId: 'laptop',
      method: 'existing',
      path: '~/notes',
      create: true,
    });
  });

  test('does not offer a clone or a create for a repository without a remote', async () => {
    const note = 'The repository could not be compared because the project has no remote.';
    vi.mocked(setUpProjectOnHost).mockResolvedValue({ ...ready, note });
    renderDialog({ hasRemote: false });
    await expect.element(directory).toBeVisible();
    expect(cloneMethod.elements()).toHaveLength(0);
    expect(createDirectory.elements()).toHaveLength(0);

    await submit.click();
    await expect.element(alert).toHaveTextContent('Enter a directory.');
    expect(setUpProjectOnHost).not.toHaveBeenCalled();

    await directory.fill('/Users/me/app');
    await submit.click();
    await expect.element(page.getByText(note)).toBeVisible();
  });

  test('shows the progress, then the path, and calls onDone', async () => {
    let finish!: (result: ProjectHostSetupResult) => void;
    vi.mocked(setUpProjectOnHost).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }) as ReturnType<typeof setUpProjectOnHost>
    );
    const onDone = renderDialog();
    await expect.element(cloneMethod).toBeChecked();
    await submit.click();
    await expect.element(page.getByText('Cloning on My laptop...')).toBeVisible();
    await expect.element(submit).toBeDisabled();
    await expect.element(cancel).toBeDisabled();
    await expect.element(existingMethod).toBeDisabled();
    expect(onDone).not.toHaveBeenCalled();

    finish(ready);
    await expect.element(page.getByText('/Users/me/app')).toBeVisible();
    expect(onDone).toHaveBeenCalledExactlyOnceWith(ready.location);
  });

  test('a failed clone and a refusal show the error, and the user can try again', async () => {
    vi.mocked(setUpProjectOnHost).mockResolvedValueOnce({
      location: { hostId: 'laptop', path: '', state: 'failed', error: 'No access' },
    });
    const onDone = renderDialog();
    await submit.click();
    await expect.element(alert).toHaveTextContent('No access');
    await expect.element(page.getByRole('dialog')).toBeVisible();

    vi.mocked(setUpProjectOnHost).mockRejectedValueOnce({
      status: 400,
      body: { message: 'This is a different repository.' },
    });
    await existingMethod.click();
    expect(alert.elements()).toHaveLength(0);
    await directory.fill('/Users/me/other');
    await submit.click();
    await expect.element(alert).toHaveTextContent('This is a different repository.');
    expect(onDone).not.toHaveBeenCalled();

    await submit.click();
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
  });
});
