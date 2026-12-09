import { parseBoardflowUrl } from '$common/boardflow/identifiers.js';

const LINEAR_ISSUE_URL_PATTERN = /^https:\/\/linear\.app\/[^/]+\/issue\/([A-Z][A-Z0-9]*-\d+)/i;
const GITHUB_ISSUE_URL_PATTERN = /^https:\/\/(?:www\.)?github\.com\/[^/]+\/[^/]+\/issues\/(\d+)/i;

export interface IssueLink {
  url: string;
  /** A short identifier for the issue, such as `ABC-123` or `#45`, or null if unknown. */
  identifier: string | null;
}

/** A short identifier for an issue URL, or null when the URL is not a known issue URL. */
export function getIssueIdentifier(url: string): string | null {
  const trimmed = url.trim();
  const linearMatch = trimmed.match(LINEAR_ISSUE_URL_PATTERN);
  if (linearMatch) {
    return linearMatch[1].toUpperCase();
  }
  const githubMatch = trimmed.match(GITHUB_ISSUE_URL_PATTERN);
  if (githubMatch) {
    return `#${githubMatch[1]}`;
  }
  return parseBoardflowUrl(trimmed)?.identifier ?? null;
}

/** Remove duplicate and empty issue URLs, and add a short identifier to each. */
export function toIssueLinks(urls: Iterable<string>): IssueLink[] {
  const unique = [...new Set([...urls].map((url) => url.trim()).filter(Boolean))];
  return unique.map((url) => ({ url, identifier: getIssueIdentifier(url) }));
}

/** The issue links of all the plans that are linked to a PR. */
export function getLinkedPlanIssueLinks(
  linkedPlans: ReadonlyArray<{ issueUrls?: string[] }>
): IssueLink[] {
  return toIssueLinks(linkedPlans.flatMap((plan) => plan.issueUrls ?? []));
}

/** The button label for an issue link. */
export function getIssueLinkLabel(link: IssueLink): string {
  return link.identifier ? `View ${link.identifier}` : 'View Issue';
}
