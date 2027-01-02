import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import type { DisplayMessage } from '#lib/types/session.js';

const getPlanFileLinkTargets = vi.hoisted(() =>
  vi.fn(() => ({ current: { 123: '/projects/3/plans/uuid-123' } }))
);

vi.mock('#lib/remote/plan_file_links.remote.js', () => ({ getPlanFileLinkTargets }));

import SessionMessage from './SessionMessage.svelte';

const message: DisplayMessage = {
  id: 'message-1',
  seq: 1,
  timestamp: '2026-01-01T10:00:00.000Z',
  category: 'log',
  bodyType: 'structured',
  rawType: 'llm_response',
  body: {
    type: 'structured',
    message: {
      type: 'llm_response',
      text: 'I made [the plan](/repo/.tim/plans/123.plan.md).',
    },
  },
};

describe('SessionMessage plan file links', () => {
  test('a link to a plan file goes to the plan of the session project', async () => {
    render(SessionMessage, { message, projectId: 3 });

    const link = page.getByRole('link', { name: 'the plan' });
    await expect.element(link).toHaveAttribute('href', '/projects/3/plans/uuid-123');
    await expect.element(link).not.toHaveAttribute('target');
    expect(getPlanFileLinkTargets).toHaveBeenCalledWith({ projectId: 3, planNumbers: [123] });
  });

  test('a session with no project keeps the link as written', async () => {
    getPlanFileLinkTargets.mockClear();
    render(SessionMessage, { message });

    await expect
      .element(page.getByRole('link', { name: 'the plan' }))
      .toHaveAttribute('href', '/repo/.tim/plans/123.plan.md');
    expect(getPlanFileLinkTargets).not.toHaveBeenCalled();
  });
});
