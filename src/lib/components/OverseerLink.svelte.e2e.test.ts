import { expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

const route = vi.hoisted(() => ({ id: '/overseer' as string }));
vi.mock('$app/state', () => ({ page: { route } }));

import { agentUnread } from '#lib/stores/agent_unread.svelte.js';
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

test('shows an unread report and links to its conversation', async () => {
  agentUnread.reports = [
    {
      conversationId: 'c1',
      projectId: null,
      kind: 'task',
      agentName: 'Overseer',
      href: '/overseer?conversation=c1',
      seq: 2,
      preview: 'A report.',
      trigger: null,
    },
  ];
  render(OverseerLink);

  const unreadLink = page.getByRole('link', { name: /Overseer/ });
  await expect.element(unreadLink).toHaveAttribute('href', '/overseer?conversation=c1');
  await expect.element(unreadLink).toHaveTextContent('(unread report)');

  agentUnread.reports = [];
  await expect.element(unreadLink).toHaveAttribute('href', '/overseer');
});
