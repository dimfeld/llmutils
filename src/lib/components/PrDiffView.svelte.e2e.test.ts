import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import type { PrDiff } from '$lib/remote/pr_diff.remote.js';
import type { PrReviewThreadDetail } from '$tim/db/pr_status.js';

const { setPrFileViewed } = vi.hoisted(() => ({ setPrFileViewed: vi.fn() }));
vi.mock('$lib/remote/pr_diff.remote.js', () => ({ setPrFileViewed, getPrDiff: vi.fn() }));
vi.mock('$lib/remote/review_thread_actions.remote.js', () => ({
  convertThreadToTask: vi.fn(),
  replyToThread: vi.fn(),
  resolveThread: vi.fn(),
}));

import TooltipProviderHarness from '$lib/test-utils/TooltipProviderHarness.svelte';
import PrDiffView from './PrDiffView.svelte';

function makeThread(
  id: number,
  path: string,
  line: number,
  author: string,
  resolved = false
): PrReviewThreadDetail {
  return {
    thread: {
      id,
      pr_status_id: 1,
      thread_id: `T${id}`,
      path,
      line,
      original_line: line,
      original_start_line: null,
      start_line: null,
      diff_side: 'RIGHT',
      start_diff_side: null,
      is_resolved: resolved ? 1 : 0,
      is_outdated: 0,
      subject_type: 'LINE',
    },
    comments: [
      {
        id,
        review_thread_id: id,
        comment_id: `C${id}`,
        database_id: id,
        author,
        body: `Comment ${id}`,
        diff_hunk: null,
        state: null,
        created_at: null,
        reply_to_comment_id: null,
      },
    ],
  };
}

function makeDiff(): PrDiff {
  const file = (path: string): PrDiff['files'][number] => ({
    path,
    oldPath: null,
    kind: 'changed',
    changeType: 'added',
    patch: `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,3 @@\n+one\n+two\n+three\n`,
    oldContent: null,
    newContent: null,
    patchHash: `hash-${path}`,
  });
  return { headSha: 'a'.repeat(40), files: [file('src/a.ts'), file('src/b.ts')], viewedPaths: [] };
}

const threads = [
  makeThread(1, 'src/a.ts', 2, 'alice', true),
  makeThread(2, 'src/b.ts', 1, 'bob'),
  makeThread(3, 'src/gone.ts', 1, 'alice'),
];

function renderView(props: Record<string, unknown> = {}) {
  return render(TooltipProviderHarness, {
    props: {
      component: PrDiffView,
      props: {
        diff: makeDiff(),
        prUrl: 'https://github.com/example/repo/pull/42',
        threads,
        username: 'alice',
        ...props,
      },
    },
  });
}

function currentCard(): string | undefined {
  return document.querySelector<HTMLElement>('[data-thread-card]:has([aria-current])')?.dataset
    .threadCard;
}

describe('PrDiffView', () => {
  beforeEach(() => {
    setPrFileViewed.mockReset().mockResolvedValue({ viewed: true });
  });

  test('shows threads in the diff and goes between them with the keyboard', async () => {
    renderView();
    await expect.element(page.getByText('Comment – of 3')).toBeInTheDocument();
    await expect
      .poll(
        () => document.querySelectorAll('section[data-file-path] [data-review-thread]').length,
        {
          // The first diff on the page also loads the syntax highlighter.
          timeout: 10_000,
        }
      )
      .toBe(2);

    await userEvent.keyboard('n');
    await expect.poll(currentCard).toBe('T1');
    // A jump opens the thread, although resolved threads start closed.
    await expect
      .poll(
        () =>
          document.querySelector<HTMLDetailsElement>('[data-review-thread="T1"] details')?.open ??
          false
      )
      .toBe(true);

    await userEvent.keyboard('n');
    await userEvent.keyboard('n');
    await expect.poll(currentCard).toBe('T3');
    await expect.element(page.getByText('Not in diff')).toBeInTheDocument();
    await userEvent.keyboard('p');
    await expect.poll(currentCard).toBe('T2');
  });

  test('filters the diff and the sidebar', async () => {
    renderView();
    const cards = () =>
      [...document.querySelectorAll<HTMLElement>('[data-thread-card]')].map(
        (card) => card.dataset.threadCard
      );
    expect(cards()).toEqual(['T1', 'T2', 'T3']);

    await page.getByRole('button', { name: 'My comments (2)' }).click();
    expect(cards()).toEqual(['T1', 'T3']);
    await expect.poll(() => document.querySelector('[data-review-thread="T2"]')).toBeNull();

    await page.getByRole('button', { name: 'Hide resolved' }).click();
    expect(cards()).toEqual(['T3']);
  });

  test('opens the thread from the URL', async () => {
    renderView({ focusThreadId: 'T2' });
    await expect.poll(currentCard).toBe('T2');
  });

  test('keeps a reply in progress when the threads refresh', async () => {
    const view = renderView();
    await expect
      .poll(() => document.querySelector('[data-review-thread="T2"] details'))
      .not.toBeNull();
    await page.getByRole('button', { name: 'Reply' }).first().click();
    await page.getByLabelText('Reply to review thread').fill('half of a reply');

    await view.rerender({
      component: PrDiffView,
      props: {
        diff: makeDiff(),
        prUrl: 'https://github.com/example/repo/pull/42',
        threads: structuredClone(threads),
        username: 'alice',
      },
    });

    await expect
      .element(page.getByLabelText('Reply to review thread'))
      .toHaveValue('half of a reply');
  });

  test('closes a file that is marked as viewed and saves the mark', async () => {
    renderView();
    const section = () => document.querySelector('section[data-file-path="src/a.ts"]');
    await page.getByRole('checkbox', { name: 'Viewed', exact: true }).first().click();
    expect(setPrFileViewed).toHaveBeenCalledWith({
      prUrl: 'https://github.com/example/repo/pull/42',
      path: 'src/a.ts',
      patchHash: 'hash-src/a.ts',
      viewed: true,
    });
    await expect
      .poll(() => section()?.querySelector('[aria-expanded]')?.getAttribute('aria-expanded'))
      .toBe('false');
  });
});
