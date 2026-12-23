import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import { getRecentDirectories, listHostDirectories } from '#lib/remote/chat_launch.remote.js';
import DirectoryInput from './DirectoryInput.svelte';

vi.mock('#lib/remote/chat_launch.remote.js', () => ({
  listHostDirectories: vi.fn(),
  getRecentDirectories: vi.fn(),
}));

const input = page.getByRole('combobox', { name: 'Directory' });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getRecentDirectories).mockImplementation(async ({ hostId }) =>
    hostId === 'laptop' ? ['/Users/me/new', '/Users/me/old'] : ['/srv/server-dir']
  );
  vi.mocked(listHostDirectories).mockImplementation(async ({ input: text }) =>
    text === '/Users/me/p'
      ? { parent: '/Users/me/', entries: ['photos', 'projects'] }
      : { parent: '/Users/me/projects/', entries: ['tim'] }
  );
});

describe('DirectoryInput', () => {
  test('shows the recent directories of the host when the field is empty', async () => {
    render(DirectoryInput, { props: { hostId: 'laptop' } });
    await input.click();
    const list = page.getByRole('listbox', { name: 'Recent directories' });
    await expect.element(list).toBeVisible();
    expect(getRecentDirectories).toHaveBeenCalledWith({ hostId: 'laptop' });
    const options = page
      .getByRole('option')
      .elements()
      .map((element) => element.textContent?.trim());
    expect(options).toEqual(['/Users/me/new', '/Users/me/old']);
  });

  test('suggests matching subdirectories and completes the selected one with Tab', async () => {
    render(DirectoryInput, { props: { hostId: 'laptop' } });
    await input.fill('/Users/me/p');
    await expect.element(page.getByRole('option', { name: 'projects' })).toBeVisible();
    expect(listHostDirectories).toHaveBeenCalledWith({ hostId: 'laptop', input: '/Users/me/p' });

    // Typing more of the segment filters the list without a new request.
    await input.fill('/Users/me/pr');
    await expect.element(page.getByRole('option', { name: 'photos' })).not.toBeInTheDocument();
    expect(listHostDirectories).toHaveBeenCalledTimes(1);

    await userEvent.keyboard('{Tab}');
    await expect.element(input).toHaveValue('/Users/me/projects/');
    await expect.element(page.getByRole('option', { name: 'tim' })).toBeVisible();
  });

  test('Escape closes the list', async () => {
    render(DirectoryInput, { props: { hostId: 'laptop' } });
    await input.click();
    await expect.element(page.getByRole('listbox')).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await expect.element(page.getByRole('listbox')).not.toBeInTheDocument();
  });
});
