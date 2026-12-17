import type { ReviewIssueState } from '../formatters/review_formatter.js';
import { REVIEWFLOW_LOGIN } from './comment_parsers.js';

export const FINDING_OUTCOMES = ['fixed', 'incorrect', 'declined', 'deferred', 'unknown'] as const;
export type FindingOutcome = (typeof FINDING_OUTCOMES)[number];

/** What set the outcome. `none` means that there is no evidence, so the outcome is `unknown`. */
export type FindingOutcomeSource = 'rule' | 'model' | 'none';

export interface FindingReply {
  author: string | null;
  /** The reply without HTML comments. */
  body: string;
  createdAt: string | null;
}

/** The disposition of a plan `reviewIssues` entry. */
export interface FindingDisposition {
  state: ReviewIssueState;
  reason: string | null;
}

export interface FindingOutcomeResult {
  outcome: FindingOutcome;
  outcomeReason: string | null;
  outcomeSource: FindingOutcomeSource;
  /**
   * True when a rule gives a firm result that the label step must not replace. When it is false,
   * `outcome` is the fallback to use if the label step cannot decide.
   */
  outcomeLocked: boolean;
  fixSha: string | null;
}

type ReviewFlowVerdict = 'fixed' | 'accepted' | 'not-resolved';

// The lookahead requires a digit, so that words such as "defaced" are not commit hashes.
const SHA = '[`\\[]*((?=[a-f]*\\d)[0-9a-f]{7,40})\\b';
const FIXED_IN_SHA = new RegExp(`(?<!\\bnot )\\bfixed in (?:commit )?${SHA}`, 'i');
const COMMIT_SHA = new RegExp(`\\b(?:in|commit) ${SHA}`, 'i');
const DUPLICATE_REASON =
  /^\s*(?:this\s+(?:is\s+an?\s+(?:exact\s+)?)?)?duplicates?\s+(?:of|issue|finding)\b/i;

function parseReviewFlowVerdict(reply: FindingReply): ReviewFlowVerdict | null {
  if (reply.author !== REVIEWFLOW_LOGIN) {
    return null;
  }
  const verdict = reply.body.match(
    /^\s*(?:✅|💬)\s*\*\*(Fixed|Resolved|Accepted|Not resolved yet)\.?\*\*/u
  )?.[1];
  switch (verdict) {
    case 'Fixed':
    case 'Resolved':
      return 'fixed';
    case 'Accepted':
      return 'accepted';
    case 'Not resolved yet':
      return 'not-resolved';
    default:
      return null;
  }
}

function findSha(replies: readonly FindingReply[], pattern: RegExp): string | null {
  for (const reply of replies.toReversed()) {
    const sha = reply.author === REVIEWFLOW_LOGIN ? null : reply.body.match(pattern)?.[1];
    if (sha) {
      return sha.toLowerCase();
    }
  }
  return null;
}

/**
 * Decide the outcome of a finding from the replies (oldest first) and the plan disposition.
 * The first rule that matches is used. The resolved flag of a thread is not an input, because
 * rejected findings are resolved too.
 */
export function determineOutcome(
  replies: readonly FindingReply[],
  disposition: FindingDisposition | null
): FindingOutcomeResult {
  const verdicts = replies.map(parseReviewFlowVerdict);
  const verdictIndex = verdicts.findLastIndex((verdict) => verdict !== null);
  const verdict = verdicts[verdictIndex] ?? null;

  if (verdict === 'fixed') {
    return {
      outcome: 'fixed',
      outcomeReason: null,
      outcomeSource: 'rule',
      outcomeLocked: true,
      fixSha: findSha(replies, FIXED_IN_SHA) ?? findSha(replies, COMMIT_SHA),
    };
  }

  // ReviewFlow looked at the replies before a "Not resolved yet" verdict and did not agree.
  const currentReplies = verdict === 'not-resolved' ? replies.slice(verdictIndex + 1) : replies;
  const fixedInSha = findSha(currentReplies, FIXED_IN_SHA);
  if (fixedInSha) {
    return {
      outcome: 'fixed',
      outcomeReason: null,
      outcomeSource: 'rule',
      outcomeLocked: true,
      fixSha: fixedInSha,
    };
  }

  if (disposition?.state === 'non-blocking') {
    return {
      outcome: 'deferred',
      outcomeReason: disposition.reason,
      outcomeSource: 'rule',
      outcomeLocked: true,
      fixSha: null,
    };
  }

  if (verdict === 'accepted') {
    const authorReply = replies
      .slice(0, verdictIndex)
      .findLast((reply) => reply.author !== REVIEWFLOW_LOGIN);
    return {
      outcome: 'declined',
      outcomeReason: authorReply?.body ?? replies[verdictIndex].body,
      outcomeSource: 'rule',
      outcomeLocked: false,
      fixSha: null,
    };
  }

  if (disposition?.state === 'rejected') {
    const isDuplicate = DUPLICATE_REASON.test(disposition.reason ?? '');
    return {
      outcome: isDuplicate ? 'unknown' : 'declined',
      outcomeReason: disposition.reason,
      outcomeSource: 'rule',
      // The reason of a duplicate says nothing about the defect. Only replies can.
      outcomeLocked: isDuplicate && replies.length === 0,
      fixSha: null,
    };
  }

  return {
    outcome: 'unknown',
    outcomeReason: null,
    outcomeSource: 'none',
    outcomeLocked: false,
    fixSha: null,
  };
}
