/**
 * Parsing for Boardflow issue references.
 *
 * Boardflow issues have keys like `BF-12`. The web app serves an issue at
 * `<origin>/issues/BF-12` (a stable alias) and at `<origin>/threads/t_xxxxxxxxxxxx`.
 * tim stores the `/issues/<KEY>` form, because it carries the key.
 */

import type { ParsedIssueIdentifier } from '../issue_tracker/types.ts';

/** The default host of the Boardflow web app. */
export const DEFAULT_BOARDFLOW_HOST = 'board.deviceflow.com';

const ISSUE_KEY_PATTERN = /^([A-Z][A-Z0-9]*)-(\d+)$/i;
const THREAD_ID_PATTERN = /^t_[0-9a-z]+$/;
const ISSUE_URL_PATTERN = /^https?:\/\/([^/?#]+)\/issues\/([A-Z][A-Z0-9]*-\d+)\/?(?:[?#].*)?$/i;
const THREAD_URL_PATTERN = /^https?:\/\/([^/?#]+)\/threads\/(t_[0-9a-z]+)\/?(?:[?#].*)?$/;

/** Hosts that use an `/issues/` URL path but are not Boardflow. */
const NON_BOARDFLOW_HOSTS = new Set(['github.com', 'www.github.com', 'linear.app']);

export interface ParsedBoardflowUrl {
  /** The issue key (`BF-12`) or the thread ID (`t_...`). */
  identifier: string;
  /** The origin of the URL, such as `https://board.deviceflow.com`. */
  origin: string;
}

/**
 * Parse a Boardflow issue or thread URL. The match uses the URL path, so it works for
 * any host where Boardflow is deployed, other than known hosts of other trackers.
 */
export function parseBoardflowUrl(spec: string): ParsedBoardflowUrl | null {
  const trimmed = spec.trim();

  const issueMatch = trimmed.match(ISSUE_URL_PATTERN);
  if (issueMatch && !NON_BOARDFLOW_HOSTS.has(issueMatch[1].toLowerCase())) {
    return {
      identifier: issueMatch[2].toUpperCase(),
      origin: originOf(trimmed),
    };
  }

  const threadMatch = trimmed.match(THREAD_URL_PATTERN);
  if (threadMatch && !NON_BOARDFLOW_HOSTS.has(threadMatch[1].toLowerCase())) {
    return {
      identifier: threadMatch[2],
      origin: originOf(trimmed),
    };
  }

  return null;
}

/** True when the string is a Boardflow issue or thread URL. */
export function isBoardflowUrl(spec: string): boolean {
  return parseBoardflowUrl(spec) !== null;
}

/**
 * Parse any Boardflow issue reference: a URL, an issue key (`BF-12`), a number (`12`, `#12`),
 * a thread ID (`t_...`), or a branch name that ends with an issue key (`fix-login-bf-12`).
 *
 * Bare keys and branch names look the same as Linear keys. Call this only when Boardflow is
 * the configured tracker, or use `parseBoardflowUrl` for URLs.
 */
export function parseBoardflowIssueIdentifier(spec: string): ParsedIssueIdentifier | null {
  const trimmed = spec.trim();
  if (!trimmed) {
    return null;
  }

  const url = parseBoardflowUrl(trimmed);
  if (url) {
    return { identifier: url.identifier, url: trimmed };
  }

  if (THREAD_ID_PATTERN.test(trimmed)) {
    return { identifier: trimmed };
  }

  const keyMatch = trimmed.match(ISSUE_KEY_PATTERN);
  if (keyMatch) {
    return { identifier: `${keyMatch[1].toUpperCase()}-${keyMatch[2]}` };
  }

  const numberMatch = trimmed.match(/^#?(\d+)$/);
  if (numberMatch) {
    return { identifier: numberMatch[1] };
  }

  const branchMatch = trimmed.match(/(?:^|[-_/])([A-Z][A-Z0-9]*-\d+)$/i);
  if (branchMatch && !/^https?:\/\//i.test(trimmed)) {
    return { identifier: branchMatch[1].toUpperCase() };
  }

  return null;
}

/** The canonical URL tim stores for a Boardflow issue. */
export function boardflowIssueUrl(origin: string, issueKey: string): string {
  return `${origin.replace(/\/+$/, '')}/issues/${issueKey.toUpperCase()}`;
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return `https://${DEFAULT_BOARDFLOW_HOST}`;
  }
}
