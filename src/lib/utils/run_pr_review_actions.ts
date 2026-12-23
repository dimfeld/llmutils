import { toast } from 'svelte-sonner';

import {
  requestPrReviewers,
  requestTimReviewLabel,
  togglePrDraftStatus,
} from '#lib/remote/pr_status.remote.js';
import { getProjectPrs } from '#lib/remote/project_prs.remote.js';
import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';
import {
  describePrReviewActionPlan,
  type PrReviewActionPlan,
} from '#lib/utils/pr_review_actions.js';

async function runPlan(plan: PrReviewActionPlan): Promise<void> {
  const { owner, repo, prNumber, prUrl } = plan.target;
  const prTarget = { owner, repo, prNumber, prUrl };

  // Mark the PR ready first, so that reviewers get a PR that is ready to review.
  if (plan.markReady) {
    await togglePrDraftStatus({ ...prTarget, draft: false });
  }
  if (plan.reviewers.length > 0) {
    await requestPrReviewers({ ...prTarget, reviewers: plan.reviewers });
  }
  if (plan.timReview) {
    await requestTimReviewLabel(prTarget);
  }
}

/**
 * Runs the review actions on each PR in the background and shows the progress in toasts.
 * The caller does not wait, so the user can go to a different PR and start more requests.
 * PRs run in parallel; the steps for one PR run in order.
 */
export function runPrReviewActionsInBackground(
  plans: PrReviewActionPlan[],
  options: { projectId?: string } = {}
): Promise<void> {
  if (plans.length === 0) {
    return Promise.resolve();
  }

  const label =
    plans.length === 1
      ? `PR #${plans[0].target.prNumber}`
      : `${plans.length} PRs (${plans.map((plan) => `#${plan.target.prNumber}`).join(', ')})`;
  const toastId = toast.loading(`Updating ${label}...`);

  return Promise.allSettled(plans.map((plan) => runPlan(plan))).then((results) => {
    const failures: string[] = [];
    const successes: string[] = [];
    results.forEach((result, index) => {
      const plan = plans[index];
      if (result.status === 'fulfilled') {
        successes.push(`#${plan.target.prNumber}: ${describePrReviewActionPlan(plan)}`);
      } else {
        failures.push(`#${plan.target.prNumber}: ${extractRemoteErrorMessage(result.reason)}`);
      }
    });

    if (failures.length === 0) {
      toast.success(`Updated ${label}`, { id: toastId, description: successes.join('\n') });
    } else {
      toast.error(
        failures.length === plans.length
          ? `Failed to update ${label}`
          : `Failed to update ${failures.length} of ${plans.length} PRs`,
        { id: toastId, description: failures.join('\n'), duration: 15_000 }
      );
    }

    if (options.projectId) {
      void getProjectPrs({ projectId: options.projectId })
        .refresh()
        .catch(() => {});
    }
  });
}
