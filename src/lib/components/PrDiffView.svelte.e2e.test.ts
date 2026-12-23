import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import '../../routes/layout.css';
import type { PrDiff } from '#lib/remote/pr_diff.remote.js';
import type { PrReviewThreadDetail } from '$tim/db/pr_status.js';
import type { ReviewIssueRow } from '$tim/db/review.js';

const mocks = vi.hoisted(() => ({
  setPrFileViewed: vi.fn(),
  openPrDraftReview: vi.fn(),
  createReviewIssue: vi.fn(),
  updateReviewIssueFields: vi.fn(),
  getSubmissionPartition: vi.fn(),
  submitReviewToGitHub: vi.fn(),
  deleteReviewIssue: vi.fn(),
}));
vi.mock('#lib/remote/pr_diff.remote.js', () => ({
  setPrFileViewed: mocks.setPrFileViewed,
  openPrDraftReview: mocks.openPrDraftReview,
  getPrDiff: vi.fn(),
}));
vi.mock('#lib/remote/pr_review_submission.remote.js', () => ({
  createReviewIssue: mocks.createReviewIssue,
  updateReviewIssueFields: mocks.updateReviewIssueFields,
  getSubmissionPartition: mocks.getSubmissionPartition,
  submitReviewToGitHub: mocks.submitReviewToGitHub,
}));
vi.mock('#lib/remote/review_issue_actions.remote.js', () => ({
  deleteReviewIssue: mocks.deleteReviewIssue,
}));
vi.mock('#lib/remote/review_thread_actions.remote.js', () => ({
  convertThreadToTask: vi.fn(),
  replyToThread: vi.fn(),
  resolveThread: vi.fn(),
}));
vi.mock('svelte-sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

import { toast } from 'svelte-sonner';
import TooltipProviderHarness from '#lib/test-utils/TooltipProviderHarness.svelte';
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

async function openCommentList(): Promise<void> {
  await page.getByRole('button', { name: 'Comments', exact: true }).click();
}

function currentCard(): string | undefined {
  return document.querySelector<HTMLElement>('[data-thread-card]:has([aria-current])')?.dataset
    .threadCard;
}

describe('PrDiffView', () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.setPrFileViewed.mockResolvedValue({ viewed: true });
    mocks.openPrDraftReview.mockResolvedValue({ reviewId: 7 });
  });

  test('shows the added and deleted line counts in the file tree', async () => {
    const diff = makeDiff();
    const [added, mixed] = diff.files;
    mixed.changeType = 'modified';
    mixed.patch = `--- a/${mixed.path}\n+++ b/${mixed.path}\n@@ -1,2 +1,3 @@\n-old\n+one\n+two\n same\n`;
    const binary = { ...added, path: 'src/c.png', patch: null };
    renderView({ diff: { ...diff, files: [added, mixed, binary] }, threads: [] });

    const row = (path: string): string | undefined =>
      document
        .querySelector(`[data-tree-file-path="${path}"]`)
        ?.textContent?.replace(/\s+/g, ' ')
        .trim();
    await expect.poll(() => row('src/a.ts')).toBe('a.ts +3');
    expect(row('src/b.ts')).toBe('b.ts +2 -1');
    expect(row('src/c.png')).toBe('c.png');
  });

  test('shows threads in the diff and goes between them with the keyboard', async () => {
    renderView();
    await openCommentList();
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
    const toggle = page.getByRole('button', { name: 'Comments', exact: true });
    const paneWidths = () =>
      [...document.querySelectorAll<HTMLElement>('.splitpanes__pane')].map((pane) =>
        Math.round(parseFloat(pane.style.width))
      );
    // The comment list starts closed, and the diff uses the full width.
    await expect.element(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(cards()).toEqual([]);
    await expect.poll(paneWidths).toEqual([100]);

    // This filter opens the list.
    await page.getByRole('button', { name: 'My comments (2)' }).click();
    await expect.poll(cards).toEqual(['T1', 'T3']);
    await expect.poll(paneWidths).toEqual([75, 25]);

    await toggle.click();
    await expect.poll(cards).toEqual([]);
    await expect.poll(paneWidths).toEqual([100]);
    await toggle.click();
    await expect.poll(cards).toEqual(['T1', 'T3']);
    await expect.poll(() => document.querySelector('[data-review-thread="T2"]')).toBeNull();

    await page.getByRole('button', { name: 'Hide resolved' }).click();
    expect(cards()).toEqual(['T3']);
  });

  test('opens the thread from the URL', async () => {
    renderView({ focusThreadId: 'T2' });
    await openCommentList();
    await expect.poll(currentCard).toBe('T2');
  });

  test('keeps a reply in progress when the threads refresh', async () => {
    const view = renderView();
    await expect
      .poll(() => document.querySelector('[data-review-thread="T2"] details'))
      .not.toBeNull();
    await page.getByRole('button', { name: 'Reply' }).first().click();
    await page.getByLabelText('Reply to review thread').fill('half of a reply');

    // `rerender` takes a top-level `props` as its old call format, so wrap the harness props.
    await view.rerender({
      props: {
        component: PrDiffView,
        props: {
          diff: makeDiff(),
          prUrl: 'https://github.com/example/repo/pull/42',
          threads: [...structuredClone(threads), makeThread(4, 'src/a.ts', 3, 'carol')],
          username: 'alice',
        },
      },
    });
    await expect.element(page.getByText('Comment – of 4')).toBeInTheDocument();

    await expect
      .element(page.getByLabelText('Reply to review thread'))
      .toHaveValue('half of a reply');
  });

  test('closes a file that is marked as viewed and saves the mark', async () => {
    renderView();
    const section = () => document.querySelector('section[data-file-path="src/a.ts"]');
    await page.getByRole('checkbox', { name: 'Viewed', exact: true }).first().click();
    expect(mocks.setPrFileViewed).toHaveBeenCalledWith({
      prUrl: 'https://github.com/example/repo/pull/42',
      path: 'src/a.ts',
      patchHash: 'hash-src/a.ts',
      viewed: true,
    });
    await expect
      .poll(() => section()?.querySelector('[aria-expanded]')?.getAttribute('aria-expanded'))
      .toBe('false');
  });

  test('goes to the next file that is not viewed after a long file is marked', async () => {
    const lineCount = 80;
    const diff = makeDiff();
    const longFile = (path: string): PrDiff['files'][number] => ({
      ...diff.files[0]!,
      path,
      patch: `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lineCount} @@\n${'+text\n'.repeat(lineCount)}`,
      patchHash: `hash-${path}`,
    });
    const paths = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'];
    const view = renderView({
      diff: { ...diff, files: paths.map(longFile), viewedPaths: ['src/b.ts'] },
      threads: [],
    });
    view.container.style.cssText = 'display: flex; flex-direction: column; height: 500px';

    const section = (path: string): HTMLElement =>
      document.querySelector<HTMLElement>(`section[data-file-path="${path}"]`)!;
    const scroller = section('src/a.ts').closest<HTMLElement>('.overflow-y-auto')!;
    const offset = (path: string): number =>
      Math.round(section(path).getBoundingClientRect().top - scroller.getBoundingClientRect().top);
    const markViewed = (path: string): void =>
      section(path).querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
    for (const path of ['src/a.ts', 'src/c.ts', 'src/d.ts']) {
      await expect
        .poll(() => section(path).offsetHeight, { timeout: 10_000 })
        .toBeGreaterThan(1000);
    }

    // From the middle of a file, go past the file that is already viewed.
    scroller.scrollTop += offset('src/a.ts') + 900;
    markViewed('src/a.ts');
    await expect.poll(() => offset('src/c.ts')).toBe(0);

    // The next file is now at the top, so marking it goes on to the file after it.
    markViewed('src/c.ts');
    await expect.poll(() => offset('src/d.ts')).toBe(0);

    // A file that starts lower in the view closes in place.
    scroller.scrollTop = 0;
    markViewed('src/c.ts');
    await expect.poll(() => section('src/c.ts').offsetHeight).toBeGreaterThan(1000);
    const before = scroller.scrollTop;
    markViewed('src/c.ts');
    await expect.poll(() => section('src/c.ts').offsetHeight).toBeLessThan(100);
    expect(scroller.scrollTop).toBe(before);
  });

  const draft: ReviewIssueRow = {
    id: 50,
    review_id: 7,
    severity: 'minor',
    category: 'other',
    content: 'My **draft**',
    file: 'src/b.ts',
    line: '2',
    start_line: null,
    suggestion: null,
    source: null,
    side: 'RIGHT',
    submittedInPrReviewId: null,
    resolved: 0,
    created_at: '',
    updated_at: '',
  };

  test('adds a comment from the diff gutter', async () => {
    const onDraftsChanged = vi.fn(async () => {});
    mocks.createReviewIssue.mockResolvedValue(draft);
    renderView({ onDraftsChanged });

    const findLine = (): HTMLElement | null | undefined =>
      document
        .querySelector('section[data-file-path="src/b.ts"] diffs-container')
        ?.shadowRoot?.querySelector<HTMLElement>('[data-column-number="2"]');
    await expect.poll(findLine, { timeout: 10_000 }).toBeTruthy();
    await userEvent.hover(findLine()!);
    const findButton = (): HTMLElement | null | undefined =>
      findLine()?.querySelector<HTMLElement>('[data-utility-button]');
    await expect.poll(findButton).toBeTruthy();
    await userEvent.click(findButton()!);

    await expect.element(page.getByText('src/b.ts:2')).toBeInTheDocument();
    expect(mocks.openPrDraftReview).toHaveBeenCalledWith({
      prUrl: 'https://github.com/example/repo/pull/42',
      headSha: 'a'.repeat(40),
    });
    await page.getByRole('textbox', { name: 'Comment', exact: true }).fill('My draft');
    await page.getByRole('button', { name: 'Save comment' }).click();

    await expect.poll(() => onDraftsChanged.mock.calls.length).toBe(1);
    expect(mocks.createReviewIssue).toHaveBeenCalledWith(
      expect.objectContaining({
        reviewId: 7,
        file: 'src/b.ts',
        line: '2',
        side: 'RIGHT',
        content: 'My draft',
      })
    );
  });

  test('edits and deletes an unsent comment in the diff', async () => {
    const onDraftsChanged = vi.fn(async () => {});
    renderView({ onDraftsChanged, draftComments: [draft] });
    await openCommentList();
    await page.getByRole('button', { name: 'b.ts:2', exact: true }).click();
    await expect.poll(currentCard).toBe('draft:50');
    await expect
      .poll(() => document.querySelector('[data-draft-comment="50"] strong')?.textContent, {
        timeout: 10_000,
      })
      .toBe('draft');

    await page.getByRole('button', { name: 'Edit comment' }).click();
    await page.getByRole('textbox', { name: 'Content' }).fill('Changed');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(() => onDraftsChanged.mock.calls.length).toBe(1);
    expect(mocks.updateReviewIssueFields).toHaveBeenCalledWith({
      issueId: 50,
      patch: { content: 'Changed' },
    });

    await page.getByRole('button', { name: 'Delete comment' }).click();
    await expect.poll(() => onDraftsChanged.mock.calls.length).toBe(2);
    expect(mocks.deleteReviewIssue).toHaveBeenCalledWith({ reviewId: 7, issueId: 50 });
  });

  test('submits the review with the unsent comments', async () => {
    const onReviewSubmitted = vi.fn();
    mocks.getSubmissionPartition.mockResolvedValue({
      commitSha: 'a'.repeat(40),
      usedCommitSha: 'a'.repeat(40),
      fellBackToHead: false,
      inlineable: [draft],
      appendToBody: [],
    });
    mocks.submitReviewToGitHub.mockResolvedValue({
      submissionId: 1,
      githubReviewId: 2,
      githubReviewUrl: null,
      inlineCount: 1,
      appendedCount: 0,
    });
    renderView({ onReviewSubmitted, draftComments: [draft], currentHeadSha: 'a'.repeat(40) });
    await openCommentList();

    await page.getByRole('button', { name: 'Submit review (1)' }).click();
    const body = page.getByRole('textbox', { name: 'Body' });
    await expect.element(body).toHaveFocus();
    // In the text field, a number alone types the number.
    await userEvent.keyboard('LGTM 2');
    await expect.element(body).toHaveValue('LGTM 2');

    const checkbox = page.getByRole('dialog').getByRole('checkbox');
    await checkbox.click();
    await checkbox.click();
    // The keys that move between comments do nothing while a dialog is open.
    await userEvent.keyboard('n');
    expect(currentCard()).toBeUndefined();
    await userEvent.keyboard('3');
    await expect.element(page.getByText('Status: Request changes')).toBeVisible();
    await page.getByRole('button', { name: 'Back' }).click();
    await expect.element(body).toHaveFocus();
    await userEvent.keyboard('{Alt>}2{/Alt}');
    await expect.element(page.getByText('Status: Approve')).toBeVisible();
    expect(mocks.submitReviewToGitHub).not.toHaveBeenCalled();
    await expect.element(page.getByRole('button', { name: 'Submit to GitHub' })).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    await expect.poll(() => onReviewSubmitted.mock.calls.length).toBe(1);
    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith('Review submitted to GitHub');
    expect(mocks.submitReviewToGitHub).toHaveBeenCalledWith({
      reviewId: 7,
      event: 'APPROVE',
      body: 'LGTM 2',
      issueIds: [50],
      commitSha: 'a'.repeat(40),
      fallbackCommitSha: undefined,
    });
  });
});
