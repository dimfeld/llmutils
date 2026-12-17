import { parsePrOrIssueNumber } from './identifiers.js';
import { getOctokit } from './octokit.js';
import { AUTO_REVIEW_MARKER } from './review_guide_comment_marker.js';
import { parseLineRange } from '../review_line_range.js';

export type DiffSide = 'LEFT' | 'RIGHT';
export type DiffAnnotationSide = 'additions' | 'deletions';
export type PrReviewEvent = 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES';

export interface DiffFileIndex {
  /** Commentable RIGHT-side line numbers from the diff, including additions and context. */
  additions: Set<number>;
  /** Commentable LEFT-side line numbers from the diff, including deletions and context. */
  deletions: Set<number>;
  changedAdditions: Set<number>;
  changedDeletions: Set<number>;
}

export interface ReviewIssueForSubmission {
  id: number;
  severity?: string | null;
  file: string | null;
  line: string | null;
  start_line: string | null;
  side?: DiffSide | null;
  source?: string | null;
  content: string;
  suggestion: string | null;
  bodyLocation?: string;
}

export interface ReviewCommentPayload {
  path: string;
  body: string;
  line: number;
  side: DiffSide;
  start_line?: number;
  start_side?: DiffSide;
}

export interface SubmitPrReviewInput {
  prUrl: string;
  commitSha: string;
  event: PrReviewEvent;
  body: string;
  comments: ReviewCommentPayload[];
  /** Token to submit with, such as a GitHub App installation token. Defaults to the personal token. */
  authToken?: string | null;
}

function normalizeDiffPath(diffPath: string): string {
  const trimmed = diffPath.trim();
  if (trimmed.startsWith('a/') || trimmed.startsWith('b/')) {
    return trimmed.slice(2);
  }
  return trimmed;
}

function ensureDiffFileIndex(
  diffIndex: Map<string, DiffFileIndex>,
  filePath: string | null
): DiffFileIndex | null {
  if (!filePath) {
    return null;
  }
  const normalized = normalizeDiffPath(filePath);
  if (!normalized || normalized === '/dev/null') {
    return null;
  }

  const existing = diffIndex.get(normalized);
  if (existing) {
    return existing;
  }

  const created = {
    additions: new Set<number>(),
    deletions: new Set<number>(),
    changedAdditions: new Set<number>(),
    changedDeletions: new Set<number>(),
  };
  diffIndex.set(normalized, created);
  return created;
}

export function buildDiffIndex(unifiedDiff: string): Map<string, DiffFileIndex> {
  const diffIndex = new Map<string, DiffFileIndex>();
  const lines = unifiedDiff.split('\n');

  let currentFile: string | null = null;
  let currentFileIndex: DiffFileIndex | null = null;
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const match = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      currentFile = match ? match[2] : null;
      currentFileIndex = ensureDiffFileIndex(diffIndex, currentFile);
      inHunk = false;
      continue;
    }

    if (line.startsWith('+++ ')) {
      const plusPath = line.slice(4).trim();
      if (plusPath !== '/dev/null') {
        currentFile = plusPath;
      }
      currentFileIndex = ensureDiffFileIndex(diffIndex, currentFile);
      inHunk = false;
      continue;
    }

    const hunkMatch = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunkMatch) {
      oldLine = Number.parseInt(hunkMatch[1] ?? '', 10);
      newLine = Number.parseInt(hunkMatch[2] ?? '', 10);
      inHunk = true;
      continue;
    }

    if (!inHunk || !currentFileIndex) {
      continue;
    }

    if (line.startsWith('+') && !line.startsWith('+++')) {
      currentFileIndex.additions.add(newLine);
      currentFileIndex.changedAdditions.add(newLine);
      newLine += 1;
      continue;
    }

    if (line.startsWith('-') && !line.startsWith('---')) {
      currentFileIndex.deletions.add(oldLine);
      currentFileIndex.changedDeletions.add(oldLine);
      oldLine += 1;
      continue;
    }

    if (line.startsWith(' ')) {
      currentFileIndex.deletions.add(oldLine);
      currentFileIndex.additions.add(newLine);
      oldLine += 1;
      newLine += 1;
    }
  }

  return diffIndex;
}

interface ParsedIssueLineRange {
  start: number;
  end: number;
}

function parseIssueLineRangeText(
  line: string | number | null | undefined,
  explicitStartLine: string | null
): ParsedIssueLineRange | null {
  const parsed = parseLineRange(line);
  const endRaw = parsed.line ?? (line != null ? String(line) : null);
  const startRaw = explicitStartLine ?? parsed.startLine ?? endRaw;

  if (!startRaw || !endRaw) {
    return null;
  }
  if (!/^\d+$/.test(startRaw) || !/^\d+$/.test(endRaw)) {
    return null;
  }

  const start = Number.parseInt(startRaw, 10);
  const end = Number.parseInt(endRaw, 10);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 1 || end < start) {
    return null;
  }

  return { start, end };
}

function parseIssueLineRange(
  issue: Pick<ReviewIssueForSubmission, 'line' | 'start_line'>
): ParsedIssueLineRange | null {
  return parseIssueLineRangeText(issue.line, issue.start_line);
}

function parseIssueLineRanges(
  issue: Pick<ReviewIssueForSubmission, 'line' | 'start_line'>
): ParsedIssueLineRange[] {
  const lineText = issue.line?.trim() ?? '';
  if (!lineText.includes(',')) {
    const range = parseIssueLineRange(issue);
    return range ? [range] : [];
  }

  return lineText
    .split(',')
    .map((part) => parseIssueLineRangeText(part.trim(), null))
    .filter((range): range is ParsedIssueLineRange => range != null);
}

function hasMultipleLineCandidates(issue: Pick<ReviewIssueForSubmission, 'line'>): boolean {
  return issue.line?.includes(',') ?? false;
}

function formatIssueBodyLocation(issue: Pick<ReviewIssueForSubmission, 'file' | 'line'>): string {
  return `${issue.file}${issue.line ? `:${issue.line}` : ''}`;
}

function rangeToIssueLineFields(range: ParsedIssueLineRange): {
  start_line: string | null;
  line: string;
} {
  return {
    start_line: range.start === range.end ? null : String(range.start),
    line: String(range.end),
  };
}

function resolveInlineAnchor(
  issue: ReviewIssueForSubmission,
  fileIndex: DiffFileIndex,
  range: ParsedIssueLineRange
): { side: DiffSide; range: ParsedIssueLineRange } | null {
  let resolvedSide = issue.side ?? inferIssueSide(issue, fileIndex, range.start, range.end) ?? null;
  if (!resolvedSide) {
    return null;
  }

  const sideLines = resolvedSide === 'RIGHT' ? fileIndex.additions : fileIndex.deletions;
  const endpointLines = range.start === range.end ? [range.start] : [range.start, range.end];
  let endpointsInDiff = endpointLines.every((line) => sideLines.has(line));

  if (!endpointsInDiff && issue.source != null) {
    const inferredSide = inferIssueSide(issue, fileIndex, range.start, range.end);
    if (inferredSide && inferredSide !== resolvedSide) {
      const inferredSideLines =
        inferredSide === 'RIGHT' ? fileIndex.additions : fileIndex.deletions;
      const endpointsInInferredSide = endpointLines.every((line) => inferredSideLines.has(line));
      if (endpointsInInferredSide) {
        resolvedSide = inferredSide;
        endpointsInDiff = true;
      }
    }
  }

  return endpointsInDiff ? { side: resolvedSide, range } : null;
}

function inferIssueSide(
  issue: ReviewIssueForSubmission,
  fileIndex: DiffFileIndex,
  start: number,
  end: number
): DiffSide | null {
  const endpoints = start === end ? [start] : [start, end];
  const allInAdditions = endpoints.every((line) => fileIndex.changedAdditions.has(line));
  const allInDeletions = endpoints.every((line) => fileIndex.changedDeletions.has(line));

  if (allInAdditions === allInDeletions) {
    return null;
  }

  return allInAdditions ? 'RIGHT' : 'LEFT';
}

export function filterReviewIssuesForSubmission<T extends { severity?: string | null }>(
  issues: readonly T[]
): T[] {
  return issues.filter((issue) => issue.severity !== 'note');
}

export function partitionIssuesForSubmission<T extends ReviewIssueForSubmission>(
  issues: T[],
  diffIndex: Map<string, DiffFileIndex>
): { inlineable: T[]; appendToBody: T[] } {
  const inlineable: T[] = [];
  const appendToBody: T[] = [];

  for (const issue of filterReviewIssuesForSubmission(issues)) {
    const file = issue.file?.trim() ?? '';
    if (!file) {
      appendToBody.push(issue);
      continue;
    }

    const fileIndex = diffIndex.get(file) ?? diffIndex.get(normalizeDiffPath(file));
    if (!fileIndex) {
      appendToBody.push(issue);
      continue;
    }

    const ranges = parseIssueLineRanges(issue);
    if (ranges.length === 0) {
      appendToBody.push(issue);
      continue;
    }

    const anchor = ranges
      .map((range) => resolveInlineAnchor(issue, fileIndex, range))
      .find((candidate) => candidate != null);
    if (!anchor) {
      appendToBody.push(issue);
      continue;
    }

    const selectedLine = rangeToIssueLineFields(anchor.range);
    inlineable.push({
      ...issue,
      ...selectedLine,
      side: anchor.side,
      ...(hasMultipleLineCandidates(issue) ? { bodyLocation: formatIssueBodyLocation(issue) } : {}),
    });
  }

  return { inlineable, appendToBody };
}

function buildCommentBody(
  issue: Pick<ReviewIssueForSubmission, 'content' | 'suggestion' | 'bodyLocation'>
): string {
  const base = issue.content.trim();
  const body = issue.bodyLocation ? `Location: ${issue.bodyLocation}\n\n${base}` : base;
  const suggestion = issue.suggestion?.trim() ?? '';
  if (!suggestion) {
    return body;
  }

  return `${body}\n\nSuggestion: ${suggestion}`;
}

export function buildReviewComments<T extends ReviewIssueForSubmission>(
  inlineable: T[]
): ReviewCommentPayload[] {
  const comments: ReviewCommentPayload[] = [];

  for (const issue of inlineable) {
    const range = parseIssueLineRange(issue);
    if (!issue.file || !range) {
      throw new Error(
        `Issue ${issue.id} is missing required inline comment fields (file and parseable line range)`
      );
    }
    if (!issue.side) {
      throw new Error(
        `Issue ${issue.id} is missing required inline comment field (side). Did you call partitionIssuesForSubmission first?`
      );
    }
    const side = issue.side;

    const comment: ReviewCommentPayload = {
      path: issue.file,
      body: buildCommentBody(issue),
      line: range.end,
      side,
    };

    if (range.start !== range.end) {
      comment.start_line = range.start;
      comment.start_side = side;
    }

    comments.push(comment);
  }

  return comments;
}

/** Heading of the part of a review body that has the issues without an inline comment. */
const UNLINKED_ISSUES_HEADING = '## Comments not linked to a diff line';

export function appendIssuesToBody<T extends ReviewIssueForSubmission>(
  body: string,
  appendToBody: T[]
): string {
  if (appendToBody.length === 0) {
    return body;
  }

  const noteSections = appendToBody.map((issue) => {
    const location = issue.file ? `${issue.file}${issue.line ? `:${issue.line}` : ''}` : 'General';
    const suggestionLine = issue.suggestion ? `\n\n- Suggestion: ${issue.suggestion}` : '';
    return `### ${location}\n\n${issue.content}${suggestionLine}`;
  });

  return `${body}\n\n${UNLINKED_ISSUES_HEADING}\n\n_These comments could not be matched to a specific line in the diff._\n\n${noteSections.join('\n\n')}`;
}

/**
 * True for the body of an automatic review that has only the issue counts or "No issues found".
 * All of the issues of such a review are in review threads.
 */
export function isAutoReviewBodyWithoutIssues(body: string | null | undefined): boolean {
  return body?.includes(AUTO_REVIEW_MARKER) === true && !body.includes(UNLINKED_ISSUES_HEADING);
}

/**
 * Fetch the `baseBranch...commitSha` comparison diff. This is the same diff GitHub uses
 * to decide which lines of a PR can take inline review comments.
 */
export async function fetchPullRequestCompareDiff(options: {
  owner: string;
  repo: string;
  baseBranch: string;
  commitSha: string;
  authToken?: string | null;
}): Promise<string> {
  const octokit = getOctokit(options.authToken);
  const response = await octokit.rest.repos.compareCommitsWithBasehead({
    owner: options.owner,
    repo: options.repo,
    basehead: `${options.baseBranch}...${options.commitSha}`,
    mediaType: {
      format: 'diff',
    },
  });

  if (typeof response.data !== 'string') {
    throw new Error('GitHub compareCommitsWithBasehead response was not a diff string');
  }

  return response.data;
}

export async function submitPrReview(input: SubmitPrReviewInput): Promise<{
  id: number;
  html_url: string | null;
  user_login: string | null;
}> {
  const parsed = await parsePrOrIssueNumber(input.prUrl);
  if (!parsed) {
    throw new Error(`Invalid pull request identifier: ${input.prUrl}`);
  }

  const octokit = getOctokit(input.authToken);
  const response = await octokit.rest.pulls.createReview({
    owner: parsed.owner,
    repo: parsed.repo,
    pull_number: parsed.number,
    commit_id: input.commitSha,
    event: input.event,
    body: input.body,
    comments: input.comments,
  });

  return {
    id: response.data.id,
    html_url: response.data.html_url ?? null,
    user_login: response.data.user?.login ?? null,
  };
}
