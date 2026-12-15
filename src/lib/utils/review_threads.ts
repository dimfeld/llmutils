import { normalizeGitHubUsername } from '$common/github/username.js';
import type { PrReviewThreadDetail } from '$tim/db/pr_status.js';

export function threadDisplayLine(thread: PrReviewThreadDetail): number | null {
  const row = thread.thread;
  return row.line ?? row.original_line ?? row.start_line ?? row.original_start_line;
}

export function threadLocationLabel(thread: PrReviewThreadDetail): string {
  const line = threadDisplayLine(thread);
  return line != null ? `${thread.thread.path}:${line}` : thread.thread.path;
}

export function threadGithubLink(thread: PrReviewThreadDetail, prUrl: string): string {
  const databaseId = thread.comments.find((comment) => comment.database_id != null)?.database_id;
  return databaseId ? `${prUrl}#discussion_r${databaseId}` : prUrl;
}

export function threadDiffHunk(thread: PrReviewThreadDetail): string | null {
  return thread.comments.find((comment) => comment.diff_hunk != null)?.diff_hunk ?? null;
}

export function threadHasCommentBy(
  thread: PrReviewThreadDetail,
  username: string | null | undefined
): boolean {
  if (!username) return false;
  const normalized = normalizeGitHubUsername(username);
  return thread.comments.some(
    (comment) => comment.author != null && normalizeGitHubUsername(comment.author) === normalized
  );
}

/** The first comment as short plain text, without the HTML and badges that bots add. */
export function threadSummary(thread: PrReviewThreadDetail): string {
  for (const comment of thread.comments) {
    const text = (comment.body ?? '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/<\/?(?:sub|sup|details|summary|br|b|i|p)\b[^>]*>/gi, '')
      .replace(/\*\*/g, '')
      .trim();
    if (text) return text;
  }
  return 'No comment body.';
}
