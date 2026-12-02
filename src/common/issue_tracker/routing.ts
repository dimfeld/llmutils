/**
 * Pick the issue tracker for an issue reference when a project uses more than one tracker.
 *
 * `issueTracker` in the config is the default tracker. `additionalIssueTrackers` lists the
 * other trackers that the project uses. The rules:
 * 1. A URL goes to the tracker that owns it (Boardflow, Linear or GitHub).
 * 2. A key such as `BF-12`, or a branch name that ends with one, goes to Boardflow when the
 *    project uses Boardflow and the prefix is the Boardflow prefix (`boardflow.issuePrefix`,
 *    default `BF`). Another key goes to Linear when the project uses Linear.
 * 3. Everything else goes to the default tracker.
 */

import { parseBoardflowUrl } from '../boardflow/identifiers.ts';
import type { TimConfig } from '../../tim/configSchema.ts';
import type { IssueTrackerType } from './types.ts';

export const DEFAULT_BOARDFLOW_ISSUE_PREFIX = 'BF';

type TrackerConfig = Pick<TimConfig, 'issueTracker' | 'additionalIssueTrackers' | 'boardflow'>;

const LINEAR_URL_PATTERN = /^https:\/\/linear\.app\/[^/]+\/issue\/[A-Z][A-Z0-9]*-\d+(?:\/[^/]*)?$/i;
const GITHUB_ISSUE_URL_PATTERN = /^https:\/\/(?:www\.)?github\.com\/[^/]+\/[^/]+\/issues\/\d+/i;
const ISSUE_KEY_PATTERN = /(?:^|[-_/])([A-Z][A-Z0-9]*)-\d+$/i;

/** The default tracker of the project. */
export function getDefaultIssueTrackerType(config: TrackerConfig): IssueTrackerType {
  return config.issueTracker ?? 'github';
}

/** All trackers that the project uses. The default tracker is first. */
export function getProjectIssueTrackerTypes(config: TrackerConfig): IssueTrackerType[] {
  return [
    ...new Set([getDefaultIssueTrackerType(config), ...(config.additionalIssueTrackers ?? [])]),
  ];
}

/** True when the project uses this tracker, as the default or as an additional tracker. */
export function projectUsesIssueTracker(config: TrackerConfig, tracker: IssueTrackerType): boolean {
  return getProjectIssueTrackerTypes(config).includes(tracker);
}

export function getBoardflowIssuePrefix(config: TrackerConfig): string {
  return (config.boardflow?.issuePrefix ?? DEFAULT_BOARDFLOW_ISSUE_PREFIX).toUpperCase();
}

/** The tracker that owns an issue URL, or null if the input is not a known issue URL. */
export function detectIssueTrackerFromUrl(spec: string): IssueTrackerType | null {
  const trimmed = spec.trim();
  if (parseBoardflowUrl(trimmed)) return 'boardflow';
  if (LINEAR_URL_PATTERN.test(trimmed)) return 'linear';
  if (GITHUB_ISSUE_URL_PATTERN.test(trimmed)) return 'github';
  return null;
}

/** The tracker to use for an issue reference. See the module comment for the rules. */
export function resolveIssueTrackerTypeForSpec(
  spec: string,
  config: TrackerConfig
): IssueTrackerType {
  const trimmed = spec.trim();
  const fromUrl = detectIssueTrackerFromUrl(trimmed);
  if (fromUrl) {
    return fromUrl;
  }

  const defaultTracker = getDefaultIssueTrackerType(config);
  const keyMatch = /^https?:\/\//i.test(trimmed) ? null : trimmed.match(ISSUE_KEY_PATTERN);
  if (keyMatch) {
    const prefix = keyMatch[1].toUpperCase();
    if (
      projectUsesIssueTracker(config, 'boardflow') &&
      prefix === getBoardflowIssuePrefix(config)
    ) {
      return 'boardflow';
    }
    if (projectUsesIssueTracker(config, 'linear')) {
      return 'linear';
    }
  }

  return defaultTracker;
}

/**
 * The config to pass to `getIssueTracker` for one issue reference. It is the same object when
 * the reference goes to the default tracker.
 */
export function configForIssueSpec<T extends TrackerConfig>(spec: string, config: T): T {
  const trackerType = resolveIssueTrackerTypeForSpec(spec, config);
  return trackerType === getDefaultIssueTrackerType(config)
    ? config
    : { ...config, issueTracker: trackerType };
}
