import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import type { RelatedWorkEntry, RelatedWorkState } from '#lib/types/related_work.js';
import RelatedWorkPanel from './RelatedWorkPanel.svelte';
import '../../routes/layout.css';

function entry(state: RelatedWorkState): RelatedWorkEntry {
  return {
    id: state,
    kind: 'chat',
    title: `Work ${state}`,
    action: 'chat',
    project: 'acme/app',
    host: 'builder',
    state,
    prompt: null,
    result: null,
    error: null,
    connectionId: null,
    link: null,
    createdAt: '2026-01-01T10:00:00.000Z',
  };
}

function show(entries: RelatedWorkEntry[]) {
  return render(RelatedWorkPanel, {
    props: { work: { conversationId: 'c1', entries, total: entries.length } },
  });
}

describe('RelatedWorkPanel', () => {
  beforeEach(async () => {
    await page.viewport(1280, 800);
  });
  afterEach(() => page.viewport(414, 896));

  test('says when there is no work', async () => {
    show([]);

    await expect.element(page.getByText('This conversation did not start any work.')).toBeVisible();
  });

  test.each<[RelatedWorkState, string]>([
    ['queued', 'Queued'],
    ['unconfirmed', 'Unconfirmed'],
    ['running', 'Running'],
    ['needs_input', 'Needs input'],
    ['offline', 'Host offline'],
    ['cancelled', 'Cancelled'],
    ['failed', 'Failed'],
    ['finished', 'Finished'],
  ])('shows the %s state', async (state, label) => {
    show([entry(state)]);

    await expect.element(page.getByTestId('work-state')).toHaveTextContent(label);
  });

  test('shows the details and the link of an entry', async () => {
    show([
      {
        ...entry('finished'),
        prompt: 'Fix the bug',
        result: 'The bug is fixed.',
        link: { href: '/projects/all/sessions/c1', label: 'Open session' },
      },
    ]);

    for (const text of ['acme/app', 'builder', 'Fix the bug', 'The bug is fixed.']) {
      await expect.element(page.getByRole('listitem').getByText(text)).toBeVisible();
    }
    await expect
      .element(page.getByRole('link', { name: 'Open session' }))
      .toHaveAttribute('href', '/projects/all/sessions/c1');
  });

  test('is collapsed on a narrow screen until the user opens it', async () => {
    await page.viewport(400, 800);
    show([entry('running')]);
    await expect.element(page.getByText('Work running')).not.toBeVisible();

    await page.getByRole('button', { name: 'Related work (1)' }).click();

    await expect.element(page.getByText('Work running')).toBeVisible();
  });
});
