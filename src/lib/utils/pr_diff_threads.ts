import { collectChangedLines, splitContentLines } from '$common/review_guide_patch.js';
import type { PrReviewThreadDetail } from '$tim/db/pr_status.js';
import type { ReviewIssueRow } from '$tim/db/review.js';
import type { ReviewFileEntry } from './review_guide_files.js';
import { threadDiffHunk, threadDisplayLine, threadHasCommentBy } from './review_threads.js';

type DiffSide = 'additions' | 'deletions';

/**
 * How well the position of a thread in the current diff is known:
 * - `exact`: GitHub gives the line in the current diff.
 * - `moved`: the thread is outdated, but the commented line is still in the file.
 * - `changed`: the commented line changed or is gone. The position is the best estimate.
 * - `file`: the comment is about the whole file.
 */
export type ThreadPositionKind = 'exact' | 'moved' | 'changed' | 'file';

export interface ThreadPlacement {
  threadId: string;
  /** Path of the file in the diff. It differs from the thread path after a rename. */
  path: string;
  side: DiffSide;
  /** The line that shows the thread. The diff always shows this line. */
  lineNumber: number;
  kind: ThreadPositionKind;
  /** The line of the code in the current file, when the diff does not show that line. */
  hiddenLine: number | null;
}

export interface PrDiffThread {
  id: string;
  thread: PrReviewThreadDetail;
  /** Null when the current diff has no place for the thread. */
  placement: ThreadPlacement | null;
}

interface LineRange {
  start: number;
  end: number;
}

function visibleRanges(entry: ReviewFileEntry, side: DiffSide): LineRange[] {
  const ranges: LineRange[] = [];
  for (const hunk of entry.patchFile?.hunks ?? []) {
    const start = side === 'additions' ? hunk.newStart : hunk.oldStart;
    const count = side === 'additions' ? hunk.newCount : hunk.oldCount;
    if (count > 0) ranges.push({ start, end: start + count - 1 });
  }
  return ranges;
}

function closestVisibleLine(line: number, ranges: LineRange[]): number | null {
  let closest: number | null = null;
  for (const range of ranges) {
    const candidate = Math.min(Math.max(line, range.start), range.end);
    if (closest == null || Math.abs(candidate - line) < Math.abs(closest - line)) {
      closest = candidate;
    }
  }
  return closest;
}

interface NumberedLine {
  line: number;
  text: string;
}

const HUNK_HEADER_REGEX = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** The lines of one side of a diff hunk, with their line numbers. */
function hunkSideLines(hunkLines: string[], start: number, side: DiffSide): NumberedLine[] {
  const otherMarker = side === 'additions' ? '-' : '+';
  const result: NumberedLine[] = [];
  let line = start;
  for (const raw of hunkLines) {
    if (raw.startsWith('\\') || raw.startsWith(otherMarker)) continue;
    result.push({ line, text: raw.slice(1).trim() });
    line += 1;
  }
  return result;
}

/** The known lines of one side of a file: all lines, or only those in the patch. */
export class FileSideLines {
  private readonly textByLine = new Map<number, string>();
  private readonly linesByText = new Map<string, number[]>();

  constructor(entry: ReviewFileEntry, side: DiffSide) {
    const content = side === 'additions' ? entry.row.newContent : entry.row.oldContent;
    if (content != null) {
      splitContentLines(content).forEach((text, index) => this.add(index + 1, text.trim()));
      return;
    }
    for (const hunk of entry.patchFile?.hunks ?? []) {
      const start = side === 'additions' ? hunk.newStart : hunk.oldStart;
      for (const { line, text } of hunkSideLines(hunk.lines, start, side)) this.add(line, text);
    }
  }

  private add(line: number, text: string): void {
    this.textByLine.set(line, text);
    const lines = this.linesByText.get(text);
    if (lines) lines.push(line);
    else this.linesByText.set(text, [line]);
  }

  get(line: number): string | undefined {
    return this.textByLine.get(line);
  }

  find(text: string): number[] {
    return this.linesByText.get(text) ?? [];
  }
}

/** How many lines above a match to compare. */
const MATCH_CONTEXT_LINES = 5;
/** A line with no matching line above it must be this long, and unique, to count as a match. */
const MIN_UNIQUE_LINE_LENGTH = 12;

/** Find one line of the original hunk in the current file, or null without a reliable match. */
function findHunkLine(
  original: NumberedLine[],
  index: number,
  current: FileSideLines
): number | null {
  const { text, line: originalLine } = original[index];
  if (text === '') return null;
  const candidates = current.find(text);
  let best: { line: number; score: number } | null = null;
  for (const line of candidates) {
    let score = 0;
    for (let offset = 1; offset <= MATCH_CONTEXT_LINES && offset <= index; offset += 1) {
      const above = original[index - offset].text;
      if (above !== '' && above === current.get(line - offset)) score += 1;
    }
    if (
      best == null ||
      score > best.score ||
      (score === best.score && Math.abs(line - originalLine) < Math.abs(best.line - originalLine))
    ) {
      best = { line, score };
    }
  }
  if (!best) return null;
  const unique = candidates.length === 1 && text.length >= MIN_UNIQUE_LINE_LENGTH;
  return best.score >= 2 || unique ? best.line : null;
}

/**
 * Find where the code of an outdated thread is in the current file. GitHub only gives the line in
 * the commit that was reviewed, so this compares the diff hunk stored with the comment to the
 * current lines. The commented line is the last line of that hunk. When it is gone, the result is
 * the line after the nearest line above it that is still there.
 */
export function relocateThreadLine(
  diffHunk: string,
  side: DiffSide,
  current: FileSideLines
): { line: number; kind: 'moved' | 'changed' } | null {
  const [header, ...body] = diffHunk.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const match = HUNK_HEADER_REGEX.exec(header);
  if (!match) return null;
  const original = hunkSideLines(body, Number(side === 'additions' ? match[2] : match[1]), side);
  for (let index = original.length - 1; index >= 0; index -= 1) {
    const line = findHunkLine(original, index, current);
    if (line == null) continue;
    return index === original.length - 1
      ? { line, kind: 'moved' }
      : { line: line + 1, kind: 'changed' };
  }
  return null;
}

/** The text of the commented line, which is the last line of the hunk. */
function hunkAnchorText(diffHunk: string): string | null {
  const last = diffHunk.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').at(-1);
  return last && !last.startsWith('@@') ? last.slice(1).trim() : null;
}

function placeThread(
  thread: PrReviewThreadDetail,
  entry: ReviewFileEntry,
  getSideLines: (entry: ReviewFileEntry, side: DiffSide) => FileSideLines
): ThreadPlacement | null {
  const row = thread.thread;
  const base = { threadId: row.thread_id, path: entry.row.path };
  let side: DiffSide = row.diff_side === 'LEFT' ? 'deletions' : 'additions';

  if (row.subject_type === 'FILE') {
    for (const fileSide of ['additions', 'deletions'] as const) {
      const first = visibleRanges(entry, fileSide)[0];
      if (first) {
        return { ...base, side: fileSide, lineNumber: first.start, kind: 'file', hiddenLine: null };
      }
    }
    return null;
  }

  let line: number | null;
  let kind: ThreadPositionKind;
  const hunk = threadDiffHunk(thread);
  const relocated = hunk ? relocateThreadLine(hunk, side, getSideLines(entry, side)) : null;
  if (row.line != null && !row.is_outdated) {
    // The cached line can be older than the diff. The code of a current thread did not change, so
    // trust its text more than its line number.
    const anchorText = hunk ? hunkAnchorText(hunk) : null;
    const isStale =
      anchorText != null &&
      relocated?.kind === 'moved' &&
      getSideLines(entry, side).get(row.line) !== anchorText;
    line = isStale ? relocated.line : row.line;
    kind = 'exact';
  } else {
    line = relocated?.line ?? threadDisplayLine(thread);
    kind = relocated?.kind ?? 'changed';
  }
  if (line == null) return null;

  let lineNumber = closestVisibleLine(line, visibleRanges(entry, side));
  if (lineNumber == null) {
    // For example, a comment on the new side of a file that the PR now deletes.
    side = side === 'additions' ? 'deletions' : 'additions';
    lineNumber = closestVisibleLine(line, visibleRanges(entry, side));
    if (lineNumber == null) return null;
    return { ...base, side, lineNumber, kind: 'changed', hiddenLine: null };
  }
  return { ...base, side, lineNumber, kind, hiddenLine: lineNumber === line ? null : line };
}

/**
 * Put review threads on lines of the current diff. The result is in reading order: files in the
 * order of `pathOrder`, then lines, and then the threads that have no place in the diff.
 */
export function placeReviewThreads(
  threads: PrReviewThreadDetail[],
  entries: ReviewFileEntry[],
  pathOrder: string[]
): PrDiffThread[] {
  const byPath = new Map(entries.map((entry) => [entry.row.path, entry]));
  const byOldPath = new Map(
    entries.flatMap((entry) => (entry.row.oldPath ? [[entry.row.oldPath, entry] as const] : []))
  );
  const sideLines = new Map<string, FileSideLines>();
  const getSideLines = (entry: ReviewFileEntry, side: DiffSide): FileSideLines => {
    const key = `${side}:${entry.row.path}`;
    let lines = sideLines.get(key);
    if (!lines) {
      lines = new FileSideLines(entry, side);
      sideLines.set(key, lines);
    }
    return lines;
  };

  const order = new Map(pathOrder.map((path, index) => [path, index]));
  const fileIndex = (item: PrDiffThread): number =>
    item.placement ? (order.get(item.placement.path) ?? order.size) : order.size + 1;

  return threads
    .map((thread): PrDiffThread => {
      const entry = byPath.get(thread.thread.path) ?? byOldPath.get(thread.thread.path);
      return {
        id: thread.thread.thread_id,
        thread,
        placement: entry ? placeThread(thread, entry, getSideLines) : null,
      };
    })
    .sort(
      (a, b) =>
        fileIndex(a) - fileIndex(b) ||
        (a.placement && b.placement
          ? a.placement.lineNumber - b.placement.lineNumber
          : a.thread.thread.path.localeCompare(b.thread.thread.path))
    );
}

export interface PlacedDraftComment {
  comment: ReviewIssueRow;
  /** Null when the diff has no place for the comment. */
  placement: {
    path: string;
    side: DiffSide;
    /** The line that shows the comment. The diff always shows this line. */
    lineNumber: number;
    /** The commented line, when the diff shows it only after the reader expands the code. */
    hiddenLine: number | null;
  } | null;
}

/**
 * Put the user's unsent comments on lines of the diff, in reading order. They are always on the
 * version that the diff shows, so their line numbers are correct.
 */
export function placeDraftComments(
  comments: ReviewIssueRow[],
  entries: ReviewFileEntry[],
  pathOrder: string[]
): PlacedDraftComment[] {
  const byPath = new Map(entries.map((entry) => [entry.row.path, entry]));
  const order = new Map(pathOrder.map((path, index) => [path, index]));
  const fileIndex = (item: PlacedDraftComment): number =>
    item.placement ? (order.get(item.placement.path) ?? order.size) : order.size + 1;

  return comments
    .map((comment): PlacedDraftComment => {
      const entry = comment.file ? byPath.get(comment.file) : undefined;
      const line = Number(comment.line);
      if (!entry || !Number.isInteger(line) || line <= 0) return { comment, placement: null };
      const side: DiffSide = comment.side === 'LEFT' ? 'deletions' : 'additions';
      const lineNumber = closestVisibleLine(line, visibleRanges(entry, side));
      if (lineNumber == null) return { comment, placement: null };
      const hiddenLine = lineNumber === line ? null : line;
      return { comment, placement: { path: entry.row.path, side, lineNumber, hiddenLine } };
    })
    .sort(
      (a, b) =>
        fileIndex(a) - fileIndex(b) ||
        (a.placement?.lineNumber ?? 0) - (b.placement?.lineNumber ?? 0) ||
        a.comment.id - b.comment.id
    );
}

/** For example `a.ts:3–5`, with the full path or only the file name. */
export function draftLocationLabel(comment: ReviewIssueRow, fullPath: boolean): string {
  if (!comment.file) return 'General comment';
  const file = fullPath ? comment.file : (comment.file.split('/').at(-1) ?? comment.file);
  if (!comment.line) return file;
  return comment.start_line && comment.start_line !== comment.line
    ? `${file}:${comment.start_line}–${comment.line}`
    : `${file}:${comment.line}`;
}

/** A sentence that tells the reader how the position relates to the comment, or null. */
export function placementNote(placement: ThreadPlacement): string | null {
  const { kind, hiddenLine } = placement;
  const outside =
    hiddenLine != null ? ` Line ${hiddenLine} is outside the changes, so this is nearby.` : '';
  switch (kind) {
    case 'file':
      return 'Comment on the whole file.';
    case 'moved':
      return `The PR changed after this comment, but the commented line is still here.${outside}`;
    case 'changed':
      return `The commented code changed after this comment. This is the closest place in the current code.${outside}`;
    case 'exact':
      return outside.trim() || null;
  }
}

export interface ThreadFilter {
  onlyMine: boolean;
  hideResolved: boolean;
}

export function filterReviewThreads(
  threads: PrReviewThreadDetail[],
  filter: ThreadFilter,
  username: string | null
): PrReviewThreadDetail[] {
  return threads.filter(
    (thread) =>
      (!filter.onlyMine || threadHasCommentBy(thread, username)) &&
      (!filter.hideResolved || !thread.thread.is_resolved)
  );
}

/** Files with more changed lines than this start closed, for example lock files. */
const LARGE_FILE_CHANGED_LINES = 2000;

export function isLargeDiff(entry: ReviewFileEntry): boolean {
  if (!entry.patchFile) return false;
  const { added, deleted } = collectChangedLines(entry.patchFile.hunks);
  return added.size + deleted.size > LARGE_FILE_CHANGED_LINES;
}
