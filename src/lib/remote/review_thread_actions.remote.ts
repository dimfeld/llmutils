import { command } from '$app/server';
import { error } from '@sveltejs/kit';
import type { Database } from 'bun:sqlite';
import * as z from 'zod';

import { isLocalReturnPath } from '#lib/utils/local_return_path.js';
import { getServerContext } from '#lib/server/init.js';
import { categorizePrUrls, parseJsonStringArray } from '#lib/server/db_queries.js';
import {
  loadPlanSchemaFromRow,
  writeSinglePlanMutationViaBatch,
} from '#lib/server/plan_batch_write.js';
import { requireServerLaunchCwd } from '#lib/server/launch_host.js';
import {
  clearLaunchLock,
  clearPrLaunchLock,
  isPlanLaunching,
  isPrLaunching,
  setLaunchLock,
  setPrLaunchLock,
} from '#lib/server/launch_lock.js';
import {
  spawnAutoreviewForPrProcess,
  spawnChatForPrProcess,
  spawnCiFixForPrProcess,
  spawnPrRebaseForPrProcess,
  spawnCiFixProcess,
  spawnPrFixForPrProcess,
  spawnPrFixProcess,
  spawnPrReviewGuideProcess,
  spawnShellForPrProcess,
} from '#lib/server/plan_actions.js';
import { getStackActivity } from '#lib/server/stack_sessions.js';
import { findOpenStackForPr } from '$tim/shepherd_bot/stack.js';
import { getSessionManager } from '#lib/server/session_context.js';
import { launchPrTimCommand } from '#lib/server/pr_tim_launch.js';
import { isChangesRequested } from '$common/github/review_requests.js';
import { isCiFixEligibleForUsername } from '#lib/server/ci_fix_eligibility.js';
import { loadIgnoredCheckPatterns } from '#lib/server/ci_ignored_checks.js';
import { isPrRebaseEligible } from '#lib/utils/pr_rebase_eligibility.js';
import {
  createPullRequestReviewCommentReply,
  resolveReviewThread,
} from '$common/github/pull_requests.js';
import { getGitHubUsername } from '$common/github/user.js';
import {
  TIM_LINKED_PR_NUMBER_ENV,
  TIM_LINKED_PR_TITLE_ENV,
  TIM_LINKED_PR_URL_ENV,
  TIM_SESSION_RETURN_TO_ENV,
} from '$tim/headless.js';
import { createTaskFromReviewThread } from '$tim/commands/review.js';
import { getPlanByUuid } from '$tim/db/plan.js';
import { isReopenableCompletedStatus } from '$tim/plans/plan_state_utils.js';
import { ClaudeCodeExecutorName, CodexCliExecutorName } from '$tim/executors/schemas.js';
import {
  getLinkedPlansByPrUrl,
  getPrStatusForPlan,
  getPrStatusByProjectAndNumber,
  type PrReviewThreadCommentRow,
  type PrReviewThreadDetail,
  type PrReviewThreadRow,
} from '$tim/db/pr_status.js';
import { tryCanonicalizePrUrl } from '$common/github/identifiers.js';

const convertThreadToTaskSchema = z.object({
  planUuid: z.string().min(1),
  prStatusId: z.number().int(),
  threadId: z.string().min(1),
});

const resolveThreadSchema = z.object({
  prStatusId: z.number().int(),
  threadId: z.string().min(1),
});

const replyToThreadSchema = z.object({
  prStatusId: z.number().int(),
  threadId: z.string().min(1),
  body: z.string().trim().min(1),
});

export const convertThreadToTask = command(
  convertThreadToTaskSchema,
  async ({ planUuid, prStatusId, threadId }) => {
    const { db, config } = await getServerContext();
    const plan = getPlanByUuid(db, planUuid);
    if (!plan) {
      error(404, 'Plan not found');
    }

    const threadRow = assertThreadCanBeConvertedToTask(db, plan, prStatusId, threadId);

    const comments = db
      .prepare(
        `
            SELECT *
            FROM pr_review_thread_comment
            WHERE review_thread_id = ?
            ORDER BY created_at, id
          `
      )
      .all(threadRow.id) as PrReviewThreadCommentRow[];

    const prStatus = db
      .prepare(
        `
            SELECT pr_url
            FROM pr_status
            WHERE id = ?
          `
      )
      .get(prStatusId) as { pr_url: string } | null;
    if (!prStatus) {
      error(404, 'Pull request not found');
    }

    const thread: PrReviewThreadDetail = {
      thread: threadRow,
      comments,
    };
    const newTask = createTaskFromReviewThread(thread, prStatus.pr_url);

    // Append thread_id marker to description for duplicate detection
    const descriptionWithSource = `${newTask.description ?? ''}\n\n[source:review-thread:${threadId}]`;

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
          const latestPlan = getPlanByUuid(db, planUuid);
          if (!latestPlan) {
            error(404, 'Plan not found');
          }
          assertThreadCanBeConvertedToTask(db, latestPlan, prStatusId, threadId);
        },
        legacyErrorMessage:
          'Cannot convert review thread to follow-up item with sync-routed writes',
      }
    );
  }
);

function assertThreadCanBeConvertedToTask(
  db: Database,
  plan: NonNullable<ReturnType<typeof getPlanByUuid>>,
  prStatusId: number,
  threadId: string
): PrReviewThreadRow {
  const planPrLink = db
    .prepare(`SELECT 1 FROM plan_pr WHERE plan_uuid = ? AND pr_status_id = ?`)
    .get(plan.uuid, prStatusId);
  if (!planPrLink) {
    const prRow = db.prepare(`SELECT pr_url FROM pr_status WHERE id = ?`).get(prStatusId) as {
      pr_url: string;
    } | null;
    if (!prRow) {
      error(404, 'PR is not linked to this plan');
    }
    const planPrUrls: (string | null)[] = (
      plan.pull_request ? JSON.parse(plan.pull_request) : []
    ).map((url: string) => tryCanonicalizePrUrl(url));
    if (!planPrUrls.includes(prRow.pr_url)) {
      error(404, 'PR is not linked to this plan');
    }
  }

  const threadRow = db
    .prepare(
      `
        SELECT *
        FROM pr_review_thread
        WHERE pr_status_id = ? AND thread_id = ?
      `
    )
    .get(prStatusId, threadId) as PrReviewThreadRow | null;
  if (!threadRow) {
    error(404, 'Review thread not found');
  }

  if (threadRow.is_resolved) {
    error(400, 'Cannot convert a resolved thread to a follow-up item');
  }

  const existingTask = db
    .prepare(`SELECT 1 FROM plan_task WHERE plan_uuid = ? AND description LIKE ?`)
    .get(plan.uuid, `%[source:review-thread:${threadId}]%`);
  if (existingTask) {
    error(409, 'This thread has already been converted to a follow-up item');
  }

  return threadRow;
}

export const resolveThread = command(resolveThreadSchema, async ({ prStatusId, threadId }) => {
  const { db } = await getServerContext();
  const threadRow = db
    .prepare(
      `
        SELECT id, is_resolved
        FROM pr_review_thread
        WHERE pr_status_id = ? AND thread_id = ?
      `
    )
    .get(prStatusId, threadId) as Pick<PrReviewThreadRow, 'id' | 'is_resolved'> | null;
  if (!threadRow) {
    error(404, 'Review thread not found');
  }

  if (threadRow.is_resolved) {
    return { success: true };
  }

  const success = await resolveReviewThread(threadId);
  if (!success) {
    return { success: false };
  }

  db.prepare(
    `
      UPDATE pr_review_thread
      SET is_resolved = 1
      WHERE pr_status_id = ? AND thread_id = ?
    `
  ).run(prStatusId, threadId);

  return { success: true };
});

export const replyToThread = command(
  replyToThreadSchema,
  async ({ prStatusId, threadId, body }) => {
    const { db, config } = await getServerContext();
    const threadRow = db
      .prepare(
        `
        SELECT id
        FROM pr_review_thread
        WHERE pr_status_id = ? AND thread_id = ?
      `
      )
      .get(prStatusId, threadId) as Pick<PrReviewThreadRow, 'id'> | null;
    if (!threadRow) {
      error(404, 'Review thread not found');
    }

    const prStatus = db
      .prepare(
        `
          SELECT owner, repo, pr_number
          FROM pr_status
          WHERE id = ?
        `
      )
      .get(prStatusId) as { owner: string; repo: string; pr_number: number } | null;
    if (!prStatus) {
      error(404, 'Pull request not found');
    }

    const topLevelComment = db
      .prepare(
        `
          SELECT database_id, comment_id
          FROM pr_review_thread_comment
          WHERE review_thread_id = ? AND database_id IS NOT NULL
          ORDER BY id
          LIMIT 1
        `
      )
      .get(threadRow.id) as Pick<PrReviewThreadCommentRow, 'database_id' | 'comment_id'> | null;
    if (!topLevelComment?.database_id) {
      error(
        400,
        'Cannot reply to this review thread because its top-level GitHub comment ID is not cached. Refresh PR status and try again.'
      );
    }

    const reply = await createPullRequestReviewCommentReply(
      prStatus.owner,
      prStatus.repo,
      prStatus.pr_number,
      topLevelComment.database_id,
      body
    );
    if (reply) {
      const author = (await getGitHubUsername({ githubUsername: config.githubUsername })) || 'You';

      // Use a subquery to re-resolve the thread row by stable key, in case a
      // concurrent refresh replaced the thread rows while the GitHub call was in-flight.
      const inserted = db
        .prepare(
          `
        INSERT INTO pr_review_thread_comment (
          review_thread_id,
          comment_id,
          database_id,
          author,
          body,
          diff_hunk,
          state,
          created_at,
          reply_to_comment_id
        )
        SELECT id, ?, ?, ?, ?, ?, ?, ?, ?
        FROM pr_review_thread
        WHERE pr_status_id = ? AND thread_id = ?
      `
        )
        .run(
          reply.nodeId ?? `github-review-comment-${reply.id}`,
          reply.id,
          author,
          body,
          null,
          'SUBMITTED',
          reply.createdAt ?? new Date().toISOString(),
          topLevelComment.comment_id,
          prStatusId,
          threadId
        );

      if (inserted.changes === 0) {
        // Thread row disappeared during the GitHub call (concurrent refresh).
        // The reply was posted to GitHub successfully; it will appear on next refresh.
      }
    }

    return { success: true };
  }
);

const prFixExecutorSelectionSchema = z.object({
  executor: z.enum([ClaudeCodeExecutorName, CodexCliExecutorName]).optional(),
  model: z.string().min(1).optional(),
});

const startFixThreadsSchema = prFixExecutorSelectionSchema.extend({
  planUuid: z.string().min(1),
});

export const startFixThreads = command(
  startFixThreadsSchema,
  async ({ planUuid, executor, model }) => {
    const { db } = await getServerContext();

    const plan = getPlanByUuid(db, planUuid);
    if (!plan) {
      error(404, 'Plan not found');
    }

    // Include explicit PR URLs so fallback-linked PRs are found
    const explicitPrUrls = parseJsonStringArray(plan.pull_request);
    const { valid: validPrUrls } = categorizePrUrls(explicitPrUrls);
    const prStatuses = getPrStatusForPlan(
      db,
      planUuid,
      validPrUrls.length > 0 ? validPrUrls : undefined,
      { includeReviewThreads: true }
    );
    const hasUnresolvedThreads = prStatuses.some((ps) =>
      ps.reviewThreads?.some((rt) => !rt.thread.is_resolved)
    );
    if (!hasUnresolvedThreads) {
      error(400, 'No unresolved review threads to fix');
    }

    // Check for active session
    const activeSession = getSessionManager().hasActiveSessionForPlan(planUuid);
    if (activeSession.active) {
      return { status: 'already_running' as const, connectionId: activeSession.connectionId };
    }

    if (isPlanLaunching(planUuid)) {
      return { status: 'already_running' as const };
    }

    const primaryWorkspacePath = requireServerLaunchCwd(db, plan.project_id);

    setLaunchLock(planUuid);

    let result;
    try {
      result = await spawnPrFixProcess(plan.plan_id, primaryWorkspacePath, {
        unattended: true,
        executor,
        model,
      });
    } catch (e) {
      clearLaunchLock(planUuid);
      throw e;
    }

    if (!result.success) {
      clearLaunchLock(planUuid);
      error(500, result.error);
    }

    if (result.earlyExit) {
      clearLaunchLock(planUuid);
    }

    return { status: 'started' as const, planId: plan.plan_id };
  }
);

const startCiFixSchema = z.object({
  planUuid: z.string().min(1),
});

export const startCiFix = command(startCiFixSchema, async ({ planUuid }) => {
  const { db, config } = await getServerContext();

  const plan = getPlanByUuid(db, planUuid);
  if (!plan) {
    error(404, 'Plan not found');
  }

  // Match startFixThreads: include explicit PR URLs so fallback-linked PRs are found.
  const explicitPrUrls = parseJsonStringArray(plan.pull_request);
  const { valid: validPrUrls } = categorizePrUrls(explicitPrUrls);
  const prStatuses = getPrStatusForPlan(
    db,
    planUuid,
    validPrUrls.length > 0 ? validPrUrls : undefined
  );
  const username = await getGitHubUsername({ githubUsername: config.githubUsername });
  const ignoredCheckPatterns = await loadIgnoredCheckPatterns(db, plan.project_id);
  if (
    !prStatuses.some((prStatus) =>
      isCiFixEligibleForUsername(db, prStatus, username, { ignoredCheckPatterns })
    )
  ) {
    error(400, 'No eligible pull request with failing checks to fix');
  }

  const activeSession = getSessionManager().hasActiveSessionForPlan(planUuid);
  if (activeSession.active) {
    return { status: 'already_running' as const, connectionId: activeSession.connectionId };
  }

  if (isPlanLaunching(planUuid)) {
    return { status: 'already_running' as const };
  }

  const primaryWorkspacePath = requireServerLaunchCwd(db, plan.project_id);

  setLaunchLock(planUuid);

  let result;
  try {
    result = await spawnCiFixProcess(plan.plan_id, primaryWorkspacePath);
  } catch (e) {
    clearLaunchLock(planUuid);
    throw e;
  }

  if (!result.success) {
    clearLaunchLock(planUuid);
    error(500, result.error);
  }

  if (result.earlyExit) {
    clearLaunchLock(planUuid);
  }

  return { status: 'started' as const, planId: plan.plan_id };
});

const startFixPrThreadsSchema = prFixExecutorSelectionSchema.extend({
  projectId: z.number().int(),
  prNumber: z.number().int(),
  stack: z.boolean().optional(),
  mode: z.enum(['interactive', 'unattended']).default('unattended'),
});

export const startFixPrThreads = command(
  startFixPrThreadsSchema,
  async ({ projectId, prNumber, executor, model, stack, mode }) => {
    const { db } = await getServerContext();

    const prStatus = getPrStatusByProjectAndNumber(db, projectId, prNumber, {
      includeReviewThreads: true,
    });
    if (!prStatus) {
      error(404, 'PR not found');
    }

    const canonicalPrUrl = tryCanonicalizePrUrl(prStatus.status.pr_url);
    if (!canonicalPrUrl) {
      error(404, 'PR not found');
    }

    const prs = stack ? findOpenStackForPr(db, prStatus.status).map(({ pr }) => pr) : [prStatus];
    if (stack && prs.length === 0) {
      error(400, 'Select an open PR to fix its stack');
    }
    // A change request can also be fixed after its review threads are resolved.
    if (
      !prs.some(
        (pr) => pr.reviewThreads?.some((rt) => !rt.thread.is_resolved) || isChangesRequested(pr)
      )
    ) {
      error(400, 'No unresolved review threads or requested changes to fix');
    }

    const sessionManager = getSessionManager();
    if (stack) {
      const activity = getStackActivity(
        prs.map(({ status }) => status.pr_url),
        sessionManager
      );
      if (activity.busy) {
        return { status: 'already_running' as const, connectionId: activity.connectionId };
      }
    }

    const activeSession = sessionManager.hasActiveSessionForPr(canonicalPrUrl);
    if (activeSession.active) {
      return { status: 'already_running' as const, connectionId: activeSession.connectionId };
    }

    if (isPrLaunching(canonicalPrUrl)) {
      return { status: 'already_running' as const };
    }

    const primaryWorkspacePath = requireServerLaunchCwd(db, projectId);

    setPrLaunchLock(canonicalPrUrl);

    let result;
    try {
      result = await spawnPrFixForPrProcess(canonicalPrUrl, primaryWorkspacePath, {
        unattended: mode === 'unattended',
        ...(stack ? { stack: true } : {}),
        executor,
        model,
      });
    } catch (e) {
      clearPrLaunchLock(canonicalPrUrl);
      throw e;
    }

    if (!result.success) {
      clearPrLaunchLock(canonicalPrUrl);
      error(500, result.error);
    }

    if (result.earlyExit) {
      clearPrLaunchLock(canonicalPrUrl);
    }

    return { status: 'started' as const, prUrl: canonicalPrUrl };
  }
);

const startPrReviewGuideSchema = z.object({
  projectId: z.number().int(),
  prNumber: z.number().int(),
});

export const startPrAutoreview = command(
  startPrReviewGuideSchema,
  async ({ projectId, prNumber }) =>
    launchPrTimCommand('autoreview', projectId, prNumber, spawnAutoreviewForPrProcess)
);

export const startPrShell = command(startPrReviewGuideSchema, async ({ projectId, prNumber }) =>
  launchPrTimCommand('shell', projectId, prNumber, spawnShellForPrProcess)
);

export const startPrCiFix = command(startPrReviewGuideSchema, async ({ projectId, prNumber }) =>
  launchPrTimCommand('ci-fix', projectId, prNumber, spawnCiFixForPrProcess, async (prStatus) => {
    const { config, db } = await getServerContext();
    const username = await getGitHubUsername({ githubUsername: config.githubUsername });
    return isCiFixEligibleForUsername(db, prStatus, username, {
      ignoredCheckPatterns: await loadIgnoredCheckPatterns(db, projectId),
    });
  })
);

export const startPrRebase = command(startPrReviewGuideSchema, async ({ projectId, prNumber }) =>
  launchPrTimCommand(
    'pr-rebase',
    projectId,
    prNumber,
    spawnPrRebaseForPrProcess,
    async (prStatus) => isPrRebaseEligible(prStatus),
    'PR has no merge conflicts to resolve'
  )
);

export const startPrReviewGuide = command(
  startPrReviewGuideSchema.extend({
    guideOnly: z.boolean().optional(),
  }),
  async ({ projectId, prNumber, guideOnly }) =>
    launchPrTimCommand('review-guide', projectId, prNumber, (prUrlOrNumber, cwd) =>
      spawnPrReviewGuideProcess(
        prNumber,
        cwd,
        { [TIM_LINKED_PR_URL_ENV]: prUrlOrNumber },
        { guideOnly }
      )
    )
);

/**
 * Collect the issue tracker URLs of every plan that is linked to the PR. A plan without issues
 * uses its parent plan's issues.
 */
function getLinkedPlanIssueUrls(db: Database, prUrl: string): string[] {
  const canonicalPrUrl = tryCanonicalizePrUrl(prUrl);
  if (!canonicalPrUrl) {
    return [];
  }
  const linkedPlans = getLinkedPlansByPrUrl(db, [canonicalPrUrl]).get(canonicalPrUrl) ?? [];
  return [...new Set(linkedPlans.flatMap((linkedPlan) => linkedPlan.issueUrls ?? []))];
}

export const startPrChat = command(
  startPrReviewGuideSchema.extend({
    executor: z.enum(['claude', 'codex', 'claude-code', 'codex-cli']),
    model: z.string().min(1).optional(),
    initialPrompt: z.string().max(100_000).optional(),
    returnTo: z.string().refine(isLocalReturnPath, 'Must be a local path').optional(),
    title: z.string().trim().max(200).optional(),
  }),
  async ({ projectId, prNumber, executor, model, returnTo, initialPrompt, title }) =>
    launchPrTimCommand('chat', projectId, prNumber, async (prUrl, cwd, prStatus) => {
      const { db } = await getServerContext();
      const issueUrls = getLinkedPlanIssueUrls(db, prUrl);
      const sessionEnv = {
        [TIM_LINKED_PR_NUMBER_ENV]: String(prStatus.status.pr_number),
        ...(prStatus.status.title ? { [TIM_LINKED_PR_TITLE_ENV]: prStatus.status.title } : {}),
        ...(returnTo ? { [TIM_SESSION_RETURN_TO_ENV]: returnTo } : {}),
      };
      return spawnChatForPrProcess(prUrl, cwd, executor, model, sessionEnv, {
        ...(initialPrompt ? { initialPrompt } : {}),
        headBranch: prStatus.status.head_branch,
        prNumber: prStatus.status.pr_number,
        ...(issueUrls.length > 0 ? { issueUrls } : {}),
        ...(title ? { title } : {}),
      });
    })
);
