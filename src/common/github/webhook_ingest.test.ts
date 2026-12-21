import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { DATABASE_FILENAME, openDatabase } from '../../tim/db/database.js';
import { getPlanByUuid, nonSyncedUpsertPlan } from '../../tim/db/plan.js';
import { getOrCreateProject } from '../../tim/db/project.js';
import {
  getWebhookCursor,
  insertWebhookLogEntry,
  updateWebhookCursor,
  pruneOldWebhookLogs,
} from '../../tim/db/webhook_log.js';
import {
  getPrStatusByUrl,
  upsertPrStatus,
  upsertPrStatusMetadata,
} from '../../tim/db/pr_status.js';

const mocks = vi.hoisted(() => ({
  fetchWebhookEvents: vi.fn<(...args: unknown[]) => Promise<unknown[]>>(),
  fetchAndUpdatePrMergeableStatus: vi.fn<(...args: unknown[]) => Promise<void>>(),
  fetchAndUpdatePrReviewThreads: vi.fn<(...args: unknown[]) => Promise<void>>(),
  loadEffectiveConfig: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}));

vi.mock('./webhook_client.ts', () => ({
  fetchWebhookEvents: mocks.fetchWebhookEvents,
  getWebhookServerUrl: () => process.env.TIM_WEBHOOK_SERVER_URL ?? null,
  getWebhookInternalApiToken: () => process.env.WEBHOOK_INTERNAL_API_TOKEN ?? null,
}));

vi.mock('./pr_status_service.ts', () => ({
  fetchAndUpdatePrMergeableStatus: mocks.fetchAndUpdatePrMergeableStatus,
  fetchAndUpdatePrReviewThreads: mocks.fetchAndUpdatePrReviewThreads,
}));

vi.mock('../../tim/configLoader.ts', () => ({
  loadEffectiveConfig: mocks.loadEffectiveConfig,
}));

import { ingestWebhookEvents } from './webhook_ingest.js';

const PLAN_1_UUID = '11111111-1111-4111-8111-111111111111';
const PLAN_2_UUID = '22222222-2222-4222-8222-222222222222';
const REVIEWED_PLAN_UUID = '33333333-3333-4333-8333-333333333333';
const PERSISTENT_REVIEWED_PLAN_UUID = '44444444-4444-4444-8444-444444444444';
const PERSISTENT_REVIEWED_TASK_UUID = '55555555-5555-4555-8555-555555555555';

describe('common/github/webhook_ingest', () => {
  let tempDir: string;
  let db: Database;
  let originalWebhookUrl: string | undefined;
  let originalWebhookToken: string | undefined;
  let originalMergeableRefreshDelay: string | undefined;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-webhook-ingest-test-'));
    db = openDatabase(path.join(tempDir, DATABASE_FILENAME));

    const projectId = getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' }).id;
    nonSyncedUpsertPlan(db, projectId, {
      uuid: PLAN_1_UUID,
      planId: 1,
      title: 'Plan 1',
      branch: 'feature/webhook',
      filename: '1.plan.md',
    });

    originalWebhookUrl = process.env.TIM_WEBHOOK_SERVER_URL;
    originalWebhookToken = process.env.WEBHOOK_INTERNAL_API_TOKEN;
    originalMergeableRefreshDelay = process.env.TIM_WEBHOOK_MERGEABLE_REFRESH_DELAY_MS;
    process.env.TIM_WEBHOOK_SERVER_URL = 'https://webhooks.example.com';
    process.env.WEBHOOK_INTERNAL_API_TOKEN = 'shared-token';
    process.env.TIM_WEBHOOK_MERGEABLE_REFRESH_DELAY_MS = '0';
    mocks.loadEffectiveConfig.mockResolvedValue({});
  });

  afterEach(async () => {
    mocks.fetchWebhookEvents.mockReset();
    mocks.fetchAndUpdatePrMergeableStatus.mockReset();
    mocks.fetchAndUpdatePrReviewThreads.mockReset();
    mocks.loadEffectiveConfig.mockReset();
    if (originalWebhookUrl === undefined) {
      delete process.env.TIM_WEBHOOK_SERVER_URL;
    } else {
      process.env.TIM_WEBHOOK_SERVER_URL = originalWebhookUrl;
    }
    if (originalWebhookToken === undefined) {
      delete process.env.WEBHOOK_INTERNAL_API_TOKEN;
    } else {
      process.env.WEBHOOK_INTERNAL_API_TOKEN = originalWebhookToken;
    }
    if (originalMergeableRefreshDelay === undefined) {
      delete process.env.TIM_WEBHOOK_MERGEABLE_REFRESH_DELAY_MS;
    } else {
      process.env.TIM_WEBHOOK_MERGEABLE_REFRESH_DELAY_MS = originalMergeableRefreshDelay;
    }
    db.close(false);
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  function enqueuePullRequestEvent(params: {
    id: number;
    deliveryId: string;
    action: string;
    prNumber: number;
    title: string;
    draft: boolean;
    state?: string;
    mergedAt?: string | null;
    headSha?: string;
    headRef?: string;
    receivedAt?: string;
    updatedAt?: string;
    requestedReviewers?: string[];
    requestedReviewer?: string;
  }): void {
    const receivedAt = params.receivedAt ?? '2026-03-30T10:00:00.000Z';
    mocks.fetchWebhookEvents.mockResolvedValueOnce([
      {
        id: params.id,
        deliveryId: params.deliveryId,
        eventType: 'pull_request',
        action: params.action,
        repositoryFullName: 'example/repo',
        receivedAt,
        payloadJson: JSON.stringify({
          action: params.action,
          repository: { full_name: 'example/repo' },
          ...(params.requestedReviewer
            ? { requested_reviewer: { login: params.requestedReviewer } }
            : {}),
          pull_request: {
            number: params.prNumber,
            title: params.title,
            state: params.state ?? 'open',
            draft: params.draft,
            merged_at: params.mergedAt ?? null,
            user: { login: 'alice' },
            head: { sha: params.headSha ?? `sha-${params.prNumber}`, ref: params.headRef },
            base: { ref: 'main' },
            labels: [],
            requested_reviewers: (params.requestedReviewers ?? []).map((login) => ({ login })),
            updated_at: params.updatedAt ?? receivedAt,
          },
        }),
      },
    ]);
  }

  function linkPlanToPr(planUuid: string, prStatusId: number): void {
    db.prepare(
      "INSERT INTO plan_pr (plan_uuid, pr_status_id, source) VALUES (?, ?, 'explicit')"
    ).run(planUuid, prStatusId);
  }

  test('ingestWebhookEvents stores webhook logs, updates matching PRs, and advances the cursor', async () => {
    mocks.fetchWebhookEvents.mockResolvedValueOnce([
      {
        id: 11,
        deliveryId: 'delivery-1',
        eventType: 'pull_request',
        action: 'opened',
        repositoryFullName: 'example/repo',
        receivedAt: '2026-03-30T10:00:00.000Z',
        payloadJson: JSON.stringify({
          action: 'opened',
          repository: { full_name: 'example/repo' },
          pull_request: {
            number: 51,
            title: 'Webhook PR',
            state: 'open',
            draft: false,
            merged_at: null,
            user: { login: 'alice' },
            head: { sha: 'sha-51', ref: 'feature/webhook' },
            base: { ref: 'main' },
            labels: [{ name: 'backend', color: '00ff00' }],
            requested_reviewers: [{ login: 'bob' }],
          },
        }),
      },
      {
        id: 12,
        deliveryId: 'delivery-2',
        eventType: 'pull_request_review',
        action: 'submitted',
        repositoryFullName: 'example/repo',
        receivedAt: '2026-03-30T10:01:00.000Z',
        payloadJson: JSON.stringify({
          repository: { full_name: 'example/repo' },
          pull_request: { number: 51 },
          review: {
            state: 'approved',
            submitted_at: '2026-03-30T10:01:00.000Z',
            user: { login: 'reviewer-1' },
          },
        }),
      },
      {
        id: 13,
        deliveryId: 'delivery-3',
        eventType: 'check_run',
        action: 'completed',
        repositoryFullName: 'example/repo',
        receivedAt: '2026-03-30T10:02:00.000Z',
        payloadJson: JSON.stringify({
          repository: { full_name: 'example/repo' },
          check_run: {
            name: 'unit tests',
            status: 'completed',
            conclusion: 'success',
            details_url: 'https://example.com/checks/51',
            started_at: '2026-03-30T10:01:00.000Z',
            completed_at: '2026-03-30T10:02:00.000Z',
            pull_requests: [{ number: 51 }],
          },
        }),
      },
      {
        id: 14,
        deliveryId: 'delivery-4',
        eventType: 'pull_request',
        action: 'opened',
        repositoryFullName: 'other/repo',
        receivedAt: '2026-03-30T10:03:00.000Z',
        payloadJson: JSON.stringify({
          action: 'opened',
          repository: { full_name: 'other/repo' },
          pull_request: {
            number: 99,
            title: 'Unknown repo',
            state: 'open',
            draft: false,
          },
        }),
      },
    ]);
    mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);
    mocks.fetchAndUpdatePrReviewThreads.mockResolvedValue(undefined);

    const result = await ingestWebhookEvents(db);

    const detail = getPrStatusByUrl(db, 'https://github.com/example/repo/pull/51');
    expect(result.eventsIngested).toBe(4);
    expect(result.errors).toEqual([]);
    expect(result.prsUpdated).toEqual(['https://github.com/example/repo/pull/51']);
    expect(mocks.fetchWebhookEvents).toHaveBeenCalledWith(
      'https://webhooks.example.com',
      'shared-token',
      {
        afterId: 0,
        limit: 500,
      }
    );
    // Both the pull_request (opened) and pull_request_review (approved) events target
    // example/repo#51, but deduplication means only one API call is made
    expect(mocks.fetchAndUpdatePrMergeableStatus).toHaveBeenCalledTimes(1);
    expect(mocks.fetchAndUpdatePrMergeableStatus).toHaveBeenCalledWith(db, 'example', 'repo', 51);
    expect(mocks.fetchAndUpdatePrReviewThreads).not.toHaveBeenCalled();
    expect(getWebhookCursor(db)).toBe(14);
    expect(
      db.prepare('SELECT COUNT(*) as count FROM webhook_log').get() as { count: number }
    ).toEqual({ count: 4 });
    expect(detail?.status.author).toBe('alice');
    expect(detail?.status.requested_reviewers).toBe('["bob"]');
    expect(detail?.reviews.map((review) => review.state)).toEqual(['APPROVED']);
    expect(detail?.checks.map((check) => check.name)).toEqual(['unit tests']);
    expect(detail?.status.check_rollup_state).toBe('success');
    expect(getPrStatusByUrl(db, 'https://github.com/other/repo/pull/99')).toBeNull();
  });

  test('ingestWebhookEvents routes Boardflow agent events and advances the cursor', async () => {
    const issue = {
      number: 12,
      identifier: 'BF-12',
      thread_id: 't_abc',
      title: 'Fix the login page',
      url: 'https://board.example.com/threads/t_abc',
      status: 'open',
      category: 'bug',
      delegate_actor_id: 'a_tim',
      assignee_person_id: null,
      version: 3,
    };
    mocks.fetchWebhookEvents.mockResolvedValueOnce([
      {
        id: 7,
        deliveryId: 'boardflow:ev_1',
        eventType: 'boardflow.issue.delegated',
        action: null,
        repositoryFullName: null,
        receivedAt: '2026-12-10T18:00:01.000Z',
        payloadJson: JSON.stringify({
          id: 'ev_1',
          seq: 100,
          type: 'issue.delegated',
          created_at: '2026-12-10T18:00:00Z',
          agent: { actor_id: 'a_tim', display_name: 'tim' },
          actor: { actor_id: 'a_jason', display_name: 'Jason', person: null },
          issue,
        }),
      },
      {
        id: 8,
        deliveryId: 'boardflow:ev_bad',
        eventType: 'boardflow.issue.exploded',
        action: null,
        repositoryFullName: null,
        receivedAt: '2026-12-10T18:00:02.000Z',
        payloadJson: '{}',
      },
    ]);

    const result = await ingestWebhookEvents(db);

    expect(result.errors).toEqual([]);
    expect(result.prsUpdated).toEqual([]);
    expect(result.boardflowAgentEvents).toHaveLength(1);
    expect(result.boardflowAgentEvents?.[0]).toMatchObject({
      id: 'ev_1',
      type: 'issue.delegated',
      issue: { identifier: 'BF-12', threadId: 't_abc' },
    });
    expect(getWebhookCursor(db)).toBe(8);
  });

  test('ingestWebhookEvents waits before mergeable refresh and resolves after it completes', async () => {
    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/61',
      owner: 'example',
      repo: 'repo',
      prNumber: 61,
      title: 'Reviewed PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-30T00:00:00.000Z',
    });
    mocks.fetchWebhookEvents.mockResolvedValueOnce([
      {
        id: 61,
        deliveryId: 'delivery-review-approved',
        eventType: 'pull_request_review',
        action: 'submitted',
        repositoryFullName: 'example/repo',
        receivedAt: '2026-03-30T10:00:00.000Z',
        payloadJson: JSON.stringify({
          action: 'submitted',
          repository: { full_name: 'example/repo' },
          pull_request: { number: 61 },
          review: {
            state: 'approved',
            submitted_at: '2026-03-30T10:00:00.000Z',
            user: { login: 'reviewer-1' },
          },
        }),
      },
    ]);

    const delayCalls: number[] = [];
    let resolveDelay: (() => void) | undefined;
    const delayPromise = new Promise<void>((resolve: () => void): void => {
      resolveDelay = resolve;
    });
    mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);

    const ingestPromise = ingestWebhookEvents(db, {
      mergeableRefreshDelayMs: 15_000,
      delay: async (ms: number): Promise<void> => {
        delayCalls.push(ms);
        await delayPromise;
      },
    });

    await vi.waitFor((): void => {
      expect(delayCalls).toEqual([15_000]);
    });
    expect(mocks.fetchAndUpdatePrMergeableStatus).not.toHaveBeenCalled();

    resolveDelay?.();
    const result = await ingestPromise;

    expect(result.errors).toEqual([]);
    expect(mocks.fetchAndUpdatePrMergeableStatus).toHaveBeenCalledWith(db, 'example', 'repo', 61);
  });

  test('ingestWebhookEvents refreshes review threads for pull_request_review_comment events', async () => {
    mocks.fetchWebhookEvents.mockResolvedValueOnce([
      {
        id: 21,
        deliveryId: 'delivery-pr-opened',
        eventType: 'pull_request',
        action: 'opened',
        repositoryFullName: 'example/repo',
        receivedAt: '2026-03-30T10:00:00.000Z',
        payloadJson: JSON.stringify({
          action: 'opened',
          repository: { full_name: 'example/repo' },
          pull_request: {
            number: 52,
            title: 'Webhook PR',
            state: 'open',
            draft: false,
            merged_at: null,
            user: { login: 'alice' },
            head: { sha: 'sha-52', ref: 'feature/webhook' },
            base: { ref: 'main' },
          },
        }),
      },
      {
        id: 22,
        deliveryId: 'delivery-review-comment',
        eventType: 'pull_request_review_comment',
        action: 'created',
        repositoryFullName: 'example/repo',
        receivedAt: '2026-03-30T10:01:00.000Z',
        payloadJson: JSON.stringify({
          action: 'created',
          repository: { full_name: 'example/repo' },
          pull_request: {
            number: 52,
            title: 'Webhook PR',
            state: 'open',
            draft: false,
            merged_at: null,
            user: { login: 'alice' },
            head: { sha: 'sha-52', ref: 'feature/webhook' },
            base: { ref: 'main' },
          },
          comment: {
            id: 'PRRC_1',
            body: 'Needs a change.',
            created_at: '2026-03-30T10:01:00.000Z',
            user: { login: 'reviewer-1' },
          },
        }),
      },
    ]);
    mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);
    mocks.fetchAndUpdatePrReviewThreads.mockResolvedValue(undefined);

    const result = await ingestWebhookEvents(db);

    expect(result.errors).toEqual([]);
    expect(mocks.fetchAndUpdatePrMergeableStatus).toHaveBeenCalledTimes(1);
    expect(mocks.fetchAndUpdatePrMergeableStatus).toHaveBeenCalledWith(db, 'example', 'repo', 52);
    expect(mocks.fetchAndUpdatePrReviewThreads).toHaveBeenCalledTimes(1);
    expect(mocks.fetchAndUpdatePrReviewThreads).toHaveBeenCalledWith(
      db,
      'example/repo/pull/52',
      undefined
    );
  });

  test('ingestWebhookEvents keeps mergeable and review-thread refreshes for the same PR', async () => {
    mocks.fetchWebhookEvents.mockResolvedValueOnce([
      {
        id: 31,
        deliveryId: 'delivery-pr-opened-2',
        eventType: 'pull_request',
        action: 'opened',
        repositoryFullName: 'example/repo',
        receivedAt: '2026-03-30T10:00:00.000Z',
        payloadJson: JSON.stringify({
          action: 'opened',
          repository: { full_name: 'example/repo' },
          pull_request: {
            number: 53,
            title: 'Webhook PR',
            state: 'open',
            draft: false,
            merged_at: null,
            user: { login: 'alice' },
            head: { sha: 'sha-53', ref: 'feature/webhook' },
            base: { ref: 'main' },
          },
        }),
      },
      {
        id: 32,
        deliveryId: 'delivery-review-thread',
        eventType: 'pull_request_review_thread',
        action: 'created',
        repositoryFullName: 'example/repo',
        receivedAt: '2026-03-30T10:01:00.000Z',
        payloadJson: JSON.stringify({
          action: 'created',
          repository: { full_name: 'example/repo' },
          pull_request: {
            number: 53,
            title: 'Webhook PR',
            state: 'open',
            draft: false,
            merged_at: null,
            user: { login: 'alice' },
            head: { sha: 'sha-53', ref: 'feature/webhook' },
            base: { ref: 'main' },
          },
          thread: {
            id: 'PRRT_1',
            is_resolved: false,
          },
        }),
      },
    ]);
    mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);
    mocks.fetchAndUpdatePrReviewThreads.mockResolvedValue(undefined);

    const result = await ingestWebhookEvents(db);

    expect(result.errors).toEqual([]);
    expect(mocks.fetchAndUpdatePrMergeableStatus).toHaveBeenCalledTimes(1);
    expect(mocks.fetchAndUpdatePrMergeableStatus).toHaveBeenCalledWith(db, 'example', 'repo', 53);
    expect(mocks.fetchAndUpdatePrReviewThreads).toHaveBeenCalledTimes(1);
    expect(mocks.fetchAndUpdatePrReviewThreads).toHaveBeenCalledWith(
      db,
      'example/repo/pull/53',
      'PRRT_1'
    );
  });

  test('ingestWebhookEvents skips thread fetch for resolved events when the thread is already cached', async () => {
    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/54',
      owner: 'example',
      repo: 'repo',
      prNumber: 54,
      title: 'Cached thread PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-30T09:59:00.000Z',
      reviewThreads: [
        {
          threadId: 'PRRT_cached',
          path: 'src/example.ts',
          line: 11,
          isResolved: false,
          isOutdated: false,
          comments: [{ commentId: 'comment-cached', body: 'Cached thread.' }],
        },
      ],
    });

    mocks.fetchWebhookEvents.mockResolvedValueOnce([
      {
        id: 33,
        deliveryId: 'delivery-review-thread-resolved',
        eventType: 'pull_request_review_thread',
        action: 'resolved',
        repositoryFullName: 'example/repo',
        receivedAt: '2026-03-30T10:01:00.000Z',
        payloadJson: JSON.stringify({
          action: 'resolved',
          repository: { full_name: 'example/repo' },
          pull_request: {
            number: 54,
            title: 'Cached thread PR',
            state: 'open',
            draft: false,
            merged_at: null,
            user: { login: 'alice' },
            head: { sha: 'sha-54', ref: 'feature/webhook' },
            base: { ref: 'main' },
          },
          thread: {
            node_id: 'PRRT_cached',
            is_resolved: true,
          },
        }),
      },
    ]);

    const result = await ingestWebhookEvents(db);

    expect(result.errors).toEqual([]);
    expect(mocks.fetchAndUpdatePrMergeableStatus).not.toHaveBeenCalled();
    expect(mocks.fetchAndUpdatePrReviewThreads).not.toHaveBeenCalled();
    expect(
      getPrStatusByUrl(db, 'https://github.com/example/repo/pull/54', {
        includeReviewThreads: true,
      })?.reviewThreads?.[0]?.thread.is_resolved
    ).toBe(1);
  });

  test('ingestWebhookEvents moves linked needs_review plans to reviewed when a draft PR becomes ready', async () => {
    const projectId = getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' }).id;
    const pr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/70',
      owner: 'example',
      repo: 'repo',
      prNumber: 70,
      title: 'Draft PR',
      state: 'open',
      draft: true,
      lastFetchedAt: '2026-03-30T09:00:00.000Z',
    });
    const guardedStatuses = ['in_progress', 'done', 'pending'] as const;
    const readySourceUuid = '00000000-0000-4000-8000-000000000070';
    const readyGuardUuids = new Map([
      ['in_progress', '00000000-0000-4000-8000-000000000071'],
      ['done', '00000000-0000-4000-8000-000000000072'],
      ['pending', '00000000-0000-4000-8000-000000000073'],
    ]);
    nonSyncedUpsertPlan(db, projectId, {
      uuid: readySourceUuid,
      planId: 70,
      title: 'Ready source',
      branch: 'feature/ready-source',
      filename: '70.plan.md',
      status: 'needs_review',
    });
    for (const [index, status] of guardedStatuses.entries()) {
      nonSyncedUpsertPlan(db, projectId, {
        uuid: readyGuardUuids.get(status)!,
        planId: 71 + index,
        title: `Ready guard ${status}`,
        branch: `feature/ready-guard-${status}`,
        filename: `${71 + index}.plan.md`,
        status,
      });
    }
    linkPlanToPr(readySourceUuid, pr.status.id);
    for (const status of guardedStatuses) {
      linkPlanToPr(readyGuardUuids.get(status)!, pr.status.id);
    }

    enqueuePullRequestEvent({
      id: 70,
      deliveryId: 'delivery-ready-transition',
      action: 'ready_for_review',
      prNumber: 70,
      title: 'Draft PR',
      draft: false,
      headRef: 'feature/ready-source',
      requestedReviewers: ['bob'],
    });
    mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const result = await ingestWebhookEvents(db);

    expect(result.errors).toEqual([]);
    expect(result.prsUpdated).toEqual(['https://github.com/example/repo/pull/70']);
    expect(getPlanByUuid(db, readySourceUuid)?.status).toBe('reviewed');
    expect(logSpy).toHaveBeenCalledWith(
      '[webhook-ingest] auto-updated plan 70 status needs_review -> reviewed after PR example/repo#70 became_ready'
    );
    logSpy.mockRestore();
    for (const status of guardedStatuses) {
      expect(getPlanByUuid(db, readyGuardUuids.get(status)!)?.status).toBe(status);
    }
  });

  test('ingestWebhookEvents advances an epic parent to reviewed and then done as its child PR moves forward', async () => {
    const projectId = getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' }).id;
    const pr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/90',
      owner: 'example',
      repo: 'repo',
      prNumber: 90,
      title: 'Child PR',
      state: 'open',
      draft: true,
      lastFetchedAt: '2026-03-30T09:00:00.000Z',
    });
    const epicUuid = '00000000-0000-4000-8000-000000000090';
    const childUuid = '00000000-0000-4000-8000-000000000091';
    nonSyncedUpsertPlan(db, projectId, {
      uuid: epicUuid,
      planId: 90,
      title: 'Epic',
      filename: '90.plan.md',
      status: 'needs_review',
      epic: true,
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: childUuid,
      planId: 91,
      title: 'Child',
      branch: 'feature/epic-child',
      filename: '91.plan.md',
      status: 'needs_review',
      parentUuid: epicUuid,
      tasks: [{ title: 'Task 1', description: 'Done', done: true }],
    });
    linkPlanToPr(childUuid, pr.status.id);
    mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    enqueuePullRequestEvent({
      id: 90,
      deliveryId: 'delivery-epic-child-ready',
      action: 'ready_for_review',
      prNumber: 90,
      title: 'Child PR',
      draft: false,
      headRef: 'feature/epic-child',
      requestedReviewers: ['bob'],
    });
    expect((await ingestWebhookEvents(db)).errors).toEqual([]);
    expect(getPlanByUuid(db, childUuid)?.status).toBe('reviewed');
    expect(getPlanByUuid(db, epicUuid)?.status).toBe('reviewed');

    enqueuePullRequestEvent({
      id: 91,
      deliveryId: 'delivery-epic-child-merged',
      action: 'closed',
      prNumber: 90,
      title: 'Child PR',
      draft: false,
      state: 'closed',
      mergedAt: '2026-03-30T11:00:00.000Z',
      headRef: 'feature/epic-child',
      receivedAt: '2026-03-30T11:00:00.000Z',
      updatedAt: '2026-03-30T11:00:00.000Z',
    });
    expect((await ingestWebhookEvents(db)).errors).toEqual([]);
    logSpy.mockRestore();
    expect(getPlanByUuid(db, childUuid)?.status).toBe('done');
    expect(getPlanByUuid(db, epicUuid)?.status).toBe('done');
  });

  test('ingestWebhookEvents keeps a plan in needs_review until all linked PRs are ready', async () => {
    const projectId = getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' }).id;
    const firstPr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/77',
      owner: 'example',
      repo: 'repo',
      prNumber: 77,
      title: 'First draft PR',
      state: 'open',
      draft: true,
      lastFetchedAt: '2026-03-30T09:00:00.000Z',
    });
    const secondPr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/78',
      owner: 'example',
      repo: 'repo',
      prNumber: 78,
      title: 'Second draft PR',
      state: 'open',
      draft: true,
      lastFetchedAt: '2026-03-30T09:00:00.000Z',
    });
    const planUuid = '00000000-0000-4000-8000-000000000077';
    nonSyncedUpsertPlan(db, projectId, {
      uuid: planUuid,
      planId: 77,
      title: 'Multiple PR plan',
      branch: 'feature/multiple-prs',
      filename: '77.plan.md',
      status: 'needs_review',
      pullRequest: [firstPr.status.pr_url, secondPr.status.pr_url],
    });
    linkPlanToPr(planUuid, firstPr.status.id);
    linkPlanToPr(planUuid, secondPr.status.id);

    enqueuePullRequestEvent({
      id: 77,
      deliveryId: 'delivery-ready-with-draft-sibling',
      action: 'ready_for_review',
      prNumber: 77,
      title: 'First draft PR',
      draft: false,
      headRef: 'feature/multiple-prs',
    });
    mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);

    const result = await ingestWebhookEvents(db);

    expect(result.errors).toEqual([]);
    expect(getPlanByUuid(db, planUuid)?.status).toBe('needs_review');
  });

  test('ingestWebhookEvents ignores closed linked PRs when all remaining PRs are ready', async () => {
    const projectId = getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' }).id;
    const closedPr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/79',
      owner: 'example',
      repo: 'repo',
      prNumber: 79,
      title: 'Closed PR',
      state: 'closed',
      draft: false,
      lastFetchedAt: '2026-03-30T09:00:00.000Z',
    });
    const openDraftPr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/80',
      owner: 'example',
      repo: 'repo',
      prNumber: 80,
      title: 'Ready PR',
      state: 'open',
      draft: true,
      lastFetchedAt: '2026-03-30T09:00:00.000Z',
    });
    const planUuid = '00000000-0000-4000-8000-000000000079';
    nonSyncedUpsertPlan(db, projectId, {
      uuid: planUuid,
      planId: 79,
      title: 'Closed and ready PRs',
      branch: 'feature/closed-and-ready-prs',
      filename: '79.plan.md',
      status: 'needs_review',
      pullRequest: [closedPr.status.pr_url, openDraftPr.status.pr_url],
    });
    linkPlanToPr(planUuid, closedPr.status.id);
    linkPlanToPr(planUuid, openDraftPr.status.id);

    enqueuePullRequestEvent({
      id: 80,
      deliveryId: 'delivery-ready-with-closed-sibling',
      action: 'ready_for_review',
      prNumber: 80,
      title: 'Ready PR',
      draft: false,
      headRef: 'feature/closed-and-ready-prs',
      requestedReviewers: ['bob'],
    });
    mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);

    const result = await ingestWebhookEvents(db);

    expect(result.errors).toEqual([]);
    expect(getPlanByUuid(db, planUuid)?.status).toBe('reviewed');
  });

  test('ingestWebhookEvents ignores closed draft linked PRs when all open PRs have review requests', async () => {
    const projectId = getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' }).id;
    const closedDraftPr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/81',
      owner: 'example',
      repo: 'repo',
      prNumber: 81,
      title: 'Closed draft PR',
      state: 'closed',
      draft: true,
      lastFetchedAt: '2026-03-30T09:00:00.000Z',
    });
    const firstOpenPr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/82',
      owner: 'example',
      repo: 'repo',
      prNumber: 82,
      title: 'First stacked PR',
      state: 'open',
      draft: false,
      requestedReviewers: ['carol'],
      lastFetchedAt: '2026-03-30T09:00:00.000Z',
    });
    const secondOpenPr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/83',
      owner: 'example',
      repo: 'repo',
      prNumber: 83,
      title: 'Second stacked PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-30T09:00:00.000Z',
    });
    const planUuid = '00000000-0000-4000-8000-000000000081';
    nonSyncedUpsertPlan(db, projectId, {
      uuid: planUuid,
      planId: 81,
      title: 'Closed draft and stacked PRs',
      branch: 'feature/closed-draft-stack',
      filename: '81.plan.md',
      status: 'needs_review',
      pullRequest: [closedDraftPr.status.pr_url],
    });
    linkPlanToPr(planUuid, closedDraftPr.status.id);
    linkPlanToPr(planUuid, firstOpenPr.status.id);
    linkPlanToPr(planUuid, secondOpenPr.status.id);

    enqueuePullRequestEvent({
      id: 83,
      deliveryId: 'delivery-review-request-with-closed-draft-sibling',
      action: 'review_requested',
      prNumber: 83,
      title: 'Second stacked PR',
      draft: false,
      headRef: 'feature/closed-draft-stack-2',
      requestedReviewers: ['bob'],
      requestedReviewer: 'bob',
    });
    mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);

    const result = await ingestWebhookEvents(db);

    expect(result.errors).toEqual([]);
    expect(getPlanByUuid(db, planUuid)?.status).toBe('reviewed');
  });

  test('ingestWebhookEvents leaves draft/ready linked plan statuses unchanged when plan status updates are disabled', async () => {
    const projectId = getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' }).id;
    const pr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/76',
      owner: 'example',
      repo: 'repo',
      prNumber: 76,
      title: 'Draft PR',
      state: 'open',
      draft: true,
      lastFetchedAt: '2026-03-30T09:00:00.000Z',
    });
    const planUuid = '00000000-0000-4000-8000-000000000076';
    nonSyncedUpsertPlan(db, projectId, {
      uuid: planUuid,
      planId: 76,
      title: 'Ready source disabled',
      branch: 'feature/ready-source-disabled',
      filename: '76.plan.md',
      status: 'needs_review',
    });
    linkPlanToPr(planUuid, pr.status.id);

    enqueuePullRequestEvent({
      id: 76,
      deliveryId: 'delivery-ready-transition-disabled',
      action: 'ready_for_review',
      prNumber: 76,
      title: 'Draft PR',
      draft: false,
      headRef: 'feature/ready-source-disabled',
    });
    mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);

    const result = await ingestWebhookEvents(db, { planStatusUpdates: false });

    expect(result.errors).toEqual([]);
    expect(result.prsUpdated).toEqual(['https://github.com/example/repo/pull/76']);
    expect(getPlanByUuid(db, planUuid)?.status).toBe('needs_review');
    expect(getPrStatusByUrl(db, 'https://github.com/example/repo/pull/76')?.status.draft).toBe(0);
  });

  test('ingestWebhookEvents moves explicitly linked needs_review plans to reviewed without a plan_pr row', async () => {
    const projectId = getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' }).id;
    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/74',
      owner: 'example',
      repo: 'repo',
      prNumber: 74,
      title: 'Draft PR',
      state: 'open',
      draft: true,
      lastFetchedAt: '2026-03-30T09:00:00.000Z',
    });
    const explicitPlanUuid = '00000000-0000-4000-8000-000000000074';
    nonSyncedUpsertPlan(db, projectId, {
      uuid: explicitPlanUuid,
      planId: 74,
      title: 'Ready explicit URL',
      branch: 'feature/different-branch-name',
      filename: '74.plan.md',
      status: 'needs_review',
      pullRequest: ['https://github.com/example/repo/pull/74'],
    });

    enqueuePullRequestEvent({
      id: 74,
      deliveryId: 'delivery-ready-explicit-url-transition',
      action: 'ready_for_review',
      prNumber: 74,
      title: 'Draft PR',
      draft: false,
      headRef: 'feature/pr-branch',
      requestedReviewers: ['bob'],
    });
    mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);

    const result = await ingestWebhookEvents(db);

    expect(result.errors).toEqual([]);
    expect(getPlanByUuid(db, explicitPlanUuid)?.status).toBe('reviewed');
  });

  test('ingestWebhookEvents moves linked needs_review plans to reviewed when ready event is applied after cache already says non-draft', async () => {
    const projectId = getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' }).id;
    const pr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/75',
      owner: 'example',
      repo: 'repo',
      prNumber: 75,
      title: 'Ready PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-30T09:00:00.000Z',
    });
    const cacheNonDraftPlanUuid = '00000000-0000-4000-8000-000000000075';
    nonSyncedUpsertPlan(db, projectId, {
      uuid: cacheNonDraftPlanUuid,
      planId: 75,
      title: 'Ready cache non-draft',
      branch: 'feature/ready-cache-nondraft',
      filename: '75.plan.md',
      status: 'needs_review',
    });
    linkPlanToPr(cacheNonDraftPlanUuid, pr.status.id);

    enqueuePullRequestEvent({
      id: 75,
      deliveryId: 'delivery-ready-cache-nondraft',
      action: 'ready_for_review',
      prNumber: 75,
      title: 'Ready PR',
      draft: false,
      headRef: 'feature/ready-cache-nondraft',
      requestedReviewers: ['bob'],
    });
    mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);

    const result = await ingestWebhookEvents(db);

    expect(result.errors).toEqual([]);
    expect(getPlanByUuid(db, cacheNonDraftPlanUuid)?.status).toBe('reviewed');
  });

  test('ingestWebhookEvents keeps a plan in needs_review when a PR becomes ready without a review request', async () => {
    const projectId = getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' }).id;
    const pr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/90',
      owner: 'example',
      repo: 'repo',
      prNumber: 90,
      title: 'Draft PR',
      state: 'open',
      draft: true,
      lastFetchedAt: '2026-03-30T09:00:00.000Z',
    });
    const planUuid = '00000000-0000-4000-8000-000000000090';
    nonSyncedUpsertPlan(db, projectId, {
      uuid: planUuid,
      planId: 90,
      title: 'Ready without reviewers',
      branch: 'feature/ready-no-reviewers',
      filename: '90.plan.md',
      status: 'needs_review',
    });
    linkPlanToPr(planUuid, pr.status.id);

    enqueuePullRequestEvent({
      id: 90,
      deliveryId: 'delivery-ready-no-reviewers',
      action: 'ready_for_review',
      prNumber: 90,
      title: 'Draft PR',
      draft: false,
      headRef: 'feature/ready-no-reviewers',
    });
    mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);

    const result = await ingestWebhookEvents(db);

    expect(result.errors).toEqual([]);
    expect(getPrStatusByUrl(db, pr.status.pr_url)?.status.draft).toBe(0);
    expect(getPlanByUuid(db, planUuid)?.status).toBe('needs_review');
  });

  test('ingestWebhookEvents moves linked needs_review plans to reviewed when a review is requested on a ready PR', async () => {
    const projectId = getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' }).id;
    const pr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/91',
      owner: 'example',
      repo: 'repo',
      prNumber: 91,
      title: 'Ready PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-30T09:00:00.000Z',
    });
    const planUuid = '00000000-0000-4000-8000-000000000091';
    nonSyncedUpsertPlan(db, projectId, {
      uuid: planUuid,
      planId: 91,
      title: 'Review requested',
      branch: 'feature/review-requested',
      filename: '91.plan.md',
      status: 'needs_review',
    });
    linkPlanToPr(planUuid, pr.status.id);

    enqueuePullRequestEvent({
      id: 91,
      deliveryId: 'delivery-review-requested',
      action: 'review_requested',
      prNumber: 91,
      title: 'Ready PR',
      draft: false,
      headRef: 'feature/review-requested',
      requestedReviewers: ['bob'],
      requestedReviewer: 'bob',
    });
    mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);

    const result = await ingestWebhookEvents(db);

    expect(result.errors).toEqual([]);
    expect(getPlanByUuid(db, planUuid)?.status).toBe('reviewed');
  });

  test.each(['Copilot', 'review-helper[bot]'])(
    'ingestWebhookEvents keeps a plan in needs_review when only bot reviewer %s is requested',
    async (botReviewer) => {
      const projectId = getOrCreateProject(db, 'github.com__example__repo', {
        origin: 'created',
      }).id;
      const pr = upsertPrStatus(db, {
        prUrl: 'https://github.com/example/repo/pull/95',
        owner: 'example',
        repo: 'repo',
        prNumber: 95,
        title: 'Ready PR',
        state: 'open',
        draft: false,
        lastFetchedAt: '2026-03-30T09:00:00.000Z',
      });
      const planUuid = '00000000-0000-4000-8000-000000000095';
      nonSyncedUpsertPlan(db, projectId, {
        uuid: planUuid,
        planId: 95,
        title: 'Bot review requested',
        branch: 'feature/bot-review-requested',
        filename: '95.plan.md',
        status: 'needs_review',
      });
      linkPlanToPr(planUuid, pr.status.id);

      enqueuePullRequestEvent({
        id: 95,
        deliveryId: `delivery-bot-review-requested-${botReviewer}`,
        action: 'review_requested',
        prNumber: 95,
        title: 'Ready PR',
        draft: false,
        headRef: 'feature/bot-review-requested',
        requestedReviewers: [botReviewer],
        requestedReviewer: botReviewer,
      });
      mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);

      const firstResult = await ingestWebhookEvents(db);

      expect(firstResult.errors).toEqual([]);
      expect(getPlanByUuid(db, planUuid)?.status).toBe('needs_review');

      enqueuePullRequestEvent({
        id: 96,
        deliveryId: `delivery-human-review-requested-${botReviewer}`,
        action: 'review_requested',
        prNumber: 95,
        title: 'Ready PR',
        draft: false,
        headRef: 'feature/bot-review-requested',
        requestedReviewers: [botReviewer, 'bob'],
        requestedReviewer: 'bob',
        updatedAt: '2026-03-30T10:05:00.000Z',
      });

      const secondResult = await ingestWebhookEvents(db);

      expect(secondResult.errors).toEqual([]);
      expect(getPlanByUuid(db, planUuid)?.status).toBe('reviewed');
    }
  );

  test('ingestWebhookEvents keeps a plan in needs_review when a review is requested on a draft PR', async () => {
    const projectId = getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' }).id;
    const pr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/92',
      owner: 'example',
      repo: 'repo',
      prNumber: 92,
      title: 'Draft PR',
      state: 'open',
      draft: true,
      lastFetchedAt: '2026-03-30T09:00:00.000Z',
    });
    const planUuid = '00000000-0000-4000-8000-000000000092';
    nonSyncedUpsertPlan(db, projectId, {
      uuid: planUuid,
      planId: 92,
      title: 'Review requested on draft',
      branch: 'feature/review-requested-draft',
      filename: '92.plan.md',
      status: 'needs_review',
    });
    linkPlanToPr(planUuid, pr.status.id);

    enqueuePullRequestEvent({
      id: 92,
      deliveryId: 'delivery-review-requested-draft',
      action: 'review_requested',
      prNumber: 92,
      title: 'Draft PR',
      draft: true,
      headRef: 'feature/review-requested-draft',
      requestedReviewers: ['bob'],
      requestedReviewer: 'bob',
    });
    mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);

    const result = await ingestWebhookEvents(db);

    expect(result.errors).toEqual([]);
    expect(getPlanByUuid(db, planUuid)?.status).toBe('needs_review');
  });

  test('ingestWebhookEvents keeps a plan in needs_review until every open linked PR has a review request', async () => {
    const projectId = getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' }).id;
    const firstPr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/93',
      owner: 'example',
      repo: 'repo',
      prNumber: 93,
      title: 'First ready PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-30T09:00:00.000Z',
    });
    const secondPr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/94',
      owner: 'example',
      repo: 'repo',
      prNumber: 94,
      title: 'Second ready PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-30T09:00:00.000Z',
    });
    const planUuid = '00000000-0000-4000-8000-000000000093';
    nonSyncedUpsertPlan(db, projectId, {
      uuid: planUuid,
      planId: 93,
      title: 'Multiple PRs with partial review requests',
      branch: 'feature/partial-review-requests',
      filename: '93.plan.md',
      status: 'needs_review',
      pullRequest: [firstPr.status.pr_url, secondPr.status.pr_url],
    });
    linkPlanToPr(planUuid, firstPr.status.id);
    linkPlanToPr(planUuid, secondPr.status.id);

    enqueuePullRequestEvent({
      id: 93,
      deliveryId: 'delivery-review-requested-first',
      action: 'review_requested',
      prNumber: 93,
      title: 'First ready PR',
      draft: false,
      headRef: 'feature/partial-review-requests',
      requestedReviewers: ['bob'],
      requestedReviewer: 'bob',
    });
    mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);

    const firstResult = await ingestWebhookEvents(db);

    expect(firstResult.errors).toEqual([]);
    expect(getPlanByUuid(db, planUuid)?.status).toBe('needs_review');

    enqueuePullRequestEvent({
      id: 94,
      deliveryId: 'delivery-review-requested-second',
      action: 'review_requested',
      prNumber: 94,
      title: 'Second ready PR',
      draft: false,
      headRef: 'feature/partial-review-requests',
      requestedReviewers: ['carol'],
      requestedReviewer: 'carol',
    });

    const secondResult = await ingestWebhookEvents(db);

    expect(secondResult.errors).toEqual([]);
    expect(getPlanByUuid(db, planUuid)?.status).toBe('reviewed');
  });

  test('ingestWebhookEvents moves linked reviewed plans back to needs_review when a PR becomes draft', async () => {
    const projectId = getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' }).id;
    const pr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/71',
      owner: 'example',
      repo: 'repo',
      prNumber: 71,
      title: 'Ready PR',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-30T09:00:00.000Z',
    });
    const guardedStatuses = ['needs_review', 'in_progress', 'done', 'pending'] as const;
    const draftSourceUuid = '00000000-0000-4000-8000-000000000080';
    const draftGuardUuids = new Map([
      ['needs_review', '00000000-0000-4000-8000-000000000081'],
      ['in_progress', '00000000-0000-4000-8000-000000000082'],
      ['done', '00000000-0000-4000-8000-000000000083'],
      ['pending', '00000000-0000-4000-8000-000000000084'],
    ]);
    nonSyncedUpsertPlan(db, projectId, {
      uuid: draftSourceUuid,
      planId: 80,
      title: 'Draft source',
      branch: 'feature/draft-source',
      filename: '80.plan.md',
      status: 'reviewed',
    });
    for (const [index, status] of guardedStatuses.entries()) {
      nonSyncedUpsertPlan(db, projectId, {
        uuid: draftGuardUuids.get(status)!,
        planId: 81 + index,
        title: `Draft guard ${status}`,
        branch: `feature/draft-guard-${status}`,
        filename: `${81 + index}.plan.md`,
        status,
      });
    }
    linkPlanToPr(draftSourceUuid, pr.status.id);
    for (const status of guardedStatuses) {
      linkPlanToPr(draftGuardUuids.get(status)!, pr.status.id);
    }

    enqueuePullRequestEvent({
      id: 71,
      deliveryId: 'delivery-draft-transition',
      action: 'converted_to_draft',
      prNumber: 71,
      title: 'Ready PR',
      draft: true,
      headRef: 'feature/draft-source',
    });

    const result = await ingestWebhookEvents(db);

    expect(result.errors).toEqual([]);
    expect(result.prsUpdated).toEqual(['https://github.com/example/repo/pull/71']);
    expect(getPlanByUuid(db, draftSourceUuid)?.status).toBe('needs_review');
    for (const status of guardedStatuses) {
      expect(getPlanByUuid(db, draftGuardUuids.get(status)!)?.status).toBe(status);
    }
  });

  test('ingestWebhookEvents leaves reviewed plans unchanged for stale converted_to_draft events', async () => {
    const projectId = getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' }).id;
    const pr = upsertPrStatusMetadata(db, {
      prUrl: 'https://github.com/example/repo/pull/72',
      owner: 'example',
      repo: 'repo',
      prNumber: 72,
      title: 'Newer ready PR',
      author: 'alice',
      state: 'open',
      draft: false,
      headSha: 'sha-new',
      headBranch: 'feature/stale-draft-source',
      requestedReviewers: [],
      prUpdatedAt: '2026-03-30T12:00:00.000Z',
      lastFetchedAt: '2026-03-30T12:00:00.000Z',
      labels: [],
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-stale-draft-source',
      planId: 90,
      title: 'Stale draft source',
      branch: 'feature/stale-draft-source',
      filename: '90.plan.md',
      status: 'reviewed',
    });
    linkPlanToPr('plan-stale-draft-source', pr.status.id);

    enqueuePullRequestEvent({
      id: 72,
      deliveryId: 'delivery-stale-draft-transition',
      action: 'converted_to_draft',
      prNumber: 72,
      title: 'Stale draft PR',
      draft: true,
      headSha: 'sha-old',
      headRef: 'feature/stale-draft-source',
      receivedAt: '2026-03-30T12:30:00.000Z',
      updatedAt: '2026-03-30T11:00:00.000Z',
    });

    const result = await ingestWebhookEvents(db);

    expect(result.errors).toEqual([]);
    expect(getPlanByUuid(db, 'plan-stale-draft-source')?.status).toBe('reviewed');
    const detail = getPrStatusByUrl(db, 'https://github.com/example/repo/pull/72');
    expect(detail?.status.draft).toBe(0);
    expect(detail?.status.pr_updated_at).toBe('2026-03-30T12:00:00.000Z');
  });

  test('ingestWebhookEvents leaves needs_review plans unchanged for stale ready_for_review events', async () => {
    const projectId = getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' }).id;
    const pr = upsertPrStatusMetadata(db, {
      prUrl: 'https://github.com/example/repo/pull/73',
      owner: 'example',
      repo: 'repo',
      prNumber: 73,
      title: 'Newer draft PR',
      author: 'alice',
      state: 'open',
      draft: true,
      headSha: 'sha-new',
      headBranch: 'feature/stale-ready-source',
      requestedReviewers: [],
      prUpdatedAt: '2026-03-30T12:00:00.000Z',
      lastFetchedAt: '2026-03-30T12:00:00.000Z',
      labels: [],
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-stale-ready-source',
      planId: 91,
      title: 'Stale ready source',
      branch: 'feature/stale-ready-source',
      filename: '91.plan.md',
      status: 'needs_review',
    });
    linkPlanToPr('plan-stale-ready-source', pr.status.id);

    enqueuePullRequestEvent({
      id: 73,
      deliveryId: 'delivery-stale-ready-transition',
      action: 'ready_for_review',
      prNumber: 73,
      title: 'Stale ready PR',
      draft: false,
      headSha: 'sha-old',
      headRef: 'feature/stale-ready-source',
      receivedAt: '2026-03-30T12:30:00.000Z',
      updatedAt: '2026-03-30T11:00:00.000Z',
    });

    const result = await ingestWebhookEvents(db);

    expect(result.errors).toEqual([]);
    expect(getPlanByUuid(db, 'plan-stale-ready-source')?.status).toBe('needs_review');
    const detail = getPrStatusByUrl(db, 'https://github.com/example/repo/pull/73');
    expect(detail?.status.draft).toBe(1);
    expect(detail?.status.pr_updated_at).toBe('2026-03-30T12:00:00.000Z');
  });

  test('ingestWebhookEvents marks a linked needs_review plan done when the PR is merged and the plan is fully finished', async () => {
    nonSyncedUpsertPlan(
      db,
      getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' }).id,
      {
        uuid: PLAN_1_UUID,
        planId: 1,
        title: 'Plan 1',
        branch: 'feature/webhook',
        filename: '1.plan.md',
        status: 'needs_review',
        sourceDocsUpdatedAt: '2026-03-30T09:30:00.000Z',
        sourceLessonsAppliedAt: '2026-03-30T09:45:00.000Z',
        tasks: [
          { title: 'Task 1', description: 'Done', done: true },
          { title: 'Task 2', description: 'Done', done: true },
        ],
      }
    );

    mocks.fetchWebhookEvents.mockResolvedValueOnce([
      {
        id: 15,
        deliveryId: 'delivery-merged',
        eventType: 'pull_request',
        action: 'closed',
        repositoryFullName: 'example/repo',
        receivedAt: '2026-03-30T10:00:00.000Z',
        payloadJson: JSON.stringify({
          action: 'closed',
          repository: { full_name: 'example/repo' },
          pull_request: {
            number: 51,
            title: 'Webhook PR',
            state: 'closed',
            draft: false,
            merged_at: '2026-03-30T10:00:00.000Z',
            user: { login: 'alice' },
            head: { sha: 'sha-51', ref: 'feature/webhook' },
            base: { ref: 'main' },
            labels: [],
            requested_reviewers: [],
            updated_at: '2026-03-30T10:00:00.000Z',
          },
        }),
      },
    ]);
    mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const result = await ingestWebhookEvents(db);
    const plan = getPlanByUuid(db, PLAN_1_UUID);

    expect(result.errors).toEqual([]);
    expect(result.prsUpdated).toEqual(['https://github.com/example/repo/pull/51']);
    expect(plan?.status).toBe('done');
    expect(logSpy).toHaveBeenCalledWith(
      '[webhook-ingest] auto-updated plan 1 status needs_review -> done after PR example/repo#51 merged'
    );
    logSpy.mockRestore();
    expect(plan?.docs_updated_at).toBe('2026-03-30T09:30:00.000Z');
    expect(plan?.lessons_applied_at).toBe('2026-03-30T09:45:00.000Z');
  });

  test('ingestWebhookEvents leaves merged linked plans unchanged when plan status updates are disabled', async () => {
    nonSyncedUpsertPlan(
      db,
      getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' }).id,
      {
        uuid: 'plan-merged-disabled',
        planId: 4,
        title: 'Plan merged disabled',
        branch: 'feature/webhook-merged-disabled',
        filename: '4.plan.md',
        status: 'needs_review',
        tasks: [
          { title: 'Task 1', description: 'Done', done: true },
          { title: 'Task 2', description: 'Done', done: true },
        ],
      }
    );

    enqueuePullRequestEvent({
      id: 18,
      deliveryId: 'delivery-merged-disabled',
      action: 'closed',
      prNumber: 54,
      title: 'Webhook PR Merged Disabled',
      state: 'closed',
      draft: false,
      mergedAt: '2026-03-30T13:00:00.000Z',
      headSha: 'sha-54',
      headRef: 'feature/webhook-merged-disabled',
      receivedAt: '2026-03-30T13:00:00.000Z',
    });
    mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);

    const result = await ingestWebhookEvents(db, { planStatusUpdates: false });
    const plan = getPlanByUuid(db, 'plan-merged-disabled');

    expect(result.errors).toEqual([]);
    expect(result.prsUpdated).toEqual(['https://github.com/example/repo/pull/54']);
    expect(plan?.status).toBe('needs_review');
  });

  test('ingestWebhookEvents marks a linked needs_review plan done when the PR is merged even without docs/lessons timestamps', async () => {
    nonSyncedUpsertPlan(
      db,
      getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' }).id,
      {
        uuid: PLAN_2_UUID,
        planId: 2,
        title: 'Plan 2',
        branch: 'feature/webhook-no-timestamps',
        filename: '2.plan.md',
        status: 'needs_review',
        tasks: [
          { title: 'Task 1', description: 'Done', done: true },
          { title: 'Task 2', description: 'Done', done: true },
        ],
      }
    );

    mocks.fetchWebhookEvents.mockResolvedValueOnce([
      {
        id: 16,
        deliveryId: 'delivery-merged-no-timestamps',
        eventType: 'pull_request',
        action: 'closed',
        repositoryFullName: 'example/repo',
        receivedAt: '2026-03-30T11:00:00.000Z',
        payloadJson: JSON.stringify({
          action: 'closed',
          repository: { full_name: 'example/repo' },
          pull_request: {
            number: 52,
            title: 'Webhook PR No Timestamps',
            state: 'closed',
            draft: false,
            merged_at: '2026-03-30T11:00:00.000Z',
            user: { login: 'alice' },
            head: { sha: 'sha-52', ref: 'feature/webhook-no-timestamps' },
            base: { ref: 'main' },
            labels: [],
            requested_reviewers: [],
            updated_at: '2026-03-30T11:00:00.000Z',
          },
        }),
      },
    ]);
    mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);

    const result = await ingestWebhookEvents(db);
    const plan = getPlanByUuid(db, PLAN_2_UUID);

    expect(result.errors).toEqual([]);
    expect(result.prsUpdated).toEqual(['https://github.com/example/repo/pull/52']);
    expect(plan?.status).toBe('done');
    expect(plan?.docs_updated_at).toBeNull();
    expect(plan?.lessons_applied_at).toBeNull();
  });

  test.each(['reviewed', 'review_deferred'] as const)(
    'ingestWebhookEvents completes a finished %s plan when its PR merges',
    async (status): Promise<void> => {
      nonSyncedUpsertPlan(
        db,
        getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' }).id,
        {
          uuid: REVIEWED_PLAN_UUID,
          planId: 3,
          title: 'Plan 3',
          branch: 'feature/webhook-reviewed',
          filename: '3.plan.md',
          status,
          tasks: [
            { title: 'Task 1', description: 'Done', done: true },
            { title: 'Task 2', description: 'Done', done: true },
          ],
        }
      );

      enqueuePullRequestEvent({
        id: 17,
        deliveryId: 'delivery-reviewed-merged',
        action: 'closed',
        prNumber: 53,
        title: 'Webhook PR Reviewed',
        state: 'closed',
        draft: false,
        mergedAt: '2026-03-30T12:00:00.000Z',
        headSha: 'sha-53',
        headRef: 'feature/webhook-reviewed',
        receivedAt: '2026-03-30T12:00:00.000Z',
      });
      mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);

      const result = await ingestWebhookEvents(db);
      const plan = getPlanByUuid(db, REVIEWED_PLAN_UUID);

      expect(result.errors).toEqual([]);
      expect(result.prsUpdated).toEqual(['https://github.com/example/repo/pull/53']);
      expect(plan?.status).toBe('done');
    }
  );

  test('ingestWebhookEvents completes a merged plan with no follow-up items and cascades its epic parent', async () => {
    const projectId = getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' }).id;
    const epicUuid = '00000000-0000-4000-8000-0000000000a0';
    const doneSiblingUuid = '00000000-0000-4000-8000-0000000000a1';
    const childUuid = '00000000-0000-4000-8000-0000000000a2';
    nonSyncedUpsertPlan(db, projectId, {
      uuid: epicUuid,
      planId: 100,
      title: 'Epic',
      filename: '100.plan.md',
      status: 'in_progress',
      epic: true,
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: doneSiblingUuid,
      planId: 101,
      title: 'Done sibling',
      filename: '101.plan.md',
      status: 'done',
      parentUuid: epicUuid,
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: childUuid,
      planId: 102,
      title: 'Taskless child',
      branch: 'feature/taskless-child',
      filename: '102.plan.md',
      status: 'needs_review',
      parentUuid: epicUuid,
    });

    enqueuePullRequestEvent({
      id: 100,
      deliveryId: 'delivery-taskless-merged',
      action: 'closed',
      prNumber: 100,
      title: 'Taskless PR',
      state: 'closed',
      draft: false,
      mergedAt: '2026-03-30T12:00:00.000Z',
      headRef: 'feature/taskless-child',
      receivedAt: '2026-03-30T12:00:00.000Z',
    });
    mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const result = await ingestWebhookEvents(db);
    logSpy.mockRestore();

    expect(result.errors).toEqual([]);
    expect(getPlanByUuid(db, childUuid)?.status).toBe('done');
    expect(getPlanByUuid(db, epicUuid)?.status).toBe('done');
  });

  test('ingestWebhookEvents does not complete a merged plan with an open follow-up item', async () => {
    const projectId = getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' }).id;
    const epicUuid = '00000000-0000-4000-8000-0000000000b0';
    const childUuid = '00000000-0000-4000-8000-0000000000b1';
    nonSyncedUpsertPlan(db, projectId, {
      uuid: epicUuid,
      planId: 110,
      title: 'Epic',
      filename: '110.plan.md',
      status: 'in_progress',
      epic: true,
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: childUuid,
      planId: 111,
      title: 'Child with open item',
      branch: 'feature/open-item',
      filename: '111.plan.md',
      status: 'reviewed',
      parentUuid: epicUuid,
      tasks: [
        { title: 'Done item', description: 'Done', done: true },
        { title: 'Open item', description: 'Open', done: false },
      ],
    });

    enqueuePullRequestEvent({
      id: 110,
      deliveryId: 'delivery-open-item-merged',
      action: 'closed',
      prNumber: 110,
      title: 'Open item PR',
      state: 'closed',
      draft: false,
      mergedAt: '2026-03-30T12:00:00.000Z',
      headRef: 'feature/open-item',
      receivedAt: '2026-03-30T12:00:00.000Z',
    });
    mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);

    const result = await ingestWebhookEvents(db);
    const operations = db
      .prepare("SELECT operation_type FROM sync_operation WHERE operation_type = 'plan.set_scalar'")
      .all();

    expect(result.errors).toEqual([]);
    expect(getPlanByUuid(db, childUuid)?.status).toBe('reviewed');
    expect(getPlanByUuid(db, epicUuid)?.status).toBe('in_progress');
    expect(operations).toEqual([]);
  });

  test('ingestWebhookEvents completes the merged plan through a plan operation', async () => {
    const project = getOrCreateProject(db, 'github.com__example__repo', { origin: 'created' });
    const planInput = {
      uuid: PERSISTENT_REVIEWED_PLAN_UUID,
      planId: 4,
      title: 'Plan 4',
      branch: 'feature/webhook-reviewed-persistent',
      filename: '4.plan.md',
      status: 'reviewed' as const,
      revision: 1,
      tasks: [
        {
          uuid: PERSISTENT_REVIEWED_TASK_UUID,
          title: 'Task 1',
          description: 'Done',
          done: true,
          revision: 1,
        },
      ],
      forceOverwrite: true,
    };
    nonSyncedUpsertPlan(db, project.id, planInput);
    mocks.loadEffectiveConfig.mockResolvedValue({
      nodeId: 'webhook-node',
    });

    enqueuePullRequestEvent({
      id: 18,
      deliveryId: 'delivery-reviewed-persistent-merged',
      action: 'closed',
      prNumber: 54,
      title: 'Webhook PR Reviewed Persistent',
      state: 'closed',
      draft: false,
      mergedAt: '2026-03-30T13:00:00.000Z',
      headSha: 'sha-54',
      headRef: 'feature/webhook-reviewed-persistent',
      receivedAt: '2026-03-30T13:00:00.000Z',
    });
    mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);

    const result = await ingestWebhookEvents(db);
    const plan = getPlanByUuid(db, PERSISTENT_REVIEWED_PLAN_UUID);
    const operations = db
      .prepare('SELECT operation_type, payload FROM sync_operation ORDER BY rowid')
      .all() as Array<{ operation_type: string; payload: string }>;

    expect(result.errors).toEqual([]);
    expect(plan?.status).toBe('done');
    expect(operations.map((op) => op.operation_type)).toEqual(['plan.set_scalar']);
    expect(JSON.parse(operations[0]!.payload)).toMatchObject({
      type: 'plan.set_scalar',
      planUuid: PERSISTENT_REVIEWED_PLAN_UUID,
      field: 'status',
      value: 'done',
      baseRevision: 1,
    });
  });

  test('ingestWebhookEvents returns early when webhook config is missing', async () => {
    delete process.env.TIM_WEBHOOK_SERVER_URL;

    mocks.fetchWebhookEvents.mockRejectedValue(new Error('should not be called'));

    await expect(ingestWebhookEvents(db)).resolves.toEqual({
      eventsIngested: 0,
      prsUpdated: [],
      prsReadyForReview: [],
      reviewsSubmitted: [],
      reviewCommands: [],
      inboxSignals: [],
      errors: [],
    });
    expect(mocks.fetchWebhookEvents).not.toHaveBeenCalled();
  });

  test('ingestWebhookEvents records handler and follow-up refresh errors while still advancing the cursor and pruning logs', async () => {
    mocks.fetchWebhookEvents.mockResolvedValueOnce([
      {
        id: 21,
        deliveryId: 'delivery-bad-json',
        eventType: 'pull_request',
        action: 'opened',
        repositoryFullName: 'example/repo',
        receivedAt: '2026-03-30T10:00:00.000Z',
        payloadJson: '{not valid json',
      },
      {
        id: 22,
        deliveryId: 'delivery-refresh-fails',
        eventType: 'pull_request',
        action: 'opened',
        repositoryFullName: 'example/repo',
        receivedAt: '2026-03-30T10:01:00.000Z',
        payloadJson: JSON.stringify({
          action: 'opened',
          repository: { full_name: 'example/repo' },
          pull_request: {
            number: 52,
            title: 'Refresh fails later',
            state: 'open',
            draft: false,
            merged_at: null,
            user: { login: 'alice' },
            head: { sha: 'sha-52', ref: 'feature/webhook' },
            base: { ref: 'main' },
          },
        }),
      },
    ]);
    mocks.fetchAndUpdatePrMergeableStatus.mockRejectedValue(new Error('targeted refresh failed'));

    const result = await ingestWebhookEvents(db);

    expect(result.eventsIngested).toBe(2);
    expect(result.prsUpdated).toEqual(['https://github.com/example/repo/pull/52']);
    expect(result.errors).toEqual([
      expect.stringContaining('webhook event 21:'),
      'webhook follow-up refresh failed: example/repo#52: mergeable/review_decision refresh',
    ]);
    expect(getWebhookCursor(db)).toBe(22);
    expect(getPrStatusByUrl(db, 'https://github.com/example/repo/pull/52')?.status.title).toBe(
      'Refresh fails later'
    );
  });

  test('ingestWebhookEvents ignores duplicate delivery ids but still advances the cursor and returns the affected PR once', async () => {
    mocks.fetchWebhookEvents.mockResolvedValueOnce([
      {
        id: 31,
        deliveryId: 'duplicate-delivery',
        eventType: 'pull_request',
        action: 'opened',
        repositoryFullName: 'example/repo',
        receivedAt: '2026-03-30T10:00:00.000Z',
        payloadJson: JSON.stringify({
          action: 'opened',
          repository: { full_name: 'example/repo' },
          pull_request: {
            number: 53,
            title: 'Duplicate delivery',
            state: 'open',
            draft: false,
            merged_at: null,
            user: { login: 'alice' },
            head: { sha: 'sha-53', ref: 'feature/webhook' },
            base: { ref: 'main' },
          },
        }),
      },
      {
        id: 32,
        deliveryId: 'duplicate-delivery',
        eventType: 'pull_request',
        action: 'opened',
        repositoryFullName: 'example/repo',
        receivedAt: '2026-03-30T10:00:01.000Z',
        payloadJson: JSON.stringify({
          action: 'opened',
          repository: { full_name: 'example/repo' },
          pull_request: {
            number: 53,
            title: 'Duplicate delivery second copy',
            state: 'open',
            draft: false,
            merged_at: null,
            user: { login: 'alice' },
            head: { sha: 'sha-53b', ref: 'feature/webhook' },
            base: { ref: 'main' },
          },
        }),
      },
    ]);
    mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);

    const result = await ingestWebhookEvents(db);

    expect(result.eventsIngested).toBe(1); // Second event skipped as duplicate
    expect(result.errors).toEqual([]);
    expect(result.prsUpdated).toEqual(['https://github.com/example/repo/pull/53']);
    expect(getWebhookCursor(db)).toBe(32);
    expect(
      db
        .prepare('SELECT COUNT(*) as count FROM webhook_log WHERE delivery_id = ?')
        .get('duplicate-delivery')
    ).toEqual({ count: 1 });
    // Verify the PR title is from the first event (second was skipped due to dedup)
    expect(getPrStatusByUrl(db, 'https://github.com/example/repo/pull/53')?.status.title).toBe(
      'Duplicate delivery'
    );
    // Verify API call was only made once (not twice)
    expect(mocks.fetchAndUpdatePrMergeableStatus).toHaveBeenCalledTimes(1);
  });

  test('ingestWebhookEvents skips pruning when every fetched event is a duplicate', async () => {
    const events = [
      {
        id: 41,
        deliveryId: 'already-seen-delivery',
        eventType: 'pull_request',
        action: 'opened',
        repositoryFullName: 'example/repo',
        receivedAt: '2026-03-30T10:05:00.000Z',
        payloadJson: JSON.stringify({
          action: 'opened',
          repository: { full_name: 'example/repo' },
          pull_request: {
            number: 54,
            title: 'First copy',
            state: 'open',
            draft: false,
            merged_at: null,
            user: { login: 'alice' },
            head: { sha: 'sha-54', ref: 'feature/webhook' },
            base: { ref: 'main' },
          },
        }),
      },
      {
        id: 42,
        deliveryId: 'already-seen-delivery',
        eventType: 'pull_request',
        action: 'opened',
        repositoryFullName: 'example/repo',
        receivedAt: '2026-03-30T10:05:01.000Z',
        payloadJson: JSON.stringify({
          action: 'opened',
          repository: { full_name: 'example/repo' },
          pull_request: {
            number: 54,
            title: 'Second copy',
            state: 'open',
            draft: false,
            merged_at: null,
            user: { login: 'alice' },
            head: { sha: 'sha-54b', ref: 'feature/webhook' },
            base: { ref: 'main' },
          },
        }),
      },
    ];

    // First call returns events, second call (after cursor advance) returns empty
    mocks.fetchWebhookEvents.mockResolvedValueOnce(events).mockResolvedValueOnce(events);
    mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);

    const pruneOldWebhookLogsSpy = vi.spyOn(
      await import('../../tim/db/webhook_log.js'),
      'pruneOldWebhookLogs'
    );

    expect(await ingestWebhookEvents(db)).toEqual({
      eventsIngested: 1,
      boardflowAgentEvents: [],
      prsUpdated: ['https://github.com/example/repo/pull/54'],
      prsReadyForReview: [
        {
          owner: 'example',
          repo: 'repo',
          prNumber: 54,
          prUrl: 'https://github.com/example/repo/pull/54',
          readyForReviewAt: '2026-03-30T10:05:00.000Z',
        },
      ],
      reviewsSubmitted: [],
      reviewCommands: [],
      inboxSignals: [],
      errors: [],
    });

    // Second run: same events but all are duplicates now (already in webhook_log)
    mocks.fetchWebhookEvents.mockResolvedValueOnce(events);
    expect(await ingestWebhookEvents(db)).toEqual({
      eventsIngested: 0,
      boardflowAgentEvents: [],
      prsUpdated: [],
      prsReadyForReview: [],
      reviewsSubmitted: [],
      reviewCommands: [],
      inboxSignals: [],
      errors: [],
    });
    // pruneOldWebhookLogs was called once (first run had events), not on second run
    expect(pruneOldWebhookLogsSpy).toHaveBeenCalledTimes(1);
    expect(mocks.fetchAndUpdatePrMergeableStatus).toHaveBeenCalledTimes(1);

    // Third run: a new event, but the prune already ran within the last hour
    mocks.fetchWebhookEvents
      .mockReset()
      .mockResolvedValueOnce([{ ...events[0], id: 43, deliveryId: 'third-delivery' }])
      .mockResolvedValueOnce([]);
    expect((await ingestWebhookEvents(db)).eventsIngested).toBe(1);
    expect(pruneOldWebhookLogsSpy).toHaveBeenCalledTimes(1);
  });

  function buildReviewEvent(params: {
    id: number;
    deliveryId: string;
    action?: string;
    prNumber: number;
    author: string;
    authorType?: string;
    state: string;
    receivedAt?: string;
    submittedAt?: string;
  }): Record<string, unknown> {
    return {
      id: params.id,
      deliveryId: params.deliveryId,
      eventType: 'pull_request_review',
      action: params.action ?? 'submitted',
      repositoryFullName: 'example/repo',
      receivedAt: params.receivedAt ?? '2026-03-30T10:00:00.000Z',
      payloadJson: JSON.stringify({
        action: params.action ?? 'submitted',
        repository: { full_name: 'example/repo' },
        pull_request: { number: params.prNumber },
        review: {
          state: params.state,
          body: null,
          submitted_at: params.submittedAt ?? '2026-03-30T09:59:00.000Z',
          user: {
            login: params.author,
            ...(params.authorType ? { type: params.authorType } : {}),
          },
        },
      }),
    };
  }

  describe('reviewsSubmitted collection', () => {
    beforeEach(() => {
      upsertPrStatus(db, {
        prUrl: 'https://github.com/example/repo/pull/60',
        owner: 'example',
        repo: 'repo',
        prNumber: 60,
        title: 'Reviewed PR',
        state: 'open',
        draft: false,
        lastFetchedAt: '2026-03-30T00:00:00.000Z',
      });
      mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);
    });

    test('collects submitted reviews and dedups repeats of the same author/state', async () => {
      mocks.fetchWebhookEvents.mockResolvedValueOnce([
        buildReviewEvent({
          id: 61,
          deliveryId: 'review-approved',
          prNumber: 60,
          author: 'reviewer-1',
          authorType: 'User',
          state: 'approved',
        }),
        buildReviewEvent({
          id: 62,
          deliveryId: 'review-approved-again',
          prNumber: 60,
          author: 'reviewer-1',
          authorType: 'User',
          state: 'approved',
          submittedAt: '2026-03-30T10:01:00.000Z',
        }),
        buildReviewEvent({
          id: 63,
          deliveryId: 'review-commented',
          prNumber: 60,
          author: 'bot-reviewer',
          authorType: 'Bot',
          state: 'commented',
        }),
      ]);

      const result = await ingestWebhookEvents(db);

      expect(result.reviewsSubmitted).toEqual([
        {
          owner: 'example',
          repo: 'repo',
          prNumber: 60,
          prUrl: 'https://github.com/example/repo/pull/60',
          author: 'reviewer-1',
          authorType: 'User',
          state: 'APPROVED',
          // The dedup map keeps the latest delivery for a given author/state.
          submittedAt: '2026-03-30T10:01:00.000Z',
        },
        {
          owner: 'example',
          repo: 'repo',
          prNumber: 60,
          prUrl: 'https://github.com/example/repo/pull/60',
          author: 'bot-reviewer',
          authorType: 'Bot',
          state: 'COMMENTED',
          submittedAt: '2026-03-30T09:59:00.000Z',
        },
      ]);
    });

    test('ignores non-submitted review events', async () => {
      mocks.fetchWebhookEvents.mockResolvedValueOnce([
        buildReviewEvent({
          id: 64,
          deliveryId: 'review-edited',
          action: 'edited',
          prNumber: 60,
          author: 'reviewer-1',
          state: 'approved',
        }),
        buildReviewEvent({
          id: 65,
          deliveryId: 'review-dismissed',
          action: 'dismissed',
          prNumber: 60,
          author: 'reviewer-1',
          state: 'dismissed',
        }),
      ]);

      const result = await ingestWebhookEvents(db);

      expect(result.reviewsSubmitted).toEqual([]);
    });

    test('skips reviews received before the side-effect cutoff', async () => {
      mocks.loadEffectiveConfig.mockResolvedValue({
        githubWebhooks: { ignoreSideEffectsBefore: '2026-03-30T10:00:00.000Z' },
      });

      mocks.fetchWebhookEvents.mockResolvedValueOnce([
        buildReviewEvent({
          id: 66,
          deliveryId: 'review-before-cutoff',
          prNumber: 60,
          author: 'reviewer-1',
          state: 'approved',
          receivedAt: '2026-03-30T09:00:00.000Z',
        }),
        buildReviewEvent({
          id: 67,
          deliveryId: 'review-after-cutoff',
          prNumber: 60,
          author: 'reviewer-2',
          state: 'changes_requested',
          receivedAt: '2026-03-30T11:00:00.000Z',
        }),
      ]);

      const result = await ingestWebhookEvents(db);

      expect(result.reviewsSubmitted).toEqual([
        expect.objectContaining({ author: 'reviewer-2', state: 'CHANGES_REQUESTED' }),
      ]);
    });
  });

  test('ingestWebhookEvents loops until all events are consumed', async () => {
    // First batch: exactly 500 events (triggers another fetch)
    const batch1 = Array.from({ length: 500 }, (_, i) => ({
      id: i + 1,
      deliveryId: `delivery-batch1-${i}`,
      eventType: 'check_run' as const,
      action: 'completed',
      repositoryFullName: 'example/repo',
      receivedAt: '2026-03-30T10:00:00.000Z',
      payloadJson: JSON.stringify({
        repository: { full_name: 'example/repo' },
        check_run: {
          name: `check-${i}`,
          status: 'completed',
          conclusion: 'success',
          pull_requests: [],
        },
      }),
    }));

    // Second batch: 2 events (< 500, so loop ends)
    const batch2 = [
      {
        id: 501,
        deliveryId: 'delivery-batch2-0',
        eventType: 'pull_request',
        action: 'opened',
        repositoryFullName: 'example/repo',
        receivedAt: '2026-03-30T10:01:00.000Z',
        payloadJson: JSON.stringify({
          action: 'opened',
          repository: { full_name: 'example/repo' },
          pull_request: {
            number: 60,
            title: 'Batch 2 PR',
            state: 'open',
            draft: false,
            merged_at: null,
            user: { login: 'alice' },
            head: { sha: 'sha-60', ref: 'feature/batch2' },
            base: { ref: 'main' },
          },
        }),
      },
      {
        id: 502,
        deliveryId: 'delivery-batch2-1',
        eventType: 'pull_request',
        action: 'opened',
        repositoryFullName: 'example/repo',
        receivedAt: '2026-03-30T10:02:00.000Z',
        payloadJson: JSON.stringify({
          action: 'opened',
          repository: { full_name: 'example/repo' },
          pull_request: {
            number: 61,
            title: 'Batch 2 PR 2',
            state: 'open',
            draft: false,
            merged_at: null,
            user: { login: 'bob' },
            head: { sha: 'sha-61', ref: 'feature/batch2b' },
            base: { ref: 'main' },
          },
        }),
      },
    ];

    mocks.fetchWebhookEvents.mockResolvedValueOnce(batch1).mockResolvedValueOnce(batch2);
    mocks.fetchAndUpdatePrMergeableStatus.mockResolvedValue(undefined);

    const result = await ingestWebhookEvents(db);

    expect(mocks.fetchWebhookEvents).toHaveBeenCalledTimes(2);
    // First call with initial cursor
    expect(mocks.fetchWebhookEvents).toHaveBeenNthCalledWith(
      1,
      'https://webhooks.example.com',
      'shared-token',
      { afterId: 0, limit: 500 }
    );
    // Second call with advanced cursor
    expect(mocks.fetchWebhookEvents).toHaveBeenNthCalledWith(
      2,
      'https://webhooks.example.com',
      'shared-token',
      { afterId: 500, limit: 500 }
    );
    expect(result.eventsIngested).toBe(502);
    expect(getWebhookCursor(db)).toBe(502);
    // Two PRs from batch2 that needed refresh (opened action), deduplicated
    expect(mocks.fetchAndUpdatePrMergeableStatus).toHaveBeenCalledTimes(2);
  });

  describe('inboxSignals collection', () => {
    test('preserves the review requester and webhook sender separately', async () => {
      mocks.fetchWebhookEvents.mockResolvedValueOnce([
        {
          id: 70,
          deliveryId: 'review-requested-1',
          eventType: 'pull_request',
          action: 'review_requested',
          repositoryFullName: 'example/repo',
          receivedAt: '2026-03-30T10:00:00.000Z',
          payloadJson: JSON.stringify({
            action: 'review_requested',
            repository: { full_name: 'example/repo' },
            sender: { login: 'requester', type: 'User' },
            requested_reviewer: { login: 'reviewer-x' },
            pull_request: {
              number: 79,
              title: 'Review me',
              state: 'open',
              draft: false,
              merged_at: null,
              user: { login: 'pr-author' },
              head: { sha: 'sha-79', ref: 'feature/review' },
              base: { ref: 'main' },
              labels: [],
              requested_reviewers: [{ login: 'reviewer-x' }],
              updated_at: '2026-03-30T10:00:00.000Z',
            },
          }),
        },
      ]);

      const result = await ingestWebhookEvents(db);

      expect(result.inboxSignals).toEqual([
        {
          kind: 'review_requested',
          repo: 'example/repo',
          prNumber: 79,
          prUrl: 'https://github.com/example/repo/pull/79',
          prTitle: 'Review me',
          prAuthor: 'pr-author',
          actor: 'requester',
          actorType: 'User',
          requestedReviewer: 'reviewer-x',
          eventAt: '2026-03-30T10:00:00.000Z',
        },
      ]);
    });

    function buildIssueCommentEvent(params: {
      id: number;
      deliveryId: string;
      action?: string;
      prNumber: number;
      title?: string;
      prAuthor?: string;
      author: string;
      authorType?: string;
      body?: string | null;
      commentCreatedAt?: string | null;
      receivedAt?: string;
      isPullRequest?: boolean;
      commentId?: number;
      authorAssociation?: string;
    }): Record<string, unknown> {
      return {
        id: params.id,
        deliveryId: params.deliveryId,
        eventType: 'issue_comment',
        action: params.action ?? 'created',
        repositoryFullName: 'example/repo',
        receivedAt: params.receivedAt ?? '2026-03-30T10:00:00.000Z',
        payloadJson: JSON.stringify({
          action: params.action ?? 'created',
          repository: { full_name: 'example/repo' },
          issue: {
            number: params.prNumber,
            title: params.title ?? 'Webhook PR',
            user: { login: params.prAuthor ?? 'pr-author' },
            ...(params.isPullRequest === false ? {} : { pull_request: {} }),
          },
          comment: {
            ...(params.commentId === undefined ? {} : { id: params.commentId }),
            ...(params.authorAssociation === undefined
              ? {}
              : { author_association: params.authorAssociation }),
            body: params.body === undefined ? 'a comment' : params.body,
            ...(params.commentCreatedAt === undefined
              ? { created_at: '2026-03-30T09:59:00.000Z' }
              : params.commentCreatedAt === null
                ? {}
                : { created_at: params.commentCreatedAt }),
            user: {
              login: params.author,
              ...(params.authorType ? { type: params.authorType } : {}),
            },
          },
        }),
      };
    }

    test('collects /tim review comments from allowed authors', async () => {
      mocks.fetchWebhookEvents.mockResolvedValueOnce([
        buildIssueCommentEvent({
          id: 90,
          deliveryId: 'review-command-member',
          prNumber: 80,
          author: 'member-user',
          authorType: 'User',
          authorAssociation: 'MEMBER',
          commentId: 5001,
          body: 'Looks close.\n/tim review',
          receivedAt: '2026-03-30T10:05:00.000Z',
        }),
        buildIssueCommentEvent({
          id: 91,
          deliveryId: 'review-command-outsider',
          prNumber: 80,
          author: 'outsider',
          authorType: 'User',
          authorAssociation: 'CONTRIBUTOR',
          commentId: 5002,
          body: '/tim review',
        }),
        buildIssueCommentEvent({
          id: 92,
          deliveryId: 'review-command-plain',
          prNumber: 80,
          author: 'member-user',
          authorType: 'User',
          authorAssociation: 'MEMBER',
          commentId: 5003,
          body: 'No command here',
        }),
      ]);

      const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {});
      const result = await ingestWebhookEvents(db);
      const infoLines = consoleInfo.mock.calls.map((call) => String(call[0]));
      consoleInfo.mockRestore();

      expect(infoLines).toContain(
        '[review-command] found /tim review comment from member-user on https://github.com/example/repo/pull/80 (comment 5001)'
      );
      expect(infoLines).toContain(
        '[review-command] ignored /tim review comment from outsider on example/repo#80: author association CONTRIBUTOR is not OWNER, MEMBER, or COLLABORATOR'
      );
      // Comments without the command are not logged.
      expect(infoLines.filter((line) => line.startsWith('[review-command]'))).toHaveLength(2);
      expect(result.reviewCommands).toEqual([
        {
          owner: 'example',
          repo: 'repo',
          prNumber: 80,
          prUrl: 'https://github.com/example/repo/pull/80',
          trigger: { kind: 'comment', commentId: 5001 },
          requester: 'member-user',
          requestedAt: '2026-03-30T10:05:00.000Z',
        },
      ]);
    });

    test('skips /tim review comments received before the side-effect cutoff', async () => {
      mocks.loadEffectiveConfig.mockResolvedValue({
        githubWebhooks: { ignoreSideEffectsBefore: '2026-03-30T10:00:00.000Z' },
      });
      mocks.fetchWebhookEvents.mockResolvedValueOnce([
        buildIssueCommentEvent({
          id: 93,
          deliveryId: 'review-command-old',
          prNumber: 80,
          author: 'member-user',
          authorAssociation: 'MEMBER',
          commentId: 5004,
          body: '/tim review',
          receivedAt: '2026-03-30T09:00:00.000Z',
        }),
      ]);

      const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {});
      const result = await ingestWebhookEvents(db);
      const infoLines = consoleInfo.mock.calls.map((call) => String(call[0]));
      consoleInfo.mockRestore();

      expect(result.reviewCommands).toEqual([]);
      expect(infoLines).toContain(
        '[review-command] ignored /tim review comment from member-user on https://github.com/example/repo/pull/80: received at 2026-03-30T09:00:00.000Z, before githubWebhooks.ignoreSideEffectsBefore'
      );
    });

    test('collects one review request per PR from tim-review label events', async () => {
      const labelEvent = (
        id: number,
        label: string,
        senderType = 'User'
      ): Record<string, unknown> => ({
        id,
        deliveryId: `review-label-${id}`,
        eventType: 'pull_request',
        action: 'labeled',
        repositoryFullName: 'example/repo',
        receivedAt: '2026-03-30T10:05:00.000Z',
        payloadJson: JSON.stringify({
          action: 'labeled',
          repository: { full_name: 'example/repo' },
          label: { name: label },
          sender: { login: 'member-user', type: senderType },
          pull_request: {
            number: 81,
            title: 'Label PR',
            state: 'open',
            draft: false,
            merged_at: null,
            user: { login: 'alice' },
            head: { sha: 'sha-81', ref: 'feature' },
            base: { ref: 'main' },
            labels: [{ name: label }],
            requested_reviewers: [],
            updated_at: '2026-03-30T10:05:00.000Z',
          },
        }),
      });
      mocks.fetchWebhookEvents.mockResolvedValueOnce([
        labelEvent(94, 'tim-review'),
        labelEvent(95, 'tim-review'),
        labelEvent(96, 'bug'),
        labelEvent(97, 'tim-review', 'Bot'),
      ]);

      const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {});
      const result = await ingestWebhookEvents(db);
      const infoLines = consoleInfo.mock.calls.map((call) => String(call[0]));
      consoleInfo.mockRestore();

      expect(infoLines).toContain(
        '[review-command] found tim-review label from member-user on https://github.com/example/repo/pull/81'
      );
      expect(infoLines).toContain(
        '[review-command] ignored tim-review label from member-user on example/repo#81: the label was added by a bot'
      );
      expect(result.reviewCommands).toEqual([
        {
          owner: 'example',
          repo: 'repo',
          prNumber: 81,
          prUrl: 'https://github.com/example/repo/pull/81',
          trigger: { kind: 'label', label: 'tim-review' },
          requester: 'member-user',
          requestedAt: '2026-03-30T10:05:00.000Z',
        },
      ]);
    });

    test('dispatches issue_comment events to the handler and populates inboxSignals', async () => {
      mocks.fetchWebhookEvents.mockResolvedValueOnce([
        buildIssueCommentEvent({
          id: 71,
          deliveryId: 'issue-comment-1',
          prNumber: 80,
          title: 'Issue-shaped PR',
          prAuthor: 'pr-author',
          author: 'commenter',
          authorType: 'User',
          body: 'Thanks for the update!',
          commentCreatedAt: '2026-03-30T10:00:00.000Z',
        }),
      ]);

      const result = await ingestWebhookEvents(db);

      expect(result.eventsIngested).toBe(1);
      expect(result.inboxSignals).toEqual([
        {
          kind: 'pr_comment',
          repo: 'example/repo',
          prNumber: 80,
          prUrl: 'https://github.com/example/repo/pull/80',
          prTitle: 'Issue-shaped PR',
          prAuthor: 'pr-author',
          actor: 'commenter',
          actorType: 'User',
          summary: 'Thanks for the update!',
          eventAt: '2026-03-30T10:00:00.000Z',
        },
      ]);
      // issue_comment handlers make no metadata writes, so no PR refresh is triggered.
      expect(result.prsUpdated).toEqual([]);
    });

    test('does not populate a signal for a duplicate delivery id', async () => {
      mocks.fetchWebhookEvents.mockResolvedValueOnce([
        buildIssueCommentEvent({
          id: 72,
          deliveryId: 'issue-comment-dup',
          prNumber: 81,
          author: 'commenter',
          body: 'first delivery',
          commentCreatedAt: '2026-03-30T10:00:00.000Z',
        }),
        buildIssueCommentEvent({
          id: 73,
          deliveryId: 'issue-comment-dup',
          prNumber: 81,
          author: 'commenter',
          body: 'second delivery, same id',
          commentCreatedAt: '2026-03-30T10:01:00.000Z',
        }),
      ]);

      const result = await ingestWebhookEvents(db);

      expect(result.eventsIngested).toBe(1);
      expect(result.inboxSignals).toEqual([
        expect.objectContaining({ summary: 'first delivery', eventAt: '2026-03-30T10:00:00.000Z' }),
      ]);
    });

    test('dedups repeated signals sharing kind, PR, actor, and eventAt across deliveries', async () => {
      mocks.fetchWebhookEvents.mockResolvedValueOnce([
        buildIssueCommentEvent({
          id: 74,
          deliveryId: 'issue-comment-a',
          prNumber: 82,
          author: 'commenter',
          body: 'same comment resent',
          commentCreatedAt: '2026-03-30T10:00:00.000Z',
        }),
        buildIssueCommentEvent({
          id: 75,
          deliveryId: 'issue-comment-b',
          prNumber: 82,
          author: 'commenter',
          body: 'same comment resent',
          commentCreatedAt: '2026-03-30T10:00:00.000Z',
        }),
        buildIssueCommentEvent({
          id: 76,
          deliveryId: 'issue-comment-c',
          prNumber: 82,
          author: 'commenter',
          body: 'a distinct later comment',
          commentCreatedAt: '2026-03-30T10:05:00.000Z',
        }),
      ]);

      const result = await ingestWebhookEvents(db);

      expect(result.eventsIngested).toBe(3);
      // Deliveries a and b share kind/prUrl/actor/eventAt and collapse into one signal;
      // delivery c has a distinct eventAt and stays separate.
      expect(result.inboxSignals).toHaveLength(2);
      expect(result.inboxSignals).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ summary: 'same comment resent' }),
          expect.objectContaining({ summary: 'a distinct later comment' }),
        ])
      );
    });

    test('keeps replies in different review threads that have the same timestamp', async () => {
      upsertPrStatus(db, {
        prUrl: 'https://github.com/example/repo/pull/84',
        owner: 'example',
        repo: 'repo',
        prNumber: 84,
        title: 'Threads',
        state: 'open',
        draft: false,
        lastFetchedAt: '2026-03-30T09:00:00.000Z',
      });
      mocks.fetchAndUpdatePrReviewThreads.mockResolvedValue(undefined);
      mocks.fetchWebhookEvents.mockResolvedValueOnce(
        [100, 200].map((rootId, index) => ({
          id: 78 + index,
          deliveryId: `thread-reply-${rootId}`,
          eventType: 'pull_request_review_comment',
          action: 'created',
          repositoryFullName: 'example/repo',
          receivedAt: '2026-03-30T10:01:00.000Z',
          payloadJson: JSON.stringify({
            action: 'created',
            repository: { full_name: 'example/repo' },
            pull_request: { number: 84, title: 'Threads', state: 'open', draft: false },
            comment: {
              id: rootId + 1,
              in_reply_to_id: rootId,
              body: 'Done.',
              created_at: '2026-03-30T10:01:00.000Z',
              user: { login: 'alice', type: 'User' },
            },
          }),
        }))
      );

      const result = await ingestWebhookEvents(db);

      expect(
        result.inboxSignals.map((signal) =>
          signal.kind === 'review_requested' ? null : signal.reviewThreadRootCommentId
        )
      ).toEqual([100, 200]);
    });

    test('backfills eventAt with the delivery receivedAt when the signal has no timestamp of its own', async () => {
      mocks.fetchWebhookEvents.mockResolvedValueOnce([
        buildIssueCommentEvent({
          id: 77,
          deliveryId: 'issue-comment-no-timestamp',
          prNumber: 83,
          author: 'commenter',
          body: 'no created_at on this comment',
          commentCreatedAt: null,
          receivedAt: '2020-01-01T00:00:00.000Z',
        }),
      ]);

      const result = await ingestWebhookEvents(db);

      // The handler cannot derive a timestamp from the payload, so it falls back to
      // the delivery's receivedAt (passed through via WebhookHandlerOptions).
      expect(result.inboxSignals).toEqual([
        expect.objectContaining({ eventAt: '2020-01-01T00:00:00.000Z' }),
      ]);
    });

    test('does not emit a signal for plain issue comments without a pull_request marker', async () => {
      mocks.fetchWebhookEvents.mockResolvedValueOnce([
        buildIssueCommentEvent({
          id: 78,
          deliveryId: 'issue-comment-plain',
          prNumber: 84,
          author: 'commenter',
          body: 'not a PR comment',
          isPullRequest: false,
        }),
      ]);

      const result = await ingestWebhookEvents(db);

      expect(result.eventsIngested).toBe(1);
      expect(result.inboxSignals).toEqual([]);
    });
  });

  describe('unsupported event types', () => {
    function buildGenericEvent(params: {
      id: number;
      deliveryId: string;
      eventType: string;
      receivedAt?: string;
    }): Record<string, unknown> {
      return {
        id: params.id,
        deliveryId: params.deliveryId,
        eventType: params.eventType,
        action: 'created',
        repositoryFullName: 'example/repo',
        receivedAt: params.receivedAt ?? '2026-03-30T10:00:00.000Z',
        payloadJson: JSON.stringify({
          action: 'created',
          repository: { full_name: 'example/repo' },
        }),
      };
    }

    test.each(['constructor', '__proto__', 'toString', 'hasOwnProperty'])(
      'event type %s does not dispatch a handler or resolve to an inherited Object.prototype member',
      async (eventType) => {
        mocks.fetchWebhookEvents.mockResolvedValueOnce([
          buildGenericEvent({ id: 90, deliveryId: `unsupported-${eventType}`, eventType }),
        ]);

        const result = await ingestWebhookEvents(db);

        expect(result.eventsIngested).toBe(1);
        expect(result.errors).toEqual([]);
        expect(result.prsUpdated).toEqual([]);
        expect(result.inboxSignals).toEqual([]);
      }
    );

    test('processes a normal event before and after an unsupported/inherited-key event type without side effects leaking between them', async () => {
      mocks.fetchWebhookEvents.mockResolvedValueOnce([
        buildGenericEvent({ id: 91, deliveryId: 'unsupported-before', eventType: 'constructor' }),
      ]);
      enqueuePullRequestEvent({
        id: 92,
        deliveryId: 'normal-pull-request',
        action: 'opened',
        prNumber: 950,
        title: 'Normal PR after unsupported event',
        draft: false,
      });
      mocks.fetchWebhookEvents.mockResolvedValueOnce([
        buildGenericEvent({ id: 93, deliveryId: 'unsupported-after', eventType: '__proto__' }),
      ]);

      const first = await ingestWebhookEvents(db);
      expect(first.errors).toEqual([]);
      expect(first.prsUpdated).toEqual([]);

      const second = await ingestWebhookEvents(db);
      expect(second.errors).toEqual([]);
      expect(second.prsUpdated).toEqual(['https://github.com/example/repo/pull/950']);

      const third = await ingestWebhookEvents(db);
      expect(third.errors).toEqual([]);
      expect(third.prsUpdated).toEqual([]);
      expect(third.inboxSignals).toEqual([]);

      expect(getWebhookCursor(db)).toBe(93);
    });
  });
});
