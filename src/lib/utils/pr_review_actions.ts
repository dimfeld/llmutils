import { normalizeGitHubUsername } from '$common/github/username.js';

/** A PR that the review actions menu can act on. */
export interface PrReviewActionTarget {
  owner: string;
  repo: string;
  prNumber: number;
  prUrl: string;
  title?: string | null;
  /** True when the PR is a draft. */
  draft: boolean;
  /** True when the current user can change the draft state of the PR. */
  canToggleDraft: boolean;
  /** True when the tim review label is already on the PR. */
  hasTimReviewLabel: boolean;
  /** Logins that cannot be requested on this PR, such as the author and current reviewers. */
  exclude: string[];
}

/** The actions that the user selected in the menu. */
export interface PrReviewActionSelection {
  markReady: boolean;
  reviewers: string[];
  timReview: boolean;
}

/** The actions to run on one PR. */
export interface PrReviewActionPlan {
  target: PrReviewActionTarget;
  markReady: boolean;
  reviewers: string[];
  timReview: boolean;
}

/**
 * Finds the actions that apply to each PR. Each PR gets only the actions that make sense for it:
 * a PR that is not a draft is not marked ready, a PR that has the tim review label does not get it
 * again, and a reviewer that is excluded on a PR is not requested there. PRs with no actions left
 * are not in the result.
 */
export function planPrReviewActions(
  targets: PrReviewActionTarget[],
  selection: PrReviewActionSelection
): PrReviewActionPlan[] {
  const plans: PrReviewActionPlan[] = [];
  const seen = new Set<string>();

  for (const target of targets) {
    if (seen.has(target.prUrl)) {
      continue;
    }
    seen.add(target.prUrl);

    const excluded = new Set(target.exclude.map((login) => normalizeGitHubUsername(login)));
    const reviewerSeen = new Set<string>();
    const reviewers: string[] = [];
    for (const login of selection.reviewers) {
      const normalized = normalizeGitHubUsername(login);
      if (excluded.has(normalized) || reviewerSeen.has(normalized)) {
        continue;
      }
      reviewerSeen.add(normalized);
      reviewers.push(login);
    }

    const plan: PrReviewActionPlan = {
      target,
      markReady: selection.markReady && target.draft && target.canToggleDraft,
      reviewers,
      timReview: selection.timReview && !target.hasTimReviewLabel,
    };

    if (plan.markReady || plan.reviewers.length > 0 || plan.timReview) {
      plans.push(plan);
    }
  }

  return plans;
}

/** A short description of what a plan does, such as "marked ready, 2 reviewers requested". */
export function describePrReviewActionPlan(plan: PrReviewActionPlan): string {
  const parts: string[] = [];
  if (plan.markReady) {
    parts.push('marked ready');
  }
  if (plan.reviewers.length > 0) {
    parts.push(`requested ${plan.reviewers.join(', ')}`);
  }
  if (plan.timReview) {
    parts.push('requested tim review');
  }
  return parts.join(', ');
}
