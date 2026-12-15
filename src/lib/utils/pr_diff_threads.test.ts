import { describe, expect, test } from 'vitest';

import type { PrReviewThreadDetail, PrReviewThreadRow } from '$tim/db/pr_status.js';
import type { ReviewIssueRow } from '$tim/db/review.js';
import type { ReviewFileRow } from '$tim/db/review_file.js';
import {
  draftLocationLabel,
  filterReviewThreads,
  placeDraftComments,
  placeReviewThreads,
} from './pr_diff_threads.js';
import { ReviewFileIndex } from './review_guide_files.js';
import { threadSummary } from './review_threads.js';

let nextId = 1;

function makeThread(
  overrides: Partial<PrReviewThreadRow> = {},
  options: { hunk?: string | null; authors?: string[]; body?: string } = {}
): PrReviewThreadDetail {
  const id = nextId++;
  return {
    thread: {
      id,
      pr_status_id: 1,
      thread_id: `thread-${id}`,
      path: 'src/a.ts',
      line: 11,
      original_line: 11,
      original_start_line: null,
      start_line: null,
      diff_side: 'RIGHT',
      start_diff_side: null,
      is_resolved: 0,
      is_outdated: 0,
      subject_type: 'LINE',
      ...overrides,
    },
    comments: (options.authors ?? ['alice']).map((author, index) => ({
      id: id * 100 + index,
      review_thread_id: id,
      comment_id: `comment-${id}-${index}`,
      database_id: null,
      author,
      body: options.body ?? 'Comment',
      diff_hunk: options.hunk ?? null,
      state: null,
      created_at: null,
      reply_to_comment_id: null,
    })),
  };
}

const oldLines = Array.from({ length: 60 }, (_, i) => `const value${i + 1} = ${i + 1};`);
/** Two new lines after line 10, and line 30 changed to another text. */
const newLines = [
  ...oldLines.slice(0, 10),
  'const addedOne = true;',
  'const addedTwo = true;',
  ...oldLines.slice(10, 29),
  'const replaced = 30;',
  ...oldLines.slice(30),
];

const patch = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -8,6 +8,8 @@',
  ...oldLines.slice(7, 10).map((line) => ` ${line}`),
  '+const addedOne = true;',
  '+const addedTwo = true;',
  ...oldLines.slice(10, 13).map((line) => ` ${line}`),
  '@@ -27,7 +29,7 @@',
  ...oldLines.slice(26, 29).map((line) => ` ${line}`),
  `-${oldLines[29]}`,
  '+const replaced = 30;',
  ...oldLines.slice(30, 33).map((line) => ` ${line}`),
  '',
].join('\n');

function makeFile(overrides: Partial<ReviewFileRow> = {}): ReviewFileRow {
  return {
    path: 'src/a.ts',
    oldPath: null,
    kind: 'changed',
    changeType: 'modified',
    patch,
    oldContent: `${oldLines.join('\n')}\n`,
    newContent: `${newLines.join('\n')}\n`,
    ...overrides,
  };
}

function place(thread: PrReviewThreadDetail, file = makeFile()) {
  return placeReviewThreads([thread], new ReviewFileIndex([file]).changed, [file.path])[0]
    .placement;
}

describe('placeReviewThreads', () => {
  test('puts a current thread on its line and side', () => {
    expect(place(makeThread({ line: 11 }))).toMatchObject({
      side: 'additions',
      lineNumber: 11,
      kind: 'exact',
      hiddenLine: null,
    });
    expect(place(makeThread({ line: 30, diff_side: 'LEFT' }))).toMatchObject({
      side: 'deletions',
      lineNumber: 30,
      kind: 'exact',
    });
  });

  test('corrects the line of a current thread when its cached line number is old', () => {
    const hunk = `@@ -8,3 +8,4 @@\n ${oldLines[8]}\n ${oldLines[9]}\n+const addedOne = true;`;
    expect(place(makeThread({ line: 9 }, { hunk }))).toMatchObject({
      lineNumber: 11,
      kind: 'exact',
    });
  });

  test('finds the commented line of an outdated thread after it moved', () => {
    // Line 13 in the reviewed commit is line 15 now, because of the two added lines.
    const hunk = ['@@ -10,4 +10,4 @@', ...oldLines.slice(9, 13).map((line) => `+${line}`)].join(
      '\n'
    );
    const thread = makeThread({ line: null, original_line: 13, is_outdated: 1 }, { hunk });
    expect(place(thread)).toMatchObject({ lineNumber: 15, kind: 'moved', hiddenLine: null });
  });

  test('uses the line after the nearest unchanged line when the commented line changed', () => {
    const hunk = ['@@ -27,4 +27,4 @@', ...oldLines.slice(26, 30).map((line) => `+${line}`)].join(
      '\n'
    );
    const thread = makeThread({ line: null, original_line: 30, is_outdated: 1 }, { hunk });
    expect(place(thread)).toMatchObject({ lineNumber: 32, kind: 'changed', hiddenLine: null });
    expect(newLines[31]).toBe('const replaced = 30;');
  });

  test('works from the patch when file contents are not available', () => {
    const hunk = ['@@ -27,4 +27,4 @@', ...oldLines.slice(26, 30).map((line) => `+${line}`)].join(
      '\n'
    );
    const thread = makeThread({ line: null, original_line: 30, is_outdated: 1 }, { hunk });
    const file = makeFile({ oldContent: null, newContent: null });
    expect(place(thread, file)).toMatchObject({ lineNumber: 32, kind: 'changed' });
  });

  test('does not trust a short line without matching lines above it', () => {
    const file = makeFile({
      changeType: 'added',
      oldContent: null,
      newContent: null,
      patch: '--- /dev/null\n+++ b/src/a.ts\n@@ -0,0 +1,3 @@\n+start();\n+}\n+finish();\n',
    });
    const thread = makeThread(
      { line: null, original_line: 3, is_outdated: 1 },
      { hunk: '@@ -0,0 +1,3 @@\n+removedFunction();\n+alsoRemoved();\n+}' }
    );
    expect(place(thread, file)).toMatchObject({ lineNumber: 3, kind: 'changed' });
  });

  test('puts a thread on the closest visible line when its line is outside the hunks', () => {
    const hunk = ['@@ -48,3 +48,3 @@', ...oldLines.slice(47, 50).map((line) => `+${line}`)].join(
      '\n'
    );
    const thread = makeThread({ line: null, original_line: 50, is_outdated: 1 }, { hunk });
    expect(place(thread)).toMatchObject({ lineNumber: 35, kind: 'moved', hiddenLine: 52 });
  });

  test('falls back to the original line when the thread has no hunk', () => {
    const thread = makeThread({ line: null, original_line: 12, is_outdated: 1 });
    expect(place(thread)).toMatchObject({ lineNumber: 12, kind: 'changed' });
  });

  test('uses the old side for a new-side comment on a file that is now deleted', () => {
    const file = makeFile({
      changeType: 'deleted',
      oldContent: null,
      newContent: null,
      patch: '--- a/src/a.ts\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-one\n-two\n',
    });
    const thread = makeThread({ line: null, original_line: 2, is_outdated: 1 });
    expect(place(thread, file)).toMatchObject({ side: 'deletions', lineNumber: 2 });
  });

  test('puts a file comment at the start of the diff', () => {
    expect(place(makeThread({ subject_type: 'FILE', line: 1 }))).toMatchObject({
      lineNumber: 8,
      kind: 'file',
    });
  });

  test('finds a renamed file by its old path', () => {
    const file = makeFile({ path: 'src/b.ts', oldPath: 'src/a.ts', changeType: 'renamed' });
    expect(place(makeThread(), file)).toMatchObject({ path: 'src/b.ts', lineNumber: 11 });
  });

  test('gives no place to threads on files without a text diff', () => {
    expect(place(makeThread({ path: 'src/other.ts' }))).toBeNull();
    expect(place(makeThread(), makeFile({ patch: null }))).toBeNull();
  });

  test('sorts by file order, then line, and puts threads outside the diff last', () => {
    const files = [makeFile({ path: 'src/a.ts' }), makeFile({ path: 'src/b.ts' })];
    const outside = makeThread({ path: 'aaa.ts' });
    const aLow = makeThread({ path: 'src/a.ts', line: 9 });
    const aHigh = makeThread({ path: 'src/a.ts', line: 32 });
    const b = makeThread({ path: 'src/b.ts', line: 10 });
    const placed = placeReviewThreads(
      [outside, aHigh, aLow, b],
      new ReviewFileIndex(files).changed,
      ['src/b.ts', 'src/a.ts']
    );
    expect(placed.map((item) => item.id)).toEqual(
      [b, aLow, aHigh, outside].map((thread) => thread.thread.thread_id)
    );
  });
});

describe('placeDraftComments', () => {
  function makeDraft(overrides: Partial<ReviewIssueRow>): ReviewIssueRow {
    return {
      id: nextId++,
      review_id: 1,
      severity: 'minor',
      category: 'other',
      content: 'Draft',
      file: 'src/a.ts',
      line: '11',
      start_line: null,
      suggestion: null,
      source: null,
      side: 'RIGHT',
      submittedInPrReviewId: null,
      resolved: 0,
      created_at: '',
      updated_at: '',
      ...overrides,
    };
  }

  test('puts comments on their line and side, in reading order', () => {
    const left = makeDraft({ line: '30', side: 'LEFT' });
    const range = makeDraft({ start_line: '9', line: '11' });
    const hidden = makeDraft({ line: '20' });
    const outside = makeDraft({ file: 'src/other.ts' });
    const file = makeFile();
    const placed = placeDraftComments(
      [outside, left, hidden, range],
      new ReviewFileIndex([file]).changed,
      [file.path]
    );
    const path = file.path;
    expect(placed).toEqual([
      {
        comment: range,
        placement: { path, side: 'additions', lineNumber: 11, hiddenLine: null },
      },
      // Line 20 shows only after the reader expands the code. The first hunk ends at line 15.
      { comment: hidden, placement: { path, side: 'additions', lineNumber: 15, hiddenLine: 20 } },
      { comment: left, placement: { path, side: 'deletions', lineNumber: 30, hiddenLine: null } },
      { comment: outside, placement: null },
    ]);
  });

  test('labels the location', () => {
    expect(draftLocationLabel(makeDraft({ start_line: '9' }), false)).toBe('a.ts:9–11');
    expect(draftLocationLabel(makeDraft({}), true)).toBe('src/a.ts:11');
    expect(draftLocationLabel(makeDraft({ file: null, line: null }), true)).toBe('General comment');
  });
});

describe('filterReviewThreads', () => {
  test('filters by commenter and by resolved state', () => {
    const mine = makeThread({}, { authors: ['bob', 'Alice'] });
    const mineResolved = makeThread({ is_resolved: 1 }, { authors: ['alice'] });
    const other = makeThread({}, { authors: ['bob'] });
    const all = [mine, mineResolved, other];
    const filter = (onlyMine: boolean, hideResolved: boolean, username: string | null) =>
      filterReviewThreads(all, { onlyMine, hideResolved }, username);

    expect(filter(false, false, 'alice')).toEqual(all);
    expect(filter(true, false, 'alice')).toEqual([mine, mineResolved]);
    expect(filter(false, true, 'alice')).toEqual([mine, other]);
    expect(filter(true, true, 'alice')).toEqual([mine]);
    expect(filter(true, false, null)).toEqual([]);
  });
});

describe('threadSummary', () => {
  test('removes the markup that bots add', () => {
    const body =
      '<!-- id:1 -->\n**<sub><sub>![P2 Badge](https://example.com/b.svg)</sub></sub>  Fix `Map<string>` use**';
    expect(threadSummary(makeThread({}, { body }))).toBe('Fix `Map<string>` use');
  });

  test('uses a placeholder when there is no text', () => {
    expect(threadSummary(makeThread({}, { body: '<!-- only a marker -->' }))).toBe(
      'No comment body.'
    );
  });
});
