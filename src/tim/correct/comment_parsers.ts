import * as z from 'zod/v4';

import type { ReviewSeverity } from '../db/review.js';

/** Severity of a finding. `note` is not a defect, so it is never the severity of a finding. */
export type FindingSeverity = Exclude<ReviewSeverity, 'note'>;

export const REVIEWFLOW_LOGIN = 'df-reviewflow[bot]';
export const CODEX_CONNECTOR_LOGIN = 'chatgpt-codex-connector[bot]';

export interface ParsedFindingComment {
  /** The comment without HTML comments, encoded payloads, and bot footers. */
  text: string;
  severity: FindingSeverity | null;
  category: string | null;
  /** The reviewer rule set, such as `thermo-nuclear`. Only ReviewFlow supplies it. */
  agentType: string | null;
}

const SEVERITY_MAP: Readonly<Record<string, FindingSeverity>> = {
  critical: 'critical',
  high: 'major',
  major: 'major',
  medium: 'minor',
  low: 'minor',
  minor: 'minor',
  info: 'info',
};

const CODEX_PRIORITY_MAP: Readonly<Record<string, FindingSeverity>> = {
  P0: 'critical',
  P1: 'major',
  P2: 'minor',
  P3: 'minor',
};

/** Map the severity name of any review tool to a tim severity. */
export function normalizeSeverity(value: string | null | undefined): FindingSeverity | null {
  return SEVERITY_MAP[value?.trim().toLowerCase() ?? ''] ?? null;
}

export function stripHtmlComments(body: string): string {
  return body.replace(/<!--[\s\S]*?-->/g, '').trim();
}

/**
 * Comments that tim posts, and comments from people. Both are plain text. tim adds a
 * `Location:` header when an issue has more than one line range, also when it posts with the
 * account of a person.
 */
export function parsePlainComment(body: string): ParsedFindingComment {
  return {
    text: stripHtmlComments(body).replace(/^Location: [^\n]*\n\n/, ''),
    severity: null,
    category: null,
    agentType: null,
  };
}

const reviewFlowPayloadSchema = z.object({
  severity: z.string().nullish(),
  agentType: z.string().nullish(),
  category: z.string().nullish(),
});

function decodeReviewFlowPayload(body: string): z.infer<typeof reviewFlowPayloadSchema> | null {
  const encoded = body.match(/<!--\s*reviewflow-finding:([A-Za-z0-9_=-]+)\s*-->/)?.[1];
  if (!encoded) {
    return null;
  }
  try {
    return reviewFlowPayloadSchema.parse(
      JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
    );
  } catch {
    // The payload is optional metadata. The visible text still has the finding.
    return null;
  }
}

/** ReviewFlow comments have an encoded JSON payload in an HTML comment, and a footer. */
export function parseReviewFlowComment(body: string): ParsedFindingComment {
  const payload = decodeReviewFlowPayload(body);
  return {
    text: stripHtmlComments(body)
      .replace(/<sub>ReviewFlow finding [\s\S]*?<\/sub>\s*$/, '')
      .trim(),
    severity: normalizeSeverity(payload?.severity),
    category: payload?.category ?? null,
    agentType: payload?.agentType ?? null,
  };
}

/** Codex connector comments have a priority badge before the title, and a feedback footer. */
export function parseCodexComment(body: string): ParsedFindingComment {
  const badge = /(?:<sub>)*!\[(P\d) Badge\]\([^)]*\)(?:<\/sub>)*\s*/;
  const priority = body.match(badge)?.[1];
  return {
    text: stripHtmlComments(body)
      .replace(badge, '')
      .replace(/\s*Useful\? React with[^\n]*$/, '')
      .trim(),
    severity: priority ? (CODEX_PRIORITY_MAP[priority] ?? null) : null,
    category: null,
    agentType: null,
  };
}

export function parseFindingComment(author: string | null, body: string): ParsedFindingComment {
  switch (author) {
    case REVIEWFLOW_LOGIN:
      return parseReviewFlowComment(body);
    case CODEX_CONNECTOR_LOGIN:
      return parseCodexComment(body);
    default:
      return parsePlainComment(body);
  }
}

/** The text of a tim review issue, in the same form as when tim posts it as a PR comment. */
export function formatIssueText(issue: { content: string; suggestion?: string | null }): string {
  const content = issue.content.trim();
  const suggestion = issue.suggestion?.trim();
  return suggestion ? `${content}\n\nSuggestion: ${suggestion}` : content;
}

/** Text that shows that an agent wrote a comment that a person's account posted. */
const AGENT_MARKER = /\[autoreview|source: (?:claude-code|codex-cli)|AI reviewer:/i;

export function isBotLogin(login: string | null): boolean {
  return login?.endsWith('[bot]') ?? false;
}

export function hasAgentMarker(body: string): boolean {
  return AGENT_MARKER.test(body);
}
