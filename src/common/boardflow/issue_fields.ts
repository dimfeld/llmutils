/** The values and limits of the Boardflow API. Browser code also uses this module. */

export const BOARDFLOW_ISSUE_PRIORITIES = ['urgent', 'high', 'medium', 'low', 'none'] as const;
export type BoardflowIssuePriority = (typeof BOARDFLOW_ISSUE_PRIORITIES)[number];

export const BOARDFLOW_ISSUE_CATEGORIES = [
  'bug',
  'feature',
  'improvement',
  'maintenance',
  'investigation',
] as const;
export type BoardflowIssueCategory = (typeof BOARDFLOW_ISSUE_CATEGORIES)[number];

export const BOARDFLOW_TITLE_MAX_LENGTH = 300;
export const BOARDFLOW_BODY_MAX_LENGTH = 65_536;
