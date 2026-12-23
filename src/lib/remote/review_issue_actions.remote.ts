import { command } from '$app/server';
import { error } from '@sveltejs/kit';
import type { Database } from 'bun:sqlite';
import * as z from 'zod';

import { getServerContext } from '#lib/server/init.js';
import {
  loadPlanSchemaFromRow,
  writeSinglePlanMutationViaBatch,
} from '#lib/server/plan_batch_write.js';
import { createTaskFromIssue } from '$tim/commands/review.js';
import { getPlanByUuid } from '$tim/db/plan.js';
import { isReopenableCompletedStatus } from '$tim/plans/plan_state_utils.js';
import { getReviewById, getReviewIssues, type ReviewIssueRow } from '$tim/db/review.js';
import { getLinkedPlansByPrUrl } from '$tim/db/pr_status.js';
import type { PlanSchema } from '$tim/planSchema.js';
import type { ReviewIssue as ReviewFormatterIssue } from '$tim/formatters/review_formatter.js';
import { getProjectUuidForId, writePlanListRemove } from '$tim/sync/write_router.js';

function parseReviewIssuesJson(
  reviewIssuesJson: string | null
): NonNullable<PlanSchema['reviewIssues']> {
  if (!reviewIssuesJson) {
    return [];
  }

  try {
    return JSON.parse(reviewIssuesJson);
  } catch {
    return [];
  }
}

const planUuidSchema = z.object({
  planUuid: z.string().min(1),
});

const issueIndexSchema = z.object({
  planUuid: z.string().min(1),
  issueIndex: z.number().int().nonnegative(),
});

const reviewIssueSchema = z.object({
  reviewId: z.number().int(),
  issueId: z.number().int(),
});

const reviewIssueTaskSchema = z.object({
  reviewId: z.number().int(),
  issueId: z.number().int(),
  planUuid: z.string().min(1),
});

function isBulkTaskReviewIssue(issue: NonNullable<PlanSchema['reviewIssues']>[number]): boolean {
  return issue.severity !== 'info' && issue.rejected !== true && issue.state === undefined;
}

/**
 * Verify that a review is associated with the given plan, either directly (the
 * review was spawned from the plan and carries its `plan_uuid`) or indirectly
 * (the review's PR is linked to exactly this plan).
 */
function assertReviewLinkedToPlan(
  db: Database,
  review: { id: number; pr_url: string | null; plan_uuid: string | null },
  planUuid: string
): void {
  if (review.plan_uuid === planUuid) {
    return;
  }

  if (review.pr_url == null) {
    error(400, `Review ${review.id} is not associated with this plan`);
  }

  const linkedPlans = getLinkedPlansByPrUrl(db, [review.pr_url]).get(review.pr_url) ?? [];
  if (linkedPlans.length !== 1 || linkedPlans[0]?.planUuid !== planUuid) {
    error(400, 'PR is not linked to this plan');
  }
}

export const removeReviewIssue = command(issueIndexSchema, async ({ planUuid, issueIndex }) => {
  const { db, config } = await getServerContext();
  const plan = getPlanByUuid(db, planUuid);
  if (!plan) {
    error(404, 'Plan not found');
  }

  const issues = parseReviewIssuesJson(plan.review_issues);
  if (issueIndex >= issues.length) {
    error(400, 'Issue index out of range');
  }

  await writePlanListRemove(db, config, getProjectUuidForId(db, plan.project_id), {
    planUuid,
    list: 'reviewIssues',
    value: issues[issueIndex],
  });
});

export const convertReviewIssueToTask = command(
  issueIndexSchema,
  async ({ planUuid, issueIndex }) => {
    const { db, config } = await getServerContext();
    const plan = getPlanByUuid(db, planUuid);
    if (!plan) {
      error(404, 'Plan not found');
    }

    const issues = parseReviewIssuesJson(plan.review_issues);
    if (issueIndex >= issues.length) {
      error(400, 'Issue index out of range');
    }

    const issue = issues[issueIndex];
    const expectedIssuesJson = JSON.stringify(issues);
    const nextReviewIssues = issues.filter((_, index) => index !== issueIndex);
    const newTask = createTaskFromIssue(issue);
    const currentPlan = loadPlanSchemaFromRow(db, plan);
    const nextPlan = {
      ...currentPlan,
      status: isReopenableCompletedStatus(plan.status) ? 'in_progress' : currentPlan.status,
      reviewIssues: nextReviewIssues.length > 0 ? nextReviewIssues : undefined,
      tasks: [
        ...(currentPlan.tasks ?? []),
        {
          title: newTask.title,
          description: newTask.description ?? '',
          done: false,
        },
      ],
    };

    await writeSinglePlanMutationViaBatch(db, config, plan, nextPlan, {
      precondition: () => {
        const latestPlan = getPlanByUuid(db, planUuid);
        if (!latestPlan) {
          error(404, 'Plan not found');
        }
        const latestIssues = parseReviewIssuesJson(latestPlan.review_issues);
        if (JSON.stringify(latestIssues) !== expectedIssuesJson) {
          error(409, 'Review issues changed; refresh and try again');
        }
      },
      legacyErrorMessage: 'Cannot convert review issue to follow-up item with sync-routed writes',
    });
  }
);

export const convertAllReviewIssuesToTasks = command(planUuidSchema, async ({ planUuid }) => {
  const { db, config } = await getServerContext();
  const plan = getPlanByUuid(db, planUuid);
  if (!plan) {
    error(404, 'Plan not found');
  }

  const issues = parseReviewIssuesJson(plan.review_issues);
  if (issues.length === 0) {
    error(400, 'Plan has no review issues');
  }

  const expectedIssuesJson = JSON.stringify(issues);
  const taskIssues = issues.filter(isBulkTaskReviewIssue);
  if (taskIssues.length === 0) {
    error(400, 'Plan has no actionable review issues');
  }

  const remainingIssues = issues.filter((issue) => !isBulkTaskReviewIssue(issue));
  const newTasks = taskIssues.map((issue) => createTaskFromIssue(issue));
  const currentPlan = loadPlanSchemaFromRow(db, plan);
  const nextPlan = {
    ...currentPlan,
    status: isReopenableCompletedStatus(plan.status) ? 'in_progress' : currentPlan.status,
    reviewIssues: remainingIssues.length > 0 ? remainingIssues : undefined,
    tasks: [
      ...(currentPlan.tasks ?? []),
      ...newTasks.map((task) => ({
        title: task.title,
        description: task.description ?? '',
        done: false,
      })),
    ],
  };

  await writeSinglePlanMutationViaBatch(db, config, plan, nextPlan, {
    precondition: () => {
      const latestPlan = getPlanByUuid(db, planUuid);
      if (!latestPlan) {
        error(404, 'Plan not found');
      }
      const latestIssues = parseReviewIssuesJson(latestPlan.review_issues);
      if (JSON.stringify(latestIssues) !== expectedIssuesJson) {
        error(409, 'Review issues changed; refresh and try again');
      }
    },
    legacyErrorMessage: 'Cannot convert review issues to follow-up items with sync-routed writes',
  });
});

export const clearReviewIssues = command(planUuidSchema, async ({ planUuid }) => {
  const { db, config } = await getServerContext();
  const plan = getPlanByUuid(db, planUuid);
  if (!plan) {
    error(404, 'Plan not found');
  }

  const issues = parseReviewIssuesJson(plan.review_issues);
  if (issues.length === 0) {
    return;
  }
  await writeSinglePlanMutationViaBatch(
    db,
    config,
    plan,
    {
      ...loadPlanSchemaFromRow(db, plan),
      reviewIssues: undefined,
    },
    {
      legacyErrorMessage: 'Cannot clear review issues with sync-routed writes',
    }
  );
});

export const deleteReviewIssue = command(reviewIssueSchema, async ({ reviewId, issueId }) => {
  const { db } = await getServerContext();

  db.transaction(() => {
    const review = getReviewById(db, reviewId);
    if (!review) {
      error(404, 'Review not found');
    }

    const issue = getReviewIssues(db, reviewId).find((row) => row.id === issueId);
    if (!issue) {
      error(404, 'Review issue not found');
    }

    db.prepare('DELETE FROM review_issue WHERE id = ?').run(issue.id);
  }).immediate();
});

function reviewIssueToTask(issue: ReviewIssueRow): ReviewFormatterIssue {
  if (issue.severity === 'note') {
    error(400, 'Notes cannot be added to plans as follow-up items');
  }

  return {
    severity: issue.severity,
    category: issue.category,
    content: issue.content,
    file: issue.file ?? undefined,
    line: issue.line ?? undefined,
    suggestion: issue.suggestion ?? undefined,
  };
}

export const addReviewIssueToPlanTask = command(
  reviewIssueTaskSchema,
  async ({ reviewId, issueId, planUuid }) => {
    const { db, config } = await getServerContext();
    const review = getReviewById(db, reviewId);
    if (!review) {
      error(404, 'Review not found');
    }

    const issue = getReviewIssues(db, reviewId).find((row) => row.id === issueId);
    if (!issue) {
      error(404, 'Review issue not found');
    }

    assertReviewLinkedToPlan(db, review, planUuid);

    const plan = getPlanByUuid(db, planUuid);
    if (!plan) {
      error(404, 'Plan not found');
    }

    const duplicateMarker = `[source:review-issue:${issue.id}]`;
    assertReviewIssueCanBeAddedToPlanTask(db, reviewId, issueId, planUuid, duplicateMarker);

    const newTask = createTaskFromIssue(reviewIssueToTask(issue));
    const descriptionWithSource = `${newTask.description ?? ''}\n\n${duplicateMarker}`;
    const currentPlan = loadPlanSchemaFromRow(db, plan);

    await writeSinglePlanMutationViaBatch(
      db,
      config,
      plan,
      {
        ...currentPlan,
        status: isReopenableCompletedStatus(plan.status) ? 'in_progress' : currentPlan.status,
        tasks: [
          ...(currentPlan.tasks ?? []),
          {
            title: newTask.title,
            description: descriptionWithSource,
            done: false,
          },
        ],
      },
      {
        precondition: () => {
          assertReviewIssueCanBeAddedToPlanTask(db, reviewId, issueId, planUuid, duplicateMarker);
        },
        legacyErrorMessage: 'Cannot add review issue task with sync-routed writes',
      }
    );
  }
);

function assertReviewIssueCanBeAddedToPlanTask(
  db: Database,
  reviewId: number,
  issueId: number,
  planUuid: string,
  duplicateMarker: string
): void {
  const review = getReviewById(db, reviewId);
  if (!review) {
    error(404, 'Review not found');
  }

  const issue = getReviewIssues(db, reviewId).find((row) => row.id === issueId);
  if (!issue) {
    error(404, 'Review issue not found');
  }

  assertReviewLinkedToPlan(db, review, planUuid);

  if (!getPlanByUuid(db, planUuid)) {
    error(404, 'Plan not found');
  }

  const existingTask = db
    .prepare(`SELECT 1 FROM plan_task WHERE plan_uuid = ? AND description LIKE ?`)
    .get(planUuid, `%${duplicateMarker}%`);
  if (existingTask) {
    error(409, 'This review issue has already been converted to a follow-up item');
  }
}
