import { expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

const route = vi.hoisted(() => ({ id: '/overseer' as string }));
vi.mock('$app/state', () => ({ page: { route } }));

import OverseerLink from './OverseerLink.svelte';

const link = page.getByRole('link', { name: 'Overseer' });

test('links to the overseer and marks the current page', async () => {
  render(OverseerLink);

  await expect.element(link).toHaveAttribute('href', '/overseer');
  await expect.element(link).toHaveAttribute('aria-current', 'page');
});

test('is not marked on another page', async () => {
  route.id = '/projects/new';
  render(OverseerLink);

  await expect.element(link).not.toHaveAttribute('aria-current');
});
