import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import { DATABASE_FILENAME, openDatabase } from '$tim/db/database.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import { enrollPrShepherd, removePrShepherd } from '$tim/db/pr_shepherd.js';
import { upsertBranchMergeRequirements } from '$tim/db/branch_merge_requirements.js';
import { upsertPrReviewRequestByReviewer, upsertPrStatus } from '$tim/db/pr_status.js';
import { invokeCommand, invokeQuery } from '#lib/test-utils/invoke_command.js';
import {
  requestPrDraftPreparations,
  updatePrDraftPreparation,
} from '$tim/db/pr_draft_preparation.js';
import { storePrFixItems } from '$tim/db/pr_fix_item.js';
import {
  addFixturePr,
  fixtureDecision,
  fixturePrUrl,
  unresolvedThread,
} from '$tim/shepherd_bot/test_fixtures.js';
import { upsertPrReviewGuideComment } from '$tim/db/pr_status_content.js';
import { REVIEW_GUIDE_COMMENT_MARKER } from '$common/github/review_guide_comment_marker.js';

let currentDb: Database;
let currentConfig: Record<string, unknown> = {};
let currentWebhookServerUrl: string | null = null;
const { ingestWebhookEvents, refreshProjectPrsService, getGitHubUsername, resolveGitHubToken } =
  vi.hoisted(() => ({
    ingestWebhookEvents: vi.fn(),
    refreshProjectPrsService: vi.fn(),
    getGitHubUsername: vi.fn(),
    resolveGitHubToken: vi.fn(),
  }));
const mockEmitPrUpdatesForIngestResult = vi.fn();
const mockSessionManager = { emitPrUpdate: vi.fn() };

vi.mock('#lib/server/init.js', () => ({
  getServerContext: async () => ({
    config: currentConfig as never,
    db: currentDb,
  }),
}));

vi.mock('$common/github/webhook_client.js', () => ({
  getWebhookServerUrl: () => currentWebhookServerUrl,
}));

vi.mock('$common/github/webhook_ingest.js', () => ({
  formatWebhookIngestErrors: (errors: string[]) =>
    errors.length > 0 ? `Webhook ingestion had issues: ${errors.join('; ')}` : undefined,
}));

vi.mock('#lib/server/webhook_ingest_orchestrator.js', () => ({
  ingestWebhookEventsWithInbox: ingestWebhookEvents,
}));

vi.mock('$common/github/project_pr_service.js', () => ({
  refreshProjectPrs: refreshProjectPrsService,
}));

vi.mock('#lib/server/pr_event_utils.js', () => ({
  emitPrUpdatesForIngestResult: mockEmitPrUpdatesForIngestResult,
}));

vi.mock('#lib/server/session_context.js', () => ({
  getSessionManager: () => mockSessionManager,
}));

vi.mock('$common/github/user.js', () => ({
  getGitHubUsername,
}));

vi.mock('$common/github/token.js', () => ({
  resolveGitHubToken,
}));

describe('project_prs remote functions', () => {
  let tempDir: string;
  let projectId: number;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-project-prs-remote-test-'));
  });

  beforeEach(() => {
    currentDb = openDatabase(path.join(tempDir, `${crypto.randomUUID()}-${DATABASE_FILENAME}`));
    projectId = getOrCreateProject(currentDb, 'github.com__example__repo', {
      origin: 'created',
    }).id;
    currentConfig = {};
    currentWebhookServerUrl = null;

    ingestWebhookEvents.mockReset();
    refreshProjectPrsService.mockReset();
    getGitHubUsername.mockReset();
    resolveGitHubToken.mockReset();
    mockEmitPrUpdatesForIngestResult.mockReset();
    mockSessionManager.emitPrUpdate.mockReset();

    ingestWebhookEvents.mockResolvedValue({
      eventsIngested: 1,
      prsUpdated: [],
      errors: [],
    });
    refreshProjectPrsService.mockResolvedValue({ newLinks: [] });
    getGitHubUsername.mockResolvedValue('dimfeld');
    resolveGitHubToken.mockReturnValue('token');
  });

  afterEach(() => {
    currentDb.close(false);
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('refreshProjectPrs uses webhook ingestion alone when no token is configured', async () => {
    currentWebhookServerUrl = 'https://webhooks.example.com';
    resolveGitHubToken.mockReturnValue(null);
    const { refreshProjectPrs } = await import('./project_prs.remote.js');

    const result = await invokeCommand(refreshProjectPrs, { projectId: String(projectId) });

    expect(ingestWebhookEvents).toHaveBeenCalledWith(currentDb, {
      getSessionManager: expect.any(Function),
    });
    expect(mockEmitPrUpdatesForIngestResult).toHaveBeenCalledWith(
      currentDb,
      expect.objectContaining({ prsUpdated: [] }),
      mockSessionManager
    );
    expect(refreshProjectPrsService).not.toHaveBeenCalled();
    expect(result).toEqual({ newLinks: [] });
  });

  test('refreshProjectPrs delegates inbox signals through the shared ingest helper', async () => {
    currentWebhookServerUrl = 'https://webhooks.example.com';
    const inboxSignal = {
      kind: 'pr_comment',
      repo: 'example/repo',
      prNumber: 9,
      prUrl: 'https://github.com/example/repo/pull/9',
      actor: 'commenter-1',
      eventAt: '2026-06-01T10:00:00.000Z',
    };
    ingestWebhookEvents.mockResolvedValue({
      eventsIngested: 1,
      prsUpdated: [],
      inboxSignals: [inboxSignal],
      errors: [],
    });
    const { refreshProjectPrs } = await import('./project_prs.remote.js');

    await invokeCommand(refreshProjectPrs, { projectId: String(projectId) });

    expect(ingestWebhookEvents).toHaveBeenCalledWith(currentDb, {
      getSessionManager: expect.any(Function),
    });
  });

  test('refreshProjectPrs delegates empty inbox results through the shared ingest helper', async () => {
    currentWebhookServerUrl = 'https://webhooks.example.com';
    const { refreshProjectPrs } = await import('./project_prs.remote.js');

    await invokeCommand(refreshProjectPrs, { projectId: String(projectId) });

    expect(ingestWebhookEvents).toHaveBeenCalledWith(currentDb, {
      getSessionManager: expect.any(Function),
    });
  });

  test('refreshProjectPrs forwards inbox signals when refreshing all projects', async () => {
    currentWebhookServerUrl = 'https://webhooks.example.com';
    const inboxSignal = {
      kind: 'pr_merged',
      repo: 'example/repo',
      prNumber: 9,
      prUrl: 'https://github.com/example/repo/pull/9',
      actor: 'author-1',
      eventAt: '2026-06-01T10:00:00.000Z',
    };
    ingestWebhookEvents.mockResolvedValue({
      eventsIngested: 1,
      prsUpdated: [],
      inboxSignals: [inboxSignal],
      errors: [],
    });
    const { refreshProjectPrs } = await import('./project_prs.remote.js');

    await invokeCommand(refreshProjectPrs, { projectId: 'all' });

    expect(ingestWebhookEvents).toHaveBeenCalledWith(currentDb, {
      getSessionManager: expect.any(Function),
    });
  });

  test('getPrContent returns the PR body and the guide comment without its marker', async () => {
    const prUrl = 'https://github.com/example/repo/pull/42';
    const detail = upsertPrStatus(currentDb, {
      prUrl,
      owner: 'example',
      repo: 'repo',
      prNumber: 42,
      title: 'PR 42',
      body: 'The description',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-30T12:00:00.000Z',
    });
    upsertPrReviewGuideComment(currentDb, detail.status.id, {
      commentId: 7,
      body: `${REVIEW_GUIDE_COMMENT_MARKER}\n## Review Guide\nText`,
      url: `${prUrl}#issuecomment-7`,
      updatedAt: '2026-03-30T12:00:00.000Z',
    });
    const { getPrContent } = await import('./project_prs.remote.js');

    // A non-canonical URL still finds the PR.
    const result = await invokeQuery(getPrContent, { prUrl: `${prUrl}/files` });

    expect(result).toEqual({
      body: 'The description',
      reviewGuideComment: {
        body: '## Review Guide\nText',
        url: `${prUrl}#issuecomment-7`,
        updatedAt: '2026-03-30T12:00:00.000Z',
      },
    });
  });

  test('getPrContent returns empty content for a PR with no stored text', async () => {
    upsertPrStatus(currentDb, {
      prUrl: 'https://github.com/example/repo/pull/43',
      owner: 'example',
      repo: 'repo',
      prNumber: 43,
      title: 'PR 43',
      body: '   ',
      state: 'open',
      draft: false,
      lastFetchedAt: '2026-03-30T12:00:00.000Z',
    });
    const { getPrContent } = await import('./project_prs.remote.js');

    for (const prUrl of [
      'https://github.com/example/repo/pull/43',
      'https://github.com/example/repo/pull/999',
    ]) {
      expect(await invokeQuery(getPrContent, { prUrl })).toEqual({
        body: null,
        reviewGuideComment: null,
      });
    }
  });

  test('refreshProjectPrs returns error when webhook ingestion fails', async () => {
    currentWebhookServerUrl = 'https://webhooks.example.com';
    ingestWebhookEvents.mockRejectedValueOnce(new Error('webhook server offline'));
    const { refreshProjectPrs } = await import('./project_prs.remote.js');

    const result = await invokeCommand(refreshProjectPrs, { projectId: String(projectId) });

    expect(result.error).toContain('Webhook ingestion failed');
    expect(result.error).toContain('webhook server offline');
    expect(refreshProjectPrsService).not.toHaveBeenCalled();
  });

  test('refreshProjectPrs surfaces non-throwing webhook ingestion errors', async () => {
    currentWebhookServerUrl = 'https://webhooks.example.com';
    ingestWebhookEvents.mockResolvedValueOnce({
      eventsIngested: 1,
      prsUpdated: [],
      errors: ['delivery parse failed', 'follow-up refresh failed'],
    });
    const { refreshProjectPrs } = await import('./project_prs.remote.js');

    const result = await invokeCommand(refreshProjectPrs, { projectId: String(projectId) });

    expect(result.error).toContain('Webhook ingestion had issues');
    expect(result.error).toContain('delivery parse failed');
    expect(result.error).toContain('follow-up refresh failed');
    expect(refreshProjectPrsService).not.toHaveBeenCalled();
  });

  test('fullRefreshProjectPrs bypasses webhook ingestion', async () => {
    currentWebhookServerUrl = 'https://webhooks.example.com';
    const { fullRefreshProjectPrs } = await import('./project_prs.remote.js');

    const result = await invokeCommand(fullRefreshProjectPrs, { projectId: String(projectId) });

    expect(ingestWebhookEvents).not.toHaveBeenCalled();
    expect(refreshProjectPrsService).toHaveBeenCalledWith(currentDb, projectId, 'dimfeld');
    expect(result).toEqual({ newLinks: [] });
  });

  test('getShepherdPrs shows preparation status and which drafts can start', async () => {
    recordWorkspace(currentDb, { projectId, workspacePath: tempDir, workspaceType: 'primary' });
    const add = (prNumber: number, draft = true): number =>
      addFixturePr(currentDb, prNumber, {
        draft,
        author: 'dimfeld',
        reviewThreads: [unresolvedThread(`t${prNumber}`)],
      });
    const ids = [add(1), add(2), add(3), add(4, false)];
    add(5);
    const removed = add(6);
    enrollPrShepherd(currentDb, removed, 'manual');
    removePrShepherd(currentDb, removed);
    requestPrDraftPreparations(currentDb, {
      prStatusIds: ids,
      projectId,
      planUuid: null,
      batchId: 'batch',
      agentEndedAt: '2026-01-01T00:00:00.000Z',
    });
    updatePrDraftPreparation(currentDb, ids[0], { state: 'prepared' });
    updatePrDraftPreparation(currentDb, ids[1], { state: 'failed', error: 'No review' });
    updatePrDraftPreparation(currentDb, ids[2], { state: 'ended' });
    updatePrDraftPreparation(currentDb, ids[3], { state: 'prepared' });
    storePrFixItems(currentDb, fixturePrUrl(1), [fixtureDecision('t1')]);

    const { getShepherdPrs } = await import('./project_prs.remote.js');
    const { authored } = await invokeQuery(getShepherdPrs, { projectId: String(projectId) });

    expect(
      new Map(authored.map((pr) => [pr.status.pr_number, pr.draftPreparation])).entries().toArray()
    ).toEqual(
      expect.arrayContaining([
        [1, { state: 'prepared', error: null, note: null, openDecisionCount: 1 }],
        [2, { state: 'failed', error: 'No review', note: null, openDecisionCount: 0 }],
        [3, null],
        [4, null],
        [5, null],
      ])
    );
    expect(
      authored.filter((pr) => pr.canRequestDraftPreparation).map((pr) => pr.status.pr_number)
    ).toEqual([5]);
  });

  test('getProjectPrs reports webhookConfigured when webhook mode is enabled', async () => {
    currentWebhookServerUrl = 'https://webhooks.example.com';
    resolveGitHubToken.mockReturnValue(null);
    const { getProjectPrs } = await import('./project_prs.remote.js');

    const result = await invokeQuery(getProjectPrs, { projectId: String(projectId) });

    expect(result).toMatchObject({
      hasData: false,
      tokenConfigured: false,
      webhookConfigured: true,
    });
  });

  test('getProjectPrs returns cached webhook PRs even when username resolution fails', async () => {
    currentWebhookServerUrl = 'https://webhooks.example.com';
    resolveGitHubToken.mockReturnValue(null);
    getGitHubUsername.mockResolvedValueOnce(null);
    upsertPrStatus(currentDb, {
      prUrl: 'https://github.com/example/repo/pull/17',
      owner: 'example',
      repo: 'repo',
      prNumber: 17,
      title: 'Webhook cached PR',
      state: 'open',
      draft: false,
      author: 'someone-else',
      lastFetchedAt: '2026-03-30T10:00:00.000Z',
    });

    const { getProjectPrs } = await import('./project_prs.remote.js');
    const result = await invokeQuery(getProjectPrs, { projectId: String(projectId) });

    expect(result.username).toBeNull();
    expect(result.hasData).toBe(true);
    expect(result.reviewing).toEqual([]);
    expect(result.authored).toHaveLength(1);
    expect(result.authored[0]?.status.pr_url).toBe('https://github.com/example/repo/pull/17');
  });

  test('getProjectPrs uses required checks when computing the displayed rollup state', async () => {
    upsertBranchMergeRequirements(currentDb, {
      owner: 'example',
      repo: 'repo',
      branchName: 'main',
      lastFetchedAt: '2026-03-30T10:00:00.000Z',
      requirements: [
        {
          sourceKind: 'legacy_branch_protection',
          sourceId: 0,
          sourceName: null,
          strict: true,
          checks: [{ context: 'required-check' }],
        },
      ],
    });
    upsertPrStatus(currentDb, {
      prUrl: 'https://github.com/example/repo/pull/19',
      owner: 'example',
      repo: 'repo',
      prNumber: 19,
      title: 'Required check PR',
      state: 'open',
      draft: false,
      author: 'dimfeld',
      baseBranch: 'main',
      checkRollupState: 'failure',
      lastFetchedAt: '2026-03-30T10:00:00.000Z',
      checks: [
        {
          name: 'required-check',
          source: 'check_run',
          status: 'completed',
          conclusion: 'success',
        },
        {
          name: 'optional-check',
          source: 'check_run',
          status: 'completed',
          conclusion: 'failure',
        },
      ],
    });

    const { getProjectPrs } = await import('./project_prs.remote.js');
    const result = await invokeQuery(getProjectPrs, { projectId: String(projectId) });

    const pr = result.authored.find((entry) => entry.status.pr_number === 19);
    expect(pr?.status.check_rollup_state).toBe('success');
  });

  test('getProjectPrs marks PRs with a review requested after the current user last reviewed', async () => {
    const created = upsertPrStatus(currentDb, {
      prUrl: 'https://github.com/example/repo/pull/18',
      owner: 'example',
      repo: 'repo',
      prNumber: 18,
      title: 'Webhook cached PR',
      state: 'open',
      draft: false,
      author: 'someone-else',
      lastFetchedAt: '2026-03-30T10:00:00.000Z',
      reviews: [
        {
          author: 'dimfeld',
          state: 'APPROVED',
          submittedAt: '2026-03-30T10:10:00.000Z',
        },
      ],
    });
    upsertPrReviewRequestByReviewer(currentDb, created.status.id, {
      reviewer: 'dimfeld',
      action: 'requested',
      eventAt: '2026-03-30T11:00:00.000Z',
    });

    const { getProjectPrs } = await import('./project_prs.remote.js');
    const result = await invokeQuery(getProjectPrs, { projectId: String(projectId) });

    expect(result.reviewing).toHaveLength(1);
    expect(result.reviewing[0]?.status.pr_number).toBe(18);
    expect(result.reviewing[0]?.currentUserReviewRequestLabel).toBe('Review Requested');
    expect(result.reviewing[0]?.currentUserReviewRequestedAt).toBe('2026-03-30T11:00:00.000Z');
  });

  test('getProjectPrs matches mixed-case stored reviewer logins', async () => {
    const created = upsertPrStatus(currentDb, {
      prUrl: 'https://github.com/example/repo/pull/22',
      owner: 'example',
      repo: 'repo',
      prNumber: 22,
      title: 'Mixed-case reviewer PR',
      state: 'open',
      draft: false,
      author: 'someone-else',
      lastFetchedAt: '2026-03-30T10:00:00.000Z',
    });
    upsertPrReviewRequestByReviewer(currentDb, created.status.id, {
      reviewer: 'DiMfElD',
      action: 'requested',
      eventAt: '2026-03-30T11:00:00.000Z',
    });

    const { getProjectPrs } = await import('./project_prs.remote.js');
    const result = await invokeQuery(getProjectPrs, { projectId: String(projectId) });

    expect(result.reviewing.map((pr) => pr.status.pr_number)).toEqual([22]);
  });

  test('getProjectPrs marks a review-requested PR stacked on another review-requested PR', async () => {
    const base = upsertPrStatus(currentDb, {
      prUrl: 'https://github.com/example/repo/pull/30',
      owner: 'example',
      repo: 'repo',
      prNumber: 30,
      title: 'Base PR',
      state: 'open',
      draft: false,
      author: 'someone-else',
      baseBranch: 'main',
      headBranch: 'feature-a',
      lastFetchedAt: '2026-03-30T10:00:00.000Z',
    });
    upsertPrReviewRequestByReviewer(currentDb, base.status.id, {
      reviewer: 'dimfeld',
      action: 'requested',
      eventAt: '2026-03-30T11:00:00.000Z',
    });

    const stacked = upsertPrStatus(currentDb, {
      prUrl: 'https://github.com/example/repo/pull/31',
      owner: 'example',
      repo: 'repo',
      prNumber: 31,
      title: 'Stacked PR',
      state: 'open',
      draft: false,
      author: 'someone-else',
      baseBranch: 'feature-a',
      headBranch: 'feature-b',
      lastFetchedAt: '2026-03-30T10:00:00.000Z',
    });
    upsertPrReviewRequestByReviewer(currentDb, stacked.status.id, {
      reviewer: 'dimfeld',
      action: 'requested',
      eventAt: '2026-03-30T11:00:00.000Z',
    });

    const { getProjectPrs } = await import('./project_prs.remote.js');
    const result = await invokeQuery(getProjectPrs, { projectId: String(projectId) });

    const byNumber = new Map(result.reviewing.map((pr) => [pr.status.pr_number, pr]));
    expect(byNumber.get(30)?.currentUserReviewRequestLabel).toBe('Review Requested');
    expect(byNumber.get(30)?.currentUserReviewRequestStacked).toBe(false);
    expect(byNumber.get(31)?.currentUserReviewRequestLabel).toBe('Review Requested');
    expect(byNumber.get(31)?.currentUserReviewRequestStacked).toBe(true);
  });

  test('getProjectPrs flags own open PRs without a human reviewer request', async () => {
    upsertPrStatus(currentDb, {
      prUrl: 'https://github.com/example/repo/pull/40',
      owner: 'example',
      repo: 'repo',
      prNumber: 40,
      title: 'Bot reviewed only',
      state: 'open',
      draft: false,
      author: 'dimfeld',
      requestedReviewers: ['Copilot'],
      lastFetchedAt: '2026-03-30T10:00:00.000Z',
    });
    const requested = upsertPrStatus(currentDb, {
      prUrl: 'https://github.com/example/repo/pull/41',
      owner: 'example',
      repo: 'repo',
      prNumber: 41,
      title: 'Human requested',
      state: 'open',
      draft: false,
      author: 'dimfeld',
      lastFetchedAt: '2026-03-30T10:00:00.000Z',
    });
    upsertPrReviewRequestByReviewer(currentDb, requested.status.id, {
      reviewer: 'teammate',
      action: 'requested',
      eventAt: '2026-03-30T11:00:00.000Z',
    });
    upsertPrStatus(currentDb, {
      prUrl: 'https://github.com/example/repo/pull/42',
      owner: 'example',
      repo: 'repo',
      prNumber: 42,
      title: 'Draft',
      state: 'open',
      draft: true,
      author: 'dimfeld',
      lastFetchedAt: '2026-03-30T10:00:00.000Z',
    });

    const { getProjectPrs } = await import('./project_prs.remote.js');
    const result = await invokeQuery(getProjectPrs, { projectId: String(projectId) });

    const flags = new Map(
      result.authored.map((pr) => [pr.status.pr_number, pr.currentUserNeedsReviewRequest])
    );
    expect(flags.get(40)).toBe(true);
    expect(flags.get(41)).toBe(false);
    expect(flags.get(42)).toBe(false);
  });

  test('getProjectPrs aggregates all project PRs when projectId is all', async () => {
    const otherProjectId = getOrCreateProject(currentDb, 'github.com__example__other-repo', {
      origin: 'created',
    }).id;
    upsertPrStatus(currentDb, {
      prUrl: 'https://github.com/example/repo/pull/17',
      owner: 'example',
      repo: 'repo',
      prNumber: 17,
      title: 'First project PR',
      state: 'open',
      draft: false,
      author: 'dimfeld',
      lastFetchedAt: '2026-03-30T10:00:00.000Z',
    });

    upsertPrStatus(currentDb, {
      prUrl: 'https://github.com/example/other-repo/pull/23',
      owner: 'example',
      repo: 'other-repo',
      prNumber: 23,
      title: 'Second project PR',
      state: 'open',
      draft: false,
      author: 'dimfeld',
      lastFetchedAt: '2026-03-30T10:00:00.000Z',
    });

    const { getProjectPrs } = await import('./project_prs.remote.js');
    const result = await invokeQuery(getProjectPrs, { projectId: 'all' });

    expect(result.hasData).toBe(true);
    expect(result.authored).toHaveLength(2);
    expect(result.authored.map((pr) => pr.projectId).toSorted((a, b) => a - b)).toEqual(
      [projectId, otherProjectId].toSorted((a, b) => a - b)
    );
    expect(result.authored.map((pr) => pr.status.pr_number)).toEqual([23, 17]);
  });

  test('getProjectPrs returns recently merged PRs separately, newest first', async () => {
    const daysAgo = (days: number): string =>
      new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const insert = (
      prNumber: number,
      options: { state: 'open' | 'merged'; author: string; mergedAt?: string }
    ) =>
      upsertPrStatus(currentDb, {
        prUrl: `https://github.com/example/repo/pull/${prNumber}`,
        owner: 'example',
        repo: 'repo',
        prNumber,
        title: `PR ${prNumber}`,
        state: options.state,
        draft: false,
        author: options.author,
        mergedAt: options.mergedAt ?? null,
        lastFetchedAt: '2026-03-30T10:00:00.000Z',
      });
    insert(10, { state: 'open', author: 'dimfeld' });
    insert(11, { state: 'merged', author: 'dimfeld', mergedAt: daysAgo(3) });
    insert(12, { state: 'merged', author: 'dimfeld', mergedAt: daysAgo(1) });
    insert(13, { state: 'merged', author: 'dimfeld', mergedAt: daysAgo(10) });
    const reviewed = insert(14, { state: 'merged', author: 'alice', mergedAt: daysAgo(2) });
    upsertPrReviewRequestByReviewer(currentDb, reviewed.status.id, {
      reviewer: 'dimfeld',
      action: 'requested',
      eventAt: daysAgo(4),
    });
    insert(15, { state: 'merged', author: 'alice', mergedAt: daysAgo(2) });

    const { getProjectPrs } = await import('./project_prs.remote.js');
    for (const id of [String(projectId), 'all']) {
      const result = await invokeQuery(getProjectPrs, { projectId: id });

      expect(result.authored.map((pr) => pr.status.pr_number)).toEqual([10]);
      expect(result.recentlyMerged.authored.map((pr) => pr.status.pr_number)).toEqual([12, 11]);
      expect(result.recentlyMerged.reviewing.map((pr) => pr.status.pr_number)).toEqual([14]);
      expect(result.recentlyMerged.authored[0].projectId).toBe(projectId);
    }
  });

  test('getProjectPrs loads review threads without comments and getPrReviewThreads loads them', async () => {
    const thread = (threadId: string, isResolved: boolean) => ({
      threadId,
      path: 'src/a.ts',
      line: 12,
      isResolved,
      isOutdated: false,
      comments: [
        {
          commentId: `${threadId}-comment`,
          author: 'reviewer',
          body: `Body of ${threadId}`,
          diffHunk: '@@ -1,1 +1,1 @@',
        },
      ],
    });
    const prUrl = 'https://github.com/example/repo/pull/30';
    upsertPrStatus(currentDb, {
      prUrl,
      owner: 'example',
      repo: 'repo',
      prNumber: 30,
      title: 'PR with threads',
      state: 'open',
      draft: false,
      author: 'dimfeld',
      lastFetchedAt: '2026-03-30T10:00:00.000Z',
      reviewThreads: [thread('thread-a', false), thread('thread-b', true)],
    });
    upsertPrStatus(currentDb, {
      prUrl: 'https://github.com/example/repo/pull/31',
      owner: 'example',
      repo: 'repo',
      prNumber: 31,
      title: 'Merged PR with threads',
      state: 'merged',
      draft: false,
      author: 'dimfeld',
      mergedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      lastFetchedAt: '2026-03-30T10:00:00.000Z',
      reviewThreads: [thread('thread-c', false)],
    });

    const { getProjectPrs, getPrReviewThreads } = await import('./project_prs.remote.js');
    for (const id of [String(projectId), 'all']) {
      const result = await invokeQuery(getProjectPrs, { projectId: id });
      const [pr] = result.authored;
      expect(pr.reviewThreads?.map((t) => [t.thread.thread_id, t.thread.is_resolved])).toEqual([
        ['thread-a', 0],
        ['thread-b', 1],
      ]);
      expect(pr.reviewThreads?.every((t) => t.comments.length === 0)).toBe(true);
      const [merged] = result.recentlyMerged.authored;
      expect(merged.reviewThreads?.map((t) => t.thread.thread_id)).toEqual(['thread-c']);
      expect(merged.reviewThreads?.[0].comments).toEqual([]);
    }

    const threads = await invokeQuery(getPrReviewThreads, { prUrl });
    expect(threads.map((t) => t.comments.map((c) => c.body))).toEqual([
      ['Body of thread-a'],
      ['Body of thread-b'],
    ]);
    expect(
      await invokeQuery(getPrReviewThreads, {
        prUrl: 'https://github.com/example/repo/pull/999',
      })
    ).toEqual([]);
  });

  test('getShepherdPrs returns only own PRs and trimmed recently merged PRs', async () => {
    const mergedAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const insert = (
      prNumber: number,
      options: { state: 'open' | 'merged'; author: string; mergedAt?: string }
    ) =>
      upsertPrStatus(currentDb, {
        prUrl: `https://github.com/example/repo/pull/${prNumber}`,
        owner: 'example',
        repo: 'repo',
        prNumber,
        title: `PR ${prNumber}`,
        state: options.state,
        draft: false,
        author: options.author,
        mergedAt: options.mergedAt ?? null,
        reviewDecision: 'APPROVED',
        reviews: [
          {
            author: 'reviewer',
            state: 'APPROVED',
            submittedAt: mergedAt,
            body: 'a'.repeat(450_000),
          },
        ],
        lastFetchedAt: '2026-03-30T10:00:00.000Z',
      });
    insert(40, { state: 'open', author: 'Dimfeld' });
    const reviewing = insert(41, { state: 'open', author: 'alice' });
    upsertPrReviewRequestByReviewer(currentDb, reviewing.status.id, {
      reviewer: 'dimfeld',
      action: 'requested',
      eventAt: mergedAt,
    });
    insert(42, { state: 'merged', author: 'dimfeld', mergedAt });
    insert(43, { state: 'merged', author: 'alice', mergedAt });

    const { getShepherdPrs } = await import('./project_prs.remote.js');
    for (const id of [String(projectId), 'all']) {
      const result = await invokeQuery(getShepherdPrs, { projectId: id });
      expect(Object.keys(result).toSorted()).toEqual(['authored', 'recentlyMerged']);
      expect(result.authored.map((pr) => pr.status.pr_number)).toEqual([40]);
      expect(result.authored[0]).toMatchObject({ approved: true, evaluation: { status: 'ready' } });
      expect(JSON.stringify(result).length).toBeLessThan(2_000);
      expect(result.recentlyMerged).toEqual([
        {
          projectId,
          status: {
            pr_url: 'https://github.com/example/repo/pull/42',
            pr_number: 42,
            title: 'PR 42',
            merged_at: mergedAt,
          },
        },
      ]);
    }
  });

  test('getProjectPrs returns recently merged PRs when no PRs are open', async () => {
    upsertPrStatus(currentDb, {
      prUrl: 'https://github.com/example/repo/pull/20',
      owner: 'example',
      repo: 'repo',
      prNumber: 20,
      title: 'Merged PR',
      state: 'merged',
      draft: false,
      author: 'dimfeld',
      mergedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      lastFetchedAt: '2026-03-30T10:00:00.000Z',
    });

    const { getProjectPrs } = await import('./project_prs.remote.js');
    for (const id of [String(projectId), 'all']) {
      const result = await invokeQuery(getProjectPrs, { projectId: id });

      expect(result.hasData).toBe(false);
      expect(result.recentlyMerged.authored.map((pr) => pr.status.pr_number)).toEqual([20]);
    }
  });

  test('getProjectPrs sorts a single project by PR number descending', async () => {
    upsertPrStatus(currentDb, {
      prUrl: 'https://github.com/example/repo/pull/17',
      owner: 'example',
      repo: 'repo',
      prNumber: 17,
      title: 'First project PR',
      state: 'open',
      draft: false,
      author: 'dimfeld',
      lastFetchedAt: '2026-03-30T10:00:00.000Z',
    });
    upsertPrStatus(currentDb, {
      prUrl: 'https://github.com/example/repo/pull/23',
      owner: 'example',
      repo: 'repo',
      prNumber: 23,
      title: 'Second project PR',
      state: 'open',
      draft: false,
      author: 'dimfeld',
      lastFetchedAt: '2026-03-30T10:00:00.000Z',
    });

    const { getProjectPrs } = await import('./project_prs.remote.js');
    const result = await invokeQuery(getProjectPrs, { projectId: String(projectId) });

    expect(result.hasData).toBe(true);
    expect(result.authored.map((pr) => pr.status.pr_number)).toEqual([23, 17]);
  });

  test('getProjectPrs sorts PRs by status priority: approved > open > draft', async () => {
    upsertPrStatus(currentDb, {
      prUrl: 'https://github.com/example/repo/pull/10',
      owner: 'example',
      repo: 'repo',
      prNumber: 10,
      title: 'Draft PR',
      state: 'open',
      draft: true,
      author: 'dimfeld',
      lastFetchedAt: '2026-03-30T10:00:00.000Z',
    });
    upsertPrStatus(currentDb, {
      prUrl: 'https://github.com/example/repo/pull/20',
      owner: 'example',
      repo: 'repo',
      prNumber: 20,
      title: 'Approved PR',
      state: 'open',
      draft: false,
      reviewDecision: 'APPROVED',
      author: 'dimfeld',
      lastFetchedAt: '2026-03-30T10:00:00.000Z',
    });
    upsertPrStatus(currentDb, {
      prUrl: 'https://github.com/example/repo/pull/15',
      owner: 'example',
      repo: 'repo',
      prNumber: 15,
      title: 'Open PR',
      state: 'open',
      draft: false,
      author: 'dimfeld',
      lastFetchedAt: '2026-03-30T10:00:00.000Z',
    });

    const { getProjectPrs } = await import('./project_prs.remote.js');
    const result = await invokeQuery(getProjectPrs, { projectId: String(projectId) });

    expect(result.hasData).toBe(true);
    // Should be sorted: approved (20) > open (15) > draft (10)
    expect(result.authored.map((pr) => pr.status.pr_number)).toEqual([20, 15, 10]);
  });

  test('getProjectPrs sorts reviewing PRs with review requests first', async () => {
    upsertPrStatus(currentDb, {
      prUrl: 'https://github.com/example/repo/pull/17',
      owner: 'example',
      repo: 'repo',
      prNumber: 17,
      title: 'Submitted review PR',
      state: 'open',
      draft: false,
      author: 'someone-else',
      lastFetchedAt: '2026-03-30T10:00:00.000Z',
      reviews: [
        {
          author: 'dimfeld',
          state: 'APPROVED',
          submittedAt: '2026-03-30T10:10:00.000Z',
        },
      ],
    });

    const requestedPr = upsertPrStatus(currentDb, {
      prUrl: 'https://github.com/example/repo/pull/18',
      owner: 'example',
      repo: 'repo',
      prNumber: 18,
      title: 'Review requested PR',
      state: 'open',
      draft: false,
      author: 'someone-else',
      lastFetchedAt: '2026-03-30T11:00:00.000Z',
    });
    upsertPrReviewRequestByReviewer(currentDb, requestedPr.status.id, {
      reviewer: 'dimfeld',
      action: 'requested',
      eventAt: '2026-03-30T11:15:00.000Z',
    });

    const { getProjectPrs } = await import('./project_prs.remote.js');
    const result = await invokeQuery(getProjectPrs, { projectId: String(projectId) });

    // Both are open PRs, so review requested should come first
    expect(result.reviewing.map((pr) => pr.status.pr_number)).toEqual([18, 17]);
  });

  test('getProjectPrs sorts requested reviews by request time before status', async () => {
    // Already reviewed and approved: goes after all open requests.
    upsertPrStatus(currentDb, {
      prUrl: 'https://github.com/example/repo/pull/30',
      owner: 'example',
      repo: 'repo',
      prNumber: 30,
      title: 'Already reviewed PR',
      state: 'open',
      draft: false,
      reviewDecision: 'APPROVED',
      author: 'someone-else',
      lastFetchedAt: '2026-03-30T10:00:00.000Z',
      reviews: [
        {
          author: 'dimfeld',
          state: 'APPROVED',
          submittedAt: '2026-03-30T10:10:00.000Z',
        },
      ],
    });

    const requests = [
      { prNumber: 31, eventAt: '2026-03-30T12:00:00.000Z', reviewDecision: 'APPROVED' as const },
      { prNumber: 32, eventAt: '2026-03-30T09:00:00.000Z', draft: true },
      { prNumber: 33, eventAt: '2026-03-30T11:00:00.000Z' },
    ];
    for (const request of requests) {
      const pr = upsertPrStatus(currentDb, {
        prUrl: `https://github.com/example/repo/pull/${request.prNumber}`,
        owner: 'example',
        repo: 'repo',
        prNumber: request.prNumber,
        title: `Review requested PR ${request.prNumber}`,
        state: 'open',
        draft: request.draft ?? false,
        reviewDecision: request.reviewDecision,
        author: 'someone-else',
        lastFetchedAt: '2026-03-30T13:00:00.000Z',
      });
      upsertPrReviewRequestByReviewer(currentDb, pr.status.id, {
        reviewer: 'dimfeld',
        action: 'requested',
        eventAt: request.eventAt,
      });
    }

    const { getProjectPrs } = await import('./project_prs.remote.js');
    const result = await invokeQuery(getProjectPrs, { projectId: String(projectId) });

    expect(result.reviewing.map((pr) => pr.status.pr_number)).toEqual([32, 33, 31, 30]);
  });

  test('refreshProjectPrs falls back to refreshing all projects when projectId is all', async () => {
    const otherProjectId = getOrCreateProject(currentDb, 'github.com__example__other-repo', {
      origin: 'created',
    }).id;
    const { refreshProjectPrs } = await import('./project_prs.remote.js');

    const result = await invokeCommand(refreshProjectPrs, { projectId: 'all' });

    expect(result).toEqual({ newLinks: [] });
    expect(refreshProjectPrsService).toHaveBeenCalledTimes(2);
    expect(refreshProjectPrsService).toHaveBeenCalledWith(currentDb, projectId, 'dimfeld');
    expect(refreshProjectPrsService).toHaveBeenCalledWith(currentDb, otherProjectId, 'dimfeld');
  });
});
