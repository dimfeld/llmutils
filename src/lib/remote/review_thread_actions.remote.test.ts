import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import { DATABASE_FILENAME, openDatabase } from '$tim/db/database.js';
import { upsertBranchMergeRequirements } from '$tim/db/branch_merge_requirements.js';
import { getPlanByUuid, getPlanTasksByUuid, nonSyncedUpsertPlan } from '$tim/db/plan.js';
import { getOrCreateProject } from '$tim/db/project.js';
import {
  getPrStatusByProjectAndNumber,
  linkPlanToPr,
  upsertPrStatus,
  type StoredPrCheckRunInput,
  type StoredPrReviewThreadInput,
} from '$tim/db/pr_status.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import type { TimConfig } from '$tim/configSchema.js';
import type { PlanSchema } from '$tim/planSchema.js';
import { failOperationAtIndex } from '$tim/sync/failing_write.test-helpers.js';
import { SERVER_ONLY_MESSAGE, setRunnerHostPolicy } from '#lib/server/host_policy.test-helpers.js';
import { SessionManager } from '#lib/server/session_manager.js';
import { invokeCommand } from '#lib/test-utils/invoke_command.js';
import { withRequiredCheckRollupState } from '#lib/server/required_check_rollup.js';

let currentDb: Database;
let currentManager: SessionManager;
let currentConfig: TimConfig;

vi.mock('#lib/server/init.js', () => ({
  getServerContext: async () => ({
    config: currentConfig,
    db: currentDb,
  }),
}));

vi.mock('#lib/server/session_context.js', () => ({
  getSessionManager: () => currentManager,
}));

const { createPullRequestReviewCommentReplyMock, resolveReviewThreadMock } = vi.hoisted(() => ({
  createPullRequestReviewCommentReplyMock:
    vi.fn<
      (
        owner: string,
        repo: string,
        prNumber: number,
        commentId: number,
        body: string
      ) => Promise<{ id: number; nodeId: string | null; htmlUrl: string | null }>
    >(),
  resolveReviewThreadMock: vi.fn<(threadId: string) => Promise<boolean>>(),
}));

const {
  spawnChatForPrProcessMock,
  spawnAutoreviewForPrProcessMock,
  spawnCiFixForPrProcessMock,
  spawnCiFixProcessMock,
  spawnPrRebaseForPrProcessMock,
  spawnPrFixForPrProcessMock,
  spawnPrFixProcessMock,
  spawnPrReviewGuideProcessMock,
  spawnShellForPrProcessMock,
} = vi.hoisted(() => ({
  spawnChatForPrProcessMock: vi.fn(),
  spawnAutoreviewForPrProcessMock: vi.fn<
    (
      prUrlOrNumber: string,
      cwd: string
    ) => Promise<{
      success: boolean;
      error?: string;
      earlyExit?: boolean;
    }>
  >(),
  spawnPrReviewGuideProcessMock: vi.fn<
    (
      prNumber: number,
      cwd: string
    ) => Promise<{
      success: boolean;
      error?: string;
      earlyExit?: boolean;
    }>
  >(),
  spawnCiFixForPrProcessMock: vi.fn<
    (
      prUrlOrNumber: string,
      cwd: string
    ) => Promise<{
      success: boolean;
      error?: string;
      earlyExit?: boolean;
    }>
  >(),
  spawnPrRebaseForPrProcessMock: vi.fn<
    (
      prUrlOrNumber: string,
      cwd: string
    ) => Promise<{
      success: boolean;
      error?: string;
      earlyExit?: boolean;
    }>
  >(),
  spawnCiFixProcessMock: vi.fn<
    (
      planId: number,
      cwd: string
    ) => Promise<{
      success: boolean;
      planId?: number;
      error?: string;
      earlyExit?: boolean;
    }>
  >(),
  spawnPrFixForPrProcessMock: vi.fn<
    (
      prUrlOrNumber: string,
      cwd: string,
      selection?: { executor?: string; model?: string }
    ) => Promise<{
      success: boolean;
      error?: string;
      earlyExit?: boolean;
    }>
  >(),
  spawnPrFixProcessMock: vi.fn<
    (
      planId: number,
      cwd: string,
      selection?: { executor?: string; model?: string }
    ) => Promise<{
      success: boolean;
      planId?: number;
      error?: string;
      earlyExit?: boolean;
    }>
  >(),
  spawnShellForPrProcessMock: vi.fn<
    (
      prUrlOrNumber: string,
      cwd: string
    ) => Promise<{
      success: boolean;
      error?: string;
      earlyExit?: boolean;
    }>
  >(),
}));

vi.mock('$common/github/pull_requests.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('$common/github/pull_requests.js')>();
  return {
    ...actual,
    createPullRequestReviewCommentReply: createPullRequestReviewCommentReplyMock,
    resolveReviewThread: resolveReviewThreadMock,
  };
});

vi.mock('#lib/server/plan_actions.js', () => ({
  spawnChatForPrProcess: spawnChatForPrProcessMock,
  spawnAutoreviewForPrProcess: (...args: Parameters<typeof spawnAutoreviewForPrProcessMock>) =>
    spawnAutoreviewForPrProcessMock(...args),
  spawnCiFixForPrProcess: (...args: Parameters<typeof spawnCiFixForPrProcessMock>) =>
    spawnCiFixForPrProcessMock(...args),
  spawnCiFixProcess: (...args: Parameters<typeof spawnCiFixProcessMock>) =>
    spawnCiFixProcessMock(...args),
  spawnPrRebaseForPrProcess: (...args: Parameters<typeof spawnPrRebaseForPrProcessMock>) =>
    spawnPrRebaseForPrProcessMock(...args),
  spawnPrFixForPrProcess: (...args: Parameters<typeof spawnPrFixForPrProcessMock>) =>
    spawnPrFixForPrProcessMock(...args),
  spawnPrFixProcess: (...args: Parameters<typeof spawnPrFixProcessMock>) =>
    spawnPrFixProcessMock(...args),
  spawnPrReviewGuideProcess: (...args: Parameters<typeof spawnPrReviewGuideProcessMock>) =>
    spawnPrReviewGuideProcessMock(...args),
  spawnShellForPrProcess: (...args: Parameters<typeof spawnShellForPrProcessMock>) =>
    spawnShellForPrProcessMock(...args),
}));

import {
  convertThreadToTask,
  replyToThread,
  resolveThread,
  startCiFix,
  startFixPrThreads,
  startFixThreads,
  startPrChat,
  startPrAutoreview,
  startPrCiFix,
  startPrRebase,
  startPrReviewGuide,
  startPrShell,
} from './review_thread_actions.remote.js';
import {
  clearPrLaunchLock,
  isPlanLaunching,
  isPrLaunching,
  planTargetKey,
  prTargetKey,
  resetLaunchLockState,
  setLaunchLock,
  setPrLaunchLock,
} from '#lib/server/launch_lock.js';

function seedPlanWithThread(options: {
  projectId: number;
  planUuid: string;
  planId: number;
  status?: PlanSchema['status'];
  tasks?: Array<{ title: string; description: string; done?: boolean }>;
  thread: StoredPrReviewThreadInput;
  pullRequest?: string[];
  createPlanPrLink?: boolean;
}) {
  const prUrl = options.pullRequest?.[0] ?? 'https://github.com/owner/repo/pull/42';

  nonSyncedUpsertPlan(currentDb, options.projectId, {
    uuid: options.planUuid,
    planId: options.planId,
    title: `Plan ${options.planId}`,
    goal: 'Test plan',
    details: 'Test fixture',
    status: options.status ?? 'pending',
    tasks: options.tasks ?? [],
    pullRequest: options.pullRequest,
  });

  const prStatus = upsertPrStatus(currentDb, {
    prUrl,
    owner: 'owner',
    repo: 'repo',
    prNumber: 42,
    state: 'OPEN',
    draft: false,
    lastFetchedAt: new Date().toISOString(),
    reviewThreads: [options.thread],
  });

  if (options.createPlanPrLink !== false) {
    currentDb
      .prepare(`INSERT INTO plan_pr (plan_uuid, pr_status_id, source) VALUES (?, ?, 'explicit')`)
      .run(options.planUuid, prStatus.status.id);
  }

  return { prStatusId: prStatus.status.id };
}

describe('convertThreadToTask', () => {
  let tempDir: string;
  let projectId: number;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-review-thread-actions-remote-test-'));
  });

  beforeEach(() => {
    currentDb = openDatabase(path.join(tempDir, `${crypto.randomUUID()}-${DATABASE_FILENAME}`));
    currentManager = new SessionManager(currentDb);
    currentConfig = defaultConfig();
    projectId = getOrCreateProject(currentDb, 'repo-review-thread-actions', {
      origin: 'created',
    }).id;
    createPullRequestReviewCommentReplyMock.mockReset();
    resolveReviewThreadMock.mockReset();
    spawnChatForPrProcessMock.mockReset();
    spawnAutoreviewForPrProcessMock.mockReset();
    spawnPrFixForPrProcessMock.mockReset();
    spawnPrFixProcessMock.mockReset();
    spawnShellForPrProcessMock.mockReset();
  });

  afterEach(() => {
    resetLaunchLockState();
    currentDb.close(false);
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('converts a review thread to a follow-up item and marks plan in_progress', async () => {
    const thread: StoredPrReviewThreadInput = {
      threadId: 'PRRT_thread1',
      path: 'src/auth.ts',
      line: 42,
      isResolved: false,
      isOutdated: false,
      comments: [
        {
          commentId: 'IC_comment1',
          databaseId: 12345,
          author: 'reviewer',
          body: 'This needs a null check.',
          diffHunk: '@@ -10,5 +10,5 @@\n context\n-old\n+new',
          state: 'SUBMITTED',
          createdAt: '2025-01-15T10:00:00Z',
        },
      ],
    };

    const { prStatusId } = seedPlanWithThread({
      projectId,
      planUuid: '00000000-0000-4000-8000-000000000301',
      planId: 300,
      status: 'needs_review',
      thread,
    });

    await invokeCommand(convertThreadToTask, {
      planUuid: '00000000-0000-4000-8000-000000000301',
      prStatusId,
      threadId: 'PRRT_thread1',
    });

    const plan = getPlanByUuid(currentDb, '00000000-0000-4000-8000-000000000301');
    const tasks = getPlanTasksByUuid(currentDb, '00000000-0000-4000-8000-000000000301');

    expect(plan?.status).toBe('in_progress');
    expect(tasks).toHaveLength(1);
    expect(tasks[0].task_index).toBe(0);
    expect(tasks[0].title).toBe('Address review: src/auth.ts:42');
    expect(tasks[0].description).toContain('This needs a null check.');
    expect(tasks[0].description).toContain('#discussion_r12345');
    expect(tasks[0].description).toContain('[source:review-thread:PRRT_thread1]');
    expect(tasks[0].done).toBe(0);
    expect(tasks[0].uuid).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    expect(tasks[0].revision).toBe(1);
  });

  test('appends task after existing tasks', async () => {
    const thread: StoredPrReviewThreadInput = {
      threadId: 'PRRT_thread2',
      path: 'src/utils.ts',
      line: 10,
      isResolved: false,
      isOutdated: false,
      comments: [
        {
          commentId: 'IC_comment2',
          body: 'Consider refactoring.',
          state: 'SUBMITTED',
        },
      ],
    };

    const { prStatusId } = seedPlanWithThread({
      projectId,
      planUuid: '00000000-0000-4000-8000-000000000302',
      planId: 301,
      tasks: [
        { title: 'Existing task 1', description: 'Already here', done: false },
        { title: 'Existing task 2', description: 'Also here', done: true },
      ],
      thread,
    });

    await invokeCommand(convertThreadToTask, {
      planUuid: '00000000-0000-4000-8000-000000000302',
      prStatusId,
      threadId: 'PRRT_thread2',
    });

    const tasks = getPlanTasksByUuid(currentDb, '00000000-0000-4000-8000-000000000302');
    expect(tasks).toHaveLength(3);
    expect(tasks[2].task_index).toBe(2);
    expect(tasks[2].title).toBe('Address review: src/utils.ts:10');
    expect(tasks[2].description).toContain('[source:review-thread:PRRT_thread2]');
  });

  test('rolls back task and status changes when the batch fails', async () => {
    const thread: StoredPrReviewThreadInput = {
      threadId: 'PRRT_thread_rollback',
      path: 'src/rollback.ts',
      line: 24,
      isResolved: false,
      isOutdated: false,
      comments: [
        {
          commentId: 'IC_rollback',
          body: 'Rollback this conversion.',
          state: 'SUBMITTED',
        },
      ],
    };

    const { prStatusId } = seedPlanWithThread({
      projectId,
      planUuid: '00000000-0000-4000-8000-000000000201',
      planId: 318,
      status: 'needs_review',
      tasks: [{ title: 'Existing task', description: 'Already there', done: false }],
      thread,
    });

    failOperationAtIndex(currentDb, 0, 'injected review thread batch failure');

    await expect(
      invokeCommand(convertThreadToTask, {
        planUuid: '00000000-0000-4000-8000-000000000201',
        prStatusId,
        threadId: 'PRRT_thread_rollback',
      })
    ).rejects.toThrow('injected review thread batch failure');

    const plan = getPlanByUuid(currentDb, '00000000-0000-4000-8000-000000000201');
    const tasks = getPlanTasksByUuid(currentDb, '00000000-0000-4000-8000-000000000201');
    expect(plan?.status).toBe('needs_review');
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.title).toBe('Existing task');
  });

  test('rejects missing plan', async () => {
    await expect(
      invokeCommand(convertThreadToTask, {
        planUuid: 'nonexistent-plan',
        prStatusId: 999,
        threadId: 'PRRT_x',
      })
    ).rejects.toMatchObject({
      status: 404,
      body: { message: 'Plan not found' },
    });
  });

  test('rejects missing thread', async () => {
    const { prStatusId } = seedPlanWithThread({
      projectId,
      planUuid: 'plan-no-thread',
      planId: 302,
      thread: {
        threadId: 'PRRT_present',
        path: 'src/existing.ts',
        line: 1,
        isResolved: false,
        isOutdated: false,
        comments: [],
      },
    });
    currentDb.prepare(`DELETE FROM pr_review_thread WHERE pr_status_id = ?`).run(prStatusId);

    await expect(
      invokeCommand(convertThreadToTask, {
        planUuid: 'plan-no-thread',
        prStatusId,
        threadId: 'PRRT_nonexistent',
      })
    ).rejects.toMatchObject({
      status: 404,
      body: { message: 'Review thread not found' },
    });
  });

  test('rejects conversion when the PR is not linked to the plan', async () => {
    nonSyncedUpsertPlan(currentDb, projectId, {
      uuid: 'plan-unlinked-pr',
      planId: 304,
      title: 'Plan 304',
      goal: 'Test',
      details: 'Test',
      status: 'pending',
      tasks: [],
    });

    const prStatus = upsertPrStatus(currentDb, {
      prUrl: 'https://github.com/owner/repo/pull/100',
      owner: 'owner',
      repo: 'repo',
      prNumber: 100,
      state: 'OPEN',
      draft: false,
      lastFetchedAt: new Date().toISOString(),
      reviewThreads: [
        {
          threadId: 'PRRT_unlinked',
          path: 'src/unlinked.ts',
          line: 12,
          isResolved: false,
          isOutdated: false,
          comments: [
            {
              commentId: 'IC_unlinked',
              body: 'Please fix this before merge.',
              state: 'SUBMITTED',
            },
          ],
        },
      ],
    });

    await expect(
      invokeCommand(convertThreadToTask, {
        planUuid: 'plan-unlinked-pr',
        prStatusId: prStatus.status.id,
        threadId: 'PRRT_unlinked',
      })
    ).rejects.toMatchObject({
      status: 404,
      body: { message: 'PR is not linked to this plan' },
    });
  });

  test('rejects duplicate conversion of the same thread', async () => {
    const thread: StoredPrReviewThreadInput = {
      threadId: 'PRRT_thread4',
      path: 'src/dupe.ts',
      line: 18,
      isResolved: false,
      isOutdated: false,
      comments: [
        {
          commentId: 'IC_comment4',
          databaseId: 45678,
          body: 'Handle this branch explicitly.',
          state: 'SUBMITTED',
        },
      ],
    };

    const { prStatusId } = seedPlanWithThread({
      projectId,
      planUuid: '00000000-0000-4000-8000-000000000303',
      planId: 305,
      thread,
    });

    await invokeCommand(convertThreadToTask, {
      planUuid: '00000000-0000-4000-8000-000000000303',
      prStatusId,
      threadId: 'PRRT_thread4',
    });

    await expect(
      invokeCommand(convertThreadToTask, {
        planUuid: '00000000-0000-4000-8000-000000000303',
        prStatusId,
        threadId: 'PRRT_thread4',
      })
    ).rejects.toMatchObject({
      status: 409,
      body: { message: 'This thread has already been converted to a follow-up item' },
    });

    const tasks = getPlanTasksByUuid(currentDb, '00000000-0000-4000-8000-000000000303');
    expect(tasks).toHaveLength(1);
    expect(tasks[0].description).toContain('[source:review-thread:PRRT_thread4]');
  });

  test('allows only one concurrent conversion for the same thread', async () => {
    const thread: StoredPrReviewThreadInput = {
      threadId: 'PRRT_thread_race',
      path: 'src/race.ts',
      line: 31,
      isResolved: false,
      isOutdated: false,
      comments: [
        {
          commentId: 'IC_thread_race',
          databaseId: 87654,
          body: 'Convert this once.',
          state: 'SUBMITTED',
        },
      ],
    };

    const { prStatusId } = seedPlanWithThread({
      projectId,
      planUuid: '00000000-0000-4000-8000-000000000252',
      planId: 320,
      thread,
    });

    const args = {
      planUuid: '00000000-0000-4000-8000-000000000252',
      prStatusId,
      threadId: 'PRRT_thread_race',
    };
    const results = await Promise.allSettled([
      invokeCommand(convertThreadToTask, args),
      invokeCommand(convertThreadToTask, args),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    );
    expect(rejected?.reason).toMatchObject({
      status: 409,
      body: { message: 'This thread has already been converted to a follow-up item' },
    });

    const tasks = getPlanTasksByUuid(currentDb, '00000000-0000-4000-8000-000000000252');
    expect(tasks).toHaveLength(1);
    expect(tasks[0].description).toContain('[source:review-thread:PRRT_thread_race]');
  });

  test('allows conversion via plan pull_request fallback without a plan_pr row', async () => {
    const prUrl = 'https://github.com/owner/repo/pull/142';
    const { prStatusId } = seedPlanWithThread({
      projectId,
      planUuid: '00000000-0000-4000-8000-000000000305',
      planId: 306,
      pullRequest: [prUrl],
      createPlanPrLink: false,
      thread: {
        threadId: 'PRRT_fallback',
        path: 'src/fallback.ts',
        line: 22,
        isResolved: false,
        isOutdated: false,
        comments: [
          {
            commentId: 'IC_fallback',
            databaseId: 98765,
            body: 'Fallback linkage should still work.',
            state: 'SUBMITTED',
          },
        ],
      },
    });

    await invokeCommand(convertThreadToTask, {
      planUuid: '00000000-0000-4000-8000-000000000305',
      prStatusId,
      threadId: 'PRRT_fallback',
    });

    const tasks = getPlanTasksByUuid(currentDb, '00000000-0000-4000-8000-000000000305');
    expect(tasks).toHaveLength(1);
    expect(tasks[0].title).toBe('Address review: src/fallback.ts:22');
    expect(tasks[0].description).toContain('[source:review-thread:PRRT_fallback]');
  });

  test('rejects resolved thread conversion', async () => {
    const { prStatusId } = seedPlanWithThread({
      projectId,
      planUuid: 'plan-resolved-thread',
      planId: 307,
      thread: {
        threadId: 'PRRT_resolved',
        path: 'src/resolved.ts',
        line: 7,
        isResolved: true,
        isOutdated: false,
        comments: [
          {
            commentId: 'IC_resolved',
            body: 'This is already resolved.',
            state: 'SUBMITTED',
          },
        ],
      },
    });

    await expect(
      invokeCommand(convertThreadToTask, {
        planUuid: 'plan-resolved-thread',
        prStatusId,
        threadId: 'PRRT_resolved',
      })
    ).rejects.toMatchObject({
      status: 400,
      body: { message: 'Cannot convert a resolved thread to a follow-up item' },
    });
  });

  test('detects duplicates by source marker and allows different threads at the same file and line', async () => {
    const firstThread: StoredPrReviewThreadInput = {
      threadId: 'PRRT_same_line_1',
      path: 'src/shared.ts',
      line: 33,
      isResolved: false,
      isOutdated: false,
      comments: [
        {
          commentId: 'IC_same_line_1',
          databaseId: 30001,
          body: 'First comment at this line.',
          state: 'SUBMITTED',
        },
      ],
    };
    const secondThread: StoredPrReviewThreadInput = {
      threadId: 'PRRT_same_line_2',
      path: 'src/shared.ts',
      line: 33,
      isResolved: false,
      isOutdated: false,
      comments: [
        {
          commentId: 'IC_same_line_2',
          databaseId: 30002,
          body: 'Second comment at the same line.',
          state: 'SUBMITTED',
        },
      ],
    };

    const { prStatusId } = seedPlanWithThread({
      projectId,
      planUuid: '00000000-0000-4000-8000-000000000306',
      planId: 308,
      thread: firstThread,
    });
    upsertPrStatus(currentDb, {
      prUrl: 'https://github.com/owner/repo/pull/42',
      owner: 'owner',
      repo: 'repo',
      prNumber: 42,
      state: 'OPEN',
      draft: false,
      lastFetchedAt: new Date().toISOString(),
      reviewThreads: [firstThread, secondThread],
    });

    await invokeCommand(convertThreadToTask, {
      planUuid: '00000000-0000-4000-8000-000000000306',
      prStatusId,
      threadId: 'PRRT_same_line_1',
    });

    await expect(
      invokeCommand(convertThreadToTask, {
        planUuid: '00000000-0000-4000-8000-000000000306',
        prStatusId,
        threadId: 'PRRT_same_line_1',
      })
    ).rejects.toMatchObject({
      status: 409,
      body: { message: 'This thread has already been converted to a follow-up item' },
    });

    await invokeCommand(convertThreadToTask, {
      planUuid: '00000000-0000-4000-8000-000000000306',
      prStatusId,
      threadId: 'PRRT_same_line_2',
    });

    const tasks = getPlanTasksByUuid(currentDb, '00000000-0000-4000-8000-000000000306');
    expect(tasks).toHaveLength(2);
    expect(tasks[0].title).toBe('Address review: src/shared.ts:33');
    expect(tasks[1].title).toBe('Address review: src/shared.ts:33');
    expect(tasks[0].description).toContain('[source:review-thread:PRRT_same_line_1]');
    expect(tasks[1].description).toContain('[source:review-thread:PRRT_same_line_2]');
  });

  test('does not change status if plan is already in_progress', async () => {
    const thread: StoredPrReviewThreadInput = {
      threadId: 'PRRT_thread3',
      path: 'src/main.ts',
      line: 5,
      isResolved: false,
      isOutdated: false,
      comments: [
        {
          commentId: 'IC_comment3',
          body: 'Fix this.',
          state: 'SUBMITTED',
        },
      ],
    };

    const { prStatusId } = seedPlanWithThread({
      projectId,
      planUuid: '00000000-0000-4000-8000-000000000307',
      planId: 303,
      status: 'in_progress',
      thread,
    });

    await invokeCommand(convertThreadToTask, {
      planUuid: '00000000-0000-4000-8000-000000000307',
      prStatusId,
      threadId: 'PRRT_thread3',
    });

    const plan = getPlanByUuid(currentDb, '00000000-0000-4000-8000-000000000307');
    expect(plan?.status).toBe('in_progress');
  });

  test('applies one batch for status and task operations', async () => {
    const thread: StoredPrReviewThreadInput = {
      threadId: 'PRRT_thread_persistent',
      path: 'src/persistent.ts',
      line: 19,
      isResolved: false,
      isOutdated: false,
      comments: [
        {
          commentId: 'IC_persistent',
          databaseId: 65432,
          body: 'Queue this thread conversion.',
          state: 'SUBMITTED',
        },
      ],
    };

    const { prStatusId } = seedPlanWithThread({
      projectId,
      planUuid: '00000000-0000-4000-8000-000000000251',
      planId: 319,
      status: 'needs_review',
      thread,
    });

    await invokeCommand(convertThreadToTask, {
      planUuid: '00000000-0000-4000-8000-000000000251',
      prStatusId,
      threadId: 'PRRT_thread_persistent',
    });

    expect(operationRows()).toEqual([
      {
        operation_type: 'plan.set_scalar',
        batch_id: expect.any(String),
      },
      {
        operation_type: 'plan.add_task',
        batch_id: expect.any(String),
      },
    ]);
    const batchIds = new Set(operationRows().map((row) => row.batch_id));
    expect(batchIds.size).toBe(1);
    expect(batchIds.has(null)).toBe(false);
  });
});

function defaultConfig(): TimConfig {
  return {
    githubUsername: 'configured-user',
    nodeId: '00000000-0000-4000-8000-000000000002',
  };
}

function operationRows() {
  return currentDb
    .prepare(
      `
        SELECT operation_type, batch_id
        FROM sync_operation
        ORDER BY rowid
      `
    )
    .all() as Array<{
    operation_type: string;
    batch_id: string | null;
  }>;
}

describe('resolveThread', () => {
  let tempDir: string;
  let projectId: number;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-review-thread-resolve-remote-test-'));
  });

  beforeEach(() => {
    currentDb = openDatabase(path.join(tempDir, `${crypto.randomUUID()}-${DATABASE_FILENAME}`));
    currentConfig = defaultConfig();
    projectId = getOrCreateProject(currentDb, 'repo-review-thread-resolve', {
      origin: 'created',
    }).id;
    createPullRequestReviewCommentReplyMock.mockReset();
    resolveReviewThreadMock.mockReset();
  });

  afterEach(() => {
    currentDb.close(false);
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('resolves a thread and updates the local cache row', async () => {
    const { prStatusId } = seedPlanWithThread({
      projectId,
      planUuid: 'plan-resolve-thread',
      planId: 309,
      thread: {
        threadId: 'PRRT_resolve_me',
        path: 'src/resolve.ts',
        line: 11,
        isResolved: false,
        isOutdated: false,
        comments: [],
      },
    });
    resolveReviewThreadMock.mockResolvedValue(true);

    await expect(
      invokeCommand(resolveThread, {
        prStatusId,
        threadId: 'PRRT_resolve_me',
      })
    ).resolves.toEqual({ success: true });

    expect(resolveReviewThreadMock).toHaveBeenCalledWith('PRRT_resolve_me');
    expect(
      currentDb
        .prepare(
          `SELECT is_resolved FROM pr_review_thread WHERE pr_status_id = ? AND thread_id = ?`
        )
        .get(prStatusId, 'PRRT_resolve_me')
    ).toEqual({ is_resolved: 1 });
  });

  test('returns success false when GitHub resolve fails', async () => {
    const { prStatusId } = seedPlanWithThread({
      projectId,
      planUuid: 'plan-resolve-thread-fail',
      planId: 310,
      thread: {
        threadId: 'PRRT_resolve_fail',
        path: 'src/resolve-fail.ts',
        line: 14,
        isResolved: false,
        isOutdated: false,
        comments: [],
      },
    });
    resolveReviewThreadMock.mockResolvedValue(false);

    await expect(
      invokeCommand(resolveThread, {
        prStatusId,
        threadId: 'PRRT_resolve_fail',
      })
    ).resolves.toEqual({ success: false });

    expect(
      currentDb
        .prepare(
          `SELECT is_resolved FROM pr_review_thread WHERE pr_status_id = ? AND thread_id = ?`
        )
        .get(prStatusId, 'PRRT_resolve_fail')
    ).toEqual({ is_resolved: 0 });
  });

  test('rejects missing local review thread before calling GitHub', async () => {
    const { prStatusId } = seedPlanWithThread({
      projectId,
      planUuid: 'plan-resolve-thread-missing',
      planId: 311,
      thread: {
        threadId: 'PRRT_resolve_missing',
        path: 'src/missing.ts',
        line: 20,
        isResolved: false,
        isOutdated: false,
        comments: [],
      },
    });
    currentDb
      .prepare(`DELETE FROM pr_review_thread WHERE pr_status_id = ? AND thread_id = ?`)
      .run(prStatusId, 'PRRT_resolve_missing');
    resolveReviewThreadMock.mockResolvedValue(true);

    await expect(
      invokeCommand(resolveThread, {
        prStatusId,
        threadId: 'PRRT_resolve_missing',
      })
    ).rejects.toMatchObject({
      status: 404,
      body: { message: 'Review thread not found' },
    });
    expect(resolveReviewThreadMock).not.toHaveBeenCalled();
  });

  test('propagates error when GitHub API throws', async () => {
    const { prStatusId } = seedPlanWithThread({
      projectId,
      planUuid: 'plan-resolve-thread-throw',
      planId: 312,
      thread: {
        threadId: 'PRRT_resolve_throw',
        path: 'src/throw.ts',
        line: 5,
        isResolved: false,
        isOutdated: false,
        comments: [],
      },
    });
    resolveReviewThreadMock.mockRejectedValue(new Error('GitHub API rate limit exceeded'));

    await expect(
      invokeCommand(resolveThread, {
        prStatusId,
        threadId: 'PRRT_resolve_throw',
      })
    ).rejects.toThrow('GitHub API rate limit exceeded');

    // Local cache should remain unchanged
    expect(
      currentDb
        .prepare(
          `SELECT is_resolved FROM pr_review_thread WHERE pr_status_id = ? AND thread_id = ?`
        )
        .get(prStatusId, 'PRRT_resolve_throw')
    ).toEqual({ is_resolved: 0 });
  });

  test('resolves an already-resolved thread idempotently without calling GitHub', async () => {
    const { prStatusId } = seedPlanWithThread({
      projectId,
      planUuid: 'plan-resolve-already-resolved',
      planId: 313,
      thread: {
        threadId: 'PRRT_already_resolved',
        path: 'src/already.ts',
        line: 3,
        isResolved: true,
        isOutdated: false,
        comments: [],
      },
    });
    resolveReviewThreadMock.mockResolvedValue(true);

    await expect(
      invokeCommand(resolveThread, {
        prStatusId,
        threadId: 'PRRT_already_resolved',
      })
    ).resolves.toEqual({ success: true });

    expect(resolveReviewThreadMock).not.toHaveBeenCalled();
    expect(
      currentDb
        .prepare(
          `SELECT is_resolved FROM pr_review_thread WHERE pr_status_id = ? AND thread_id = ?`
        )
        .get(prStatusId, 'PRRT_already_resolved')
    ).toEqual({ is_resolved: 1 });
  });
});

describe('replyToThread', () => {
  let tempDir: string;
  let projectId: number;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-review-thread-reply-remote-test-'));
  });

  beforeEach(() => {
    currentDb = openDatabase(path.join(tempDir, `${crypto.randomUUID()}-${DATABASE_FILENAME}`));
    currentConfig = defaultConfig();
    projectId = getOrCreateProject(currentDb, 'repo-review-thread-reply', { origin: 'created' }).id;
    createPullRequestReviewCommentReplyMock.mockReset();
    resolveReviewThreadMock.mockReset();
  });

  afterEach(() => {
    currentDb.close(false);
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('posts a published reply to the top-level GitHub review comment', async () => {
    const { prStatusId } = seedPlanWithThread({
      projectId,
      planUuid: 'plan-reply-thread',
      planId: 314,
      thread: {
        threadId: 'PRRT_reply_me',
        path: 'src/reply.ts',
        line: 4,
        isResolved: false,
        isOutdated: false,
        comments: [
          {
            commentId: 'PRRC_top_level',
            databaseId: 98765,
            author: 'reviewer',
            body: 'Please fix this.',
            state: 'SUBMITTED',
          },
        ],
      },
    });
    createPullRequestReviewCommentReplyMock.mockResolvedValue({
      id: 123456,
      nodeId: 'PRRC_reply',
      htmlUrl: 'https://github.com/owner/repo/pull/42#discussion_r123456',
      createdAt: '2026-03-20T00:01:00.000Z',
    });

    await expect(
      invokeCommand(replyToThread, {
        prStatusId,
        threadId: 'PRRT_reply_me',
        body: 'Fixed in the latest commit.',
      })
    ).resolves.toEqual({ success: true });

    expect(createPullRequestReviewCommentReplyMock).toHaveBeenCalledWith(
      'owner',
      'repo',
      42,
      98765,
      'Fixed in the latest commit.'
    );
    expect(
      currentDb
        .prepare(
          `
            SELECT author, body, state, diff_hunk, database_id, reply_to_comment_id
            FROM pr_review_thread_comment
            WHERE review_thread_id = (
              SELECT id
              FROM pr_review_thread
              WHERE pr_status_id = ? AND thread_id = ?
            )
            ORDER BY id DESC
            LIMIT 1
          `
        )
        .get(prStatusId, 'PRRT_reply_me')
    ).toEqual({
      author: 'configured-user',
      body: 'Fixed in the latest commit.',
      state: 'SUBMITTED',
      diff_hunk: null,
      database_id: 123456,
      reply_to_comment_id: 'PRRC_top_level',
    });
  });

  test('rejects reply when the top-level GitHub review comment ID is not cached', async () => {
    const { prStatusId } = seedPlanWithThread({
      projectId,
      planUuid: 'plan-reply-thread-fail',
      planId: 315,
      thread: {
        threadId: 'PRRT_reply_fail',
        path: 'src/reply-fail.ts',
        line: 8,
        isResolved: false,
        isOutdated: false,
        comments: [],
      },
    });
    await expect(
      invokeCommand(replyToThread, {
        prStatusId,
        threadId: 'PRRT_reply_fail',
        body: 'Attempted reply.',
      })
    ).rejects.toMatchObject({
      status: 400,
      body: {
        message:
          'Cannot reply to this review thread because its top-level GitHub comment ID is not cached. Refresh PR status and try again.',
      },
    });
    expect(createPullRequestReviewCommentReplyMock).not.toHaveBeenCalled();
    expect(
      currentDb
        .prepare(
          `
            SELECT COUNT(*) as count
            FROM pr_review_thread_comment
            WHERE review_thread_id = (
              SELECT id
              FROM pr_review_thread
              WHERE pr_status_id = ? AND thread_id = ?
            )
          `
        )
        .get(prStatusId, 'PRRT_reply_fail')
    ).toEqual({ count: 0 });
  });

  test('propagates error when GitHub API throws', async () => {
    const { prStatusId } = seedPlanWithThread({
      projectId,
      planUuid: 'plan-reply-thread-throw',
      planId: 316,
      thread: {
        threadId: 'PRRT_reply_throw',
        path: 'src/reply-throw.ts',
        line: 12,
        isResolved: false,
        isOutdated: false,
        comments: [
          {
            commentId: 'PRRC_throw_top_level',
            databaseId: 22222,
            body: 'Please fix this.',
            state: 'SUBMITTED',
          },
        ],
      },
    });
    createPullRequestReviewCommentReplyMock.mockRejectedValue(new Error('Network error'));

    await expect(
      invokeCommand(replyToThread, {
        prStatusId,
        threadId: 'PRRT_reply_throw',
        body: 'Will not arrive.',
      })
    ).rejects.toThrow('Network error');
  });

  test('rejects reply when the local review thread is missing', async () => {
    const { prStatusId } = seedPlanWithThread({
      projectId,
      planUuid: 'plan-reply-thread-missing',
      planId: 317,
      thread: {
        threadId: 'PRRT_reply_missing',
        path: 'src/reply-missing.ts',
        line: 18,
        isResolved: false,
        isOutdated: false,
        comments: [],
      },
    });
    currentDb
      .prepare(`DELETE FROM pr_review_thread WHERE pr_status_id = ? AND thread_id = ?`)
      .run(prStatusId, 'PRRT_reply_missing');

    await expect(
      invokeCommand(replyToThread, {
        prStatusId,
        threadId: 'PRRT_reply_missing',
        body: 'No matching local thread.',
      })
    ).rejects.toMatchObject({
      status: 404,
      body: { message: 'Review thread not found' },
    });
    expect(createPullRequestReviewCommentReplyMock).not.toHaveBeenCalled();
  });
});

describe('launch_lock PR target keys', () => {
  let tempDir: string;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-launch-lock-test-'));
  });

  beforeEach(() => {
    currentDb = openDatabase(path.join(tempDir, `${crypto.randomUUID()}-${DATABASE_FILENAME}`));
    currentManager = new SessionManager(currentDb);
    currentConfig = defaultConfig();
  });

  afterEach(() => {
    resetLaunchLockState();
    currentDb.close(false);
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('setPrLaunchLock marks isPrLaunching true and clearPrLaunchLock clears it', () => {
    const url = 'https://github.com/owner/repo/pull/1';
    expect(isPrLaunching(url)).toBe(false);

    setPrLaunchLock(url);
    expect(isPrLaunching(url)).toBe(true);

    clearPrLaunchLock(url);
    expect(isPrLaunching(url)).toBe(false);
  });

  test('plan and PR locks are independent via plan:/pr: namespace', () => {
    const uuid = 'plan-uuid-ns';
    const url = 'https://github.com/owner/repo/pull/2';

    expect(planTargetKey(uuid)).toBe(`plan:${uuid}`);
    expect(prTargetKey(url)).toBe(`pr:${url}`);

    setLaunchLock(uuid);
    expect(isPlanLaunching(uuid)).toBe(true);
    // plan UUID string is not treated as a PR URL
    expect(isPrLaunching(uuid)).toBe(false);

    setPrLaunchLock(url);
    expect(isPrLaunching(url)).toBe(true);
    // PR URL is not treated as a plan UUID
    expect(isPlanLaunching(url)).toBe(false);
  });

  test('session:update subscriber clears PR lock when session reports linkedPrUrl', () => {
    const url = 'https://github.com/owner/repo/pull/3';
    // setPrLaunchLock installs the session:update listener on currentManager
    setPrLaunchLock(url);
    expect(isPrLaunching(url)).toBe(true);

    currentManager.handleWebSocketConnect('conn-pr-lock-clear', () => {});
    currentManager.handleWebSocketMessage('conn-pr-lock-clear', {
      type: 'session_info',
      command: 'agent',
      interactive: true,
      linkedPrUrl: url,
      workspacePath: '/tmp/ws-pr-lock-clear',
    });

    expect(isPrLaunching(url)).toBe(false);
  });

  test('session:update subscriber clears plan lock when session reports planUuid', () => {
    const planUuid = 'plan-lock-clear-uuid';
    setLaunchLock(planUuid);
    expect(isPlanLaunching(planUuid)).toBe(true);

    currentManager.handleWebSocketConnect('conn-plan-lock-clear', () => {});
    currentManager.handleWebSocketMessage('conn-plan-lock-clear', {
      type: 'session_info',
      command: 'agent',
      interactive: true,
      planId: 42,
      planUuid,
      workspacePath: '/tmp/ws-plan-lock-clear',
    });

    expect(isPlanLaunching(planUuid)).toBe(false);
  });

  test('existing plan-lock tests still pass: setLaunchLock / isPlanLaunching roundtrip', () => {
    const uuid = 'roundtrip-plan-uuid';
    expect(isPlanLaunching(uuid)).toBe(false);
    setLaunchLock(uuid);
    expect(isPlanLaunching(uuid)).toBe(true);
  });
});

describe('startFixThreads', () => {
  let tempDir: string;
  let projectId: number;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-review-thread-start-fix-test-'));
  });

  beforeEach(() => {
    currentDb = openDatabase(path.join(tempDir, `${crypto.randomUUID()}-${DATABASE_FILENAME}`));
    currentManager = new SessionManager(currentDb);
    currentConfig = defaultConfig();
    projectId = getOrCreateProject(currentDb, 'repo-review-thread-start-fix', {
      origin: 'created',
    }).id;
    createPullRequestReviewCommentReplyMock.mockReset();
    resolveReviewThreadMock.mockReset();
    spawnPrFixForPrProcessMock.mockReset();
    spawnPrFixProcessMock.mockReset();
  });

  afterEach(() => {
    resetLaunchLockState();
    currentDb.close(false);
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('rejects missing plans', async () => {
    await expect(
      invokeCommand(startFixThreads, { planUuid: 'missing-plan' })
    ).rejects.toMatchObject({
      status: 404,
      body: { message: 'Plan not found' },
    });
  });

  test('rejects plans with no unresolved review threads', async () => {
    seedPlanWithThread({
      projectId,
      planUuid: 'plan-no-unresolved',
      planId: 400,
      thread: {
        threadId: 'PRRT_resolved_only',
        path: 'src/resolved.ts',
        line: 9,
        isResolved: true,
        isOutdated: false,
        comments: [{ commentId: 'IC_resolved_only', body: 'Already done.', state: 'SUBMITTED' }],
      },
    });

    await expect(
      invokeCommand(startFixThreads, { planUuid: 'plan-no-unresolved' })
    ).rejects.toMatchObject({
      status: 400,
      body: { message: 'No unresolved review threads to fix' },
    });
  });

  test('returns already_running when a session is active for the plan', async () => {
    seedPlanWithThread({
      projectId,
      planUuid: 'plan-active-session',
      planId: 401,
      thread: {
        threadId: 'PRRT_active',
        path: 'src/active.ts',
        line: 12,
        isResolved: false,
        isOutdated: false,
        comments: [{ commentId: 'IC_active', body: 'Needs a fix.', state: 'SUBMITTED' }],
      },
    });
    currentManager.handleWebSocketConnect('conn-fix', () => {});
    currentManager.handleWebSocketMessage('conn-fix', {
      type: 'session_info',
      command: 'agent',
      interactive: true,
      planId: 401,
      planUuid: 'plan-active-session',
      workspacePath: '/tmp/primary-workspace',
    });

    await expect(
      invokeCommand(startFixThreads, { planUuid: 'plan-active-session' })
    ).resolves.toEqual({
      status: 'already_running',
      connectionId: 'conn-fix',
    });
    expect(spawnPrFixProcessMock).not.toHaveBeenCalled();
  });

  test('returns already_running when a launch lock already exists', async () => {
    seedPlanWithThread({
      projectId,
      planUuid: 'plan-launch-locked',
      planId: 402,
      thread: {
        threadId: 'PRRT_locked',
        path: 'src/locked.ts',
        line: 6,
        isResolved: false,
        isOutdated: false,
        comments: [{ commentId: 'IC_locked', body: 'Fix me.', state: 'SUBMITTED' }],
      },
    });
    setLaunchLock('plan-launch-locked');

    await expect(
      invokeCommand(startFixThreads, { planUuid: 'plan-launch-locked' })
    ).resolves.toEqual({
      status: 'already_running',
    });
    expect(spawnPrFixProcessMock).not.toHaveBeenCalled();
  });

  test('spawns tim pr fix in the primary workspace when unresolved threads exist', async () => {
    seedPlanWithThread({
      projectId,
      planUuid: 'plan-start-fix',
      planId: 403,
      thread: {
        threadId: 'PRRT_fix_me',
        path: 'src/fix.ts',
        line: 19,
        isResolved: false,
        isOutdated: false,
        comments: [{ commentId: 'IC_fix_me', body: 'Needs fixing.', state: 'SUBMITTED' }],
      },
    });
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/primary-workspace',
      workspaceType: 'primary',
    });
    spawnPrFixProcessMock.mockResolvedValue({ success: true, planId: 403 });

    await expect(
      invokeCommand(startFixThreads, {
        planUuid: 'plan-start-fix',
        executor: 'codex-cli',
        model: 'gpt-5-codex',
      })
    ).resolves.toEqual({
      status: 'started',
      planId: 403,
    });

    expect(spawnPrFixProcessMock).toHaveBeenCalledWith(403, '/tmp/primary-workspace', {
      unattended: true,
      executor: 'codex-cli',
      model: 'gpt-5-codex',
    });
    expect(isPlanLaunching('plan-start-fix')).toBe(true);
  });

  test('rejects a project whose policy names a runner host', async () => {
    seedPlanWithThread({
      projectId,
      planUuid: 'plan-runner-fix',
      planId: 404,
      thread: {
        threadId: 'PRRT_runner',
        path: 'src/fix.ts',
        line: 19,
        isResolved: false,
        isOutdated: false,
        comments: [{ commentId: 'IC_runner', body: 'Needs fixing.', state: 'SUBMITTED' }],
      },
    });
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/primary-workspace',
      workspaceType: 'primary',
    });
    setRunnerHostPolicy(currentDb, projectId);

    await expect(
      invokeCommand(startFixThreads, { planUuid: 'plan-runner-fix' })
    ).rejects.toMatchObject({
      status: 400,
      body: { message: expect.stringContaining(SERVER_ONLY_MESSAGE) },
    });
    expect(spawnPrFixProcessMock).not.toHaveBeenCalled();
    expect(isPlanLaunching('plan-runner-fix')).toBe(false);
  });
});

describe('startFixPrThreads', () => {
  let tempDir: string;
  // Use a project with a repository_id that encodes owner/repo so getPrStatusByProjectAndNumber works.
  const REPO_ID = 'github.com__owner__repo';
  const PR_URL = 'https://github.com/owner/repo/pull/42';
  const CANONICAL_PR_URL = 'https://github.com/owner/repo/pull/42';

  function seedPrStatusWithUnresolvedThread(
    db: ReturnType<typeof openDatabase>,
    prNumber = 42,
    options: { headBranch?: string; baseBranch?: string; hasThreads?: boolean } = {}
  ) {
    const thread: StoredPrReviewThreadInput = {
      threadId: `PRRT_pr_fix_${prNumber}`,
      path: 'src/pr_fix.ts',
      line: 7,
      isResolved: false,
      isOutdated: false,
      comments: [
        {
          commentId: `IC_pr_fix_${prNumber}`,
          body: 'Please fix this review comment.',
          state: 'SUBMITTED',
        },
      ],
    };
    return upsertPrStatus(db, {
      prUrl: `https://github.com/owner/repo/pull/${prNumber}`,
      owner: 'owner',
      repo: 'repo',
      prNumber,
      state: 'open',
      draft: false,
      headBranch: options.headBranch,
      baseBranch: options.baseBranch,
      lastFetchedAt: new Date().toISOString(),
      reviewThreads: options.hasThreads === false ? [] : [thread],
    });
  }

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-start-fix-pr-threads-test-'));
  });

  beforeEach(() => {
    currentDb = openDatabase(path.join(tempDir, `${crypto.randomUUID()}-${DATABASE_FILENAME}`));
    currentManager = new SessionManager(currentDb);
    currentConfig = defaultConfig();
    // Use repository_id with owner/repo format
    getOrCreateProject(currentDb, REPO_ID, { origin: 'created' });
    spawnChatForPrProcessMock.mockReset();
    spawnAutoreviewForPrProcessMock.mockReset();
    spawnPrFixForPrProcessMock.mockReset();
    spawnPrFixProcessMock.mockReset();
    spawnPrReviewGuideProcessMock.mockReset();
    spawnShellForPrProcessMock.mockReset();
  });

  afterEach(() => {
    resetLaunchLockState();
    currentDb.close(false);
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function getProjectId(): number {
    return getOrCreateProject(currentDb, REPO_ID, { origin: 'created' }).id;
  }

  test('spawns spawnPrFixForPrProcess with canonical PR URL when unresolved threads exist without a linked plan', async () => {
    const projectId = getProjectId();
    seedPrStatusWithUnresolvedThread(currentDb, 42);
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/pr-primary-workspace',
      workspaceType: 'primary',
    });
    spawnPrFixForPrProcessMock.mockResolvedValue({ success: true });

    const result = await invokeCommand(startFixPrThreads, { projectId, prNumber: 42 });

    expect(result).toEqual({ status: 'started', prUrl: CANONICAL_PR_URL });
    expect(spawnPrFixForPrProcessMock).toHaveBeenCalledWith(
      CANONICAL_PR_URL,
      '/tmp/pr-primary-workspace',
      { unattended: true, executor: undefined, model: undefined }
    );
    expect(isPrLaunching(CANONICAL_PR_URL)).toBe(true);
  });

  test.each(['interactive', 'unattended'] as const)(
    'launches a %s stack review fix when only a child has feedback',
    async (mode) => {
      const projectId = getProjectId();
      seedPrStatusWithUnresolvedThread(currentDb, 42, {
        headBranch: 'root',
        baseBranch: 'main',
        hasThreads: false,
      });
      seedPrStatusWithUnresolvedThread(currentDb, 43, {
        headBranch: 'child',
        baseBranch: 'root',
      });
      recordWorkspace(currentDb, {
        projectId,
        workspacePath: '/tmp/pr-primary-workspace',
        workspaceType: 'primary',
      });
      spawnPrFixForPrProcessMock.mockResolvedValue({ success: true });

      await invokeCommand(startFixPrThreads, { projectId, prNumber: 42, stack: true, mode });

      expect(spawnPrFixForPrProcessMock).toHaveBeenCalledWith(
        CANONICAL_PR_URL,
        '/tmp/pr-primary-workspace',
        { unattended: mode === 'unattended', stack: true, executor: undefined, model: undefined }
      );
      const result = await invokeCommand(startFixPrThreads, {
        projectId,
        prNumber: 43,
        stack: true,
      });
      expect(result.status).toBe('already_running');
      expect(spawnPrFixForPrProcessMock).toHaveBeenCalledTimes(1);
    }
  );

  test('passes the selected executor and model to spawnPrFixForPrProcess', async () => {
    const projectId = getProjectId();
    seedPrStatusWithUnresolvedThread(currentDb, 42);
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/pr-primary-workspace',
      workspaceType: 'primary',
    });
    spawnPrFixForPrProcessMock.mockResolvedValue({ success: true });

    await invokeCommand(startFixPrThreads, {
      projectId,
      prNumber: 42,
      executor: 'claude-code',
      model: 'opus',
    });

    expect(spawnPrFixForPrProcessMock).toHaveBeenCalledWith(
      CANONICAL_PR_URL,
      '/tmp/pr-primary-workspace',
      { unattended: true, executor: 'claude-code', model: 'opus' }
    );
  });

  test('rejects an unknown executor', async () => {
    const projectId = getProjectId();
    seedPrStatusWithUnresolvedThread(currentDb, 42);

    await expect(
      invokeCommand(startFixPrThreads, { projectId, prNumber: 42, executor: 'other' } as never)
    ).rejects.toThrow();
    expect(spawnPrFixForPrProcessMock).not.toHaveBeenCalled();
  });

  test('PR chat uses the PR launch lock and releases it after failure', async () => {
    const projectId = getProjectId();
    seedPrStatusWithUnresolvedThread(currentDb, 42);
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/pr-primary-workspace',
      workspaceType: 'primary',
    });
    spawnChatForPrProcessMock.mockResolvedValueOnce({ success: false, error: 'Launch failed' });
    await expect(
      invokeCommand(startPrChat, { projectId, prNumber: 42, executor: 'codex' })
    ).rejects.toThrow();
    expect(isPrLaunching(CANONICAL_PR_URL)).toBe(false);
    spawnChatForPrProcessMock.mockResolvedValueOnce({ success: true });
    expect(
      await invokeCommand(startPrChat, { projectId, prNumber: 42, executor: 'codex' })
    ).toEqual({ status: 'started', prUrl: CANONICAL_PR_URL });
    expect(spawnChatForPrProcessMock).toHaveBeenLastCalledWith(
      CANONICAL_PR_URL,
      '/tmp/pr-primary-workspace',
      'codex',
      undefined,
      { TIM_LINKED_PR_NUMBER: '42' },
      { headBranch: null, prNumber: 42 }
    );
    expect(
      await invokeCommand(startPrChat, { projectId, prNumber: 42, executor: 'codex' })
    ).toEqual({ status: 'already_running' });
    expect(spawnChatForPrProcessMock).toHaveBeenCalledTimes(2);
  });

  test('PR chat rejects a PR outside the project', async () => {
    await expect(
      invokeCommand(startPrChat, { projectId: getProjectId(), prNumber: 42, executor: 'claude' })
    ).rejects.toThrow();
    expect(spawnChatForPrProcessMock).not.toHaveBeenCalled();
  });

  test('PR chat passes the selected model and PR head branch to the launcher', async () => {
    const projectId = getProjectId();
    seedPrStatusWithUnresolvedThread(currentDb, 42, { headBranch: 'feature/pr-42' });
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/pr-primary-workspace',
      workspaceType: 'primary',
    });
    spawnChatForPrProcessMock.mockResolvedValueOnce({ success: true });

    await expect(
      invokeCommand(startPrChat, {
        projectId,
        prNumber: 42,
        executor: 'codex-cli',
        model: 'gpt-test',
      })
    ).resolves.toEqual({ status: 'started', prUrl: CANONICAL_PR_URL });
    expect(spawnChatForPrProcessMock).toHaveBeenCalledWith(
      CANONICAL_PR_URL,
      '/tmp/pr-primary-workspace',
      'codex-cli',
      'gpt-test',
      { TIM_LINKED_PR_NUMBER: '42' },
      { headBranch: 'feature/pr-42', prNumber: 42 }
    );
  });

  test('PR chat passes a custom title to the launcher', async () => {
    const projectId = getProjectId();
    seedPrStatusWithUnresolvedThread(currentDb, 42);
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/pr-primary-workspace',
      workspaceType: 'primary',
    });
    spawnChatForPrProcessMock.mockResolvedValueOnce({ success: true });

    await invokeCommand(startPrChat, {
      projectId,
      prNumber: 42,
      executor: 'codex-cli',
      title: 'Review follow-up',
    });
    const options = spawnChatForPrProcessMock.mock.calls[0][5] as { title?: string };
    expect(options.title).toBe('Review follow-up');
  });

  test('PR chat passes the issue URLs of linked plans to the launcher', async () => {
    const projectId = getProjectId();
    const prStatus = seedPrStatusWithUnresolvedThread(currentDb, 42);
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/pr-primary-workspace',
      workspaceType: 'primary',
    });
    nonSyncedUpsertPlan(currentDb, projectId, {
      uuid: 'plan-chat-issues-a',
      planId: 501,
      title: 'Plan 501',
      goal: 'Test',
      details: 'Test',
      status: 'in_progress',
      tasks: [],
      issue: ['https://linear.app/team/issue/ABC-1', 'https://github.com/owner/repo/issues/7'],
    });
    nonSyncedUpsertPlan(currentDb, projectId, {
      uuid: 'plan-chat-issues-b',
      planId: 502,
      title: 'Plan 502',
      goal: 'Test',
      details: 'Test',
      status: 'in_progress',
      tasks: [],
      issue: ['https://linear.app/team/issue/ABC-1'],
    });
    nonSyncedUpsertPlan(currentDb, projectId, {
      uuid: 'plan-chat-issues-unlinked',
      planId: 503,
      title: 'Plan 503',
      goal: 'Test',
      details: 'Test',
      status: 'in_progress',
      tasks: [],
      issue: ['https://linear.app/team/issue/OTHER-9'],
    });
    linkPlanToPr(currentDb, 'plan-chat-issues-a', prStatus.status.id);
    linkPlanToPr(currentDb, 'plan-chat-issues-b', prStatus.status.id);
    spawnChatForPrProcessMock.mockResolvedValueOnce({ success: true });

    await expect(
      invokeCommand(startPrChat, { projectId, prNumber: 42, executor: 'claude' })
    ).resolves.toEqual({ status: 'started', prUrl: CANONICAL_PR_URL });
    const options = spawnChatForPrProcessMock.mock.calls[0][5] as { issueUrls?: string[] };
    expect([...(options.issueUrls ?? [])].sort()).toEqual([
      'https://github.com/owner/repo/issues/7',
      'https://linear.app/team/issue/ABC-1',
    ]);
  });

  test('PR chat uses the parent plan issues when a linked plan has none', async () => {
    const projectId = getProjectId();
    const prStatus = seedPrStatusWithUnresolvedThread(currentDb, 42);
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/pr-primary-workspace',
      workspaceType: 'primary',
    });
    nonSyncedUpsertPlan(currentDb, projectId, {
      uuid: 'plan-chat-parent',
      planId: 510,
      title: 'Parent',
      goal: 'Test',
      details: 'Test',
      status: 'in_progress',
      tasks: [],
      issue: ['https://linear.app/team/issue/PAR-3'],
    });
    nonSyncedUpsertPlan(currentDb, projectId, {
      uuid: 'plan-chat-child',
      planId: 511,
      title: 'Child',
      goal: 'Test',
      details: 'Test',
      status: 'in_progress',
      tasks: [],
      parentUuid: 'plan-chat-parent',
    });
    linkPlanToPr(currentDb, 'plan-chat-child', prStatus.status.id);
    spawnChatForPrProcessMock.mockResolvedValueOnce({ success: true });

    await invokeCommand(startPrChat, { projectId, prNumber: 42, executor: 'claude' });
    const options = spawnChatForPrProcessMock.mock.calls[0][5] as { issueUrls?: string[] };
    expect(options.issueUrls).toEqual(['https://linear.app/team/issue/PAR-3']);
  });

  test('spawns tim autoreview for a PR with the canonical PR URL', async () => {
    const projectId = getProjectId();
    seedPrStatusWithUnresolvedThread(currentDb, 42);
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/pr-primary-workspace',
      workspaceType: 'primary',
    });
    spawnAutoreviewForPrProcessMock.mockResolvedValue({ success: true });

    const result = await invokeCommand(startPrAutoreview, { projectId, prNumber: 42 });

    expect(result).toEqual({ status: 'started', prUrl: CANONICAL_PR_URL });
    expect(spawnAutoreviewForPrProcessMock).toHaveBeenCalledWith(
      CANONICAL_PR_URL,
      '/tmp/pr-primary-workspace',
      expect.objectContaining({ status: expect.objectContaining({ pr_url: CANONICAL_PR_URL }) })
    );
    expect(isPrLaunching(CANONICAL_PR_URL)).toBe(true);
  });

  test('spawns tim shell for a PR with the canonical PR URL', async () => {
    const projectId = getProjectId();
    seedPrStatusWithUnresolvedThread(currentDb, 42);
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/pr-primary-workspace',
      workspaceType: 'primary',
    });
    spawnShellForPrProcessMock.mockResolvedValue({ success: true });

    const result = await invokeCommand(startPrShell, { projectId, prNumber: 42 });

    expect(result).toEqual({ status: 'started', prUrl: CANONICAL_PR_URL });
    expect(spawnShellForPrProcessMock).toHaveBeenCalledWith(
      CANONICAL_PR_URL,
      '/tmp/pr-primary-workspace',
      expect.objectContaining({ status: expect.objectContaining({ pr_url: CANONICAL_PR_URL }) })
    );
    expect(isPrLaunching(CANONICAL_PR_URL)).toBe(true);
  });

  test('spawns tim pr review-guide for a PR with the canonical PR URL', async () => {
    const projectId = getProjectId();
    seedPrStatusWithUnresolvedThread(currentDb, 42);
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/pr-primary-workspace',
      workspaceType: 'primary',
    });
    spawnPrReviewGuideProcessMock.mockResolvedValue({ success: true });

    const result = await invokeCommand(startPrReviewGuide, { projectId, prNumber: 42 });

    expect(result).toEqual({ status: 'started', prUrl: CANONICAL_PR_URL });
    expect(spawnPrReviewGuideProcessMock).toHaveBeenCalledWith(
      42,
      '/tmp/pr-primary-workspace',
      { TIM_LINKED_PR_URL: CANONICAL_PR_URL },
      { guideOnly: undefined }
    );
    expect(isPrLaunching(CANONICAL_PR_URL)).toBe(true);
  });

  test('passes guideOnly through to tim pr review-guide', async () => {
    const projectId = getProjectId();
    seedPrStatusWithUnresolvedThread(currentDb, 42);
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/pr-primary-workspace',
      workspaceType: 'primary',
    });
    spawnPrReviewGuideProcessMock.mockResolvedValue({ success: true });

    const result = await invokeCommand(startPrReviewGuide, {
      projectId,
      prNumber: 42,
      guideOnly: true,
    });

    expect(result).toEqual({ status: 'started', prUrl: CANONICAL_PR_URL });
    expect(spawnPrReviewGuideProcessMock).toHaveBeenCalledWith(
      42,
      '/tmp/pr-primary-workspace',
      { TIM_LINKED_PR_URL: CANONICAL_PR_URL },
      { guideOnly: true }
    );
  });

  test('startPrReviewGuide returns already_running for an active PR session and does not spawn again', async () => {
    const projectId = getProjectId();
    seedPrStatusWithUnresolvedThread(currentDb, 42);
    currentManager.handleWebSocketConnect('review-guide-pr-active', () => {});
    currentManager.handleWebSocketMessage('review-guide-pr-active', {
      type: 'session_info',
      command: 'review-guide',
      interactive: false,
      linkedPrUrl: CANONICAL_PR_URL,
      workspacePath: '/tmp/pr-primary-workspace',
    });

    const result = await invokeCommand(startPrReviewGuide, { projectId, prNumber: 42 });

    expect(result).toEqual({
      status: 'already_running',
      connectionId: 'review-guide-pr-active',
    });
    expect(spawnPrReviewGuideProcessMock).not.toHaveBeenCalled();
  });

  test('startPrReviewGuide returns already_running when the PR launch lock is held', async () => {
    const projectId = getProjectId();
    seedPrStatusWithUnresolvedThread(currentDb, 42);
    setPrLaunchLock(CANONICAL_PR_URL);

    const result = await invokeCommand(startPrReviewGuide, { projectId, prNumber: 42 });

    expect(result).toEqual({ status: 'already_running' });
    expect(spawnPrReviewGuideProcessMock).not.toHaveBeenCalled();
  });

  test('startPrReviewGuide clears the launch lock when spawning fails', async () => {
    const projectId = getProjectId();
    seedPrStatusWithUnresolvedThread(currentDb, 42);
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/pr-primary-workspace',
      workspaceType: 'primary',
    });
    spawnPrReviewGuideProcessMock.mockResolvedValue({ success: false, error: 'binary not found' });

    await expect(
      invokeCommand(startPrReviewGuide, { projectId, prNumber: 42 })
    ).rejects.toMatchObject({
      status: 500,
      body: { message: 'binary not found' },
    });
    expect(isPrLaunching(CANONICAL_PR_URL)).toBe(false);
  });

  test('startPrReviewGuide: duplicate launch prevented after lock expiry when session has linkedPrUrl from initial session_info', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const projectId = getProjectId();
      seedPrStatusWithUnresolvedThread(currentDb, 42);
      recordWorkspace(currentDb, {
        projectId,
        workspacePath: '/tmp/pr-primary-workspace',
        workspaceType: 'primary',
      });
      spawnPrReviewGuideProcessMock.mockResolvedValue({ success: true });

      const result1 = await invokeCommand(startPrReviewGuide, { projectId, prNumber: 42 });
      expect(result1).toEqual({ status: 'started', prUrl: CANONICAL_PR_URL });
      expect(isPrLaunching(CANONICAL_PR_URL)).toBe(true);

      // Simulate a slow-starting process: the launch lock expires while the
      // command gathers PR context, before the session sends its metadata.
      vi.advanceTimersByTime(30_001);
      expect(isPrLaunching(CANONICAL_PR_URL)).toBe(false);

      // The initial session_info includes linkedPrUrl from the
      // TIM_LINKED_PR_URL env var, so the session is indexed before the
      // second launch attempt even though the lock has expired.
      currentManager.handleWebSocketConnect('rg-slow-start', () => {});
      currentManager.handleWebSocketMessage('rg-slow-start', {
        type: 'session_info',
        command: 'review-guide',
        interactive: false,
        linkedPrUrl: CANONICAL_PR_URL,
        workspacePath: '/tmp/pr-primary-workspace',
      });

      const result2 = await invokeCommand(startPrReviewGuide, { projectId, prNumber: 42 });
      expect(result2).toEqual({
        status: 'already_running',
        connectionId: 'rg-slow-start',
      });
      expect(spawnPrReviewGuideProcessMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test('sets PR launch lock after spawn succeeds', async () => {
    const projectId = getProjectId();
    seedPrStatusWithUnresolvedThread(currentDb, 42);
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/pr-primary-workspace',
      workspaceType: 'primary',
    });
    spawnPrFixForPrProcessMock.mockResolvedValue({ success: true });

    await invokeCommand(startFixPrThreads, { projectId, prNumber: 42 });

    expect(isPrLaunching(CANONICAL_PR_URL)).toBe(true);
    expect(spawnPrFixProcessMock).not.toHaveBeenCalled();
  });

  test('clears PR launch lock when spawn returns earlyExit', async () => {
    const projectId = getProjectId();
    seedPrStatusWithUnresolvedThread(currentDb, 42);
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/pr-primary-workspace',
      workspaceType: 'primary',
    });
    spawnPrFixForPrProcessMock.mockResolvedValue({ success: true, earlyExit: true });

    await invokeCommand(startFixPrThreads, { projectId, prNumber: 42 });

    expect(isPrLaunching(CANONICAL_PR_URL)).toBe(false);
  });

  test('clears PR launch lock and throws when spawn returns failure', async () => {
    const projectId = getProjectId();
    seedPrStatusWithUnresolvedThread(currentDb, 42);
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/pr-primary-workspace',
      workspaceType: 'primary',
    });
    spawnPrFixForPrProcessMock.mockResolvedValue({ success: false, error: 'binary not found' });

    await expect(
      invokeCommand(startFixPrThreads, { projectId, prNumber: 42 })
    ).rejects.toMatchObject({
      status: 500,
      body: { message: 'binary not found' },
    });
    expect(isPrLaunching(CANONICAL_PR_URL)).toBe(false);
  });

  test('returns already_running when an active session exists for the PR URL', async () => {
    const projectId = getProjectId();
    seedPrStatusWithUnresolvedThread(currentDb, 42);
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/pr-primary-workspace',
      workspaceType: 'primary',
    });

    currentManager.handleWebSocketConnect('conn-pr-active', () => {});
    currentManager.handleWebSocketMessage('conn-pr-active', {
      type: 'session_info',
      command: 'agent',
      interactive: true,
      linkedPrUrl: CANONICAL_PR_URL,
      workspacePath: '/tmp/ws-pr-active',
    });

    const result = await invokeCommand(startFixPrThreads, { projectId, prNumber: 42 });

    expect(result).toEqual({ status: 'already_running', connectionId: 'conn-pr-active' });
    expect(spawnPrFixForPrProcessMock).not.toHaveBeenCalled();
  });

  test('returns already_running when a PR launch lock already exists', async () => {
    const projectId = getProjectId();
    seedPrStatusWithUnresolvedThread(currentDb, 42);
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/pr-primary-workspace',
      workspaceType: 'primary',
    });
    setPrLaunchLock(CANONICAL_PR_URL);

    const result = await invokeCommand(startFixPrThreads, { projectId, prNumber: 42 });

    expect(result).toEqual({ status: 'already_running' });
    expect(spawnPrFixForPrProcessMock).not.toHaveBeenCalled();
  });

  test('rejects when no unresolved review threads exist', async () => {
    const projectId = getProjectId();
    // Seed PR with all threads resolved
    upsertPrStatus(currentDb, {
      prUrl: PR_URL,
      owner: 'owner',
      repo: 'repo',
      prNumber: 42,
      state: 'OPEN',
      draft: false,
      lastFetchedAt: new Date().toISOString(),
      reviewThreads: [
        {
          threadId: 'PRRT_resolved_pr',
          path: 'src/resolved.ts',
          line: 1,
          isResolved: true,
          isOutdated: false,
          comments: [],
        },
      ],
    });

    await expect(
      invokeCommand(startFixPrThreads, { projectId, prNumber: 42 })
    ).rejects.toMatchObject({
      status: 400,
      body: { message: 'No unresolved review threads or requested changes to fix' },
    });
    expect(spawnPrFixForPrProcessMock).not.toHaveBeenCalled();
  });

  test('starts a PR fix without unresolved threads when changes are still requested', async () => {
    const projectId = getProjectId();
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/pr-primary-workspace',
      workspaceType: 'primary',
    });
    upsertPrStatus(currentDb, {
      prUrl: PR_URL,
      owner: 'owner',
      repo: 'repo',
      prNumber: 42,
      state: 'OPEN',
      draft: false,
      reviewDecision: 'CHANGES_REQUESTED',
      lastFetchedAt: new Date().toISOString(),
      reviewThreads: [
        {
          threadId: 'PRRT_resolved_changes_requested',
          path: 'src/resolved.ts',
          line: 1,
          isResolved: true,
          isOutdated: false,
          comments: [],
        },
      ],
    });
    spawnPrFixForPrProcessMock.mockResolvedValueOnce({ success: true });

    await expect(
      invokeCommand(startFixPrThreads, { projectId, prNumber: 42 })
    ).resolves.toMatchObject({ status: 'started' });
    expect(spawnPrFixForPrProcessMock).toHaveBeenCalledTimes(1);
  });

  test('rejects when PR number does not exist in the project', async () => {
    const projectId = getProjectId();
    // No PR status seeded for prNumber 999

    await expect(
      invokeCommand(startFixPrThreads, { projectId, prNumber: 999 })
    ).rejects.toMatchObject({
      status: 404,
      body: { message: 'PR not found' },
    });
  });

  test('rejects when projectId does not match the PR owner/repo', async () => {
    // Create a project for a different owner/repo
    const otherProject = getOrCreateProject(currentDb, 'github.com__other__other-repo', {
      origin: 'created',
    });
    seedPrStatusWithUnresolvedThread(currentDb, 42);

    await expect(
      invokeCommand(startFixPrThreads, { projectId: otherProject.id, prNumber: 42 })
    ).rejects.toMatchObject({
      status: 404,
      body: { message: 'PR not found' },
    });
  });

  test('rejects when project does not have a primary workspace', async () => {
    const projectId = getProjectId();
    seedPrStatusWithUnresolvedThread(currentDb, 42);
    // No workspace recorded

    await expect(
      invokeCommand(startFixPrThreads, { projectId, prNumber: 42 })
    ).rejects.toMatchObject({
      status: 400,
      body: { message: expect.stringContaining('is not on the server.') },
    });
    expect(spawnPrFixForPrProcessMock).not.toHaveBeenCalled();
  });

  test('PR actions reject a project whose policy names a runner host', async () => {
    const projectId = getProjectId();
    seedPrStatusWithUnresolvedThread(currentDb, 42);
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/pr-primary-workspace',
      workspaceType: 'primary',
    });
    setRunnerHostPolicy(currentDb, projectId);

    // `startPrAutoreview` uses the shared launch function for PR commands.
    for (const start of [startFixPrThreads, startPrAutoreview]) {
      await expect(invokeCommand(start, { projectId, prNumber: 42 })).rejects.toMatchObject({
        status: 400,
        body: { message: expect.stringContaining(SERVER_ONLY_MESSAGE) },
      });
    }
    expect(spawnPrFixForPrProcessMock).not.toHaveBeenCalled();
    expect(spawnAutoreviewForPrProcessMock).not.toHaveBeenCalled();
    expect(isPrLaunching(PR_URL)).toBe(false);
  });

  test('plan-backed startFixThreads still works correctly alongside PR-target launch', async () => {
    // Verify plan-backed path is not broken by the PR additions
    const planProjectId = getOrCreateProject(currentDb, 'github.com__plan__repo', {
      origin: 'created',
    }).id;
    const { prStatusId } = seedPlanWithThread({
      projectId: planProjectId,
      planUuid: 'plan-alongside-pr',
      planId: 500,
      thread: {
        threadId: 'PRRT_alongside',
        path: 'src/alongside.ts',
        line: 3,
        isResolved: false,
        isOutdated: false,
        comments: [{ commentId: 'IC_alongside', body: 'Fix this too.', state: 'SUBMITTED' }],
      },
      pullRequest: ['https://github.com/plan/repo/pull/1'],
    });
    recordWorkspace(currentDb, {
      projectId: planProjectId,
      workspacePath: '/tmp/plan-alongside-workspace',
      workspaceType: 'primary',
    });
    spawnPrFixProcessMock.mockResolvedValue({ success: true, planId: 500 });

    const result = await invokeCommand(startFixThreads, { planUuid: 'plan-alongside-pr' });

    expect(spawnPrFixProcessMock).toHaveBeenCalledWith(500, '/tmp/plan-alongside-workspace', {
      unattended: true,
      executor: undefined,
      model: undefined,
    });
    expect(spawnPrFixForPrProcessMock).not.toHaveBeenCalled();
  });
});

describe('ci-fix launch commands', () => {
  let tempDir: string;
  let projectId: number;

  const PR_URL = 'https://github.com/owner/repo/pull/42';

  function seedCiPlan(options: {
    planUuid: string;
    planId: number;
    author?: string | null;
    checkRollupState?: string | null;
    baseBranch?: string | null;
    checks?: StoredPrCheckRunInput[];
    projectId?: number;
  }): void {
    const targetProjectId = options.projectId ?? projectId;
    nonSyncedUpsertPlan(currentDb, targetProjectId, {
      uuid: options.planUuid,
      planId: options.planId,
      title: `Plan ${options.planId}`,
      goal: 'Test plan',
      details: 'Test details',
      status: 'pending',
      pullRequest: [PR_URL],
    });

    const prStatus = upsertPrStatus(currentDb, {
      prUrl: PR_URL,
      owner: 'owner',
      repo: 'repo',
      prNumber: 42,
      author: options.author ?? 'configured-user',
      title: 'CI fix PR',
      state: 'open',
      draft: false,
      checkRollupState: options.checkRollupState ?? 'failure',
      baseBranch: options.baseBranch,
      lastFetchedAt: new Date().toISOString(),
      checks: options.checks,
    });

    currentDb
      .prepare(`INSERT INTO plan_pr (plan_uuid, pr_status_id, source) VALUES (?, ?, 'explicit')`)
      .run(options.planUuid, prStatus.status.id);
  }

  function seedCiPr(
    options: {
      author?: string | null;
      checkRollupState?: string | null;
      baseBranch?: string | null;
      checks?: StoredPrCheckRunInput[];
    } = {}
  ): void {
    upsertPrStatus(currentDb, {
      prUrl: PR_URL,
      owner: 'owner',
      repo: 'repo',
      prNumber: 42,
      author: options.author ?? 'configured-user',
      title: 'CI fix PR',
      state: 'open',
      draft: false,
      checkRollupState: options.checkRollupState ?? 'failure',
      baseBranch: options.baseBranch,
      lastFetchedAt: new Date().toISOString(),
      checks: options.checks,
    });
  }

  function seedRequiredCheckRequirement(): void {
    upsertBranchMergeRequirements(currentDb, {
      owner: 'owner',
      repo: 'repo',
      branchName: 'main',
      lastFetchedAt: new Date().toISOString(),
      requirements: [
        {
          sourceKind: 'legacy_branch_protection',
          sourceId: 0,
          checks: [{ context: 'required-check' }],
        },
      ],
    });
  }

  /** Make a git workspace whose tim config sets `ciFix.ignoredChecks`. */
  async function makeWorkspaceIgnoringChecks(patterns: string[]): Promise<string> {
    const workspacePath = path.join(tempDir, `ignored-checks-${crypto.randomUUID()}`);
    await fs.mkdir(path.join(workspacePath, '.tim', 'config'), { recursive: true });
    Bun.spawnSync(['git', 'init', '-q'], { cwd: workspacePath });
    await fs.writeFile(
      path.join(workspacePath, '.tim', 'config', 'tim.yml'),
      `ciFix:\n  ignoredChecks:\n${patterns.map((pattern) => `    - '${pattern}'\n`).join('')}`
    );
    return workspacePath;
  }

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-ci-fix-actions-remote-test-'));
  });

  beforeEach(() => {
    currentDb = openDatabase(path.join(tempDir, `${crypto.randomUUID()}-${DATABASE_FILENAME}`));
    currentManager = new SessionManager(currentDb);
    currentConfig = defaultConfig();
    projectId = getOrCreateProject(currentDb, 'github.com__owner__repo', { origin: 'created' }).id;
    spawnCiFixForPrProcessMock.mockReset();
    spawnCiFixProcessMock.mockReset();
  });

  afterEach(() => {
    resetLaunchLockState();
    currentDb.close(false);
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('startPrCiFix starts a CI fix for an own PR with failing checks', async () => {
    seedCiPr();
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/ci-fix-pr-workspace',
      workspaceType: 'primary',
    });
    spawnCiFixForPrProcessMock.mockResolvedValue({ success: true });

    const result = await invokeCommand(startPrCiFix, { projectId, prNumber: 42 });

    expect(result).toEqual({ status: 'started', prUrl: PR_URL });
    expect(spawnCiFixForPrProcessMock).toHaveBeenCalledWith(
      PR_URL,
      '/tmp/ci-fix-pr-workspace',
      expect.objectContaining({ status: expect.objectContaining({ pr_url: PR_URL }) })
    );
    expect(isPrLaunching(PR_URL)).toBe(true);
  });

  test('startPrCiFix uses the required-check effective rollup', async () => {
    seedRequiredCheckRequirement();
    seedCiPr({
      checkRollupState: 'success',
      baseBranch: 'main',
      checks: [
        {
          name: 'required-check',
          source: 'check_run',
          status: 'completed',
          conclusion: 'failure',
        },
      ],
    });
    const rawPrStatus = getPrStatusByProjectAndNumber(currentDb, projectId, 42);
    expect(rawPrStatus?.status.check_rollup_state).toBe('success');
    expect(rawPrStatus).not.toBeNull();
    expect(withRequiredCheckRollupState(currentDb, rawPrStatus!).status.check_rollup_state).toBe(
      'failure'
    );
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/ci-fix-effective-rollup-workspace',
      workspaceType: 'primary',
    });
    spawnCiFixForPrProcessMock.mockResolvedValue({ success: true });

    const result = await invokeCommand(startPrCiFix, { projectId, prNumber: 42 });

    expect(result).toEqual({ status: 'started', prUrl: PR_URL });
    expect(spawnCiFixForPrProcessMock).toHaveBeenCalledWith(
      PR_URL,
      '/tmp/ci-fix-effective-rollup-workspace',
      expect.objectContaining({ status: expect.objectContaining({ pr_url: PR_URL }) })
    );
  });

  test('startPrCiFix rejects a PR whose only failing checks are in ciFix.ignoredChecks', async () => {
    const workspacePath = await makeWorkspaceIgnoringChecks(['required-*']);
    seedCiPr({
      checkRollupState: 'failure',
      checks: [
        {
          name: 'required-check',
          source: 'check_run',
          status: 'completed',
          conclusion: 'failure',
        },
      ],
    });
    recordWorkspace(currentDb, { projectId, workspacePath, workspaceType: 'primary' });

    await expect(invokeCommand(startPrCiFix, { projectId, prNumber: 42 })).rejects.toMatchObject({
      status: 400,
      body: { message: 'PR is not eligible for CI fix' },
    });
    expect(spawnCiFixForPrProcessMock).not.toHaveBeenCalled();
  });

  test('startPrCiFix rejects a PR that is not eligible', async () => {
    seedCiPr({ author: 'someone-else' });

    await expect(invokeCommand(startPrCiFix, { projectId, prNumber: 42 })).rejects.toMatchObject({
      status: 400,
      body: { message: 'PR is not eligible for CI fix' },
    });
    expect(spawnCiFixForPrProcessMock).not.toHaveBeenCalled();
  });

  test('startPrCiFix returns already_running for an active PR session', async () => {
    seedCiPr();
    currentManager.handleWebSocketConnect('ci-fix-pr-active', () => {});
    currentManager.handleWebSocketMessage('ci-fix-pr-active', {
      type: 'session_info',
      command: 'ci-fix',
      interactive: false,
      linkedPrUrl: PR_URL,
      workspacePath: '/tmp/ci-fix-pr-workspace',
    });

    const result = await invokeCommand(startPrCiFix, { projectId, prNumber: 42 });

    expect(result).toEqual({
      status: 'already_running',
      connectionId: 'ci-fix-pr-active',
    });
    expect(spawnCiFixForPrProcessMock).not.toHaveBeenCalled();
  });

  test('startPrCiFix returns already_running when the PR launch lock is held', async () => {
    seedCiPr();
    setPrLaunchLock(PR_URL);

    const result = await invokeCommand(startPrCiFix, { projectId, prNumber: 42 });

    expect(result).toEqual({ status: 'already_running' });
    expect(spawnCiFixForPrProcessMock).not.toHaveBeenCalled();
  });

  test('startPrCiFix clears the launch lock when spawning fails', async () => {
    seedCiPr();
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/ci-fix-pr-workspace',
      workspaceType: 'primary',
    });
    spawnCiFixForPrProcessMock.mockResolvedValue({ success: false, error: 'binary not found' });

    await expect(invokeCommand(startPrCiFix, { projectId, prNumber: 42 })).rejects.toMatchObject({
      status: 500,
      body: { message: 'binary not found' },
    });
    expect(isPrLaunching(PR_URL)).toBe(false);
  });

  test('startPrCiFix rejects a project that does not own the PR repository', async () => {
    seedCiPr();
    const otherProjectId = getOrCreateProject(currentDb, 'github.com__other__repo', {
      origin: 'created',
    }).id;

    await expect(
      invokeCommand(startPrCiFix, { projectId: otherProjectId, prNumber: 42 })
    ).rejects.toMatchObject({
      status: 404,
      body: { message: 'PR not found' },
    });
    expect(spawnCiFixForPrProcessMock).not.toHaveBeenCalled();
  });

  test('startCiFix starts a plan-scoped CI fix for an eligible linked PR', async () => {
    seedCiPlan({ planUuid: 'ci-fix-plan-start', planId: 403 });
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/ci-fix-plan-workspace',
      workspaceType: 'primary',
    });
    spawnCiFixProcessMock.mockResolvedValue({ success: true, planId: 403 });

    const result = await invokeCommand(startCiFix, { planUuid: 'ci-fix-plan-start' });

    expect(result).toEqual({ status: 'started', planId: 403 });
    expect(spawnCiFixProcessMock).toHaveBeenCalledWith(403, '/tmp/ci-fix-plan-workspace');
    expect(isPlanLaunching('ci-fix-plan-start')).toBe(true);
  });

  test('startCiFix rejects a project whose policy names a runner host', async () => {
    seedCiPlan({ planUuid: 'ci-fix-plan-runner', planId: 405 });
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/ci-fix-plan-workspace',
      workspaceType: 'primary',
    });
    setRunnerHostPolicy(currentDb, projectId);

    await expect(
      invokeCommand(startCiFix, { planUuid: 'ci-fix-plan-runner' })
    ).rejects.toMatchObject({
      status: 400,
      body: { message: expect.stringContaining(SERVER_ONLY_MESSAGE) },
    });
    expect(spawnCiFixProcessMock).not.toHaveBeenCalled();
    expect(isPlanLaunching('ci-fix-plan-runner')).toBe(false);
  });

  test('startCiFix uses the required-check effective rollup', async () => {
    seedRequiredCheckRequirement();
    seedCiPlan({
      planUuid: 'ci-fix-plan-effective-rollup',
      planId: 408,
      checkRollupState: 'success',
      baseBranch: 'main',
      checks: [
        {
          name: 'required-check',
          source: 'check_run',
          status: 'completed',
          conclusion: 'failure',
        },
      ],
    });
    const rawPrStatus = getPrStatusByProjectAndNumber(currentDb, projectId, 42);
    expect(rawPrStatus?.status.check_rollup_state).toBe('success');
    expect(rawPrStatus).not.toBeNull();
    expect(withRequiredCheckRollupState(currentDb, rawPrStatus!).status.check_rollup_state).toBe(
      'failure'
    );
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/ci-fix-effective-plan-rollup-workspace',
      workspaceType: 'primary',
    });
    spawnCiFixProcessMock.mockResolvedValue({ success: true, planId: 408 });

    const result = await invokeCommand(startCiFix, {
      planUuid: 'ci-fix-plan-effective-rollup',
    });

    expect(result).toEqual({ status: 'started', planId: 408 });
    expect(spawnCiFixProcessMock).toHaveBeenCalledWith(
      408,
      '/tmp/ci-fix-effective-plan-rollup-workspace'
    );
  });

  test('startCiFix rejects a plan without an eligible linked PR', async () => {
    seedCiPlan({ planUuid: 'ci-fix-plan-ineligible', planId: 404, checkRollupState: 'success' });

    await expect(
      invokeCommand(startCiFix, { planUuid: 'ci-fix-plan-ineligible' })
    ).rejects.toMatchObject({
      status: 400,
      body: { message: 'No eligible pull request with failing checks to fix' },
    });
    expect(spawnCiFixProcessMock).not.toHaveBeenCalled();
  });

  test('startCiFix rejects a plan whose only failing checks are in ciFix.ignoredChecks', async () => {
    seedCiPlan({
      planUuid: 'ci-fix-plan-ignored',
      planId: 409,
      checkRollupState: 'failure',
      checks: [
        {
          name: 'required-check',
          source: 'check_run',
          status: 'completed',
          conclusion: 'failure',
        },
      ],
    });
    const workspacePath = await makeWorkspaceIgnoringChecks(['required-*']);
    recordWorkspace(currentDb, { projectId, workspacePath, workspaceType: 'primary' });

    await expect(
      invokeCommand(startCiFix, { planUuid: 'ci-fix-plan-ignored' })
    ).rejects.toMatchObject({
      status: 400,
      body: { message: 'No eligible pull request with failing checks to fix' },
    });
    expect(spawnCiFixProcessMock).not.toHaveBeenCalled();
  });

  test('startCiFix returns already_running for an active plan session', async () => {
    seedCiPlan({ planUuid: 'ci-fix-plan-active', planId: 405 });
    currentManager.handleWebSocketConnect('ci-fix-plan-active-session', () => {});
    currentManager.handleWebSocketMessage('ci-fix-plan-active-session', {
      type: 'session_info',
      command: 'ci-fix',
      interactive: false,
      planUuid: 'ci-fix-plan-active',
      workspacePath: '/tmp/ci-fix-plan-workspace',
    });

    const result = await invokeCommand(startCiFix, { planUuid: 'ci-fix-plan-active' });

    expect(result).toEqual({
      status: 'already_running',
      connectionId: 'ci-fix-plan-active-session',
    });
    expect(spawnCiFixProcessMock).not.toHaveBeenCalled();
  });

  test('startCiFix returns already_running when the plan launch lock is held', async () => {
    seedCiPlan({ planUuid: 'ci-fix-plan-locked', planId: 406 });
    setLaunchLock('ci-fix-plan-locked');

    const result = await invokeCommand(startCiFix, { planUuid: 'ci-fix-plan-locked' });

    expect(result).toEqual({ status: 'already_running' });
    expect(spawnCiFixProcessMock).not.toHaveBeenCalled();
  });

  test('startCiFix clears the launch lock when spawning fails', async () => {
    seedCiPlan({ planUuid: 'ci-fix-plan-failed', planId: 407 });
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/ci-fix-plan-workspace',
      workspaceType: 'primary',
    });
    spawnCiFixProcessMock.mockResolvedValue({ success: false, error: 'binary not found' });

    await expect(
      invokeCommand(startCiFix, { planUuid: 'ci-fix-plan-failed' })
    ).rejects.toMatchObject({
      status: 500,
      body: { message: 'binary not found' },
    });
    expect(isPlanLaunching('ci-fix-plan-failed')).toBe(false);
  });
});

describe('startPrRebase', () => {
  let tempDir: string;
  let projectId: number;

  const PR_URL = 'https://github.com/owner/repo/pull/42';

  function seedPr(options: { state?: string; mergeable?: string | null } = {}): void {
    upsertPrStatus(currentDb, {
      prUrl: PR_URL,
      owner: 'owner',
      repo: 'repo',
      prNumber: 42,
      author: 'configured-user',
      title: 'Conflicting PR',
      state: options.state ?? 'open',
      draft: false,
      mergeable: options.mergeable === undefined ? 'CONFLICTING' : options.mergeable,
      lastFetchedAt: new Date().toISOString(),
    });
  }

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-pr-rebase-remote-test-'));
  });

  beforeEach(() => {
    currentDb = openDatabase(path.join(tempDir, `${crypto.randomUUID()}-${DATABASE_FILENAME}`));
    currentManager = new SessionManager(currentDb);
    currentConfig = defaultConfig();
    projectId = getOrCreateProject(currentDb, 'github.com__owner__repo', { origin: 'created' }).id;
    spawnPrRebaseForPrProcessMock.mockReset();
  });

  afterEach(() => {
    resetLaunchLockState();
    currentDb.close(false);
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('starts a rebase session for an open PR with conflicts', async () => {
    seedPr();
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/pr-rebase-workspace',
      workspaceType: 'primary',
    });
    spawnPrRebaseForPrProcessMock.mockResolvedValue({ success: true });

    const result = await invokeCommand(startPrRebase, { projectId, prNumber: 42 });

    expect(result).toEqual({ status: 'started', prUrl: PR_URL });
    expect(spawnPrRebaseForPrProcessMock).toHaveBeenCalledWith(
      PR_URL,
      '/tmp/pr-rebase-workspace',
      expect.objectContaining({ status: expect.objectContaining({ pr_url: PR_URL }) })
    );
    expect(isPrLaunching(PR_URL)).toBe(true);
  });

  test('rejects a PR without merge conflicts', async () => {
    seedPr({ mergeable: 'MERGEABLE' });

    await expect(invokeCommand(startPrRebase, { projectId, prNumber: 42 })).rejects.toMatchObject({
      status: 400,
      body: { message: 'PR has no merge conflicts to resolve' },
    });
    expect(spawnPrRebaseForPrProcessMock).not.toHaveBeenCalled();
  });

  test('rejects a closed PR even when it has conflicts', async () => {
    seedPr({ state: 'closed' });

    await expect(invokeCommand(startPrRebase, { projectId, prNumber: 42 })).rejects.toMatchObject({
      status: 400,
    });
    expect(spawnPrRebaseForPrProcessMock).not.toHaveBeenCalled();
  });

  test('returns already_running for an active PR session', async () => {
    seedPr();
    currentManager.handleWebSocketConnect('pr-rebase-active', () => {});
    currentManager.handleWebSocketMessage('pr-rebase-active', {
      type: 'session_info',
      command: 'pr-rebase',
      interactive: true,
      linkedPrUrl: PR_URL,
      workspacePath: '/tmp/pr-rebase-workspace',
    });

    const result = await invokeCommand(startPrRebase, { projectId, prNumber: 42 });

    expect(result).toEqual({ status: 'already_running', connectionId: 'pr-rebase-active' });
    expect(spawnPrRebaseForPrProcessMock).not.toHaveBeenCalled();
  });

  test('clears the launch lock when spawning fails', async () => {
    seedPr();
    recordWorkspace(currentDb, {
      projectId,
      workspacePath: '/tmp/pr-rebase-workspace',
      workspaceType: 'primary',
    });
    spawnPrRebaseForPrProcessMock.mockResolvedValue({ success: false, error: 'binary not found' });

    await expect(invokeCommand(startPrRebase, { projectId, prNumber: 42 })).rejects.toMatchObject({
      status: 500,
      body: { message: 'binary not found' },
    });
    expect(isPrLaunching(PR_URL)).toBe(false);
  });
});
