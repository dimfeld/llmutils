import type { ReviewIssue, ReviewIssueState } from '../formatters/review_formatter.js';

export type ReviewIssueWithOptionalNote = Omit<ReviewIssue, 'severity'> & {
  severity: ReviewIssue['severity'] | 'note';
};

/** Older plan files used `rejected: true`; keep those records fully compatible. */
export function getReviewIssueState(
  issue: Pick<ReviewIssue, 'state' | 'rejected'>
): ReviewIssueState | undefined {
  return issue.state ?? (issue.rejected === true ? 'rejected' : undefined);
}

export function hasReviewIssueDisposition(issue: Pick<ReviewIssue, 'state' | 'rejected'>): boolean {
  return getReviewIssueState(issue) !== undefined;
}

export function filterActionableReviewIssues<T extends ReviewIssueWithOptionalNote>(
  issues: readonly T[]
): Array<T & ReviewIssue> {
  return issues.filter((issue): issue is T & ReviewIssue => issue.severity !== 'note');
}

export function partitionReviewIssues<T extends ReviewIssueWithOptionalNote>(
  issues: readonly T[]
): {
  open: Array<T & ReviewIssue>;
  rejected: Array<T & ReviewIssue>;
  nonBlocking: Array<T & ReviewIssue>;
} {
  const actionableIssues = filterActionableReviewIssues(issues);
  return actionableIssues.reduce<{
    open: Array<T & ReviewIssue>;
    rejected: Array<T & ReviewIssue>;
    nonBlocking: Array<T & ReviewIssue>;
  }>(
    (partition, issue) => {
      if (getReviewIssueState(issue) === 'rejected') {
        partition.rejected.push(issue);
      } else if (getReviewIssueState(issue) === 'non-blocking') {
        partition.nonBlocking.push(issue);
      } else {
        partition.open.push(issue);
      }
      return partition;
    },
    { open: [], rejected: [], nonBlocking: [] }
  );
}

/** The stable identity of a saved review issue. Two issues with the same key are the same finding. */
export function reviewIssueKey(
  issue: Pick<ReviewIssue, 'category' | 'content' | 'file' | 'line'>
): string {
  // `file` and `line` locate the finding; `category` and `content` describe what is wrong.
  // `id` is positional per review run, so it is not stable. Severity, suggestion, and source can
  // change without changing the finding. Rejection fields are disposition metadata, not identity.
  const identityFields: Record<string, string | undefined> = {
    category: issue.category,
    content: issue.content,
    file: issue.file,
    line: issue.line == null ? undefined : String(issue.line),
  };
  const identity = Object.fromEntries(
    Object.entries(identityFields).sort(([left], [right]) => left.localeCompare(right))
  );
  return JSON.stringify(identity);
}
