import type { BoardflowInboxItem } from './api.js';

/** The pull request that a `review.requested` event is about. */
export interface BoardflowReviewRequest {
  /** `owner/repo`, in lowercase. */
  repository: string;
  number: number;
  title: string | null;
  githubUrl: string;
  /** The GitHub login of the person who asked for the review. */
  requestedBy: string | null;
}

/** The pull request of a `review.requested` inbox item, or null when the item has none. */
export function parseBoardflowReviewRequest(
  event: Pick<BoardflowInboxItem['event'], 'type' | 'payload'>
): BoardflowReviewRequest | null {
  if (event.type !== 'review.requested') return null;
  const pr = event.payload?.pull_request as Record<string, unknown> | null | undefined;
  if (!pr || typeof pr !== 'object') return null;
  const { repository, number, title, url } = pr;
  if (typeof repository !== 'string' || !/^[^/\s]+\/[^/\s]+$/.test(repository)) return null;
  if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0) return null;
  // The inbox shows this as a link, so accept only a web URL.
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return null;
  const requestedBy = event.payload.requested_by;
  return {
    repository,
    number,
    title: typeof title === 'string' && title.trim() ? title.trim() : null,
    githubUrl: url,
    requestedBy: typeof requestedBy === 'string' && requestedBy ? requestedBy : null,
  };
}

/** A short name of a pull request, such as `acme/app#42`. */
export function boardflowPullRequestLabel(pr: { repository: string; number: number }): string {
  return `${pr.repository}#${pr.number}`;
}
