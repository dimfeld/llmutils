// Finds the review guide of a plan, a branch, or a PR, and resolves its issues. The commands use this
// module for the local database, and the server uses it for the requests of a remote host.
//
// The web server loads this module, so do not import commands or executors here. Use relative
// imports only.

import type { Database } from 'bun:sqlite';

import { parseOwnerRepoFromRepositoryId } from '../../common/github/pull_requests.js';
import { getPlanByPlanId, type PlanRow } from '../db/plan.js';
import {
  getLinkedPlansByPrUrl,
  getPrStatusByUrl,
  getPrStatusForPlan,
  type PrStatusRow,
} from '../db/pr_status.js';
import { getProjectById } from '../db/project.js';
import {
  getLatestReviewByPrUrl,
  getReviewIssueById,
  getReviewIssues,
  getReviewsByPlanUuid,
  getReviewsByPrUrl,
  updateReviewIssue,
  type ReviewIssueRow,
  type ReviewRow,
  type ReviewWithIssueCounts,
} from '../db/review.js';
import { getReviewChangedPaths } from '../db/review_file.js';

/** `prUrl` must be canonical. Its project is optional, and only the selection `complete` uses it. */
export type ReviewGuideTarget =
  | { prUrl: string; projectId?: number | null }
  | { projectId: number; planId: number }
  | { projectId: number; branch: string };

export const REVIEW_GUIDE_SELECTIONS = ['guide', 'complete'] as const;
/**
 * - `guide`: the latest review with a guide text, also from the linked plans or PRs.
 * - `complete`: the latest complete review of a PR itself, also without a guide text.
 */
export type ReviewGuideSelection = (typeof REVIEW_GUIDE_SELECTIONS)[number];

export type ReviewGuideIssue = Pick<
  ReviewIssueRow,
  | 'id'
  | 'severity'
  | 'category'
  | 'content'
  | 'file'
  | 'line'
  | 'start_line'
  | 'suggestion'
  | 'source'
  | 'resolved'
>;

/** All that the commands need. It is also the answer of the server, so it must be valid JSON. */
export interface ReviewGuideLookup {
  /** For example `plan 12: Title`. */
  label: string;
  /** The title of the plan or the PR, or the label when there is no title. */
  title: string;
  /** A line that names the linked PRs or plans. Empty when there are none. */
  linkedSummary: string;
  /** Null when the target has no review for the selection. The counts do not include notes. */
  review: {
    id: number;
    reviewGuide: string | null;
    issueCount: number;
    unresolvedCount: number;
  } | null;
  /** All issues of the review, also the notes and the resolved issues. */
  issues: ReviewGuideIssue[];
  /** The paths of the changed files of the review. */
  changedPaths: string[];
}

export interface ResolveReviewIssueInput {
  issueId: number;
  resolved: boolean;
  /** The issue must be in the latest guide of this target. */
  target?: ReviewGuideTarget;
}

/** The new state of an issue. */
export type ReviewIssueState = Pick<ReviewIssueRow, 'id' | 'resolved'>;

/** The request cannot be done. The message is for the user. */
export class ReviewGuideError extends Error {
  constructor(
    readonly kind: 'not_found' | 'invalid' | 'conflict',
    message: string
  ) {
    super(message);
    this.name = 'ReviewGuideError';
  }
}

interface FoundTarget {
  label: string;
  title: string;
  linkedSummary: string;
  reviews: ReviewWithIssueCounts[];
}

function parseJsonStringArray(value: string | null): string[] {
  if (!value) {
    return [];
  }

  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0);
  } catch {
    return [];
  }
}

function findPlansByBranch(db: Database, projectId: number, branch: string): PlanRow[] {
  return db
    .prepare(
      `
        SELECT *
        FROM plan
        WHERE project_id = ?
          AND branch = ?
        ORDER BY updated_at DESC, plan_id DESC, uuid DESC
      `
    )
    .all(projectId, branch) as PlanRow[];
}

function findPrsByBranch(db: Database, projectId: number, branch: string): PrStatusRow[] {
  const project = getProjectById(db, projectId);
  const ownerRepo = project ? parseOwnerRepoFromRepositoryId(project.repository_id) : null;
  if (!ownerRepo) {
    return [];
  }

  return db
    .prepare(
      `
        SELECT *
        FROM pr_status
        WHERE owner = ?
          AND repo = ?
          AND head_branch = ?
        ORDER BY updated_at DESC, id DESC
      `
    )
    .all(ownerRepo.owner, ownerRepo.repo, branch) as PrStatusRow[];
}

function getLinkedPrUrls(db: Database, plan: PlanRow): string[] {
  return getPrStatusForPlan(db, plan.uuid, parseJsonStringArray(plan.pull_request)).map(
    (detail) => detail.status.pr_url
  );
}

function buildPlanTarget(
  db: Database,
  plan: PlanRow,
  linkedPrUrls: string[] = getLinkedPrUrls(db, plan)
): FoundTarget {
  const label = `plan ${plan.plan_id}${plan.title ? `: ${plan.title}` : ''}`;
  return {
    label,
    title: plan.title ?? label,
    linkedSummary: linkedPrUrls.length > 0 ? `Linked PRs: ${linkedPrUrls.join(', ')}` : '',
    reviews: getReviewsByPlanUuid(db, plan.uuid, { linkedPrUrls }),
  };
}

function buildPrTarget(db: Database, prUrl: string): FoundTarget {
  const pr = getPrStatusByUrl(db, prUrl)?.status;
  const resolvedPrUrl = pr?.pr_url ?? prUrl;
  const linkedPlans = getLinkedPlansByPrUrl(db, [resolvedPrUrl]).get(resolvedPrUrl) ?? [];
  const label = pr ? `PR #${pr.pr_number}${pr.title ? `: ${pr.title}` : ''}` : resolvedPrUrl;

  return {
    label,
    title: pr?.title ?? label,
    linkedSummary:
      linkedPlans.length > 0
        ? `Linked plans: ${linkedPlans.map((plan) => plan.planId).join(', ')}`
        : '',
    reviews: getReviewsByPrUrl(db, resolvedPrUrl, {
      linkedPlanUuids: linkedPlans.map((plan) => plan.planUuid),
    }),
  };
}

function findBranchTarget(db: Database, projectId: number, branch: string): FoundTarget {
  const branchPlans = findPlansByBranch(db, projectId, branch);
  const branchPrs = findPrsByBranch(db, projectId, branch);

  if (branchPlans.length === 1) {
    const linkedPrUrls = getLinkedPrUrls(db, branchPlans[0]);
    if (branchPrs.every((pr) => linkedPrUrls.includes(pr.pr_url))) {
      return buildPlanTarget(db, branchPlans[0], linkedPrUrls);
    }
  }

  if (branchPlans.length === 0 && branchPrs.length === 1) {
    return buildPrTarget(db, branchPrs[0].pr_url);
  }

  if (branchPlans.length === 0 && branchPrs.length === 0) {
    const review = db
      .prepare(
        `
          SELECT *
          FROM review
          WHERE project_id = ?
            AND branch = ?
            AND pr_url IS NOT NULL
          ORDER BY created_at DESC, id DESC
          LIMIT 1
        `
      )
      .get(projectId, branch) as { pr_url: string } | null;
    if (review?.pr_url) {
      return buildPrTarget(db, review.pr_url);
    }
    throw new ReviewGuideError(
      'not_found',
      `No plan, PR, or review guide found for branch "${branch}".`
    );
  }

  throw new ReviewGuideError(
    'invalid',
    `Branch "${branch}" is ambiguous. It matches ${branchPlans.length} plan(s) and ${branchPrs.length} PR(s); use a plan ID or PR URL.`
  );
}

function findTarget(db: Database, target: ReviewGuideTarget): FoundTarget {
  if ('prUrl' in target) {
    return buildPrTarget(db, target.prUrl);
  }
  if ('branch' in target) {
    return findBranchTarget(db, target.projectId, target.branch);
  }
  const plan = getPlanByPlanId(db, target.projectId, target.planId);
  if (!plan) {
    throw new ReviewGuideError(
      'not_found',
      `Plan ${target.planId} was not found in the current project.`
    );
  }
  return buildPlanTarget(db, plan);
}

/** A review in progress has no guide text, so this does not select it. */
function getLatestReviewGuide(reviews: ReviewWithIssueCounts[]): ReviewWithIssueCounts | null {
  return (
    reviews.find((review) => review.review_guide != null && review.review_guide.trim() !== '') ??
    null
  );
}

function getLatestCompleteReview(db: Database, target: ReviewGuideTarget): ReviewRow | null {
  if (!('prUrl' in target)) {
    throw new ReviewGuideError('invalid', 'The latest complete review is available only for a PR.');
  }
  return getLatestReviewByPrUrl(db, target.prUrl, {
    projectId: target.projectId ?? undefined,
    status: 'complete',
  });
}

function toReviewGuideIssue(issue: ReviewIssueRow): ReviewGuideIssue {
  return {
    id: issue.id,
    severity: issue.severity,
    category: issue.category,
    content: issue.content,
    file: issue.file,
    line: issue.line,
    start_line: issue.start_line,
    suggestion: issue.suggestion,
    source: issue.source,
    resolved: issue.resolved,
  };
}

/**
 * Finds a review of a target with its issues. Throws a `ReviewGuideError` when the target does not
 * exist or is ambiguous. A target without a review is not an error.
 */
export function lookupReviewGuide(
  db: Database,
  target: ReviewGuideTarget,
  selection: ReviewGuideSelection
): ReviewGuideLookup {
  const { reviews, ...description } = findTarget(db, target);
  const review =
    selection === 'complete' ? getLatestCompleteReview(db, target) : getLatestReviewGuide(reviews);
  if (!review) {
    return { ...description, review: null, issues: [], changedPaths: [] };
  }

  const issues = getReviewIssues(db, review.id).map(toReviewGuideIssue);
  const actionable = issues.filter((issue) => issue.severity !== 'note');
  return {
    ...description,
    review: {
      id: review.id,
      reviewGuide: review.review_guide,
      issueCount: actionable.length,
      unresolvedCount: actionable.filter((issue) => issue.resolved === 0).length,
    },
    issues,
    changedPaths: getReviewChangedPaths(db, review.id),
  };
}

export function noReviewGuideMessage(label: string): string {
  return `No stored review guide found for ${label}.`;
}

/** Throws a `ReviewGuideError` when the issue does not exist or is a note. */
export function getResolvableReviewIssue(db: Database, issueId: number): ReviewIssueRow {
  const issue = getReviewIssueById(db, issueId);
  if (!issue) {
    throw new ReviewGuideError('not_found', `Review issue ${issueId} was not found.`);
  }
  if (issue.severity === 'note') {
    throw new ReviewGuideError('invalid', 'Notes cannot be resolved.');
  }
  return issue;
}

/**
 * Marks an issue as resolved or unresolved, with its checks in the same transaction. A repeated call
 * is harmless. Throws a `ReviewGuideError` when a check fails.
 */
export function resolveReviewIssue(
  db: Database,
  { issueId, resolved, target }: ResolveReviewIssueInput
): ReviewIssueState {
  return db
    .transaction((): ReviewIssueState => {
      const issue = getResolvableReviewIssue(db, issueId);
      if (target) {
        const { label, reviews } = findTarget(db, target);
        const review = getLatestReviewGuide(reviews);
        if (!review) {
          throw new ReviewGuideError('not_found', noReviewGuideMessage(label));
        }
        if (issue.review_id !== review.id) {
          throw new ReviewGuideError(
            'conflict',
            `Review issue ${issueId} does not belong to latest review #${review.id}.`
          );
        }
      }
      const updated = updateReviewIssue(db, issueId, { resolved })!;
      return { id: updated.id, resolved: updated.resolved };
    })
    .immediate();
}
